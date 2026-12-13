# Third-party plugins and skills

These are **not part of this repository** and are **not installed by setup.ps1**. They are listed because they work well alongside it. Each is someone else's code that runs with your permissions inside Claude Code.

**Before installing any of them, review it with your own Claude (or another AI) and read its source**: what hooks it registers, what commands it runs, what it sends over the network. A pinned ref below is the commit this setup was used with; pin to a ref you reviewed rather than following a branch.

| plugin | what it does | source | install | ref used here |
|---|---|---|---|---|
| superpowers | a library of workflow skills (planning, debugging, test-driven work) | github.com/obra/superpowers | `claude plugin marketplace add https://github.com/obra/superpowers.git` then `claude plugin install superpowers@superpowers-dev` | `44c9b2d6e889982ac18c27d05a19fefe335194e1` (6.2.0) |
| frontend-design | design guidance for web UI work | github.com/anthropics/claude-code (plugins) | `claude plugin marketplace add https://github.com/anthropics/claude-code.git` then `claude plugin install frontend-design@claude-code-plugins` | `f8c5e7a1dcb71b10cb74586224b5401f3de5db28` (1.1.1) |
| ponytail | "smallest complete change" coding style, plus review and audit skills | github.com/DietrichGebert/ponytail | `claude plugin marketplace add https://github.com/DietrichGebert/ponytail.git` then `claude plugin install ponytail@ponytail` | `16f29800fd2681bdf24f3eb4ccffe38be3baec6b` (4.8.4, pinned) |
| claude-md-management | audit and update CLAUDE.md files | github.com/anthropics/claude-plugins-official | `claude plugin marketplace add anthropics/claude-plugins-official` then `claude plugin install claude-md-management@claude-plugins-official` | `d7d32797e7e02708d0bb00ffe8b8f2397dc1aea6` (1.0.0) |
| pyright-lsp | Python type checking through the language server | github.com/anthropics/claude-plugins-official | `claude plugin install pyright-lsp@claude-plugins-official` (same marketplace) | `d7d32797e7e02708d0bb00ffe8b8f2397dc1aea6` (1.0.0) |
| rea | reverse-engineering agent tools (app analysis, debugging) | github.com/morluto/rea | `claude plugin marketplace add morluto/rea` then `claude plugin install rea@rea` | `2bb554e8b05b945b1bf6cfe7d25b9b1ca0b60e5c` (6.10.1, pinned) |

To pin a marketplace to a ref, add it with that ref (see `claude plugin marketplace add --help`) or check the marketplace's own instructions.

## Claude.ai skills and connectors

The claude.ai account brings its own skills (documents, spreadsheets, PDFs, slides and others) and connectors (mail, calendar, drive and others). They are managed in claude.ai settings, not here. Turn on only the connectors you need: each one gives Claude access to that account's data.

## A note on rea

rea drives debuggers and device tools. If you use it, keep its write locations, devices and endpoints narrow in its own configuration. The shell-guards mod in this repository does not include rea-specific rules.

## Programs the add-ons use (not included)

The add-ons call these; install them yourself from their own sites, and read their terms:

| program | used by | what for |
|---|---|---|
| Google Antigravity and its `agy` command | antigravity | the agent that does the delegated work, on your Google plan |
| llama.cpp (`llama-server`) | local-llm | runs the local model |
| LM Studio (optional) | local-llm | used instead of llama-server when it already has a model loaded |
| Python packages `httpx`, `mcp` | local-llm | the MCP server and its HTTP client |
| gitleaks (optional) | antigravity (agy-guard) | scans a mirror before an Antigravity push; pushes stay off until you set it and its hash |
