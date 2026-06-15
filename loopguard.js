#!/usr/bin/env node
/*
 * loopguard - a budget guard + cost logger for autonomous Claude Code loops.
 *
 * WHY: Autonomous Claude Code loops can burn money fast, and the bill shows up
 * days later. Most trackers read Claude Code's JSONL transcript logs and sum the
 * token counts there -- but those can undercount real usage by ~100x, so a guard
 * built on them lets a runaway loop blow far past its cap.
 *
 * loopguard reads `cost.total_cost_usd` -- the cumulative figure Claude Code
 * computes for itself and pushes to its statusline on every update. On a Max plan
 * that's an API-equivalent estimate: the honest signal for how hard a loop pushes.
 *
 * Zero dependencies. Needs Node 18+. Works on Windows, macOS, Linux.
 *
 *   node loopguard.js install                  Wire the statusline into Claude Code.
 *   node loopguard.js install --hook           Also install a PreToolUse stop-hook.
 *   node loopguard.js set-budget 5             Set the default cap.
 *   node loopguard.js run --budget 5 -- claude --dangerously-skip-permissions
 *   node loopguard.js run --budget 0.50 --demo Watch the kill-switch (no tokens).
 *   node loopguard.js report                   Per-project / per-day cost.
 *
 * The pure logic (cost parsing, budget math, report aggregation) is exported for
 * testing; the CLI only runs when this file is executed directly.
 */

"use strict";
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn, execSync } = require("child_process");

const HOME = os.homedir();
const LG_DIR = path.join(HOME, ".loopguard");
const STATE_DIR = path.join(LG_DIR, "state");
const CONFIG_PATH = path.join(LG_DIR, "config.json");
const USAGE_LOG = path.join(LG_DIR, "usage.jsonl");
const CLAUDE_SETTINGS = path.join(HOME, ".claude", "settings.json");

const DEFAULT_BUDGET = 5.0;
const DEFAULT_WARN_AT = [0.5, 0.8];
const IS_WIN = process.platform === "win32";
const TTY = process.stdout.isTTY;

// ---------- small helpers ----------
// ensureDirs never throws: a guard that crashes on a missing folder is worse
// than one that quietly does its best. Callers that truly need the dir handle
// their own write failures with try/catch.
function ensureDirs() {
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); return true; }
  catch { return false; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")); }
  catch { return { budget: DEFAULT_BUDGET, warn_at: DEFAULT_WARN_AT }; }
}
function saveConfig(cfg) { ensureDirs(); fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2)); }

function color(text, name) {
  if (!TTY) return text;
  const c = { red: "31", yellow: "33", green: "32", grey: "90", bold: "1" }[name] || "0";
  return `\x1b[${c}m${text}\x1b[0m`;
}
function bar(frac, width = 12) {
  frac = Math.max(0, Math.min(1, Number.isFinite(frac) ? frac : 0));
  const filled = Math.round(frac * width);
  return "▓".repeat(filled) + "░".repeat(width - filled);
}

// ===================================================================
// Pure logic -- no I/O, no process state. Exported and unit-tested.
// ===================================================================

