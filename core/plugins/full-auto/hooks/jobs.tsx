import type { EngineInterface, On, RenderInput, ToolCallResult } from 'claude-code'

export const JOB_ID = /^agy-[0-9a-f]{8}$/
export const HEX32 = /^[0-9a-f]{32}$/
const JOB_FILE = /^agy-[0-9a-f]{8}\.json$/
const AGY_TOOL = /^mcp__agy-bridge[\w-]*__/
const STALE_MS = 60_000
const CAP = 8192
const FINAL = new Set(['done', 'failed', 'cancelled'])
const NOTE_STATUS = new Set(['done', 'failed', 'cancelled', 'held', 'orphaned'])
const JOBS = { plugin: 'full-auto', key: 'jobs' } as const
const NOTES = { plugin: 'full-auto', key: 'notes' } as const

type Status = 'running' | 'held' | 'orphaned' | 'done' | 'failed' | 'cancelled' | 'unknown'
export type Job = {
  id: string; status: Status; access: string; model: string; workdir: string; brief: string; sessionId: string
  controlToken: string; startedAt: number; endedAt: number; pending: { requestId: string; text: string } | null
  recentTools: string[]; textTail: string; resultPath: string; changedFiles: string[]
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

const plain = (v: unknown) => str(v).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
const firstLine = (v: unknown, n = 160) => plain(v).split('\n').find(l => l.trim())?.trim().slice(0, n) ?? ''

export async function stateDir($: EngineInterface) {
  const own = await $.env.get('AI_BRIDGE_STATE_DIR')
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  const dir = own || (home && `${home}/.ai-bridge`)
  return dir ? dir.replace(/\\/g, '/').replace(/\/+$/, '') : undefined
}

const toJob = (id: string, raw: Record<string, unknown>, now: number): Job => {
  const p = raw.pending as Record<string, unknown> | null | undefined
  const pending = p && typeof p === 'object' ? { requestId: str(p.requestId), text: plain(p.text) } : null
  const s = str(raw.status)
  const status: Status =
    s === 'running' ? (now - num(raw.heartbeat) > STALE_MS ? 'orphaned' : pending ? 'held' : 'running') : FINAL.has(s) ? (s as Status) : 'unknown'
  return {
    id, status, pending,
    access: plain(raw.access), model: plain(raw.model), workdir: plain(raw.workdir), brief: plain(raw.brief),
    sessionId: str(raw.sessionId), controlToken: str(raw.controlToken),
    startedAt: num(raw.startedAt), endedAt: num(raw.endedAt),
    recentTools: Array.isArray(raw.recentTools) ? raw.recentTools.map(plain) : [],
    textTail: plain(raw.textTail), resultPath: plain(raw.resultPath),
    changedFiles: Array.isArray(raw.changedFiles) ? raw.changedFiles.map(plain) : [],
  }
}

async function readJob($: EngineInterface, dir: string, id: string) {
  if (!JOB_ID.test(id)) return undefined
  try {
    const raw = JSON.parse(String(await $.fs.read(`${dir}/jobs/${id}.json`)))
    return raw && typeof raw === 'object' ? toJob(id, raw as Record<string, unknown>, Date.now()) : undefined
  } catch { return undefined }
}

export async function readJobs($: EngineInterface, dir: string, sinceMs = 0) {
  const files = await $.fs.list(`${dir}/jobs`).catch(() => [])
  const jobs: Job[] = []
  for (const f of files) {
    if (f.kind !== 'file' || !JOB_FILE.test(f.name) || (sinceMs && f.mtimeMs < sinceMs)) continue
    const job = await readJob($, dir, f.name.slice(0, -5))
    if (job) jobs.push(job)
  }
  return jobs
}

const ordered = (jobs: Job[]) => [
  ...jobs.filter(j => j.status === 'running' || j.status === 'held').sort((a, b) => b.startedAt - a.startedAt),
  ...jobs.filter(j => j.status === 'orphaned'),
  ...jobs.filter(j => FINAL.has(j.status)).sort((a, b) => b.endedAt - a.endedAt).slice(0, 10),
]

export async function heldJobs($: EngineInterface) {
  const dir = await stateDir($)
  return dir ? (await readJobs($, dir)).filter(j => j.status === 'held') : []
}

type Action = 'allow' | 'deny' | 'steer' | 'cancel'
type Control = { action: Action; controlToken: string; requestId?: string; text?: string }

export async function writeControl($: EngineInterface, jobId: string, c: Control) {
  if (!JOB_ID.test(jobId) || !HEX32.test(c.controlToken)) return false
  if ((c.action === 'allow' || c.action === 'deny') && !HEX32.test(c.requestId ?? '')) return false
  if (c.action === 'steer' && !c.text?.trim()) return false

  const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('')
  const body = JSON.stringify(
    c.action === 'steer' ? { action: c.action, controlToken: c.controlToken, text: c.text, nonce }
      : c.action === 'cancel' ? { action: c.action, controlToken: c.controlToken, nonce }
      : { action: c.action, requestId: c.requestId, controlToken: c.controlToken, nonce },
  )
  if (new TextEncoder().encode(body).length > CAP) return false
  const dir = await stateDir($)

  if (!dir || /['"`$]/.test(dir)) return false
  const target = `${dir}/control/${jobId}.json`
  const tmp = `${target}.${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}.tmp`
  await $.fs.write(tmp, body)

  const win = (await $.env.get('OS')) === 'Windows_NT'
  const ran = await $.process.run(
    win ? ['powershell', '-NoProfile', '-Command', `Move-Item -LiteralPath '${tmp}' -Destination '${target}' -Force`] : ['mv', '-f', tmp, target],
  )
  return ran.exitCode === 0
}

const sent = new Map<string, string>()
const expanded = new Set<string>()
const drafts = new Map<string, string>()
const steered = new Map<string, string>()
const writing = new Map<string, string>()
export let jobsLive = false

export async function press($: EngineInterface, jobId: string, c: Control) {

  if (c.action === 'steer') {
    if (writing.get(jobId) === c.text) return
    writing.set(jobId, c.text ?? '')
  }
  try {
    if (c.action === 'steer' && steered.get(jobId) === c.text) {
      const dir = await stateDir($)
      if (dir && String(await $.fs.read(`${dir}/control/${jobId}.json`).catch(() => '')).trim()) return
    }
    const ok = await writeControl($, jobId, c).catch(() => false)
    if (ok && c.action === 'steer') steered.set(jobId, c.text ?? ''), drafts.set(jobId, '')
    sent.set(jobId, ok ? `${c.action} sent; decided through the control file` : `${c.action} not sent: the control file could not be written`)
    $.ui.invalidate('ui.render')
  } finally {
    if (c.action === 'steer') writing.delete(jobId)
  }
}

const ago = (t: number) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  return !t ? '' : s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`
}

export async function drawJobs($: EngineInterface, e: RenderInput<'Pane'>) {
  const { Box, Text, Button, Input } = $.ui.resolve(e)
  const dir = await stateDir($)
  const jobs = dir ? ordered(await readJobs($, dir)) : []
  const me = await $.session.id()
  jobsLive = jobs.some(j => j.status === 'running' || j.status === 'held')
  toastOwnerless($, jobs)
  return (
    <Box flexDirection="column" gap={1}>
      {jobs.length > 0 && <Text bold>Antigravity</Text>}
      {jobs.map(j => {
        const live = j.status === 'running' || j.status === 'held'
        const req = j.status === 'held' ? j.pending?.requestId ?? '' : ''
        const elapsed = ago(j.startedAt) && (j.endedAt ? `${Math.round((j.endedAt - j.startedAt) / 1000)}s` : ago(j.startedAt))
        return (
          <Box flexDirection="column">
            <Text wrap="truncate-end">
              <Text bold color={j.status === 'held' ? 'warning' : j.status === 'failed' || j.status === 'orphaned' ? 'error' : undefined}>{j.status}</Text>
              {` · ${j.id} · ${j.access || '?'} · ${j.model || 'default model'} · ${elapsed} · ${j.sessionId && j.sessionId === me ? 'this session' : 'another session'}`}
            </Text>
            <Text dimColor wrap="truncate-end">{firstLine(j.brief) || '(no brief)'}</Text>
            <Text dimColor wrap="truncate-end">{j.workdir}</Text>
            {req && <Text color="warning" wrap="wrap">{`request: ${firstLine(j.pending?.text, 300)}`}</Text>}
            {sent.has(j.id) && <Text dimColor>{sent.get(j.id)}</Text>}
            <Box flexDirection="row" gap={1}>
              {req && <Button key={`allow-${j.id}`} variant="primary" onPress={() => press($, j.id, { action: 'allow', requestId: req, controlToken: j.controlToken })}>Allow</Button>}
              {req && <Button key={`deny-${j.id}`} onPress={() => press($, j.id, { action: 'deny', requestId: req, controlToken: j.controlToken })}>Deny</Button>}
              {live && <Button key={`cancel-${j.id}`} onPress={() => press($, j.id, { action: 'cancel', controlToken: j.controlToken })}>Cancel</Button>}
              <Button key={`more-${j.id}`} dimColor onPress={() => (expanded.has(j.id) ? expanded.delete(j.id) : expanded.add(j.id), $.ui.invalidate('ui.render'))}>
                {expanded.has(j.id) ? 'Less' : 'More'}
              </Button>
            </Box>
            {live && <Input key={`steer-${j.id}`} label="Steer" placeholder="a message for agy" submitLabel="send" value={drafts.get(j.id) ?? ''} onInput={text => void drafts.set(j.id, text)} onSubmit={text => press($, j.id, { action: 'steer', text, controlToken: j.controlToken })} />}
            {expanded.has(j.id) && (
              <Box flexDirection="column">
                {j.pending && <Text wrap="wrap">{`pending: ${j.pending.text}`}</Text>}
                {j.recentTools.map(t => <Text dimColor wrap="truncate-end">{t}</Text>)}
                {j.textTail && <Text wrap="wrap">{j.textTail}</Text>}
                {j.resultPath && <Text dimColor wrap="truncate-end">{`result: ${j.resultPath}`}</Text>}
                {j.changedFiles.map(f => <Text dimColor wrap="truncate-end">{`changed: ${f}`}</Text>)}
              </Box>
            )}
          </Box>
        )
      })}
    </Box>
  )
}

export const noteOf = (id: string, status: string) =>
  JOB_ID.test(id) ? `[full-auto] Antigravity job ${id} is ${NOTE_STATUS.has(status) ? status : 'changed'}; collect it with antigravity_job.` : undefined
const toastOf = (id: string, status: string) => `Antigravity job ${id}: ${NOTE_STATUS.has(status) ? status : 'changed'}`

const markOf = (j: Job) => (j.status === 'held' ? `held:${j.pending?.requestId ?? ''}` : j.status)

const ownerless = new Map<string, string>()
function toastOwnerless($: EngineInterface, jobs: Job[]) {
  for (const j of jobs) {
    if (j.sessionId) continue
    const was = ownerless.get(j.id)
    const mark = markOf(j)
    ownerless.set(j.id, mark)
    if (was !== undefined && was !== mark && NOTE_STATUS.has(j.status)) $.ui.toast(toastOf(j.id, j.status))
  }
}

let busy = false
const misses = new Map<string, number>()
let poll: { cancel: () => void } | undefined

async function queue($: EngineInterface, notes: string[]) {
  if (!notes.length) return
  await $.state.set(NOTES, [...((await $.state.get(NOTES)).value ?? []), ...notes])
}
async function take($: EngineInterface) {
  const notes = (await $.state.get(NOTES)).value ?? []
  if (notes.length) await $.state.set(NOTES, [])
  return notes
}

async function discover($: EngineInterface) {
  const dir = await stateDir($)
  if (!dir) return
  const me = await $.session.id()
  const known = { ...((await $.state.get(JOBS)).value ?? {}) }
  let added = false
  for (const j of await readJobs($, dir, Date.now() - 10 * 60_000))
    if (j.sessionId && j.sessionId === me && !(j.id in known) && (j.status === 'running' || j.status === 'held')) (known[j.id] = 'running'), (added = true)
  if (added) await $.state.set(JOBS, known)
  if (Object.keys(known).length) poll ??= $.clock.every(5_000, () => void check($).catch(() => {}))
}

export async function check($: EngineInterface) {
  const dir = await stateDir($)
  const known = { ...((await $.state.get(JOBS)).value ?? {}) }
  const notes: string[] = []
  for (const [id, was] of Object.entries(known)) {
    const j = dir ? await readJob($, dir, id) : undefined
    if (!j) {

      const n = (misses.get(id) ?? 0) + 1
      if (n >= 3) misses.delete(id), delete known[id]
      else misses.set(id, n)
      continue
    }
    misses.delete(id)
    const mark = markOf(j)
    if (mark === was) continue
    if (j.status === 'running') known[id] = mark
    else {
      const note = noteOf(id, j.status)
      if (note) notes.push(note), $.ui.toast(toastOf(id, j.status))
      if (j.status === 'held') known[id] = mark
      else delete known[id]
    }
  }
  await $.state.set(JOBS, known)
  await queue($, notes)
  if (!Object.keys(known).length) poll?.cancel(), (poll = undefined)
  if (!busy) await wake($)
}

async function wake($: EngineInterface) {
  const notes = await take($)
  if (!notes.length) return
  try {
    await $.prompt.submit({ text: notes.join('\n') })
  } catch {
    await queue($, notes)
    await $.ui.notify('An Antigravity job needs a look; Claude reads it on your next message.', { title: 'Full Auto' }).catch(() => {})
  }
}

export function jobsOnStart($: EngineInterface) {
  discover($).catch(() => {})
}
export const jobsIdle = () => void ((busy = false), (mainTurn = undefined))

export let mainTurn: string | undefined

export async function jobsAfterTool($: EngineInterface, tool: string, r: ToolCallResult) {
  try {
    if (AGY_TOOL.test(tool)) await discover($)
    if (r.result === undefined) return r
    const notes = await take($)
    return notes.length ? { ...r, context: [...(r.context ?? []), ...notes] } : r
  } catch { return r }
}

export function jobsNotes($: EngineInterface) {
  return take($).catch(() => [] as string[])
}

export const registerJobs = (on: On) => {
  on('turn.start', async ($, e, next) => {
    if (!e.agentId) (busy = true), (mainTurn = e.turnId)
    return next(e)
  }).catch(($, e, next) => next(e))
}
