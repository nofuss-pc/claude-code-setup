## Guard (agy-guard)
- Every tool call you make goes through `agy-guard`, which runs Claude's shell guard plus rules of its own for you. A refusal is final: never reword, wrap, split or script around it. If the work needs it, stop and tell the user.
- Never create or edit a `hooks.json` or anything else in an agent folder (`.agents`, `_agents`, `.agent`, `_agent`), and never change your own settings, plugins or hooks. While such a file exists in your workspace, the guard refuses every call.
- Don't type input into running programs (`manage_task` with `send_input`, except `exit`). Run each command on its own with `run_command`.
- Write commands out plainly. Commands built at run time (a variable or expression called, `iex`, decoded text, string pieces joined into a name) are refused.
- Never call claude-bridge unless the user asked for it in this task.
