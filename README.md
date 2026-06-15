# loopguard

**A budget kill-switch for autonomous Claude Code loops.** Set a cap. When a loop hits it, loopguard stops the run — before the bill does.

```text
loopguard: budget $5.00
  ⚠ 50% of budget used ($2.50/$5.00)
  ⚠ 80% of budget used ($4.10/$5.00)
🛑 BUDGET HIT: $5.00 ≥ $5.00 — stopping the loop.
```

## Why

Autonomous Claude Code loops can burn money fast, and the surprise shows up days later on your invoice.

Most cost trackers read Claude Code's local JSONL transcript logs and add up the token counts there — but those logs can undercount real usage by an order of magnitude or more. A budget alarm built on them lets a runaway loop blow far past its cap before it ever notices.

**loopguard reads the cost figure Claude Code computes for itself** — the cumulative `total_cost_usd` it reports to its status line on every update — so the number it guards against is the real one.

## What it does

- **Live budget bar** in your Claude Code status line: `$3.20 / $5.00 ▓▓▓▓▓░░ 64%`
- **Hard stop** — ends the run the moment it crosses your cap
- **Stop *before* the next action** (optional) — a PreToolUse hook can block the next tool call once you're over budget, not just after
- **Warnings** at 50% and 80% so you're never surprised
- **Per-project history** — see which repo (or client) is eating your budget

Everything runs locally. No API keys, no account, nothing leaves your machine.

## Requirements

- Claude Code
- Node.js 18 or newer
- Works on Windows, macOS, and Linux

## Install

```bash
node loopguard.js install
```

Restart Claude Code — you'll see the budget bar appear at the bottom. Then set your cap:

```bash
node loopguard.js set-budget 5
```

### Optional: stop *before* the next action

By default the bar shows your spend and the `run` wrapper hard-stops the loop at your cap. If you also want Claude Code to refuse the **next tool call** the moment you're over budget, install the PreToolUse hook:

```bash
node loopguard.js install --hook
```

This adds a [PreToolUse hook](https://code.claude.com/docs/en/hooks) that denies the next action with a clear reason once `total_cost_usd` reaches your cap. Your existing hooks are preserved (loopguard backs up `~/.claude/settings.json` first and merges rather than overwrites).

To preview the exact settings without writing anything:

```bash
node loopguard.js install --print-only --hook
```

## Usage

Guard a loop (hard-stops at the cap):

```bash
node loopguard.js run --budget 5 -- claude --dangerously-skip-permissions
```

Try the kill-switch without spending anything:

```bash
node loopguard.js run --budget 0.50 --demo
```

See where your spend went:

```bash
node loopguard.js report --days 7
```

## How it works

1. `install` registers a status-line script with Claude Code.
2. Claude Code hands that script the live session cost on every update; loopguard shows the bar and logs the number.
3. `run` wraps your loop, watches that cost, warns as it climbs, and stops the run at your cap.
4. *(with `--hook`)* the PreToolUse hook reads the same cost and blocks the next tool call once you're over budget.

## Development

The cost-parsing, budget-threshold, and report-aggregation logic is covered by a test suite using Node's built-in runner — no dependencies to install:

```bash
npm test        # or: node --test
```

## Roadmap

- One-command install via `npx loopguard`
- Hosted dashboard and alerts across machines and teams
- Per-client cost attribution for agencies

## License

MIT