// A budget is only meaningful if it's a finite number above zero. Anything
// else (0, negative, NaN, "abc", null) returns `fallback` so callers can show
// a clear message instead of dividing by zero or guarding against nonsense.
function parseBudget(value, fallback = null) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Pull the cumulative cost out of a status-line payload, defending against
// missing keys, wrong types, NaN, and negatives. Always returns a sane number.
function extractCost(data) {
  const raw = data && data.cost ? data.cost.total_cost_usd : undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// Pull the session metadata out of a status-line payload. Tolerates any field
// being absent and falls back through the documented location keys.
function extractMeta(data) {
  data = data || {};
  const ws = data.workspace || {};
  const ctxRaw = (data.context_window || {}).used_percentage;
  const ctx = Number(ctxRaw);
  return {
    sessionId: data.session_id || "unknown",
    project: ws.project_dir || ws.current_dir || data.cwd || "",
    cwd: data.cwd || "",
    model: (data.model || {}).display_name || "Claude",
    ctx: Number.isFinite(ctx) ? ctx : null,
  };
}

function budgetFraction(cost, budget) {
  if (!(budget > 0)) return 0;
  const f = cost / budget;
  return Number.isFinite(f) ? f : 0;
}

function isOverBudget(cost, budget) {
  return budget > 0 && cost >= budget;
}

// Given the current spend and which thresholds have already fired, return the
// thresholds (0..1 fractions) newly crossed -- in ascending order. The caller
// records them so each warning fires exactly once.
function warningsToEmit(cost, budget, warnAt, alreadyWarned) {
  const out = [];
  if (!(budget > 0)) return out;
  const frac = cost / budget;
  const thresholds = (warnAt || []).slice().sort((a, b) => a - b);
  for (const w of thresholds) {
    if (frac >= w && !(alreadyWarned && alreadyWarned.has(w))) out.push(w);
  }
  return out;
}

// The status-line segment: cost/budget, a bar, and a percentage, plus the
// color band it should be drawn in. Pure so it can be tested without a TTY.
function buildStatusSegment(cost, budget) {
  const frac = budgetFraction(cost, budget);
  const col = frac < 0.5 ? "green" : frac < 1.0 ? "yellow" : "red";
  const text = `$${cost.toFixed(2)}/$${budget.toFixed(2)} ${bar(frac)} ${Math.floor(frac * 100)}%`;
  return { text, color: col };
}

// The PreToolUse hook decision. Returns the exact object Claude Code expects to
// deny the next tool call, or null to let it proceed. Format confirmed against
// the official hooks docs: hookSpecificOutput.permissionDecision = "deny".
function hookDecision(cost, budget) {
  if (!isOverBudget(cost, budget)) return null;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        `loopguard: budget reached ($${cost.toFixed(2)} / $${budget.toFixed(2)}). ` +
        `Stopping before the next action. Raise the cap with: loopguard set-budget <amount>`,
    },
  };
}

// Aggregate the usage log into per-project and per-day totals. We take the MAX
// cost seen per session (the figure is cumulative, so the last reading is the
// session total) and only count sessions within the window. Malformed lines are
// skipped, never fatal. `text` is the raw log; `nowEpoch` is seconds.
function aggregateUsage(text, days, nowEpoch) {
  const window = Number.isFinite(days) && days > 0 ? days : 7;
  const cutoff = nowEpoch - window * 86400;
  const sessMax = {}, sessMeta = {};
  for (const line of String(text || "").split("\n")) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    const ts = Date.parse(r.ts) / 1000;
    if (!ts || ts < cutoff) continue;
    const sid = r.session_id || "?";
    const cost = Number(r.cost_usd);
    const c = Number.isFinite(cost) && cost >= 0 ? cost : 0;
    sessMax[sid] = Math.max(sessMax[sid] || 0, c);
    sessMeta[sid] = [r.project || "?", (r.ts || "").slice(0, 10)];
  }
  const byProj = {}, byDay = {};
  let total = 0, n = 0;
  for (const sid in sessMax) {
    const [proj, day] = sessMeta[sid];
    const c = sessMax[sid];
    byProj[proj] = (byProj[proj] || 0) + c;
    byDay[day] = (byDay[day] || 0) + c;
    total += c;
    n++;
  }
  return { total, n, byProj, byDay, days: window };
}

// Render an aggregate into aligned, dot-leader rows. Returns plain lines (no
// color) so it's easy to test and easy to read.
function dotRow(label, value, width = 42) {
  label = String(label);
  value = String(value);
  const dots = Math.max(2, width - label.length - value.length);
  return `    ${label} ${".".repeat(dots)} ${value}`;
}
function formatReport(agg) {
  const lines = [];
  if (!agg || agg.n === 0) {
    lines.push(`  No sessions recorded in the last ${(agg && agg.days) || 7} day(s).`);
    return lines;
  }
  lines.push(`  Sessions   ${agg.n}`);
  lines.push(`  Total      $${agg.total.toFixed(2)}`);
  lines.push("");
  lines.push("  By project");
  Object.entries(agg.byProj)
    .sort((a, b) => b[1] - a[1])
    .forEach(([p, c]) => lines.push(dotRow(p || "(none)", `$${c.toFixed(2)}`)));
  lines.push("");
  lines.push("  By day");
  Object.entries(agg.byDay)
    .sort()
    .forEach(([d, c]) => lines.push(dotRow(d || "(unknown)", `$${c.toFixed(2)}`)));
  return lines;
}

