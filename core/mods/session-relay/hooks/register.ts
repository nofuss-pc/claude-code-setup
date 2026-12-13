import type { Register } from 'claude-code'
import type { SessionRelayEffort, SessionRelayLeg } from '../types'

const MODELS: Record<string, string> = {
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5',
}
const EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']

const LEG = { plugin: 'session-relay', key: 'leg' } as const
const MODE = { plugin: 'session-relay', key: 'mode' } as const

const BYPASS_NOTE =
  `This session was in bypass permissions before plan mode, and the plan card's mode choice may have changed that. Check with get_session "self". If it is no longer bypass, call mcp__ccd_session_mgmt__set_session_permission_mode ("self", "bypassPermissions") before the handoff (the user gets one approval card). If that is declined or start_session is refused, read the Session relay fallback file and follow it.`

const parseTag = (text: string): SessionRelayLeg | undefined => {
  const tag = /^\s*\[relay:(?:build|review)((?:\s+\w+=[\w.-]+)*)\s*\]/.exec(text)
  if (!tag) return undefined
  const leg: SessionRelayLeg = {}
  for (const [, k, v = ''] of (tag[1] ?? '').matchAll(/(\w+)=([\w.-]+)/g)) {
    if (k === 'model') {
      const model = MODELS[v.toLowerCase()] ?? (v.startsWith('claude-') ? v : undefined)
      if (model && !/fable/i.test(model)) leg.model = model
    }
    if (k === 'effort' && EFFORTS.includes(v)) leg.effort = v as SessionRelayEffort
  }
  return leg
}

const REVIEW_TAG = '[relay:review model=<sonnet|opus> effort=<low|medium|high>]'
const PEER_HEADER = /^Another Claude session sent a message:\s*/
const rules = (root: string) => {
  const dir = root.replace(/[\\/]+$/, '')
  const FALLBACK = `${dir}\\REMOTE-FALLBACK.md`
  const REVIEW_STEPS = `${dir}\\REVIEW-LEG.md`
  return `## Session relay (the user's standing instruction, set by the session-relay mod)

The user runs their work, in every folder, as a relay of fresh sessions: PLAN -> BUILD -> REVIEW. Each handoff below is their request to start that session now (initiation "user_asked"); it replaces parallel session cards. One approved plan goes to one BUILD leg. Exception: if they say to build (or stay) here, do that and hand nothing off.

Your leg, from your opening prompt:
- \`[relay:build ...]\`: BUILD. Build the plan the brief points to, nothing beyond it, until every step is done and verified or the rest is blocked on the user, and its \`Done when:\` holds (never while a run or subagent is still going). Then follow the project's end-of-session rules (its CLAUDE.md: progress log, commit, push), record a build report (done, unfinished, blocked, deviations, verification, and a table of its checkable claims) where the project keeps handoffs (else \`.relay/<YYYY-MM-DD>-<slug>.md\`), and start the REVIEW leg with \`${REVIEW_TAG}\`.
- \`[relay:review ...]\`: REVIEW. Check the build report against the plan and the repo (git log, tests). Report only correctness and safety findings against the plan's \`Done when:\`, no style; mark each blocking or not; a PASS needs no blocking finding and every merge condition the plan names. For committed work run \`/code-review high <base>...<branch>\` (never ultra). Read ${REVIEW_STEPS} for the verdict line, claim check and close steps. List what's unfinished, then plan the next phase as a PLAN leg does; when they approve it, start the next BUILD leg. If they say the work is done, the relay stops.
- \`[pool]\`: wait. The overseer's message sets your leg by the \`[relay:...]\` tag on its first line, as an opening prompt would. Never PLAN on its own.
- Anything else: PLAN. Investigate and plan with them without editing project files (in auto mode, run any checks the plan needs). When the plan is ready, call EnterPlanMode (ToolSearch if deferred), write it, and call ExitPlanMode for their approval card; on approval start the BUILD leg, don't build here. The session continues in the mode they pick on the card.

Messages to the overseer or another session: one final report, plus one per real blocker; no progress pings; never answer an ack except a hand-off ack. Neither limit covers an escalation or a report a condition asks for.
Every plan ends with one line naming the BUILD leg's model and effort: \`Build session: <model>, <effort> - <one-line reason>\`. Choose them from the "Model routing" rules in the user's CLAUDE.md, by risk and kind of work; they don't approve them separately. The REVIEW leg runs at the BUILD leg's tier when the next phase is already in an approved plan or roadmap or the review only closes the work; when it must design the next phase, Opus/medium at least. At most Opus/high; Opus/high when the build touched critical or security paths.
Starting a leg: mcp__ccd_session__start_session (ToolSearch if deferred) with initiation "user_asked", context "fresh", use_worktree true for a code-writing BUILD leg in a git repo allowing it, else false, no permission_mode, the leg's model (full id) and effort, a title like "<phase> - build", and a self-contained brief starting with the tag: \`[relay:build model=<opus|sonnet|haiku> effort=<low|medium|high|xhigh>]\` or \`${REVIEW_TAG}\`. A build brief names the plan file, copies its steps and ends with a checkable \`Done when:\` line; a review brief names the plan, the build report and where things stand. Then end your turn with its link; do no more work here. If start_session is refused (Remote Control) or redirected, read ${FALLBACK} and follow it.

If a "Full Auto" section says the mode is on here, its plan-approval rule replaces the approval card for the plans it names; the rest stands.`
}

