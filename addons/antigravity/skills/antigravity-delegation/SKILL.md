---
name: antigravity-delegation
description: Step-by-step procedures for Google Antigravity - reviewing a project's mirror with agsync (status, diff, patch, push --reviewed) and handing work to Antigravity through agy-bridge (ask_antigravity, antigravity_job, access levels, held requests, model picks). Use when the session-start agsync status shows pending changes in your project's mirror, before any agsync push, and before calling ask_antigravity or antigravity_job.
---

# Antigravity delegation

The hard rules (never / always / do not delegate) stay in your CLAUDE.md ("Delegating to Antigravity") and win over anything here. This skill holds the procedures.

## Mirrors
Antigravity works in copies of your projects under the mirror root set in `~/.claude/agsync/agsync.config.json` (`mirrorRoot`; the list of projects is `projects` in the same file). agsync keeps each mirror's history in its own git folder outside the mirror (`~/.agsync/gitdirs`; a mirror's own `.git`, if any, is Antigravity's), and `python ~/.claude/agsync/agsync.py diff <name>` shows exactly what Antigravity changed since the last sync. Ask Antigravity to leave its reasons in `AG-NOTES.md` at the mirror root.

### Reviewing pending changes (session start)
1. If you run `python ~/.claude/agsync/agsync.py status` at session start (a SessionStart hook or by hand), it lists pending changes.
2. If the mirror of the project you're working in has any, review them before other work:
   - read `AG-NOTES.md` and `python ~/.claude/agsync/agsync.py diff <name>`;
   - keep what fits the current work: copy files, or `python ~/.claude/agsync/agsync.py patch <name> <scratch>\p.patch`, read it, then `git apply --binary p.patch` in Claude's folder;
   - drop the rest.
3. Never build, test, install or start a session in a mirror: review is read, copy, test in Claude's own folder.
4. Ask the user when a change is a judgment call (feature direction, conflicts with your own recent work, anything deleted).
5. Mention pending changes in other mirrors in one line; don't review them unasked.

### Syncing back
After review, and again when you finish a session that changed a mirrored project: `python ~/.claude/agsync/agsync.py push --reviewed <name>`. It commits Antigravity's state into agsync's history (nothing is lost) and then copies Claude's folder over the mirror. Plain `push` refuses a mirror with unreviewed changes.

## Delegating through agy-bridge
agy-bridge hands a task to Google Antigravity (Gemini or other models on your Google plan, so no Claude usage). Tools, job controls, `conversation_id` and the model rules: the ai-bridge README. If you registered both, use the `agy-bridge-code` tools for writes and keep `agy-bridge` read-only.

### When
A self-contained, checkable chunk that touches no files you are editing goes out with `background: true`, a `purpose` and an explicit `model`, and you collect it with `antigravity_job`: web research, bulk reading, media (PDF, audio, video), a second opinion (`/gemini-review`), a self-contained change with a test in a git repo (`edit`).

Choosing: a local model (Local-LLM add-on) for small by-path summaries and extraction; Antigravity for parallel, checkable chunks; a Claude subagent when the work needs this conversation or Claude's own tools. `antigravity_models` lists the models; names change.

### Brief and collect
- A brief has four parts: objective; output format (answer first, then evidence, then "not checked"); sources and tools (name every file path); boundaries.
- Ask for the lowest thinking level that meets the bar. A reply of "INCOMPLETE: <why>" is not a clean result; also compare the footer's tool count with the files you named.
- Spot-check 2-3 claims of a summary with grep.
- Research is search-snippet grade: discovery only, one URL per claim; Claude opens anything that enters a decision.
- Data use: check your Google plan's terms for what may be used from briefs, diffs and files a job reads. Keep private data and security-sensitive diffs out.

### Steps for a `read` job
1. Write a self-contained brief with paths and no private data (its web search goes to Google).
2. `ask_antigravity` with access `read`, `background: true`, a `purpose`, an explicit `model`, and a workdir inside a folder listed in `AGY_BRIDGE_ROOTS`.
3. Keep working; collect with `antigravity_job`. Spot-check its claims and give `feedback` (`used`, `partly`, `unused`).

### Steps for an `edit` job (mirrors only)
1. Pick a mirror listed in `AGY_BRIDGE_EDIT_ROOTS`.
2. Run `python ~/.claude/agsync/agsync.py status <name>`; it must show the mirror clean.
3. Check that the model family you pick is listed in the bridge's `config/agy-gated-versions.json` (only families you tried at read first belong there).
4. Start the job with the write-capable tools, access `edit`, workdir in that mirror. Tell Antigravity in the brief not to call MCP tools.
5. Read each held request before you allow it. Approve only what you would run yourself; deny every git command and anything your CLAUDE.md deny list names.
6. When it ends, read every footer line and WARNING.
7. Bring the result back only through `agsync diff`/`patch`, review it, apply it in Claude's folder, test there, then `push --reviewed <name>`. No second edit job in that mirror between its `agsync patch` and its `push --reviewed`.

### On refusal or failure
Do the work yourself or with a subagent; never retry around a refusal.

### Edit jobs need a fresh session
An MCP server is loaded once, when a session starts, so a session started before you updated the bridge still runs the old copy: its job footer says the running code is not the reviewed version, read jobs run, `edit` and `full` are refused. Start edit jobs from a session started after the update, and record the new code hash in `config/reviewed-code.json` only after you have read the change.
