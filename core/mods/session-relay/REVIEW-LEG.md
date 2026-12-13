# Session relay: REVIEW leg format and close steps

The mod's always-loaded text points here. A REVIEW leg reads this before writing its verdict file.

## Verdict line
First line of the review file, one line, exactly these keys:

`Verdict: PASS | blocking=0 | class=infra | round=1 | builder=sonnet/high | reviewer=opus/medium | escapes=0 | claim-mismatches=0`

- Verdict: `PASS`, `PASS-WITH-FIXES` (no blocking finding, fixes still wanted) or `FAIL`.
- `class`: `guard`, `gate`, `app`, `infra` or `docs`.
- `round`: 1 for the first review of this work, +1 for each recheck.
- `builder`, `reviewer`: model/effort.
- `blocking`: blocking findings.
- `escapes`: findings that fix something which already had a PASS; name that PASS in the finding.
- `claim-mismatches`: build claims you found contradicted.

## Build claims
Take the build report's claim table (if it has none, list the claims yourself) and mark each `verified`, `contradicted` or `unchecked`:

| claim | how checked | result |
|---|---|---|

## Dual reviews
When two reviewers each wrote their findings before seeing the other's, add one line counting confirmed findings:

`Dual: n1=<first> n2=<second> both=<m> missed=<x>`

`missed` = (n1+1)(n2+1)/(m+1) - 1 - (n1+n2-m), rounded: the estimate of findings neither made (a floor). 2 or more: another independent reviewer or a probe round. 0: ship. With `both` at 2 or less, read it as rough.

## Close
If the work taught something the project's CLAUDE.md should say, end the review file with the proposed diff, or `CLAUDE.md: no change`. Change no CLAUDE.md without the user's yes.