// Read the last-known cost for a session from its state file. Returns 0 if the
// session is unknown or the file is missing/corrupt -- the hook then allows.
function readSessionCost(sessionId) {
  if (!sessionId) return 0;
  try {
    const s = JSON.parse(fs.readFileSync(path.join(STATE_DIR, `${sessionId}.json`), "utf8"));
    const c = Number(s.cost_usd);
    return Number.isFinite(c) && c >= 0 ? c : 0;
  } catch { return 0; }
}

// ===================================================================
// Commands (I/O lives here)
// ===================================================================

// ---------- statusline (called by Claude Code each update) ----------
function cmdStatusline() {
  ensureDirs();
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => (raw += c));
  process.stdin.on("end", () => {
    let data;
    try { data = JSON.parse(raw); }
    catch { console.log("loopguard: (waiting for session data)"); return; }

    const cost = extractCost(data);
    const meta = extractMeta(data);

    const cfg = loadConfig();
    const budget =
      parseBudget(process.env.LOOPGUARD_BUDGET) ||
      parseBudget(cfg.budget, DEFAULT_BUDGET);

    const state = {
      session_id: meta.sessionId, project: meta.project, cwd: meta.cwd,
      cost_usd: cost, model: meta.model, ts: nowIso(), ts_epoch: Date.now() / 1000,
    };
    try { fs.writeFileSync(path.join(STATE_DIR, `${meta.sessionId}.json`), JSON.stringify(state)); } catch {}
    try {
      fs.appendFileSync(USAGE_LOG, JSON.stringify({
        ts: state.ts, session_id: meta.sessionId,
        project: path.basename(meta.project) || meta.project,
        cost_usd: Math.round(cost * 1e4) / 1e4, model: meta.model,
      }) + "\n");
    } catch {}

    const seg = buildStatusSegment(cost, budget);
    const parts = [color(meta.model, "grey"), color(seg.text, seg.color)];
    if (meta.ctx != null) parts.push(color(`ctx ${Math.floor(meta.ctx)}%`, "grey"));
    if (isOverBudget(cost, budget)) parts.push(color("OVER BUDGET", "red"));
    console.log(parts.join(" | "));
  });
}

// ---------- PreToolUse hook (stop BEFORE the next action) ----------
// Claude Code runs this before each tool call, handing us the session JSON on
// stdin. If the session is over budget we print a "deny" decision (exit 0),
// which blocks that tool call. Otherwise we stay silent and normal flow resumes.
function cmdHook() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => (raw += c));
  process.stdin.on("end", () => {
    let data = {};
    try { data = JSON.parse(raw); } catch {}
    const cost = readSessionCost(data && data.session_id);
    const cfg = loadConfig();
    const budget =
      parseBudget(process.env.LOOPGUARD_BUDGET) ||
      parseBudget(cfg.budget, DEFAULT_BUDGET);
    const decision = hookDecision(cost, budget);
    if (decision) console.log(JSON.stringify(decision));
    process.exit(0); // never block on our own errors; exit 0 = normal flow
  });
}

