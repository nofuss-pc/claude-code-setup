# Security

## What the guards are

The shell-guards mod, the fleet-win plugin and the guard rules in full-auto are **tripwires, not boundaries**. They read the text of a command or tool call before it runs and refuse (or ask about) forms that are usually mistakes: printing secrets into the transcript, rewriting git history on a remote, removing a drive root or a system folder, starting a session on an unintended model. They catch an honest slip by Claude, and many indirect spellings of it. They do not stop a determined attacker, and they do not replace Claude Code's own permission system, your operating system's protections or backups.

## Known limits, by category

- **Text only.** A guard judges the command as written. A path or command built while it runs (from a variable, a script file, interpreter code that builds a name, a network download) may not be read.
- **Run by path.** A script written to disk and then run by path is judged by its path, not its contents.
- **Other shells and layers.** Some wrappers (another interpreter, a remote host, a container, a scheduled job) are read only partly or not at all.
- **Interpreter code.** Code passed to Python, Node or other interpreters is read on a best-effort basis.
- **Windows specifics.** Short (8.3) names, links and junctions, and network paths are handled for common forms only.
- **Mentions.** A command that only mentions a guarded word (a note, a search) may be refused; use the Write or Grep tool for those.
- **Time and size.** A command too long or too slow to read is refused rather than passed.

### Add-ons

- **Antigravity runs broken hooks.** If agy-guard cannot run at all (Node missing, its hook file unreadable, the process killed), Antigravity treats the call as allowed; only organization-required hooks fail closed there.
- **Saved approvals.** An "always allow" rule saved in Antigravity's own settings applies to bridge jobs too.
- **New versions.** A new Antigravity version can change how hooks, approvals or announcements work before anyone notices.
- **What the bridge sees.** The bridge judges the calls Antigravity announces; a program started without an announcement, or what a running command does after it was allowed, is checked only after the job (changed files, config hashes, the job footer).
- **`full` access** is an unrestricted shell as you.

There is deliberately no list of specific forms here.

## Reporting a problem

Please report a security issue through this repository's **private vulnerability reporting** (the "Report a vulnerability" button on the Security tab), not in a public issue. Include the component, what you ran, what you expected and what happened.
