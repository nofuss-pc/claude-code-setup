---
name: setup-improvement-research
description: Run a multi-agent web research pass on how to improve the user's Claude Code setup (work quality, workflow and token usage - connectors and MCP servers, skills and mods, memory and work tracking, design tooling, local AI, Antigravity), with Claude subagents plus Antigravity duplicates, consolidated into a report. Use when the user asks to research, refresh or extend improvements to their setup, or for "research what we could add to the setup".
---

# Setup-improvement research (procedure)

Keep each run's files together in one dated folder (for example `research-<date>\`) so the next run can copy and refresh them instead of starting from scratch: the brief, `CONTEXT.md`, the topic briefs, the raw logs, the findings and the report.

Your CLAUDE.md rules still win: model choice, Antigravity delegation, artifacts.

## Steps
1. **Brief.** Copy the last brief (or write one). Ask the user the clarifying questions in ONE question dialog:
   - which areas to focus on;
   - the current local-AI state (check your own notes first, so you don't forget a finished setup);
   - cost limits;
   - report format;
   - effort level.
   Typical areas: memory and work tracking; design (web, app UI, artifacts, mods, CAD); connectors and services; skills and mods; local AI and Antigravity; workflow and tokens.
2. **Write `CONTEXT.md`.** The setup as it is and an "already use" list: plugins (`~/.claude/plugins/installed_plugins.json`), skills, mods, MCP servers, and the previous report, so this run doesn't re-propose what was already adopted or rejected.
3. **Rules before launch.** Put these in every brief:
   - web pages only, no installs or trials;
   - every item marked "page opened" or "search result only";
   - no host names, IPs, serials, emails or ids in any output;
   - for every pick: link, version and price checked, and what adopting it needs.
   If you have a second reviewer (a person, or a separate Claude session), have it read the brief, CONTEXT.md and the Antigravity briefs first and apply its changes.
4. **First pass: 3 broad background subagents** (the strongest model your plan allows, high effort):
   - (1) connectors, services and memory;
   - (2) skills and mods;
   - (3) local AI, engines and Antigravity.
   Each writes one findings file.
5. **Deep pass: focused topics** picked from the first pass. Each writes a findings file plus a dated raw source log in `raw\`.
6. **GitHub sweep.** Web-search runs reach GitHub only second-hand. Run one or two read-only subagents that search GitHub itself (`gh search repos`, `--topic`, `gh api` for releases and activity, awesome-lists) with generic queries, new items only.
7. **Antigravity duplicates.** Run the same three broad topics through agy-bridge:
   - settings: `read`, a strong Gemini model at high thinking, background, purpose `research`;
   - workdir: a NEW EMPTY folder inside `AGY_BRIDGE_ROOTS` holding only a README;
   - ask for at most 20 items with the top 10 first (long answers get cut off).
   Save each result word for word under "From Antigravity, unverified", and check every claim with a page fetch before it enters the findings. Give `feedback`.
8. **Consolidate.** One findings file grouped by area, each item tagged by its source runs, duplicates merged.
9. **Picks.** Pick the items worth adopting; a cheaper subagent verifies every pick's link, version and price; label the rest "unverified".
10. **Report.** Write the report, and if you use artifacts, publish it as a NEW private page with the version in its title and nothing loaded from other sites. Give the user the link and a short summary.

## Lessons (add new ones at the END of each run)
- Take every log time from the clock, never a guess.
- Before calling something "not set up", search your own notes and past session transcripts.
- Write scripts with the Write tool, not a shell heredoc (Git Bash mangles `\a` and `\r` in Windows paths).
