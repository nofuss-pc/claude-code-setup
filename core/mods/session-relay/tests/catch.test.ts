import { expect, test } from 'claude-code/testing'
import { register } from '../hooks/register'

type Rec = { name: string; filter?: unknown; handler?: Function; catch?: Function }
const recorded = (reg: (on: never, options: never) => unknown) => {
  const regs: Rec[] = []
  const on = (name: string, ...rest: unknown[]) => {
    const r: Rec = { name, filter: rest.length > 1 ? rest[0] : undefined, handler: rest.at(-1) as Function }
    regs.push(r)
    return { catch: (h: Function) => void (r.catch = h) }
  }
  reg(on as never, {} as never)
  return regs
}
const trap = (what: string) => new Proxy({}, { get: (_, k) => { throw new Error(`.catch read ${what}.${String(k)}`) } })
const PASSED = { passedOn: true }
const caughtNext = (streaming: boolean, called: boolean) =>
  Object.assign(streaming ? async function* () { return PASSED } : () => PASSED, { called, error: { kind: 'timeout', budget: { ms: 1000 } } })

const answerOf = async (r: Rec, called: boolean) => {
  const streaming = r.handler?.constructor?.name === 'AsyncGeneratorFunction' || r.catch?.constructor?.name === 'AsyncGeneratorFunction'
  const t = performance.now()
  let out = r.catch!(trap('$'), trap('e'), caughtNext(streaming, called))
  if (streaming) { let s = await out.next(); while (!s.done) s = await out.next(); out = s.value } else out = await out
  const ms = performance.now() - t
  const kind = out === PASSED ? 'passes' : out && typeof out === 'object' && typeof (out as { deny?: unknown }).deny === 'string' ? 'refuses' : JSON.stringify(out)
  return { kind, ms }
}
const keyOf = (r: Rec) => `${r.name}${r.filter === undefined ? '' : ' ' + JSON.stringify(r.filter)}`

const EXPECTED: Record<string, 'refuses' | 'passes'> = {
  'prompt.context': 'passes',
  'tool.call {"tool":"mcp__ccd_session__start_session"}': 'refuses',
  'tool.call {"tool":"mcp__claude-code-remote__create_session"}': 'refuses',
  'tool.call {"tool":"ExitPlanMode"}': 'passes',
  'classic.UserPromptSubmit': 'passes',
  'prompt.submit': 'passes',
  'turn.step': 'passes',
}

const REPLAYS = new Set(['tool.call {"tool":"mcp__ccd_session__start_session"}', 'tool.call {"tool":"mcp__claude-code-remote__create_session"}'])

test('every hook has a .catch of the right kind, and each answers at once without reading the call', async () => {
  const regs = recorded(register as never)
  expect(regs.map(keyOf).sort()).toEqual(Object.keys(EXPECTED).sort())
  for (const r of regs) {
    expect([keyOf(r), typeof r.catch]).toEqual([keyOf(r), 'function'])
    for (const called of [false, true]) {
      const { kind, ms } = await answerOf(r, called)
      const want = called && REPLAYS.has(keyOf(r)) ? 'passes' : EXPECTED[keyOf(r)]
      expect([keyOf(r), called, kind]).toEqual([keyOf(r), called, want])
      expect(ms).toBeLessThan(50)
    }
  }
})
