# Antigravity add-on

Lets Claude Code hand self-contained work to Google Antigravity (its `agy` command-line agent) and take the result back under review, without spending Claude usage. Install only after reading this file and the code: it starts another AI agent on your machine with your account and files.

`setup.ps1 -AddOns antigravity -DryRun` shows what it would copy; without `-DryRun` it copies the folders below and adds a "Delegating to Antigravity" block to your CLAUDE.md. It registers nothing: the steps below are yours.

| part | installed to | what it is |
|---|---|---|
| ai-bridge | `~/.claude/addons/antigravity/ai-bridge` | MCP servers: `agy-bridge` (Claude → Antigravity: `ask_antigravity`, `antigravity_job`, `antigravity_models`) and `claude-bridge` (Antigravity → Claude, optional) |
| agy-guard | `~/.claude/addons/antigravity/agy-guard` | a PreToolUse hook for Antigravity: Claude's shell-guards rules plus rules of its own, and a watcher that keeps it honest |
| agsync | `~/.claude/agsync` | mirrors your project folders into a separate root for Antigravity, keeps their history outside the mirrors, shows what Antigravity changed, and syncs back only after review |
| skills | `~/.claude/skills/...` | `antigravity-delegation` (procedures), `gemini-review` (a second-opinion review), `setup-improvement-research` (a research procedure) |

Needs: Windows, Node 24 or later (agy-guard loads the shell-guards TypeScript directly), Python 3.11 or later, Git, the Antigravity app and its `agy` command, and the Core `shell-guards` mod (agy-guard runs it).

## 1. ai-bridge
1. Read the code (`agy-bridge/server.mjs`, `lib/`). `config/reviewed-code.json` ships empty: until you record a hash, the bridge runs `read` jobs only. After your review: `node tools/code-hash.mjs` in the ai-bridge folder, and put the printed hash in `config/reviewed-code.json`.
2. `config/agy-gated-versions.json` ships with no models: `edit` and `full` stay refused until you list a model family you have tried at `read` (the file's note says how).
3. Register `agy-bridge` as an MCP server. `config/claude-desktop.agy-bridge.json` shows the entry: `node`, the path to `agy-bridge/server.mjs`, and environment values:
   - `AGY_PATH`: the `agy` command;
   - `AGY_BRIDGE_ROOTS`: the folders Antigravity may work in, separated by `;` (keep it narrow). Unset or empty, every job is refused;
   - `AGY_BRIDGE_RESULTS_DIR`: a folder for its reports;
   - optional: `AGY_BRIDGE_EDIT_ROOTS` (the mirrors where `edit` may run), `AGY_BRIDGE_MAX_CONCURRENT`, `AGY_BRIDGE_TIMEOUT_MINUTES`.
4. Access levels: `read` (no writes; every command and MCP call is held for your decision at `edit`), `edit` (writes inside the workdir, only in a mirror under `AGY_BRIDGE_EDIT_ROOTS`), `full` (an unrestricted shell as you: only in a throwaway repo). Use `edit` and `full` only with a reviewed hash recorded.
5. Optional `claude-bridge`: `config/antigravity.claude-bridge.json` and `config/antigravity.permissions.json` show the Antigravity side. Leave it out unless you need Antigravity to call Claude.

## 2. agsync
1. Copy `agsync.config.example.json` to `agsync.config.json` beside `agsync.py` and list your projects (`projects`: name → folder) and the mirror root (`mirrorRoot`, a folder of its own, for example `D:\antigravity-work`). Without both, every command but `selftest` refuses.
2. `python ~/.claude/agsync/agsync.py push <name>` makes or refreshes a mirror; `status`, `diff <name>`, `patch <name> <file>` show Antigravity's changes; `push --reviewed <name>` syncs back after your review. `python agsync.py selftest` checks it.

## 3. agy-guard (Antigravity's hook)
1. Copy `agy-guard.config.example.json` to `agy-guard.config.json` beside it. `work` must match agsync's mirror root; `bridgeRoots` the bridge's `AGY_BRIDGE_ROOTS`. Until the file exists with a `work` folder (not a drive root or your home folder), every call is refused; so is a file that is not valid JSON or names a guard module that is missing.
2. In the Antigravity plugin folder `~/.gemini/config/plugins/claude-carryover` (create it; agsync and agy-guard look for this exact name, and `agsync.py skills` writes your Claude skills into a second plugin, `claude-skills`), add a `hooks.json` built from `install/hooks.json`: replace the key with `agy-` plus 32 random hex characters (never written where Antigravity can read it), and keep the `node .../hook.mjs` line setup filled in. Add `install/AGENTS-guard-section.md` to that plugin's rules.
3. Start the watcher at every logon (Task Scheduler, run as you): `powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File <agy-guard>\watcher.ps1 -Root <your mirror root>`. While its heartbeat is stale the guard refuses every call, on purpose. `watcher.ps1 -SelfTest` checks it.
4. After any change to shell-guards, run `node canary.mjs` in the agy-guard folder: it must print `agy-guard canary OK`. To change a guard file, use `node stage.mjs copy <file>` / `swap <file>` (it runs the checks before the swap).
5. Rollback: remove the hook entry from the plugin's `hooks.json` and restart Antigravity.

## Missing settings refuse
Each part refuses, and says why, when a setting it needs is missing or empty: it never falls back to "allow" or to a wider folder. Three tests show it, each on a temp copy:
- `node --test failclosed.test.mjs` in agy-guard;
- `node --test test/failclosed.test.mjs` in ai-bridge;
- `python test_failclosed.py` in agsync.

The agy-guard watcher calls agsync for its checks, so it needs agsync's settings filled in too (`agsync.config.json`, from the example): without them every watcher check is refused.

## Limits (by category)
- Antigravity runs a broken hook as if it had passed (a missing Node, an unreadable hooks.json, a killed hook); only an organization-required hook fails closed.
- A rule saved as "always allow" in Antigravity's own settings applies to bridge jobs too.
- A new Antigravity version can change how hooks or approvals work before you notice.
- The guard and the bridge read command text and announced calls; they are tripwires, not a sandbox. See SECURITY.md.
- Data: what a job reads may be used under your Google plan's terms. Keep private data and security-sensitive diffs out of briefs.

## Remove
Unregister the MCP server, remove the hook entry and the watcher task, then delete the folders above (or `setup.ps1 -Rollback <backup>` for the files setup copied).
