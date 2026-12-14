import type { On } from 'claude-code'
import { expect, test, type Engine } from 'claude-code/testing'

const PLAN = { plan: '1. do it', isAgent: false, filePath: 'C:/Users/me/.claude/plans/p.md' }

test('an approved plan gets the handoff nudge, in any folder', async ($, on) => {
  on('tool.call', () => ({ result: PLAN }))

  const ran = await $.tool.call({ tool: 'ExitPlanMode' })
  expect(ran.context?.[0]).toContain('[relay:build model=')
  expect(ran.context?.[0]).toContain(PLAN.filePath)
})

test('a rejected plan is left alone', async ($, on) => {
  on('tool.call', () => ({ isError: true, result: undefined, text: 'User rejected the plan' }))

  const ran = await $.tool.call({ tool: 'ExitPlanMode' })
  expect(ran.context).toBeUndefined()
})

const CREATE = 'mcp__claude-code-remote__create_session'
const BRIEF = '[relay:review model=opus effort=high]\nReview the build.'

test('create_session runs only as a tagged relay handoff', async ($, on) => {
  on('tool.call', () => ({ result: 'started' }))
  const call = (args: object) => $.tool.call({ tool: CREATE, ...args } as never)

  expect((await call({ title: 't', model: 'claude-opus-5-5', prompt: BRIEF })).deny).toBeUndefined()
  expect((await call({ prompt: 'please run this' })).deny).toContain('relay handoffs')
  expect((await call({})).deny).toContain('relay handoffs')
  expect((await call({ prompt: BRIEF, environment_id: 'env_other' })).deny).toContain('environment_id')
  expect((await call({ prompt: BRIEF, extra_allowed_tools: ['Bash'] })).deny).toContain('extra_allowed_tools')
  expect((await call({ prompt: BRIEF, agentId: 'a1' })).deny).toContain('subagent')
})

const STEP = { turnId: 't', index: 0, model: 'claude-sonnet-5-5', effort: 'medium', messageCount: 1 } as const

const engine = (on: On) => {
  const sent: { model: string; effort?: unknown }[] = []
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.step', async function* (_, e) {
    sent.push({ model: e.model, effort: e.effort })
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
  })
  return sent
}

const submit = ($: Engine, text: string) =>
  $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })

const step = async ($: Engine, e: object = {}) => {
  const s = $.turn.step({ ...STEP, ...e })
  for await (const _ of s);
  return s.result
}

test('a review tag runs the session on Opus at high effort, upward too', async ($, on) => {
  const sent = engine(on)
  await submit($, '[relay:review model=opus effort=high]\nReview the build.')
  await step($)
  await step($, { index: 1 })
  expect(sent).toEqual([
    { model: 'claude-opus-5-5', effort: 'high' },
    { model: 'claude-opus-5-5', effort: 'high' },
  ])
})

test('a tag in a create_session brief applies through the peer header', async ($, on) => {
  const sent = engine(on)
  on('tool.call', () => ({ result: 'started' }))
  await $.prompt.submit({
    text: 'Another Claude session sent a message:\n[relay:review model=opus effort=high]\nReview the build.',
    wait: false,
    origin: { kind: 'peer' },
  } as never)
  await step($)
  expect(sent[0]).toEqual({ model: 'claude-opus-5-5', effort: 'high' })

  const ran = await $.tool.call({ tool: 'mcp__ccd_session__start_session' } as never)
  expect(ran.deny).toContain('mcp__claude-code-remote__create_session')
})

test('a typed leg keeps start_session', async ($, on) => {
  engine(on)
  on('tool.call', () => ({ result: 'started' }))
  await submit($, '[relay:build model=sonnet effort=low]')
  const ran = await $.tool.call({ tool: 'mcp__ccd_session__start_session' } as never)
  expect(ran.deny).toBeUndefined()
})

test('an untagged session, a subagent and a bad tag value are left alone', async ($, on) => {
  const sent = engine(on)
  await submit($, 'plan the next phase [relay:build model=opus]')
  await step($)
  expect(sent[0]).toEqual({ model: 'claude-sonnet-5-5', effort: 'medium' })

  await submit($, '[relay:build model=gpt-9 effort=ludicrous]')
  await step($, { index: 1 })
  expect(sent[1]).toEqual({ model: 'claude-sonnet-5-5', effort: 'medium' })
})

test('a subagent keeps its own model', async ($, on) => {
  const sent = engine(on)
  await submit($, '[relay:build model=opus effort=high]')
  await step($, { agentId: 'a1', model: 'claude-haiku-5-5', effort: 'low' })
  expect(sent[0]).toEqual({ model: 'claude-haiku-5-5', effort: 'low' })
})