const HANDOFF_ARGS = new Set(['tool', 'tool_use_id', 'agentId', 'requestMeta', 'title', 'model', 'prompt'])

export const register: Register = on => {
  on('prompt.context', async ($, e, next) => {
    const ctx = await next(e)
    return { ...ctx, blocks: [...ctx.blocks, { name: 'sessionRelay', text: rules($.plugin.root) }] }
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'mcp__ccd_session__start_session' }, async ($, e, next) =>
    (await $.state.get(LEG)).value?.viaHandoff
      ? { deny: 'session-relay: this leg was opened by a create_session handoff, so start_session cannot start the next one. This is routing, not a refusal: call mcp__claude-code-remote__create_session now, as the "Session relay" instructions say.' }
      : next(e),
  ).catch(($, e, next) => (next.called ? next(e) : { deny: 'session-relay: its start_session check failed, so nothing was started.' }))

  on('tool.call', { tool: 'mcp__claude-code-remote__create_session' }, ($, e, next) => {
    const args = e as Record<string, unknown>
    const extra = Object.keys(args).filter(k => !HANDOFF_ARGS.has(k) && args[k] !== undefined)
    if (extra.length) return { deny: `session-relay: create_session may not set ${extra.join(', ')}.` }
    if (e.agentId) return { deny: 'session-relay: a subagent may not start a session.' }
    if (typeof args.prompt !== 'string' || !parseTag(args.prompt))
      return { deny: 'session-relay: create_session is only for relay handoffs, with the tag on the first line.' }
    return next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'session-relay: its create_session guard failed.' }))

  on('tool.call', { tool: 'ExitPlanMode' }, async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId || ran.deny !== undefined || ran.isError) return ran
    const saved = (ran.result as { filePath?: string }).filePath
    const file = saved ? ` (saved at ${saved})` : ''
    const bypass = (await $.state.get(MODE)).value === 'bypassPermissions'
    return {
      ...ran,
      context: [
        ...(ran.context ?? []),
        `Session relay: the plan${file} is approved. Hand it to a BUILD leg now, as the "Session relay" instructions say: start_session with the model and effort the plan's "Build session:" line names, and a brief whose first line is [relay:build model=... effort=...]. Do not start building in this session.`,
        ...(bypass ? [BYPASS_NOTE] : []),
      ],
    }
  }).catch(($, e, next) => next(e))

  on('classic.UserPromptSubmit', async ($, e, next) => {
    if (e.permission_mode && e.permission_mode !== 'plan') await $.state.set(MODE, e.permission_mode)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('prompt.submit', async ($, e, next) => {

    const peer = e.origin.kind === 'peer'
    const leg = (e.isMeta && !peer) || e.command ? undefined : parseTag(peer ? e.text.replace(PEER_HEADER, '') : e.text)
    if (leg && !(await $.state.get(LEG)).value) await $.state.set(LEG, peer ? { ...leg, viaHandoff: true } : leg)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)
    const leg = (await $.state.get(LEG)).value
    if (!leg) return yield* next(e)
    const base = leg.base ?? { model: e.model, effort: e.effort }
    if (!leg.base) await $.state.set(LEG, { ...leg, base })

    if (base.model !== e.model || base.effort !== e.effort) return yield* next(e)
    return yield* next({ ...e, model: leg.model ?? e.model, effort: leg.effort ?? e.effort })
  }).catch(async function* ($, e, next) {
    return yield* next(e)
  })
}
