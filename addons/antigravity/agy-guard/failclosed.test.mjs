// Fail-closed check: with agy-guard.config.json missing, broken, or naming no usable "work" folder, the guard refuses
// every call and says why. Runs on a copy of the guard in a temp folder; your own config is not read.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const here = import.meta.dirname
const copy = cfg => {
  const d = mkdtempSync(join(tmpdir(), 'agy-guard-fc-'))
  for (const f of readdirSync(here).filter(f => f.endsWith('.mjs') && !f.includes('.test.'))) cpSync(join(here, f), join(d, f))
  if (cfg !== null) writeFileSync(join(d, 'agy-guard.config.json'), cfg)
  return d
}

const cases = [
  ['the config file is missing', null, /agy-guard\.config\.json is missing/],
  ['the config file is not JSON', '{', /not valid JSON/],
  ['"work" is not set', '{}', /sets no "work" folder/],
  ['"work" is empty', '{"work": ""}', /sets no "work" folder/],
  ['"work" is a drive root', '{"work": "C:/"}', /must be a project-copies folder/],
  ['"work" is the home folder', JSON.stringify({ work: homedir() }), /must be a project-copies folder/],
  ['a guard module is missing', JSON.stringify({ work: join(tmpdir(), 'agy-work'), guards: [join(tmpdir(), 'no-such-guard', 'register.ts')] }), /guard module not found/],
]

for (const [name, cfg, why] of cases) {
  test(`refuses when ${name}`, async () => {
    const d = copy(cfg)
    await assert.rejects(import(pathToFileURL(join(d, 'config.mjs')).href), why)
    const r = spawnSync(process.execPath, [join(d, 'hook.mjs')], { input: '{}', encoding: 'utf8', timeout: 30_000 })
    assert.equal(JSON.parse(r.stdout).decision, 'deny', r.stdout + r.stderr)
  })
}
