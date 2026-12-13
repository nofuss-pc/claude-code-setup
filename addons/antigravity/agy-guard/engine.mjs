import { register as registerLoader } from 'node:module'
import { pathToFileURL } from 'node:url'
import { readFile, readdir, access } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'

import { CONFIG } from './config.mjs'

registerLoader('./resolve.mjs', import.meta.url)

export const GUARD = CONFIG.guards[0]

const matches = (filter, e) => {
  if (!filter || filter.tool === undefined) return true
  const t = filter.tool
  if (typeof t === 'string') return t === e.tool
  if (Array.isArray(t)) return t.includes(e.tool)
  if (t instanceof RegExp) return t.test(e.tool)
  return false
}

export const loadEngine = async (ctx, modules = CONFIG.guards) => {
  const handlers = []
  const on = (event, a, b) => {
    const h = { event, filter: typeof a === 'function' ? undefined : a, fn: typeof a === 'function' ? a : b }
    handlers.push(h)
    const chain = { catch: c => ((h.catchFn = c), chain) }
    return chain
  }
  const guard = await import(pathToFileURL(modules[0]).href)
  for (const m of modules) (m === modules[0] ? guard : await import(pathToFileURL(m).href)).register(on)

  const $ = {
    env: { get: async k => process.env[k] },
    fs: {
      read: async p => readFile(p, 'utf8'),
      list: async d =>
        (await readdir(d, { withFileTypes: true })).map(x => ({
          name: x.name, kind: x.isDirectory() ? 'dir' : 'file', size: 0, mtimeMs: 0, isLink: x.isSymbolicLink(),
        })),
      exists: async p => access(p).then(() => true, () => false),
      write: async () => {},
    },
    session: { cwd: async () => ctx.cwd ?? '', id: async () => ctx.id ?? '', model: async () => ctx.model ?? '' },
    ui: { toast: () => {}, notify: async () => {} },
    process: {
      run: async argv => {
        const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 5_000, windowsHide: true })
        return { exitCode: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
      },
    },
  }

  const call = async e => {
    const hs = handlers.filter(h => h.event === 'tool.call' && matches(h.filter, e))
    let reached
    const run = async (i, ev) => {
      if (i >= hs.length) return (reached = ev), { result: {} }
      const h = hs[i]
      const next = async x => ((next.called = true), run(i + 1, x))
      next.called = false
      try {
        return await h.fn($, ev, next)
      } catch (err) {
        if (h.catchFn) return h.catchFn($, ev, next, err)
        throw err
      }
    }
    const result = await run(0, e)
    return { result, reached }
  }
  return { call, guard }
}
