# usage-bar

A Claude Code mod for the **Desktop app only**. One bar above the prompt box:

- three rings: **Context** (window fill), **5h** and **7d** (usage limits), each with its percent; `–` and an empty ring when there is no figure yet. Green under 70%, amber 70–89%, red 90%+.
- **Cache warm 42m / warm <1m / cold**: the prompt cache's own expiry, counted down every 30 s without a new turn.
- **Master prompt** button: rewrites the draft in the box into a stronger prompt with one Sonnet call and puts it back in the box. It never sends it.

## Where the numbers come from

Only Claude Code's own figures (`$.session.usage()` and the `session.measure` event): `context.percent`, the `five_hour` / `seven_day` rate limits (empty off a subscription or before the first reply), and `promptCache.expiresAt`. No network, no model call. The cache length is the engine's (`ttl` `5m` or `1h`).

Only a Master prompt press calls a model: `$.model.complete` with `model: "sonnet"`, effort medium, 4096 max tokens, 60 s timeout. It counts toward `/cost` and plan usage.

## Master prompt rules

- Empty draft: toast, no call.
- The draft is replaced only if it is unchanged when the answer arrives; otherwise the edit stays and a toast says the rewrite was not applied.
- On an API error, empty reply or timeout, or if the box refuses the fill, the draft is untouched and a toast says why.
- `prompt.submit` is never called. A second press while running is refused.
- The bar is hidden during a survey and on every surface other than Desktop.

## Checks

```
claude plugin validate <this folder>
claude plugin test <this folder>
```
