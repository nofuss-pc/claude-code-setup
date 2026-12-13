import type { On } from 'claude-code'
import { expect, mock, test, type Engine } from 'claude-code/testing'

import { arc, cacheLabel, level, limits } from '../hooks/register'

const NOW = Date.parse('2026-12-06T12:00:00Z')
const MIN = 60_000

const BAND = {
  plugin: 'usage-bar',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

type World = {
  draft?: string
  answer?: unknown
  gate?: Promise<void>
  editDuring?: string
  usage?: object
  fill?: { isFilled: boolean; refusal?: 'no_composer' | 'dialog' | 'unanswered' }
}

const world = (on: On, w: World = {}) => {
  let draft = w.draft ?? 'fix the login bug'
  const out = { completes: [] as any[], fills: [] as any[], submits: 0, toasts: [] as string[], statuses: [] as (string | undefined)[] }
  on('prompt.read', () => ({ value: { text: draft, cursor: draft.length } }))
  on('prompt.fill', (_, e) => {
    out.fills.push(e)
    return w.fill ?? { isFilled: true }
  })
  on('prompt.submit', (_, e) => {
    out.submits += 1
    return { ...e } as never
  })
  on('model.complete', async (_, e) => {
    out.completes.push(e)
    await w.gate
    if (w.editDuring !== undefined) draft = w.editDuring
    return { value: (w.answer ?? { isAnswered: true, text: '  Fix the login bug and prove it with tests.  ', usage: {} }) as never }
  })
  on('ui.toast', (_, e) => (out.toasts.push(e.text), { value: undefined }))
  on('ui.status', (_, e) => (out.statuses.push(e.text), { value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('session.usage', () => ({ value: (w.usage ?? USAGE()) as never }))
  return out
}

const USAGE = (over: object = {}) => ({
  startedAt: NOW - 5 * MIN,
  context: { tokens: 84_000, window: 200_000, percent: 42 },
  rateLimits: [
    { kind: 'five_hour', percentUsed: 71.5 },
    { kind: 'seven_day', percentUsed: 12 },
    { kind: 'spend_limit', percentUsed: 99 },
  ],
  promptCache: { isWarm: true, expiresAt: NOW + 42 * MIN + 1000, ttl: '1h' as const },
  ...over,
})

const start = ($: Engine) => $.session.start({ cwd: 'C:/work', surface: 'desktop', isInteractive: true })
const measure = ($: Engine, u: ReturnType<typeof USAGE>) => $.session.measure({ ...u, changed: ['context'] } as never)
const mountBand = ($: Engine, surface: 'desktop' | 'terminal' | 'vscode' | 'mobile', props: object = {}) =>
  $.ui.mount({ ...BAND, props: { ...BAND.props, ...props }, surface } as never) as Promise<any>

test('arc and level: boundaries', () => {
  const C = 2 * Math.PI * 10
  expect(arc(undefined)).toBe(0)
  expect(arc(0)).toBe(0)
  expect(arc(100)).toBe(Math.round(C * 100) / 100)
  expect(arc(120)).toBe(arc(100))
  expect(arc(-5)).toBe(0)
  expect(arc(50)).toBe(Math.round((C / 2) * 100) / 100)

  expect(level(undefined)).toBe('none')
  expect(level(0)).toBe('success')
  expect(level(1)).toBe('success')
  expect(level(69)).toBe('success')
  expect(level(70)).toBe('warning')
  expect(level(89)).toBe('warning')
  expect(level(90)).toBe('error')
  expect(level(100)).toBe('error')
  expect(level(120)).toBe('error')
})

test('cacheLabel: absent, cold, minutes, under a minute, expired', () => {
  expect(cacheLabel(undefined, NOW)).toBe('cold')
  expect(cacheLabel({ isWarm: false, expiresAt: NOW + 10 * MIN }, NOW)).toBe('cold')
  expect(cacheLabel({ isWarm: true }, NOW)).toBe('cold')
  expect(cacheLabel({ isWarm: true, expiresAt: NOW + 42 * MIN + 1000 }, NOW)).toBe('warm 43m')
  expect(cacheLabel({ isWarm: true, expiresAt: NOW + 5 * MIN }, NOW)).toBe('warm 5m')
  expect(cacheLabel({ isWarm: true, expiresAt: NOW + 30_000 }, NOW)).toBe('warm <1m')
  expect(cacheLabel({ isWarm: true, expiresAt: NOW - 1 }, NOW)).toBe('cold')
  expect(cacheLabel({ isWarm: true, expiresAt: NOW }, NOW)).toBe('cold')
})

test('limits: picks five_hour and seven_day, ignores spend_limit', () => {
  expect(limits(USAGE().rateLimits)).toEqual({ fiveHour: 71.5, sevenDay: 12 })
  expect(limits([{ kind: 'spend_limit', percentUsed: 5 }])).toEqual({ fiveHour: undefined, sevenDay: undefined })
  expect(limits([])).toEqual({ fiveHour: undefined, sevenDay: undefined })
})

test('band on desktop: three rings, figures, cache, Master prompt button', async ($, on) => {
  mock.clock(on, { now: NOW })
  world(on)
  await start($)
  await measure($, USAGE())

  const ui = await mountBand($, 'desktop')
  expect(await ui.findAll({ type: 'Svg' })).toHaveLength(3)
  expect((await ui.find({ type: 'Text', text: /Context/ }))?.text).toBe('Context 42%')
  expect((await ui.find({ type: 'Text', text: /5h/ }))?.text).toBe('5h 72%')
  expect((await ui.find({ type: 'Text', text: /7d/ }))?.text).toBe('7d 12%')
  expect((await ui.find({ type: 'Text', text: /Cache/ }))?.text).toBe('Cache warm 43m')
  expect((await ui.find({ key: 'master' }))?.type).toBe('Button')
  await ui.unmount()
})

test('band before the first response: no figures, cold', async ($, on) => {
  mock.clock(on, { now: NOW })
  world(on)
  await start($)

  const ui = await mountBand($, 'desktop')
  expect((await ui.find({ type: 'Text', text: /Context/ }))?.text).toBe('Context –')
  expect((await ui.find({ type: 'Text', text: /5h/ }))?.text).toBe('5h –')
  expect((await ui.find({ type: 'Text', text: /Cache/ }))?.text).toBe('Cache cold')
  await ui.unmount()
})

test('band draws nothing during a survey, or off desktop', async ($, on) => {
  mock.clock(on, { now: NOW })
  world(on)
  await start($)
  await measure($, USAGE())

  const survey = await mountBand($, 'desktop', { hasSurvey: true })
  expect(await survey.find({ key: 'master' })).toBeUndefined()
  expect(await survey.find({ type: 'Svg' })).toBeUndefined()
  await survey.unmount()

  for (const surface of ['terminal', 'vscode', 'mobile'] as const) {
    const ui = await mountBand($, surface)
    expect(await ui.find({ key: 'master' })).toBeUndefined()
    expect(await ui.find({ type: 'Svg' })).toBeUndefined()
    await ui.unmount()
  }
})

test('the 30 s tick counts the cache down without a new turn', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  world(on, { usage: USAGE({ promptCache: { isWarm: true, expiresAt: NOW + 3 * MIN, ttl: '5m' } }) })
  await start($)
  const ui = await mountBand($, 'desktop')
  await clock.advance(2 * MIN)
  expect((await ui.find({ type: 'Text', text: /Cache/ }))?.text).toBe('Cache warm 1m')
  await ui.unmount()
})

test('Master prompt: success replaces the draft, never submits, sends Sonnet with a 60 s timeout', async ($, on) => {
  mock.clock(on, { now: NOW })
  const w = world(on)
  await start($)
  const ui = await mountBand($, 'desktop')
  await ui.press({ key: 'master' })

  expect(w.fills).toHaveLength(1)
  expect(w.fills[0]).toMatchObject({ text: 'Fix the login bug and prove it with tests.', mode: 'replace' })
  expect(w.submits).toBe(0)
  expect(w.completes).toHaveLength(1)
  expect(w.completes[0]).toMatchObject({ model: 'sonnet', timeoutMs: 60_000, prompt: 'fix the login bug' })
  expect(JSON.stringify(w.completes[0])).not.toContain('claude-fable')
  expect(w.statuses.at(-1)).toBeUndefined()
  expect((await ui.find({ key: 'master' }))?.text).toBe('Master prompt')
  await ui.unmount()
})

test('Master prompt: an empty draft makes no model call', async ($, on) => {
  mock.clock(on, { now: NOW })
  const w = world(on, { draft: '   \n' })
  await start($)
  const ui = await mountBand($, 'desktop')
  await ui.press({ key: 'master' })

  expect(w.completes).toHaveLength(0)
  expect(w.fills).toHaveLength(0)
  expect(w.toasts).toEqual(['Type a draft first'])
  await ui.unmount()
})

for (const reason of ['api-error', 'aborted'] as const) {
  test(`Master prompt: ${reason} leaves the draft alone and toasts`, async ($, on) => {
    mock.clock(on, { now: NOW })
    const w = world(on, { answer: { isAnswered: false, reason, usage: {} } })
    await start($)
    const ui = await mountBand($, 'desktop')
    await ui.press({ key: 'master' })

    expect(w.fills).toHaveLength(0)
    expect(w.toasts).toEqual([`Master prompt failed: ${reason}`])
    await ui.unmount()
  })
}

test('Master prompt: a draft edited during the call is not overwritten', async ($, on) => {
  mock.clock(on, { now: NOW })
  const w = world(on, { editDuring: 'fix the login bug, and the logout bug' })
  await start($)
  const ui = await mountBand($, 'desktop')
  await ui.press({ key: 'master' })

  expect(w.fills).toHaveLength(0)
  expect(w.toasts).toEqual(['Draft changed while rewriting; rewrite not applied'])
  await ui.unmount()
})

test('Master prompt: a refused fill toasts, draft untouched', async ($, on) => {
  mock.clock(on, { now: NOW })
  const w = world(on, { fill: { isFilled: false } })
  await start($)
  const ui = await mountBand($, 'desktop')
  await ui.press({ key: 'master' })

  expect(w.toasts).toEqual(["Couldn't put the rewrite in the box (refused)"])
  expect(w.submits).toBe(0)
  await ui.unmount()
})

test('Master prompt: a second press while busy makes no second call', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  let release = () => {}
  const gate = new Promise<void>(r => (release = r))
  const w = world(on, { gate })
  await start($)
  const ui = await mountBand($, 'desktop')

  const first = ui.press({ key: 'master' })
  await clock.settle()
  expect((await ui.find({ key: 'master' }))?.text).toBe('Mastering…')
  await ui.press({ key: 'master' })
  expect(w.toasts).toEqual(['Master prompt is already running'])
  release()
  await first

  expect(w.completes).toHaveLength(1)
  expect(w.fills).toHaveLength(1)
})
