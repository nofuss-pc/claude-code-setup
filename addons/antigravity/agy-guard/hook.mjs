import { spawn } from 'node:child_process'
import { writeSync } from 'node:fs'
import { join } from 'node:path'

let child
const deny = reason => {
  try {
    const b = Buffer.from(JSON.stringify({ decision: 'deny', reason: String(reason).slice(0, 4000) }))
    for (let o = 0; o < b.length; ) o += writeSync(1, b, o)
  } finally {
    try { child?.kill() } catch {}
    process.exit(0)
  }
}
process.on('uncaughtException', e => deny(`agy-guard: the hook failed (${e?.message ?? e}), so the call was refused.`))
process.on('unhandledRejection', e => deny(`agy-guard: the hook failed (${e?.message ?? e}), so the call was refused.`))

const cap = Math.min(10_000, Number(process.env.AGY_GUARD_TIMEOUT_MS) || 10_000)
const arm = ms => setTimeout(() => deny(`agy-guard: the guard did not answer within ${ms / 1000} s, so the call was refused. Try again.`), ms)
let timer = arm(cap)

const PUSH_FORM = /^\s*git(?:\.exe)?\s+push(?:\s+(?:-u|--set-upstream))?(?:\s+origin)?(?:\s+(?![0-9a-f]{7,40}(?::|\s*$))[A-Za-z0-9][A-Za-z0-9._/-]*(?::[A-Za-z0-9][A-Za-z0-9._/-]*)?)?\s*$/

const PASS = '{"agyGuard":"pass"}'
const none = why => `agy-guard: the guard ended without a verdict (${why}), so the call was refused.`

child = spawn(process.execPath, [join(import.meta.dirname, 'judge.mjs')], { stdio: ['pipe', 2, 'inherit', 'pipe'], windowsHide: true })
child.on('error', e => deny(`agy-guard: the guard could not start (${e?.message ?? e}), so the call was refused.`))
child.stdin.on('error', e => deny(none(`its input pipe failed: ${e?.message ?? e}`)))
let out = ''
const result = child.stdio[3]
result.setEncoding('utf8')
result.on('data', d => {
  out += d
  const i = out.indexOf('\n')
  if (i < 0) return
  const line = out.slice(0, i)
  if (line === PASS) { try { child.kill() } catch {} ; process.exit(0) }
  let r
  try { r = JSON.parse(line) } catch {}
  deny(r?.agyGuard === 'deny' && typeof r.reason === 'string' ? r.reason : none('a malformed result'))
})
result.on('error', e => deny(none(`its result pipe failed: ${e?.message ?? e}`)))
result.on('end', () => deny(none('no result line')))

child.on('exit', (code, signal) => setTimeout(() => deny(none(`exit ${code ?? signal}`)), 2_000))

const chunks = []
for await (const c of process.stdin) chunks.push(c)
const raw = Buffer.concat(chunks)
let line
try { line = JSON.parse(raw.toString('utf8'))?.toolCall?.args?.CommandLine } catch {  }
if (typeof line === 'string' && PUSH_FORM.test(line) && cap === 10_000) clearTimeout(timer), (timer = arm(110_000))
child.stdin.end(raw)
