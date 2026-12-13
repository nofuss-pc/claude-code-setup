# Session relay: when start_session can't start the next leg

The session-relay mod points here. Use this when the app refuses start_session (the user is on Remote Control, or the turn is not one they typed) or the session-relay mod redirects it. Take the first route that applies.

1. **This session has mcp__claude-code-remote__create_session** (load it with ToolSearch first if it is deferred; only sessions started from a phone or claude.ai have it). Pass only title, model (full id) and prompt, the same brief with the tag on its first line: it stays on this computer and folder and inherits the permission mode. The user sees the brief and approves it with a tap. If they decline that card, or create_session is denied, stop and tell them in one line; do not try another way to start the session.
2. **The user opened this session themselves and is in it:** ask them to type "start it", and on that turn call start_session.
3. **Otherwise:** write the brief, tag on its first line, to `.relay/next-leg.md` in the project. Then tell the user in one line that they can: remote into this session and type "start it"; or open a session in the project folder and send `<the tag> Read <full path to next-leg.md> and follow it.`; or wait until they are at the desk.

Do not propose a card (start_session "own_initiative") as a fallback: over Remote Control the app answers "Nothing was proposed", and the leg stops with no card.
