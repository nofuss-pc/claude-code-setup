import { readFileSync, lstatSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { localConfigWhy } from './gitconfig.mjs'
import { CONFIG } from './config.mjs'

export const PUSH_FORM = /^\s*git(?:\.exe)?\s+push(?:\s+(?:-u|--set-upstream))?(?:\s+origin)?(?:\s+(?![0-9a-f]{7,40}(?::|\s*$))[A-Za-z0-9][A-Za-z0-9._/-]*(?::[A-Za-z0-9][A-Za-z0-9._/-]*)?)?\s*$/
const REMOTES = new URL('./push-remotes.json', import.meta.url)
const OWNER = CONFIG.pushOwner
const HERE = fileURLToPath(new URL('.', import.meta.url))

const lower = p => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const real = p => { try { return lower(realpathSync.native(p)) } catch { return lower(p) } }
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:GIT_|GITLEAKS_)/i.test(k)))
const run = (argv, timeout = 20_000) => spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout, windowsHide: true, env: cleanEnv() })

export const gitleaksArgs = root => ['git', root, '--redact', '--no-banner', '--log-opts=--all -m', '--exit-code', '1',
  '--config', `${HERE}gitleaks.toml`, '--gitleaks-ignore-path', `${HERE}gitleaks-ignore`, '--ignore-gitleaks-allow']

export const GITLEAKS = CONFIG.gitleaks
export const GITLEAKS_SHA256 = CONFIG.gitleaksSha256
export const gitleaksPinned = (file = GITLEAKS, want = GITLEAKS_SHA256) => {
  if (!file || !want) return false
  try { return createHash('sha256').update(readFileSync(file)).digest('hex') === want } catch { return false }
}

export const LIVE = {
  gh: (...args) => run(['gh', ...args]),
  gitleaks: argv => gitleaksPinned() ? run([GITLEAKS, ...argv], 90_000) : { status: 2, error: new Error('gitleaks.exe does not match its pinned hash') },
}

export const nearestGit = cwd => {
  let d = lower(cwd)
  for (let i = 0; i < 64 && d; i++) {
    try { lstatSync(`${d}/.git`); return `${d}/.git` } catch {  }
    const up = d.replace(/\/[^/]*$/, '')
    if (up === d || !up.includes('/')) return undefined
    d = up
  }
}

export const pushWhy = (command, cwd, work, remotesFile = REMOTES, ext = LIVE) => {
  if (!PUSH_FORM.test(command)) return 'only `git push [-u] [origin] [<branch>[:<branch>]]`, as one plain command, is allowed'
  let remotes
  try { remotes = JSON.parse(readFileSync(remotesFile, 'utf8')) } catch { return 'push-remotes.json is missing or unreadable' }
  const rel = lower(cwd).startsWith(`${lower(work)}/`) ? lower(cwd).slice(lower(work).length + 1) : undefined
  const mirror = rel?.split('/')[0]
  const entry = mirror && Object.entries(remotes).find(([k]) => k.toLowerCase() === mirror)
  if (!entry) return `this folder is not a mirror with its own agy- repo (${mirror ?? cwd})`
  const [name, url] = entry
  const root = `${work}/${name}`
  const redirecting = Object.keys(process.env).find(k => /^GIT_(?:SSH\w*|PROXY_COMMAND|CONFIG\w*|DIR|WORK_TREE|COMMON_DIR|EXEC_PATH|ASKPASS|TEMPLATE_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|ALLOW_PROTOCOL|PROTOCOL_FROM_USER)$/i.test(k))
  if (redirecting) return `${redirecting} is set in the environment (it can redirect a push)`
  try { if (!lstatSync(`${root}/.git`).isDirectory()) return 'the mirror\'s .git is not a plain folder' } catch { return 'the mirror has no .git folder' }
  const used = nearestGit(cwd)
  if (!used || real(used) !== real(`${root}/.git`)) return `git would push from ${used ?? 'no repo'}, not the mirror's own .git (a repo inside the mirror pushes elsewhere)`
  const own = localConfigWhy(`${root}/.git`)
  if (own) return `the mirror's ${own}`

  const git = (...a) => run(['git', `--git-dir=${root}/.git`, `--work-tree=${root}`, ...a])
  const cfg = git('config', '--list', '--show-origin')
  if (cfg.status !== 0) return 'git config could not be read'
  const lines = cfg.stdout.split(/\r?\n/).filter(Boolean).map(l => l.slice(l.indexOf('\t') + 1))
  const keys = lines.map(l => [l.slice(0, l.indexOf('=')).toLowerCase(), l.slice(l.indexOf('=') + 1)])
  const bad = keys.find(([k]) => /^url\.|\.pushurl$|^include|^remote\.pushdefault$|^branch\..*\.pushremote$|^push\.|^remote\.origin\.(?:push|mirror|receivepack|uploadpack)$/.test(k))
  if (bad) return `git config has ${bad[0]}, which can redirect a push`
  const remoteNames = new Set(keys.filter(([k]) => /^remote\.[^.]+(?:\.[^.]+)*\.url$/.test(k)).map(([k]) => k))
  if (remoteNames.size !== 1 || !remoteNames.has('remote.origin.url')) return 'the mirror must have exactly one remote, origin'
  const urls = keys.filter(([k]) => k === 'remote.origin.url').map(([, v]) => v)
  if (urls.length !== 1 || urls[0] !== url) return `origin is not exactly ${url}`
  const resolved = git('ls-remote', '--get-url', 'origin')
  if (resolved.status !== 0 || resolved.stdout.trim() !== url) return 'origin does not resolve to exactly the listed URL'
  const src = /\s([A-Za-z0-9][A-Za-z0-9._/-]*)(?::[^\s]*)?\s*$/.exec(command.replace(/^\s*git(?:\.exe)?\s+push(?:\s+(?:-u|--set-upstream))?(?:\s+origin)?/, ' '))?.[1]
  if (src) {
    const full = git('rev-parse', '--symbolic-full-name', src)
    if (full.status !== 0 || !/^refs\/heads\/\S+$/.test(full.stdout.trim())) return `${src} is not a branch (only branches are pushed, never a raw commit)`
  }

  const repo = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url)?.[1]
  if (!repo || !repo.startsWith(`${OWNER}/agy-`)) return `the listed remote is not a ${OWNER || '(pushOwner not set)'} agy- repo`
  const view = ext.gh('repo', 'view', repo, '--json', 'visibility,owner')
  let v
  try { v = JSON.parse(view.stdout) } catch { return 'gh could not confirm the repo is private' }
  if (v.visibility !== 'PRIVATE' || v.owner?.login !== OWNER) return `${repo} is not a private ${OWNER} repo`
  const actions = ext.gh('api', `repos/${repo}/actions/permissions`)
  try { if (JSON.parse(actions.stdout).enabled !== false) return `GitHub Actions are not off on ${repo}` } catch { return 'gh could not confirm Actions are off' }

  const leaks = ext.gitleaks(gitleaksArgs(root))
  if (leaks.error || leaks.status !== 0) return `gitleaks did not come back clean (${leaks.error ? leaks.error.message || 'error or timeout' : `exit ${leaks.status}`})`
  return undefined
}
