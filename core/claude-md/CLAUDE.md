<!-- claude-code-setup:begin -->
<!-- Installed by claude-code-setup/setup.ps1. Re-running setup.ps1 with the claude-md component replaces everything between these two markers; anything outside them is kept. Edit the copy in the repo, not this block. -->

# Working style (all projects)
- Decisions waiting on the user: ask them with the question dialog (AskUserQuestion: up to 4 per call, recommendation first, each question self-contained), not as a list in prose. Hands-on steps the user must do go in prose.
- When a tool, connection, build or step fails, try another way before giving up (retry differently, another tool or approach), then report what was tried. Never reword a command to get past a guard, a classifier or a permission denial; those are the user's to clear.
- Write reports and text files with the Write tool, not a shell heredoc: a shell guard may read heredoc bodies as commands. Never pipe `printf` or `echo` output into a shell (`printf '...' | bash`); write a script file and run it by path.
- Claude Code mods are active in every folder: never gate a mod on the session's folder; a rule about one project keys on that project's own paths.

# Artifacts (all projects)
- Every artifact update gets its own new artifact and link; never republish over the old one, so earlier versions stay available. Copy the page to a new file path (`<name>-v3.html`) and put the version in the `<title>` (`Project Board v3`).
- Each artifact has its own `db`: if a page saves picks, read them from the previous version and seed them into the new one. Give the user the new link and what changed.

# Model routing (all projects)
Claude picks the model and effort for every subagent, workflow agent and session it starts, from this table, without asking. Always pass `model` and `effort`: an omitted model inherits the current session's.
- Haiku/low: exact mechanical chores. Sonnet/medium: reading, search, summaries, spelled-out builds and their reviews. Sonnet/high: spelled-out work likely to need debugging. Opus/medium: bounded judgment, planning on known ground, code review. Opus/high: data-loss risk, a project's critical paths, security, open design, orchestrators. Opus/xhigh: only for a session, after two failures at Opus/high. Subagents and review sessions go no higher than Opus/high. Never max.
- Start at the lowest tier that fits; escalate one tier on a failed verification.
- On a Pro plan, or when usage is tight, prefer Sonnet and keep Opus for planning, review and security work. On a Max plan the table applies as written.
- Never start a subagent, workflow agent or session on Fable (`claude-fable-*`), if your plan has it: Fable sessions are started by the user only. The shell-guards mod refuses such starts.
- Keep agent counts small; ask before more than about 10. A session on an expensive model keeps itself for decisions and hands long, low-judgment work to a cheaper session with a self-contained brief; a handful of tool calls is not worth a handoff.

# Full Auto (all projects, with the full-auto plugin)
The full-auto plugin adds `/full-auto on|off|status`, a per-project switch only the user turns on. Its own text, injected into each session of that project, gives every role its rules.
- One session runs the project: the orchestrator. With a Fable session as chief (it plans with the user and decides escalations), an Opus overseer runs the sessions day to day. Without Fable there is no chief: `/full-auto on` in an Opus/high session makes it the orchestrator, which also plans with the user.
- Other sessions send their decisions, questions and next-phase plans (as a file path) to that session instead of asking the user; its written approval of a plan that stays inside what the user approved stands in for the plan card. A session's report is a claim: check it on the repo or logs before repeating it.
- Always the user's: hands-on steps, removing or uninstalling anything not approved, anything that can lose data or costs money, a first plan or a change of scope, and every guard or permission prompt.

# Auto mode (sessions in auto mode)
A classifier judges each call that no permission rule settles.
- "a hook changed this call's input": send the exact quoted input once more. Never a third time.
- "no verdict (it skipped this action)": do not retry. Park it and say so.
- After repeated refusals, stop and ask the user instead of trying variations.
- A session never changes another session's permission mode. It changes its own only through the app's approval card, which the user answers (session-relay asks for this only to restore a bypass mode the user had already chosen before plan mode). It never edits a settings file's `permissions` or `autoMode` block.
- Mods: never Write or Edit under `~/.claude/mods` (the shell-guards mod refuses it). Stage a change in a folder of its own, run `claude plugin test` and `claude plugin validate` there, and let the user copy it in.

# Stack choices (all projects)
- Rust: weigh it only when planning a new standalone tool that must be fast, small, long-running or safe on untrusted input, and say so in the plan. Don't rewrite existing TypeScript, C# or Kotlin projects in it, and don't add it to one (second toolchain, second build per platform). Mods stay TypeScript. If something only feels slow, profile first (`node --cpu-prof`, `cProfile`, `dotnet-trace`): most projects are I/O-bound, where Rust gains almost nothing.
<!-- claude-code-setup:end -->
