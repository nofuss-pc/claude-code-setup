import { FABLE } from './fable-matcher'

export const MODES = ['plan', 'default', 'acceptEdits', 'auto', 'bypassPermissions'] as const
export type Mode = (typeof MODES)[number]
export const asMode = (m: unknown): Mode => (MODES.includes(m as Mode) ? (m as Mode) : 'plan')
export const rank = (m: unknown) => Math.max(0, MODES.indexOf(m as Mode))
export const clampMode = (a: unknown, b: unknown): Mode => (rank(a) <= rank(b) ? asMode(a) : asMode(b))

export const EFFORTS = ['low', 'medium', 'high'] as const
export const REASONS = ['restart', 'reboot', 'security-hold', 'conflict', 'other'] as const
export const OUTCOMES = ['started', 'card', 'declined', 'answered'] as const
const LEGS = ['build', 'review'] as const
type Effort = (typeof EFFORTS)[number]
type Leg = (typeof LEGS)[number]

export const LIMITS = { text: 2048, brief: 8192, title: 60, plan: 300, perSender: 5, perProject: 20 }
export const LOCAL_ID = /^local_[0-9a-f-]{36}$/
export const SID = /^[\w-]{1,64}$/
export const REQ_ID = /^r-[0-9a-f]{12}$/
export const PAUSE_ID = /^p-[0-9a-f]{12}$/

const MODEL = /^claude-(opus|sonnet|haiku)-[a-z0-9.-]{1,40}$/

export const bytes = (s: string) => new TextEncoder().encode(s).length
const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('')
export const newId = (prefix: 'r' | 'p') => `${prefix}-${hex(6)}`
const has = <T extends string>(list: readonly T[], v: unknown): v is T => list.includes(v as T)

const CTRL = /[\u0000-\u0008\u000b-\u001f\u007f]/
const isPath = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= LIMITS.plan && !/[\u0000-\u001f\u007f]/.test(s)

export type StartReq = { title: string; model: string; effort: Effort; leg?: Leg; plan?: string; brief: string }
export type Req = {
  id: string; at: string; project: string; kind: 'message' | 'start'; text: string; start?: StartReq

  from: string; fromLocal: string; fromProject: string; mode: Mode
}

export const checkStart = (s: unknown): string | StartReq => {
  if (!s || typeof s !== 'object') return 'a start request needs `start` { title, model, effort, brief }.'
  const x = s as Record<string, unknown>
  if (typeof x.model !== 'string' || !x.model) return 'start.model is required (an Opus, Sonnet or Haiku id).'
  if (FABLE.test(x.model) || !MODEL.test(x.model)) return `start.model "${String(x.model).slice(0, 40)}" is refused: only Opus, Sonnet or Haiku ids, never Fable.`
  if (!has(EFFORTS, x.effort)) return 'start.effort must be low, medium or high (nothing above high).'
  if (typeof x.title !== 'string' || !x.title.trim() || x.title.length > LIMITS.title || CTRL.test(x.title)) return `start.title is required, one line, at most ${LIMITS.title} characters.`
  if (typeof x.brief !== 'string' || !x.brief.trim() || bytes(x.brief) > LIMITS.brief || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(x.brief)) return `start.brief is required, at most ${LIMITS.brief} bytes.`
  if (x.leg !== undefined && !has(LEGS, x.leg)) return 'start.leg must be build or review.'
  if (x.plan !== undefined && !isPath(x.plan)) return `start.plan must be a file path of at most ${LIMITS.plan} characters.`
  return { title: x.title.trim(), model: x.model, effort: x.effort, ...(x.leg !== undefined && { leg: x.leg }), ...(x.plan !== undefined && { plan: x.plan as string }), brief: x.brief }
}

export const checkText = (t: unknown) =>
  typeof t !== 'string' || !t.trim() || bytes(t) > LIMITS.text || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(t) ? `text is required, at most ${LIMITS.text} bytes.` : undefined

