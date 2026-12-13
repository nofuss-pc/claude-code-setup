import { writeSync } from 'node:fs'

const say = v => {
  const b = Buffer.from(`${JSON.stringify(v)}\n`)
  for (let o = 0; o < b.length; ) o += writeSync(3, b, o)
  process.exit(0)
}
try {
  const { decide } = await import('./adapter.mjs')
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  const r = await decide(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  say(r ? { agyGuard: 'deny', reason: r.why } : { agyGuard: 'pass' })
} catch (e) {
  say({ agyGuard: 'deny', reason: `agy-guard: the guard failed (${e?.message ?? e}), so the call was refused.` })
}
