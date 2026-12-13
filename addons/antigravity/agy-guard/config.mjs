// agy-guard settings for this machine, read once from agy-guard.config.json next to this file.
// Fails closed: a missing or invalid file, or a missing, empty or too-wide "work", makes every call refused (the
// judge turns the error below into a refusal that names it).
// The file sits in the guard's own folder, which the guard protects from Antigravity's writes.
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const slash = p => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
export const esc = s => String(s).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
export const HERE = slash(import.meta.dirname)

const file = path.join(import.meta.dirname, 'agy-guard.config.json')
const refuse = why => { throw new Error(`${why}; every Antigravity call is refused until it is fixed (see the add-on README)`) }
let user
try {
  user = JSON.parse(readFileSync(file, 'utf8'))
} catch (e) {
  refuse(e?.code === 'ENOENT' ? `agy-guard.config.json is missing next to the guard (copy agy-guard.config.example.json)` : `agy-guard.config.json is not valid JSON (${e?.message ?? e})`)
}
if (!user || typeof user !== 'object' || Array.isArray(user)) refuse('agy-guard.config.json must hold a JSON object')
const list = k => (Array.isArray(user[k]) ? user[k] : []).map(String)
const home = slash(os.homedir())

export const CONFIG = {
  home,
  // the folder that holds Antigravity's project copies (one sub-folder per project)
  work: slash(user.work),
  // folders the bridge lets Antigravity read (the same list as AGY_BRIDGE_ROOTS)
  bridgeRoots: list('bridgeRoots').map(r => slash(r).toLowerCase()),
  // more folders Antigravity may read with one plain command but never write: [{ "path": "D:/work", "label": "D:\\work" }]
  protect: (Array.isArray(user.protect) ? user.protect : []).map(p => ({ path: slash(p.path).toLowerCase(), label: String(p.label ?? p.path) })),
  // more secret locations: an absolute folder or file, or "*/name" for a file name in any folder
  secretPaths: list('secretPaths').map(p => slash(p).toLowerCase()),
  // more program folders a command may run from
  readZones: list('readZones').map(p => slash(p).toLowerCase()),
  // more drive roots to search for planted hook files (C: and your home are always searched)
  drives: list('drives'),
  audit: process.env.AGY_GUARD_AUDIT || user.audit || `${home}/agy-guard.log`,
  // guard modules to run first: by default the shell-guards mod from this package
  guards: list('guards').length ? list('guards') : [`${home}/.claude/mods/shell-guards/hooks/register.ts`],
  // pushes: the GitHub owner of the private agy- repos, and a pinned gitleaks.exe; empty means pushes stay off
  pushOwner: String(user.pushOwner ?? ''),
  gitleaks: String(user.gitleaks ?? ''),
  gitleaksSha256: String(user.gitleaksSha256 ?? '').toLowerCase(),
}

// the folder Antigravity writes in must be named, absolute, and narrower than a drive root or the home folder
const w = CONFIG.work.toLowerCase()
if (!w) refuse('agy-guard.config.json sets no "work" folder')
if (!path.isAbsolute(CONFIG.work) || /^[a-z]:$/.test(w) || w === home.toLowerCase()) refuse(`"work" must be a project-copies folder, not ${CONFIG.work}`)
for (const g of CONFIG.guards) if (!existsSync(g)) refuse(`guard module not found: ${g}`)