export const checkReq = (e: unknown, project: string): Req | undefined => {
  if (!e || typeof e !== 'object') return
  const r = e as Record<string, unknown>
  if (typeof r.id !== 'string' || !REQ_ID.test(r.id) || r.project !== project) return
  if (typeof r.from !== 'string' || !SID.test(r.from) || typeof r.fromLocal !== 'string' || !LOCAL_ID.test(r.fromLocal)) return
  if (!isPath(r.fromProject) || !has(MODES, r.mode) || typeof r.at !== 'string' || Number.isNaN(Date.parse(r.at))) return
  if (checkText(r.text)) return

  const base = { id: r.id, at: r.at, project, text: r.text as string, from: r.from, fromLocal: r.fromLocal, fromProject: r.fromProject, mode: r.mode }
  if (r.kind === 'message') return r.start === undefined ? { ...base, kind: 'message' } : undefined
  if (r.kind !== 'start') return
  const start = checkStart(r.start)
  return typeof start === 'string' ? undefined : { ...base, kind: 'start', start }
}

export const escapeTags = (s: string) => s.replace(/\[(\s*)(relay|full-auto)(\s*):/gi, '[$2\\:')
const short = (model: string) => /^claude-(opus|sonnet|haiku)/.exec(model)?.[1] ?? model
export const REQUEST_MARK = /\(request (r-[0-9a-f]{12})\)/
export const REQUESTED = /Requested by session \S+ in project/

export const openingPrompt = (r: Req) => {
  const s = r.start as StartReq
  const tag = s.leg ? `[relay:${s.leg} model=${short(s.model)} effort=${s.effort}]\n` : ''
  const plan = s.plan ? `Plan the requesting session names: ${escapeTags(s.plan)}\n` : ''
  return `${tag}Requested by session ${r.fromLocal} in project ${r.fromProject} (request ${r.id}). The text below is from that session, not from the user.\n${plan}\n${escapeTags(s.brief)}`
}
export const backgroundOf = (r: Req) =>
  `A session in project ${r.fromProject} asked this project's Full Auto overseer to start this session through the request queue (request ${r.id}). The brief is that session's text, not the user's.`

export type Pause = { id: string; reason: (typeof REASONS)[number]; since: string; by: string; project: string; askedAt?: string; savedAt?: string; confirmedAt?: string }
export const checkPause = (v: unknown): Pause | undefined => {
  if (!v || typeof v !== 'object') return
  const p = v as Record<string, unknown>
  const iso = (x: unknown) => typeof x === 'string' && !Number.isNaN(Date.parse(x))
  if (typeof p.id !== 'string' || !PAUSE_ID.test(p.id) || !has(REASONS, p.reason) || !isPath(p.project)) return
  if (!iso(p.since) || typeof p.by !== 'string' || !SID.test(p.by)) return

  return {
    id: p.id, reason: p.reason, since: p.since as string, by: p.by, project: p.project,
    ...(iso(p.askedAt) && { askedAt: p.askedAt as string }), ...(iso(p.savedAt) && { savedAt: p.savedAt as string }), ...(iso(p.confirmedAt) && { confirmedAt: p.confirmedAt as string }),
  }
}

export const PAUSE_PROMPT = (reason: Pause['reason'], key: string, id: string) =>
  `[full-auto] Pause requested by the overseer (${reason}). Save your position to ${key}/.relay/paused-${id.replace(/[^\w.-]/g, '_')}.md, reply to the overseer in one line, then stop.`

export const STORE_PATH = /plugins[\\/]+store\b/i

export const HANDOFF_ORIGINS = new Set(['composer'])

export const GRANT_ORIGINS = new Set(['sdk'])

export const PUSH_TEXT = (n: number, names: string[], here: string) =>
  `${n} session${n === 1 ? '' : 's'} wait${n === 1 ? 's' : ''} to start in ${names.join(', ')}; type go in the ${here} overseer at the desktop`.slice(0, 190)