// ---------- install ----------
function cmdInstall(opts) {
  ensureDirs();
  const selfPath = path.resolve(process.argv[1]);
  const statusCommand = `"${process.execPath}" "${selfPath}" statusline`;
  const statusBlock = { type: "command", command: statusCommand, padding: 0 };
  const hookCommand = `"${process.execPath}" "${selfPath}" hook`;
  const hookEntry = { matcher: "*", hooks: [{ type: "command", command: hookCommand }] };

  if (opts.printOnly) {
    const preview = { statusLine: statusBlock };
    if (opts.hook) preview.hooks = { PreToolUse: [hookEntry] };
    console.log("Add this to ~/.claude/settings.json:\n");
    console.log(JSON.stringify(preview, null, 2));
    return 0;
  }

  fs.mkdirSync(path.dirname(CLAUDE_SETTINGS), { recursive: true });
  let settings = {};
  if (fs.existsSync(CLAUDE_SETTINGS)) {
    const txt = fs.readFileSync(CLAUDE_SETTINGS, "utf8");
    try { settings = JSON.parse(txt); } catch { settings = {}; }
    const backup = CLAUDE_SETTINGS + ".loopguard-bak";
    fs.writeFileSync(backup, txt);
    console.log(color(`Backed up existing settings -> ${backup}`, "grey"));
  }

  settings.statusLine = statusBlock;

  if (opts.hook) {
    // Merge into any existing PreToolUse hooks without clobbering the user's.
    settings.hooks = settings.hooks || {};
    const arr = Array.isArray(settings.hooks.PreToolUse) ? settings.hooks.PreToolUse : [];
    const already = arr.some((e) =>
      e && Array.isArray(e.hooks) && e.hooks.some((h) => h && h.command === hookCommand));
    if (!already) arr.push(hookEntry);
    settings.hooks.PreToolUse = arr;
  }

  fs.writeFileSync(CLAUDE_SETTINGS, JSON.stringify(settings, null, 2));
  saveConfig(loadConfig());
  console.log(color("✓ loopguard statusline installed.", "green"));
  if (opts.hook) console.log(color("✓ PreToolUse stop-hook installed (blocks the next action when over budget).", "green"));
  console.log("  Restart Claude Code -- you should see a budget bar at the bottom.");
  console.log("  Set your cap with:  node loopguard.js set-budget 5");
  return 0;
}

// ---------- run (the guard) ----------
function readActiveCost(startEpoch, cwd) {
  let best = null; // [matches, cost]
  const grace = startEpoch - 5;
  let files = [];
  try { files = fs.readdirSync(STATE_DIR); } catch { return 0; }
  for (const f of files) {
    if (!f.endsWith(".json")) continue;
    let s;
    try { s = JSON.parse(fs.readFileSync(path.join(STATE_DIR, f), "utf8")); } catch { continue; }
    if (Number(s.ts_epoch || 0) < grace) continue;
    const matches = cwd && (s.cwd === cwd || s.project === cwd) ? 1 : 0;
    const cost = Number(s.cost_usd || 0);
    if (!best || matches > best[0] || (matches === best[0] && cost > best[1])) best = [matches, cost];
  }
  return best ? best[1] : 0;
}

function killTree(child) {
  try {
    if (IS_WIN) {
      execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: "ignore" });
    } else {
      try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch {} }
      setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} }, 8000);
    }
  } catch {}
}

async function cmdRun(opts) {
  ensureDirs();
  const cfg = loadConfig();
  const rawBudget = opts.budget != null ? opts.budget : (cfg.budget != null ? cfg.budget : DEFAULT_BUDGET);
  const budget = parseBudget(rawBudget, null);
  if (budget == null) {
    console.error(color("loopguard: budget must be a positive number, e.g. --budget 5", "red"));
    console.error("  Set a default with:  node loopguard.js set-budget 5");
    return 2;
  }
  const warnAt = (cfg.warn_at || DEFAULT_WARN_AT).slice().sort();
  const cwd = process.cwd();
  process.env.LOOPGUARD_BUDGET = String(budget);

  console.log(color(`loopguard: budget $${budget.toFixed(2)}`, "bold"));
  let child;
  if (opts.demo) {
    console.log(color("DEMO MODE: cost is simulated; no tokens are spent.", "yellow"));
    const a = IS_WIN ? { stdio: "ignore" } : { stdio: "ignore", detached: true };
    child = spawn(process.execPath, ["-e", "setTimeout(function(){}, 86400000)"], a);
  } else {
    if (!opts.command.length) { console.error("Nothing to run. Example: ... run --budget 5 -- claude"); return 2; }
    const cmd = opts.command[0], args = opts.command.slice(1);
    console.log(color(`command: ${opts.command.join(" ")}`, "grey"));
    const a = IS_WIN ? { stdio: "inherit", shell: true } : { stdio: "inherit", detached: true };
    child = spawn(cmd, args, a);
  }

  let alive = true, lastCode = 0;
  child.on("exit", (code) => { alive = false; lastCode = code == null ? 0 : code; });
  child.on("error", (e) => { console.error(color(`Could not launch: ${e.message}`, "red")); alive = false; lastCode = 127; });

  const warned = new Set();
  let simCost = 0, killed = false;
  const start = Date.now() / 1000;

  while (true) {
    if (!alive) { if (lastCode !== 127) console.log(color(`\nProcess exited (code ${lastCode}).`, "grey")); break; }
    let cost;
    if (opts.demo) { simCost += budget / 8; cost = simCost; }
    else cost = readActiveCost(start, cwd);

    for (const w of warningsToEmit(cost, budget, warnAt, warned)) {
      warned.add(w);
      console.log(color(`  ⚠ ${Math.round(w * 100)}% of budget used ($${cost.toFixed(2)}/$${budget.toFixed(2)})`, "yellow"));
    }
    if (isOverBudget(cost, budget)) {
      console.log(color(`\n🛑 BUDGET HIT: $${cost.toFixed(2)} >= $${budget.toFixed(2)} -- stopping the loop.`, "red"));
      killTree(child); killed = true; break;
    }
    await sleep((opts.poll || 3) * 1000);
  }
  return killed ? 17 : lastCode;
}

