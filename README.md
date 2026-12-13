# claude-code-setup

A Windows-first set of add-ons for [Claude Code](https://docs.claude.com/en/docs/claude-code): shell guards, a plan → build → review session relay, a usage bar, a per-project "Full Auto" orchestrator, a Windows destructive-command guard, and a CLAUDE.md block of working rules. You pick the components you want; nothing is installed that you did not name.

**Not affiliated with Anthropic.** This is an independent, personal setup shared as is. It comes with **no warranty** of any kind (see [LICENSE](LICENSE)). The guards are tripwires that catch common mistakes, not security boundaries (see [SECURITY.md](SECURITY.md)).

## Needs

- Windows 10 or 11, Windows PowerShell 5.1 (or PowerShell 7)
- Claude Code (CLI or the Desktop app's Code tab); Git for Windows (Git Bash), which Claude Code on Windows needs anyway
- Node.js is not needed to run the mods; it is needed only for the TypeScript type-check in CI
- usage-bar draws only in the Desktop app

## Install

Nothing runs on clone. Read [COMPONENTS.md](COMPONENTS.md) first, then:

```powershell
# 1. Audit only: what this PC has and what each component would change. Changes nothing.
powershell -ExecutionPolicy Bypass -File .\setup.ps1

# 2. See exactly what would change for the components you want.
powershell -ExecutionPolicy Bypass -File .\setup.ps1 -Components shell-guards,session-relay -DryRun

# 3. Install them (backs up first).
powershell -ExecutionPolicy Bypass -File .\setup.ps1 -Components shell-guards,session-relay
```

`-Components core` installs every Core component. Component names: `claude-md`, `shell-guards`, `session-relay`, `usage-bar`, `full-auto`, `fleet-win`.

What setup changes, only for the components you name:

- `claude-md`: a block between `<!-- claude-code-setup:begin -->` and `<!-- claude-code-setup:end -->` in `~/.claude/CLAUDE.md`. Your own text outside the markers is kept. If you edit inside the block, the next run stops and tells you how to carry your edits over (`-ReplaceEditedBlock`).
- every other component: the folder `~/.claude/mods/<name>`.

What it never does: write `settings.json`, edit a `permissions` or `autoMode` block, set an environment variable, or register a scheduled task, service or MCP server. Claude Code loads mods from the folders named in `CLAUDE_CODE_PLUGIN_DIRS`; setup prints a paste guide for that one setting, and you add it yourself. Restart Claude Code afterwards.

## Add-ons

Two optional add-ons install only when named: `setup.ps1 -AddOns antigravity` (hand work to Google Antigravity and take it back under review), `-AddOns local-llm` (a local model for summaries and extraction). Each has a README in `addons\<name>\`; setup copies files and prints the steps it leaves to you (MCP servers, hooks, tasks). Read the add-on's README and code before you install it.

## Rollback

Every run that changes something first copies what it will replace to `~/.claude/backups/claude-code-setup-<time>/`, with a `restore.json`. To undo that run:

```powershell
powershell -ExecutionPolicy Bypass -File .\setup.ps1 -Rollback claude-code-setup-20260101-120000
```

To switch one mod off by hand, rename its folder under `~/.claude/mods` (for example to `_off-usage-bar`) or move it out, and restart Claude Code.

## What to change for your machine

- The shell guards protect drive roots, the system folders (`Windows`, `Users`, `Program Files`, `Program Files (x86)`, `ProgramData`) on any drive, your user profile and `~/.claude`. If you keep irreplaceable folders elsewhere, add them in `core/mods/shell-guards/hooks/register.ts` (`TOP_NAMES`, `R_PROTECTED`).
- The CLAUDE.md block is a starting point: model routing assumes a Pro or Max plan; edit it to fit yours.
- fleet-win asks before destructive commands, including Proxmox and storage commands over ssh; remove patterns you do not want in `core/plugins/fleet-win/hooks/destructive-guard.ps1`.

## Third-party plugins

Plugins and skills by others that work well with this setup are listed in [THIRD-PARTY.md](THIRD-PARTY.md). None is installed by setup; review each with your own AI before installing.

## Checks

```powershell
powershell -ExecutionPolicy Bypass -File .\setup.ps1 -SelfTest
claude plugin test .\core\mods\shell-guards
powershell -NoProfile -ExecutionPolicy Bypass -File .\core\plugins\fleet-win\hooks\guard.test.ps1
```

Every TypeScript mod has its tests beside it (`claude plugin test <folder>`). CI runs a secret scan, a generic scan and the tests on every push and pull request.

## Licence

MIT, see [LICENSE](LICENSE).