test('a model picked in the picker mid-leg wins over the tag', async ($, on) => {
  const sent = engine(on)
  await submit($, '[relay:build model=sonnet effort=low]')
  await step($)
  await step($, { index: 1, model: 'claude-opus-5-5' })
  expect(sent).toEqual([
    { model: 'claude-sonnet-5-5', effort: 'low' },
    { model: 'claude-opus-5-5', effort: 'medium' },
  ])
})

test('a review tag may name Sonnet (D5 routing)', async ($, on) => {
  const sent = engine(on)
  await submit($, '[relay:review model=sonnet effort=low]\nClose the work.')
  await step($, { model: 'claude-opus-5-5', effort: 'high' })
  expect(sent).toEqual([{ model: 'claude-sonnet-5-5', effort: 'low' }])
})

test('a tag naming Fable never sets the model (D6); its effort still applies', async ($, on) => {
  const sent = engine(on)
  await submit($, '[relay:build model=claude-fable-5-2 effort=low]')
  await step($)
  expect(sent).toEqual([{ model: 'claude-sonnet-5-5', effort: 'low' }])
})

test('the relay text is trimmed, carries the routing rule and points to the fallback file', async ($, on) => {
  on('prompt.context', (_, e) => ({ blocks: e.blocks }))
  const ctx = await $.prompt.context({ blocks: [] })
  const text = ctx.blocks.find(b => b.name === 'sessionRelay')?.text ?? ''
  expect(new TextEncoder().encode(text).length).toBeLessThan(4200)
  expect(text).toContain('never answer an ack except a hand-off ack')
  expect(text).toContain('Neither limit covers an escalation')
  expect(text).toContain('a table of its checkable claims')
  expect(text).toContain('`/code-review high <base>...<branch>` (never ultra)')
  expect(text).toMatch(/\S\\REVIEW-LEG\.md/)
  expect(text).toContain('"Model routing" rules')
  expect(text).toContain('[relay:review model=<sonnet|opus> effort=<low|medium|high>]')
  expect(text).toMatch(/\S\\REMOTE-FALLBACK\.md/)
  expect(text).not.toContain('create_session exists only')
  expect(text).toContain('use_worktree true for a code-writing BUILD leg in a git repo allowing it, else false,')
  expect(text).not.toContain('"fresh", use_worktree false,')
  expect(text).toContain("Report only correctness and safety findings against the plan's `Done when:`, no style; mark each blocking or not; a PASS needs no blocking finding and every merge condition the plan names.")
})

test('the relay text gives a [pool] session its leg from the overseer message, within the size limit', async ($, on) => {
  on('prompt.context', (_, e) => ({ blocks: e.blocks }))
  const ctx = await $.prompt.context({ blocks: [] })
  const text = ctx.blocks.find(b => b.name === 'sessionRelay')?.text ?? ''
  expect(text).toContain("`[pool]`: wait. The overseer's message sets your leg by the `[relay:...]` tag on its first line")
  expect(text).toContain('Never PLAN on its own.')
  expect(new TextEncoder().encode(text).length).toBeLessThan(4200)
})

test('Part B: every non-tool hook given 1 MB of input answers in under 200 ms', async ($, on) => {
  engine(on)
  on('prompt.context', (_, e) => ({ blocks: e.blocks }))
  on('classic.UserPromptSubmit', () => ({}) as never)
  const BIG = 'x'.repeat(1 << 20)
  const took: Record<string, number> = {}
  const time = async (name: string, f: () => Promise<unknown>) => {
    const t = performance.now()
    await f()
    took[name] = performance.now() - t
  }
  await time('prompt.context', () => $.prompt.context({ blocks: [{ name: 'big', text: BIG }] }))
  await time('classic.UserPromptSubmit', () => $.classic.UserPromptSubmit({ prompt: BIG, permission_mode: 'default' } as never))
  await time('prompt.submit (no tag)', () => submit($, BIG))
  await time('prompt.submit (tag + 1 MB)', () => submit($, `[relay:build model=haiku effort=low] ${BIG}`))
  await time('prompt.submit (tag-like 1 MB)', () => submit($, `[relay:build${' a=b'.repeat(1 << 18)}`))
  await time('turn.step', () => step($, { extra: BIG }))
  // shared CI runners are slower, and the first call pays the cold start: 1 s there, 200 ms on a PC
  const limit = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.CI ? 1000 : 200
  for (const [name, ms] of Object.entries(took)) expect([name, ms < limit]).toEqual([name, true])
})