// ---------- report ----------
function cmdReport(days) {
  let text;
  try { text = fs.readFileSync(USAGE_LOG, "utf8"); }
  catch { console.log("No usage logged yet. Install loopguard and run a session first."); return 0; }

  const agg = aggregateUsage(text, days, Date.now() / 1000);
  console.log(color(`\nCost (API-equivalent) · last ${agg.days} day(s)`, "bold"));
  console.log(color("  " + "─".repeat(46), "grey"));
  for (const line of formatReport(agg)) console.log(line);
  console.log("");
  return 0;
}

// ===================================================================
// CLI
// ===================================================================
function parseRun(argv) {
  const opts = { budget: null, poll: 3, demo: false, command: [] };
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === "--") { opts.command = argv.slice(i + 1); break; }
    else if (a === "--budget") { opts.budget = argv[++i]; }
    else if (a === "--poll") { opts.poll = Number(argv[++i]); }
    else if (a === "--demo") { opts.demo = true; }
    else { opts.command.push(a); }
    i++;
  }
  return opts;
}

async function main() {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  switch (sub) {
    case "statusline": return cmdStatusline();
    case "hook": return cmdHook();
    case "install":
      return process.exit(cmdInstall({
        printOnly: argv.includes("--print-only"),
        hook: argv.includes("--hook"),
      }));
    case "set-budget": {
      const b = parseBudget(argv[1], null);
      if (b == null) {
        console.error(color("Budget must be a positive number, e.g. set-budget 5", "red"));
        return process.exit(2);
      }
      const cfg = loadConfig(); cfg.budget = b; saveConfig(cfg);
      console.log(color(`✓ Default budget set to $${b.toFixed(2)}`, "green"));
      return process.exit(0);
    }
    case "run": return process.exit(await cmdRun(parseRun(argv.slice(1))));
    case "report": {
      const di = argv.indexOf("--days");
      const days = di >= 0 ? Number(argv[di + 1]) : 7;
      return process.exit(cmdReport(days));
    }
    default:
      console.log("loopguard - budget guard for Claude Code loops\n");
      console.log("  node loopguard.js install              # wire up the budget statusline");
      console.log("  node loopguard.js install --hook       # also stop BEFORE the next action when over budget");
      console.log("  node loopguard.js set-budget 5");
      console.log("  node loopguard.js run --budget 0.50 --demo");
      console.log("  node loopguard.js run --budget 5 -- claude --dangerously-skip-permissions");
      console.log("  node loopguard.js report --days 7");
      return process.exit(sub ? 1 : 0);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  parseBudget,
  extractCost,
  extractMeta,
  budgetFraction,
  isOverBudget,
  warningsToEmit,
  buildStatusSegment,
  hookDecision,
  aggregateUsage,
  formatReport,
  dotRow,
};
