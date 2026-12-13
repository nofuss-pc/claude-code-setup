# Components

Core is the main package; each Core component installs on its own (`setup.ps1 -Components <name>`). Add-ons (`addons\`) are separate and install only when named (`setup.ps1 -AddOns <name>`): Antigravity and Local-LLM, described at the end.

All mods and plugins below are loaded by Claude Code from `~/.claude/mods`, once that folder is named in `CLAUDE_CODE_PLUGIN_DIRS` (setup prints how). They run inside Claude Code on every session, in every folder. To remove one: rename or move its folder out of `~/.claude/mods` and restart Claude Code, or use `setup.ps1 -Rollback`.

The TypeScript code ships without comments (the tests beside each mod show what it does); each folder has its tests.

---

## claude-md

**What it does.** A block of working rules for Claude in `~/.claude/CLAUDE.md`: working style (ask decisions as question cards, don't route around a refusal, write files with the Write tool), artifacts (one new artifact per update), model routing (which model and effort for which kind of work, plan-aware), Full Auto and auto-mode basics, and stack choices.

**What it changes.** Only the text between `<!-- claude-code-setup:begin -->` and `<!-- claude-code-setup:end -->`. Text outside the markers is kept; a hand-edited block stops the next run.

**Needs / costs.** Nothing. It is read into every session's context (about 900 words).

**Remove.** Delete the block, or `-Rollback` the run that added it.

## shell-guards

**What it does.** A hook on every Bash, PowerShell and Monitor call, and on agent and session starts. It refuses:

- shell tracing (`set -x`, `bash -x`, `Set-PSDebug -Trace`) and whole-environment listings (`env`, `printenv`, `Get-ChildItem env:`), which print secrets;
- reading secret files into the transcript (`.env`, keys, `credentials`, `.netrc`, `.npmrc`, kube and docker configs, and more), and printing secret-looking variables;
- unquoted heredocs that would expand a secret or run a command;
- git pushes that rewrite or delete remote history (`--force`, `+ref`, `--delete`, `--mirror`, `--prune`);
- removing, moving or renaming a drive root, a system folder (`Windows`, `Users`, `Program Files`, `Program Files (x86)`, `ProgramData`) on any drive, the user profile or `~/.claude`, in many spellings (wrapped, encoded, piped into a shell, through containers and WSL);
- writes into `~/.claude/mods` and `~/.claude/settings.json` (Claude's own guards and settings), and into `~/.claude/dev-mods`;
- starting a subagent, workflow agent or session on Fable, switching a session to it, `/model` lines that would, and scheduled tasks (which run on the account's default model);
- a `claude` CLI run without an explicit Opus, Sonnet or Haiku model.

It also rewrites `python3` to `python` (the Microsoft Store stub on Windows) and says so. Commands it cannot read in time or that are too long are refused rather than passed. Refusals of oversized commands are logged (reason and size only) under `~/.claude/guard-log`.

**What it changes.** Nothing on disk but its own logs; it only answers tool calls.

**Needs / costs.** No network, no model calls. Each shell call is read in well under a second on typical commands (time limit 2 s).

**Limits.** A tripwire, not a boundary: see [SECURITY.md](SECURITY.md).

**Remove.** Rename or move `~/.claude/mods/shell-guards`.

## session-relay

**What it does.** Runs work as a relay of fresh sessions: PLAN → BUILD → REVIEW. An approved plan hands off to a build session on the model and effort the plan names (`[relay:build model=... effort=...]` on the brief's first line); a finished build starts a review session, which plans the next phase. It adds the relay rules to every session's context, applies a leg's tag to the model and effort of its requests, and limits `create_session` to tagged handoffs. `REMOTE-FALLBACK.md` and `REVIEW-LEG.md` beside it are the fallback route and the review format.

**What it changes.** Nothing on disk.

**Needs / costs.** About 4 KB of context per session. Starting legs costs whatever those sessions use.

**Remove.** Rename or move `~/.claude/mods/session-relay`.

## usage-bar

**What it does.** A bar above the prompt box in the Desktop app: context, 5-hour and 7-day usage rings, the prompt-cache timer, and a "Master prompt" button that rewrites your draft (one Sonnet call, never sent). Details in its README.

**What it changes.** Nothing on disk.

**Needs / costs.** Desktop app only. No network; only a Master prompt press calls a model.

**Remove.** Rename or move `~/.claude/mods/usage-bar`.

## full-auto

**What it does.** A per-project switch, `/full-auto on|off|status`, typed by you. When on, one session becomes the project's orchestrator: other sessions send it their decisions and plans instead of asking you, and it answers routine ones, keeping a state file in the project's `.relay` folder. With a Fable session as chief, an Opus overseer runs the sessions and the chief plans with you; without Fable, the orchestrator does both. A status pane lists every Full Auto session and what waits on you. It adds `mcp__full-auto__*` tools (status, hold, release, pause, requests between projects) inside Claude Code, refuses Fable model values in agent definitions and settings files, and refuses archiving a role holder.

It also contains a reader for job records of the Antigravity add-on's bridge: without that add-on it finds no records and draws nothing.

**What it changes.** Its own plugin store (Claude Code's per-plugin storage) and the state file in a project where you turned it on.

**Needs / costs.** Opus for the orchestrator. Sessions it starts cost what they use. Best with session-relay.

**Remove.** `/full-auto off` in each project, then rename or move `~/.claude/mods/full-auto`.

## fleet-win

**What it does.** A PreToolUse hook (PowerShell) on Bash, PowerShell and Monitor calls that **asks** before destructive commands: force pushes, `git reset --hard`, `git clean`, deletes and overwrites (`rm -rf`, `Remove-Item -Force`, `Set-Content`, `Out-File`), firewall, scheduled-task and registry deletes, restarts, shadow-copy deletes, and hypervisor and storage commands (Proxmox `pct`/`qm`/`vzdump`, LVM, ZFS, `mkfs`, `dd`, `wipefs`), also inside `ssh` and `powershell -c`. A delete or write whose every target is a plain path inside `%TEMP%` does not ask. Malformed input blocks the call.

**What it changes.** Nothing on disk.

**Needs / costs.** Windows PowerShell 5.1 (`powershell.exe`); each call starts one PowerShell process (15 s limit).

**Remove.** Rename or move `~/.claude/mods/fleet-win`.

## Add-on: antigravity

**What it does.** Hands self-contained work from Claude Code to Google Antigravity's `agy` agent and takes the result back under review: the ai-bridge MCP servers (`ask_antigravity`, `antigravity_job`, `antigravity_models`; optional `claude-bridge` the other way), agy-guard (a PreToolUse hook for Antigravity that runs the shell-guards rules plus its own, with a watcher), agsync (project mirrors with their history kept outside them, `status`/`diff`/`patch`/`push --reviewed`), and three skills (`antigravity-delegation`, `gemini-review`, `setup-improvement-research`).

**What it changes.** Copies to `~/.claude/addons/antigravity`, `~/.claude/agsync` and `~/.claude/skills`, and adds a marked "Delegating to Antigravity" block to CLAUDE.md. The MCP registration, Antigravity's hook file and the watcher task are yours to add (setup prints the steps; [addons/antigravity/README.md](addons/antigravity/README.md) has them in full).

**Safety defaults.** The bridge ships with no reviewed code hash and no approved models, so only `read` jobs run until you review the code and list a model. agy-guard refuses every call while its watcher is not running, and it fails closed on a bad config file.

**Needs / costs.** The Antigravity app and `agy`, Node 24+, Python 3.11+, Git, the Core shell-guards mod. Jobs use your Google plan, not Claude usage.

**Remove.** Unregister the MCP server, remove the hook entry and the watcher task, then delete the folders.

## Add-on: local-llm

**What it does.** The `local-qwen` MCP server (`qwen_summarize_file`, `qwen_extract`, `qwen_ask`, `qwen_health`) for summaries and extraction by file path on a local model, with `start-llama.ps1` (llama.cpp's `llama-server`, example profiles), `idle-stop.ps1` (stops it after 30 idle minutes) and `check-gpu.ps1`.

**What it changes.** Copies to `~/.claude/addons/local-llm` and adds a marked "Delegating to a local model" block to CLAUDE.md. You register the MCP server.

**Needs / costs.** An NVIDIA GPU with enough memory, a `llama-server` build, a GGUF model, Python with `httpx` and `mcp`. Free to run; power and GPU time are yours.

**Remove.** Unregister the MCP server and delete the folder. See [addons/local-llm/README.md](addons/local-llm/README.md).

## setup.ps1

Audit by default; installs only named components and add-ons after a backup; `-DryRun`, `-Rollback`, `-SelfTest`, `-Dest`. Never writes `settings.json` or environment variables. See [README.md](README.md).
