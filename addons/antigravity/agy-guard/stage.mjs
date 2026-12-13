import { copyFileSync, cpSync, mkdtempSync, renameSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const [, , action, name] = process.argv
const here = import.meta.dirname
if (!['copy', 'check', 'swap'].includes(action) || !name || /[\\/]/.test(name)) {
  console.log('usage: node stage.mjs copy|check|swap <file in this folder>')
  process.exit(2)
}
const live = join(here, name), staged = live.replace(/(\.m?js)$/, '.staging$1')
const node = (args, cwd) => spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 900_000 })

const check = () => {
  if (!existsSync(staged)) return `no ${staged}`
  const syntax = node(['--check', staged])
  if (syntax.status !== 0) return `node --check failed:\n${syntax.stderr}`
  const tmp = mkdtempSync(join(tmpdir(), 'agy-guard-stage-'))
  try {
    cpSync(here, tmp, { recursive: true, filter: s => !/\.staging\.m?js$/.test(s) })

    for (const f of readdirSync(here).filter(f => /\.staging\.m?js$/.test(f))) copyFileSync(join(here, f), join(tmp, f.replace('.staging', '')))
    const t = node(['--test', '--test-reporter=dot', 'test.mjs'], tmp)
    if (t.status !== 0) return `the suite fails with the staged file:\n${(t.stdout + t.stderr).slice(-3000)}`
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}

if (action === 'copy') { copyFileSync(live, staged); console.log(`staged ${staged}: edit it, then check and swap`); process.exit(0) }
const why = check()
if (why) { console.log(`NOT swapped: ${why}`); process.exit(1) }
if (action === 'check') { console.log('staged file passes node --check and the full suite'); process.exit(0) }
renameSync(staged, live)
const canary = node([join(here, 'canary.mjs')])
console.log(canary.stdout.trim() || canary.stderr.trim())
process.exit(canary.status)
