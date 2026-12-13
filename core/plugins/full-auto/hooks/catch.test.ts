import { expect, test } from 'claude-code/testing'
import { register } from './register'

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

const trap = (what: string, tool?: string) => new Proxy({}, { get: (_, k) => { if (k === 'tool' && tool !== undefined) return tool; throw new Error(`.catch read ${what}.${String(k)}`) } })
const PASSED = { passedOn: true }
const caughtNext = (streaming: boolean, called: boolean) =>
  Object.assign(streaming ? async function* () { return PASSED } : () => PASSED, { called, error: { kind: 'timeout', budget: { ms: 1000 } } })

const answerOf = async (r: Rec, called: boolean, tool?: string) => {
  const streaming = r.handler?.constructor?.name === 'AsyncGeneratorFunction' || r.catch?.constructor?.name === 'AsyncGeneratorFunction'
  const t = performance.now()
  let out = r.catch!(trap('$'), trap('e', tool), caughtNext(streaming, called))
  if (streaming) { let s = await out.next(); while (!s.done) s = await out.next(); out = s.value } else out = await out
  const ms = performance.now() - t
  const o = out as { deny?: unknown; text?: unknown } | undefined
  const kind = out === PASSED ? 'passes' : typeof o?.deny === 'string' ? 'refuses' : typeof o?.text === 'string' ? 'says-failed' : JSON.stringify(out)
  return { kind, ms }
}
const keyOf = (r: Rec) => `${r.name}${r.filter === undefined ? '' : ' ' + JSON.stringify(r.filter)}`

const EXPECTED: Record<string, 'refuses' | 'passes' | 'says-failed'> = {
  'turn.start': 'passes',
  'session.start': 'passes',
  'prompt.compose': 'passes',
  'prompt.submit': 'passes',
  'session.attach {"surface":"desktop"}': 'passes',
  'command.run {"command":"full-pane"}': 'says-failed',
  'command.run {"command":"full-auto"}': 'says-failed',
  'tool.call {"tool":"mcp__full-auto__claim"}': 'refuses',
  'tool.call {"tool":"mcp__full-auto__status"}': 'refuses',
  'ui.render {"component":"Pane","requestId":"full-auto-overview"}': 'passes',
  'ui.render {"component":"AbovePrompt"}': 'passes',
  'turn.complete': 'passes',
  'tool.call {"tool":"mcp__full-auto__hold"}': 'refuses',
  'tool.call {"tool":"mcp__full-auto__release"}': 'refuses',
  'tool.call {"tool":"mcp__full-auto__directory"}': 'refuses',
  'tool.call {"tool":"mcp__full-auto__request"}': 'refuses',
  'tool.call {"tool":"mcp__full-auto__requests"}': 'refuses',
  'tool.call {"tool":"mcp__full-auto__handoff"}': 'refuses',
  'tool.call {"tool":"mcp__ccd_session__start_session"}': 'refuses',
  'tool.call {"tool":["mcp__ccd_session_mgmt__set_session_model","Bash","PowerShell","Monitor","mcp__terminal__run_in_terminal","Write","Edit","MultiEdit"]}': 'refuses',
  'tool.call {"tool":"mcp__full-auto__pause"}': 'refuses',
  'tool.call {"tool":"mcp__ccd_session_mgmt__archive_session"}': 'refuses',
  'tool.call': 'refuses',
}

const REPLAYS = new Set([
  'tool.call {"tool":["mcp__ccd_session_mgmt__set_session_model","Bash","PowerShell","Monitor","mcp__terminal__run_in_terminal","Write","Edit","MultiEdit"]}',
  'tool.call {"tool":"mcp__ccd_session__start_session"}',
  'tool.call {"tool":"mcp__ccd_session_mgmt__archive_session"}',
  'tool.call',
])

test('every hook has a .catch of the right kind, and each answers at once without reading the call', async () => {
  const regs = recorded(register as never)
  expect(regs.map(keyOf).sort()).toEqual(Object.keys(EXPECTED).sort())
  for (const r of regs) {
    expect([keyOf(r), typeof r.catch]).toEqual([keyOf(r), 'function'])
    for (const called of [false, true]) {

      const { kind, ms } = await answerOf(r, called, keyOf(r) === 'tool.call' ? 'Write' : undefined)
      const want = called && REPLAYS.has(keyOf(r)) ? 'passes' : EXPECTED[keyOf(r)]
      expect([keyOf(r), called, kind]).toEqual([keyOf(r), called, want])
      expect(ms).toBeLessThan(50)
    }
  }
})

test('the hold hook .catch passes exactly Read, Grep and Glob, compared on the tool name alone', async () => {
  const hold = recorded(register as never).find(r => keyOf(r) === 'tool.call')!
  for (const tool of ['Read', 'Grep', 'Glob']) expect([tool, (await answerOf(hold, false, tool)).kind]).toEqual([tool, 'passes'])
  for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell', 'Monitor', 'Agent', 'SendMessage', 'ToolSearch', 'mcp__ccd_session__start_session', 'mcp__other__read', 'read', 'Read ', 'ReadX', 'GrepTool', ''])
    expect([tool, (await answerOf(hold, false, tool)).kind]).toEqual([tool, 'refuses'])
})
