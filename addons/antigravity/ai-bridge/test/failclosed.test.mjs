// Fail-closed check: with no allowed folders set, every job is refused; the shipped config allows no edit model and
// records no reviewed code, so only "read" jobs can run until you review the code and list a model.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { checkWorkdir, parseRoots } from '../lib/proc.mjs'

const VAR = 'AGY_BRIDGE_ROOTS_FAILCLOSED_TEST'
const dir = mkdtempSync(join(tmpdir(), 'bridge-fc-'))

test('unset or empty roots refuse every workdir', () => {
  for (const v of [undefined, '', ' ; ']) {
    if (v === undefined) delete process.env[VAR]
    else process.env[VAR] = v
    const roots = parseRoots(VAR)
    assert.deepEqual(roots, [])
    for (const label of ['Antigravity', 'Claude']) assert.throws(() => checkWorkdir(dir, { roots, label }), /no allowed folders are set/)
  }
})

test('a workdir outside the allowed roots is refused, one inside is accepted', () => {
  const other = mkdtempSync(join(tmpdir(), 'bridge-fc-root-'))
  assert.throws(() => checkWorkdir(dir, { roots: [other], label: 'Antigravity' }), /outside the allowed roots/)
  assert.ok(checkWorkdir(other, { roots: [tmpdir()], label: 'Antigravity' }))
})

test('the shipped config records no reviewed code and no edit models', () => {
  const read = f => JSON.parse(readFileSync(new URL(`../config/${f}`, import.meta.url), 'utf8'))
  assert.equal(read('reviewed-code.json').sha256, '')
  assert.deepEqual(read('agy-gated-versions.json').versions, {})
})

// The servers themselves: started with their roots variable unset or empty, a read job is refused before anything
// starts. The "agent" is node running a one-line script that would leave a marker file if it were ever launched.
function call(server, env, tool, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL(`../${server}/server.mjs`, import.meta.url))], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${server}: no answer within 60 s`)) }, 60_000)
    let buf = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', d => {
      buf += d
      for (let i; (i = buf.indexOf('\n')) >= 0; ) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        let m
        try { m = JSON.parse(line) } catch { continue }
        if (m.id === 2) { clearTimeout(timer); child.kill(); resolve(m) }
      }
    })
    const send = m => child.stdin.write(JSON.stringify(m) + '\n')
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'failclosed-test', version: '1' } } })
    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } })
  })
}

for (const [server, tool, rootsVar, exeVar] of [
  ['agy-bridge', 'ask_antigravity', 'AGY_BRIDGE_ROOTS', 'AGY_PATH'],
  ['claude-bridge', 'ask_claude', 'CLAUDE_BRIDGE_ROOTS', 'CLAUDE_PATH'],
]) {
  for (const v of [undefined, '', ' ; ']) {
    test(`${server}: ${rootsVar} ${v === undefined ? 'unset' : JSON.stringify(v)} refuses a read job and starts nothing`, async () => {
      const t = mkdtempSync(join(tmpdir(), 'bridge-fc-srv-'))
      const marker = join(t, 'launched')
      const env = { ...process.env, AI_BRIDGE_STATE_DIR: join(t, 'state'), AGY_BRIDGE_RESULTS_DIR: join(t, 'results'), [exeVar]: process.execPath,
        [`${exeVar}_PREFIX_ARGS`]: JSON.stringify(['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`]) }
      delete env.AGY_BRIDGE_ROOTS
      delete env.CLAUDE_BRIDGE_ROOTS
      delete env.AGY_BRIDGE_DEFAULT_WORKDIR
      if (v !== undefined) env[rootsVar] = v
      const r = await call(server, env, tool, { prompt: 'x', workdir: dir, access: 'read' })
      const text = JSON.stringify(r)
      assert.ok(r.result?.isError || r.error, text)
      assert.match(text, /no allowed folders are set/)
      assert.equal(existsSync(marker), false, 'the agent was started')
    })
  }
}
