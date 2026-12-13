import type { EngineInterface } from 'claude-code'

export type ClaudeRow = { sessionId: string; name: string; cwd: string; status: 'idle' | 'busy' | 'unknown'; pid: number; startedAt: number }
export type AgentsResult = { rows: ClaudeRow[] } | { error: string }

const CAP = 50
const str = (v: unknown, n = 200) => (typeof v === 'string' ? v : '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').slice(0, n)
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

export const parseAgents = (stdout: string): AgentsResult => {
  let raw: unknown
  try { raw = JSON.parse(stdout) } catch { return { error: 'claude agents unavailable (output is not JSON)' } }
  if (!Array.isArray(raw)) return { error: 'claude agents unavailable (unexpected output shape)' }
  const rows: ClaudeRow[] = []
  for (const x of raw) {
    if (!x || typeof x !== 'object') continue
    const r = x as Record<string, unknown>
    const sessionId = str(r.sessionId, 64)
    if (!sessionId) continue
    const status = r.status === 'idle' || r.status === 'busy' ? r.status : 'unknown'
    rows.push({ sessionId, name: str(r.name) || `session ${sessionId.slice(0, 8)}`, cwd: str(r.cwd, 400), status, pid: num(r.pid), startedAt: num(r.startedAt) })
    if (rows.length === CAP) break
  }
  return { rows }
}

let cache: { id: string; at: number; result: AgentsResult } | undefined
let running: Promise<AgentsResult> | undefined
export function getAgents($: EngineInterface, ttlMs = 5_000): Promise<AgentsResult> {
  running ??= (async (): Promise<AgentsResult> => {
    const id = await $.session.id()
    if (cache && cache.id === id && Date.now() - cache.at < ttlMs) return cache.result
    let result: AgentsResult
    try {
      const out = await $.process.run(['claude', 'agents', '--json', '--all'], { timeoutMs: 10_000 })
      result = out.exitCode === 0 ? parseAgents(out.stdout) : { error: 'claude agents unavailable (command failed)' }
    } catch {
      result = { error: 'claude agents unavailable (not found or timed out)' }
    }
    cache = { id, at: Date.now(), result }
    return result
  })().finally(() => { running = undefined })
  return running
}
