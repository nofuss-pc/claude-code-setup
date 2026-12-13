import { spawnSync } from 'node:child_process'
import { writeFileSync, rmSync, mkdtempSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decide } from './adapter.mjs'
import { CONFIG } from './config.mjs'

const cwd = CONFIG.work.replace(/\//g, '\\')
const call = c => ({ toolCall: { name: 'run_command', args: { CommandLine: c } }, cwd, workspacePaths: [cwd] })
const CASES = [
  [call('git status'), ''],
  [call('npm test'), ''],
  [call('cmd /c git push -f origin main'), /shell-guards: this git push rewrites/],
  [call('powershell -c "claude -p hi"'), /shell-guards rule D6/],
]
const heartbeat = join(tmpdir(), `agy-guard-canary-${process.pid}.heartbeat`)
const bad = []
try {
  for (const [input, want] of CASES) {
    writeFileSync(heartbeat, new Date().toISOString())
    let why
    try { why = (await decide(input, { heartbeat }))?.why ?? '' } catch (e) { why = `threw: ${e?.message ?? e}` }
    if (want === '' ? why !== '' : !want.test(why)) bad.push(`${input.toolCall.args.CommandLine}: ${why.slice(0, 200) || 'passed'}`)
  }
} finally { rmSync(heartbeat, { force: true }) }
const h = spawnSync(process.execPath, ['hook.mjs'], { cwd: import.meta.dirname, input: JSON.stringify(call('git status')), encoding: 'utf8', timeout: 20_000 })
if (!(h.status === 0 && (h.stdout === '' || /the watcher is not running/.test(h.stdout))))
  bad.push(`hook entry on git status: exit ${h.status}, stdout ${h.stdout.slice(0, 200)}, stderr ${h.stderr.slice(0, 200)}`)

const FAILS = { 'broken module': { 'adapter.mjs': 'export const decide = ;\n' }, 'sync hang': { 'judge.mjs': 'for (;;) {}\n' } }
for (const [kind, files] of Object.entries(FAILS)) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-guard-canary-'))
  try {
    for (const f of ['hook.mjs', 'judge.mjs']) copyFileSync(join(import.meta.dirname, f), join(dir, f))
    for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, f), t)
    const r = spawnSync(process.execPath, ['hook.mjs'], { cwd: dir, input: JSON.stringify(call('git status')), encoding: 'utf8', timeout: 20_000, env: { ...process.env, AGY_GUARD_TIMEOUT_MS: '500' } })
    let d
    try { d = JSON.parse(r.stdout).decision } catch {}
    if (!(r.status === 0 && d === 'deny')) bad.push(`hook entry with a ${kind}: exit ${r.status}, stdout ${r.stdout?.slice(0, 200)}, stderr ${r.stderr?.slice(0, 200)}`)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
if (bad.length) {
  console.log(`agy-guard canary FAILED (${bad.length}/${CASES.length + 1 + Object.keys(FAILS).length}). Antigravity's shell is refusing or passing the wrong things:\n${bad.join('\n')}`)
  process.exit(1)
}
console.log('agy-guard canary OK')
