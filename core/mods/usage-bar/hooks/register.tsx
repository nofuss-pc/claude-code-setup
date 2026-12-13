import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

import type { UsageSnap } from '../types'

const MODEL = 'sonnet'

const RULES =
  'You rewrite a draft prompt that a user is about to send to Claude Code, a coding agent working in their project. ' +
  'Return only the rewritten prompt: no preface, no quotes, no code fence. ' +
  "Keep the user's intent, facts, names, paths, numbers and constraints exactly; never invent requirements, files or facts. " +
  'Make it stronger and more ambitious: state the goal and why it matters, what done looks like (a checkable finish line), ' +
  'the scope and what to leave alone, how to verify the result (tests, checks), edge cases worth handling, ' +
  'and ask for the complete solution rather than a minimal one where the draft allows. ' +
  "Write in the user's voice, first person, plain direct sentences, as short as the content allows. " +
  'If the draft is not a request (a greeting, a one-word reply), return it unchanged.'

const snap = atom({ plugin: 'usage-bar', key: 'snap' } as const, { cacheWarm: false } as UsageSnap)
const busy = atom({ plugin: 'usage-bar', key: 'busy' } as const, false)

const RADIUS = 10
const CIRC = 2 * Math.PI * RADIUS

export type Level = 'none' | 'success' | 'warning' | 'error'

const clamp = (pct: number) => Math.min(100, Math.max(0, pct))
const has = (pct?: number): pct is number => typeof pct === 'number' && Number.isFinite(pct)

export const arc = (pct?: number) => (has(pct) ? Math.round((clamp(pct) / 100) * CIRC * 100) / 100 : 0)

export const level = (pct?: number): Level => (!has(pct) ? 'none' : pct >= 90 ? 'error' : pct >= 70 ? 'warning' : 'success')

export const cacheLabel = (cache: { isWarm: boolean; expiresAt?: number } | undefined, now: number) => {
  if (!cache?.isWarm || cache.expiresAt === undefined) return 'cold'
  const left = cache.expiresAt - now
  if (left <= 0) return 'cold'
  return left < 60_000 ? 'warm <1m' : `warm ${Math.ceil(left / 60_000)}m`
}

export const limits = (rateLimits: readonly SessionRateLimit[]) => ({
  fiveHour: rateLimits.find(r => r.kind === 'five_hour')?.percentUsed,
  sevenDay: rateLimits.find(r => r.kind === 'seven_day')?.percentUsed,
})

type Reading = {
  context: { percent?: number }
  rateLimits: readonly SessionRateLimit[]
  promptCache?: { isWarm: boolean; expiresAt?: number }
}

const toSnap = (u: Reading, at: number): UsageSnap => ({
  ctx: u.context.percent,
  ...limits(u.rateLimits),
  cacheExpiresAt: u.promptCache?.expiresAt,
  cacheWarm: u.promptCache?.isWarm ?? false,
  at,
})

const COLORS: Record<Level, string> = { none: '#888888', success: '#3fb950', warning: '#d29922', error: '#f85149' }

export const ringSvg = (pct?: number) => {
  const length = arc(pct)
  const fill =
    length > 0
      ? `<circle cx="12" cy="12" r="${RADIUS}" fill="none" stroke="${COLORS[level(pct)]}" stroke-width="3" stroke-linecap="round" stroke-dasharray="${length} ${CIRC.toFixed(2)}" transform="rotate(-90 12 12)"/>`
      : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24"><circle cx="12" cy="12" r="${RADIUS}" fill="none" stroke="#888888" stroke-opacity="0.35" stroke-width="3"/>${fill}</svg>`
}

const figure = (pct?: number) => (has(pct) ? `${Math.round(clamp(pct))}%` : '–')

export const master = async ($: EngineInterface) => {
  if (await read($, busy)) return void $.ui.toast('Master prompt is already running')
  const { text: draft } = await $.prompt.read()
  if (!draft.trim()) return void $.ui.toast('Type a draft first')

  await update($, busy, () => true)
  $.ui.status('Master prompt: rewriting…')
  try {
    const r = await $.model.complete({ model: MODEL, effort: 'medium', maxTokens: 4096, timeoutMs: 60_000, system: RULES, prompt: draft })
    if (!r.isAnswered) return void $.ui.toast(`Master prompt failed: ${r.reason}`)
    const rewrite = r.text.trim()
    if (!rewrite) return void $.ui.toast('Master prompt failed: empty-reply')
    if ((await $.prompt.read()).text !== draft) return void $.ui.toast('Draft changed while rewriting; rewrite not applied')
    const f = await $.prompt.fill({ text: rewrite, mode: 'replace' })
    if (!f.isFilled) $.ui.toast(`Couldn't put the rewrite in the box (${f.refusal ?? 'refused'})`)
  } catch (err) {
    $.ui.toast(`Master prompt failed: ${err instanceof Error ? err.message : 'refused'}`)
  } finally {
    await update($, busy, () => false)
    $.ui.status(undefined)
  }
}

const refresh = async ($: EngineInterface) => {
  const [u, now] = [await $.session.usage(), await $.clock.now()]
  await update($, snap, () => toSnap(u, now))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)

    $.clock.every(30_000, () => void refresh($).catch(() => undefined))
    return started
  })

  on('session.measure', async ($, e, next) => {
    const now = await $.clock.now()
    await update($, snap, () => toSnap(e, now)).catch(() => undefined)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.surface !== 'desktop' || e.props.hasSurvey) return next(e)

    const s = await read($, snap)
    const isBusy = await read($, busy)
    const now = await $.clock.now()
    const { Box, Text, Button, Svg } = $.ui.resolve(e)

    const ring = (key: string, label: string, pct?: number) => (
      <Box key={key} alignItems="center" gap={1}>
        <Svg source={ringSvg(pct)} alt={`${label} ${figure(pct)}`} width={22} height={22} />
        <Text color={level(pct) === 'none' ? undefined : level(pct)}>
          {label} {figure(pct)}
        </Text>
      </Box>
    )

    return (
      <Box alignItems="center" gap={3}>
        {ring('ctx', 'Context', s.ctx)}
        {ring('5h', '5h', s.fiveHour)}
        {ring('7d', '7d', s.sevenDay)}
        <Text dimColor>Cache {cacheLabel({ isWarm: s.cacheWarm, expiresAt: s.cacheExpiresAt }, now)}</Text>
        <Button key="master" variant="primary" label={isBusy ? 'Mastering…' : 'Master prompt'} onPress={() => master($)} />
      </Box>
    )
  })
}
