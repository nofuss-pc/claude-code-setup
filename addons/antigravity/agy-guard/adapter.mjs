import { appendFileSync, existsSync, readdirSync, statSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { loadEngine } from './engine.mjs'
import { PUSH_FORM, pushWhy } from './push.mjs'
import { localConfigWhy, SAFE } from './gitconfig.mjs'
import { CONFIG, esc, HERE } from './config.mjs'

export const WORK = CONFIG.work
const BRIDGE_ROOTS = CONFIG.bridgeRoots

const BRIDGE_SEARCH = /[*?]|\[[^\]]*\]|\s-(?:r|re[a-z]*|dep[a-z]*)\b|--recursive|(?:^|[;&|(\s])rg(?:\.exe)?\b|\bgrep\s+(?:-\S+\s+)*-[a-z]*r|\bfindstr\b[^|;&]*\s\/s\b|\bgit\s+grep\b|\|\s*(?:select-string|sls|findstr|grep|rg)\b/i

export const AUDIT = CONFIG.audit
const HOME = CONFIG.home
const WORK_SHOWN = WORK.replace(/\//g, '\\')
const rxh = (src, f = '') => new RegExp(src.replaceAll('@H@', () => esc(HOME.toLowerCase())).replaceAll('@WS@', () => esc(WORK.toLowerCase().slice(0, -3))).replaceAll('@W@', () => esc(WORK.toLowerCase())), f)
const TEMP_DIR = String(process.env.TEMP || `${HOME}/AppData/Local/Temp`).replace(/\\/g, '/')
const AGENT_DIRS = ['.agents', '_agents', '.agent', '_agent']
const NAME = 'agy-guard'
const END = ' Do not reword or wrap it to get past this rule; if it has to run, the user runs it themselves.'
const TEXT_CAP = 400

const slash = p => String(p ?? '').replace(/\\/g, '/')

export const UNKNOWN = '?:/unknown-path-form'
export const cleanPath = (p, cwd) => {
  let s = slash(p).trim().replace(/^["']|["']$/g, '')
  if (/^(?:microsoft\.powershell\.core\/)?filesystem::(?![a-z]:|\/)/i.test(s)) return UNKNOWN
  s = s.replace(/^(?:microsoft\.powershell\.core\/)?filesystem::/i, '').replace(/^-[a-z]+:(?=\S)/i, '')
  s = s.replace(/^file:\/{2,3}/i, '')
  if (/^\/\/[?.]\//.test(s)) {
    s = s.replace(/^\/\/[?.]\//, '')
    if (/^unc\//i.test(s)) s = `//${s.slice(4)}`
    else if (!/^[a-z]:(?:\/|$)/i.test(s)) return UNKNOWN
  }
  s = s.replace(/^\/\/(?:localhost|127\.0\.0\.1|\[::1\]|\.|\?)\/([a-z])\$(?=\/|$)/i, '$1:')
  s = s.replace(/^\/\/[^/]+\/([a-z])\$(?=\/|$)/i, '$1:')
  if (/^\/\//.test(s)) return UNKNOWN
  s = s.replace(/(?<=[^/:])::?\$[a-z_]+(?=\/|$)/gi, '')
  if (/[$%]|(?:^|\/)\.{3,}\//.test(s)) return UNKNOWN
  s = s.replace(/^\/mnt\/([a-z])(?=\/|$)/i, '$1:').replace(/^\/([a-z])(?=\/|$)/i, '$1:')
  s = s.replace(/^([a-z]:)(?!\/)/i, '$1/')
  if (/^\/(?!\/)/.test(s)) s = slash(cwd || WORK).slice(0, 2) + s
  s = s.replace(/^~(?=\/|$)/, HOME)
  s = s.split('/').map((seg, i) => (i === 0 ? seg : seg.replace(/:.*$/, '').replace(/[. ]+$/, (m, o) => (seg === '.' || seg === '..' ? m : '')))).join('/')
  const abs = /^[a-z]:\//i.test(s) ? s : path.posix.join(slash(cwd || WORK), s)
  return path.posix.normalize(abs).replace(/\/+$/, '') || abs
}

export const realPath = p => {
  let head = p, tail = ''
  for (let i = 0; i < 64; i++) {
    try {
      return slash(realpathSync.native(head)).replace(/\/+$/, '') + tail
    } catch {
      const up = path.posix.dirname(head)
      if (up === head) return p
      tail = `/${path.posix.basename(head)}${tail}`
      head = up
    }
  }
  return p
}
const resolveAll = (p, cwd) => { const c = cleanPath(p, cwd); return [...new Set([c, realPath(c)])].map(x => x.toLowerCase()) }

const PROTECTED = [
  ...CONFIG.protect.map(p => [new RegExp(`^${esc(p.path)}(?:/|$)`), p.label]), [new RegExp(`^${esc(HERE.toLowerCase())}(?:/|$)`), "agy-guard's own folder"],
  [rxh(String.raw`^@H@\/\.claude(?:\.json)?(?:\/|$)`), '~/.claude'],
  [rxh(String.raw`^@H@\/appdata\/roaming\/(?:claude|antigravity[^/]*)(?:\/|$)`), "Claude Desktop's or Antigravity's settings"], [rxh(String.raw`^@H@\/\.ai-bridge(?:\/|$)`), "agy-bridge's job store"], [rxh(String.raw`^@H@\/\.gemini(?:\/|$)`), '~/.gemini'],
  [rxh(String.raw`^@H@\/\.(?:ssh|aws|gitconfig|git-credentials|npmrc|docker|config\/restic)(?:\/|$)`), 'a credential or tool config in your home'],
  [rxh(String.raw`^@H@\/(?:onedrive\/)?documents\/(?:windows)?powershell(?:\/|$)`), 'your PowerShell profile'],
  [rxh(String.raw`^@H@\/\.agsync(?:\/|$)`), "agsync's history"],
  [/(?:^|\/)(?:\.agents?|_agents?)(?:\/|$)/, 'an agent folder (.agents/_agents/.agent/_agent)'],
  [rxh(String.raw`^@W@$|^@WS@[^/]*[*?[][^/]*$|^@W@\/[^/]*[*?[]`), 'the work root itself (every mirror at once)'],

  [rxh(String.raw`^@W@\/(?:hooks\.json|head|config|objects|refs|hooks|packed-refs|commondir|info|worktrees|modules|gitdir)(?:\/|$)`), 'the work root\'s own hook file or git parts'],
  [/(?:^|\/)\.git(?:\/(?:config|config\.worktree|hooks|info|modules|worktrees|commondir|objects\/info))?(?:\/|$)/, "a .git file, config or hook (they point git elsewhere or run code at the next git command)"],
  [/(?:^|\/)\.gemini(?:\/|$)/, "a .gemini folder (Antigravity's own settings, in any folder)"],
  [/(?:^|\/)\.claude(?:\/|$)|(?:^|\/)\.mcp\.json$/, 'a .claude folder or .mcp.json (Claude loads them as you)'],
  [/^\?:\/unknown-path-form(?:\/|$)/, 'a path form the guard cannot place (device, volume or share path)'],
]
const SECRET = [
  /\/[^/]*\.env(?:[.\-~](?!example$|sample$|template$|dist$)[^/]*)?$/, rxh(String.raw`^@H@\/\.gemini\/config\/plugins\/claude-carryover\/hooks\.json`),
  rxh(String.raw`^@H@\/\.gemini\/(?!config\/plugins\/claude-skills(?:\/|$))`),
  rxh(String.raw`^@H@\/\.(?:ssh|aws|kube|android\/adbkey)(?:\/|$)`), /\/\.credentials\.json(?:\.[^/]*)?$/,
  rxh(String.raw`^@H@\/\.claude\.json(?:\.[^/]*)?$`), rxh(String.raw`^@H@\/appdata\/roaming\/(?:gh|github cli|gcloud)(?:\/|$)`), rxh(String.raw`^@H@\/\.config\/(?:gh|gcloud)(?:\/|$)`),
  /\/(?:\.npmrc|\.pypirc|\.netrc|_netrc|\.pgpass|\.envrc)$/, /\/secrets?\.[\w.]+$/, /\/[^/]+\.env$/,
  rxh(String.raw`^@H@\/appdata\/roaming\/(?:claude|antigravity[^/]*)(?:\/|$)`), rxh(String.raw`^@H@\/\.ai-bridge(?:\/|$)`), rxh(String.raw`^@H@\/\.gemini\/config\/mcp_config\.json(?:\.[^/]*)?$`), rxh(String.raw`^@H@\/\.claude\/settings(?:\.local)?\.json(?:\.[^/]*)?$`), rxh(String.raw`^@H@\/appdata\/roaming\/code\/user\/globalstorage(?:\/|$)`),
  /\/user data(?:\/|$)/, ...CONFIG.secretPaths.map(p => p.startsWith('*/') ? new RegExp(`/${esc(p.slice(2))}$`) : new RegExp(`^${esc(p)}(?:/|$)`)),
  rxh(String.raw`^@H@\/\.config\/restic(?:\/|$)`), rxh(String.raw`^@H@\/\.docker\/config\.json$`),
  /\/\.git-credentials$/, /\.keystore$/, /\.jks$/, /\.pem$/, /\.key$/, /\/id_(?:rsa|ed25519|ecdsa|dsa)$/,
]

const protectedHit = (list, own = []) => {
  for (const p of list) {
    const mine = own.some(r => p === r || p.startsWith(`${r}/`))
    for (const [re, what] of PROTECTED) if ((!mine || !re.source.startsWith('^')) && re.test(p)) return what
  }
}
const isSecret = list => list.some(p => SECRET.some(re => re.test(p)))
const underWork = (p, extra) => [WORK, ...extra].some(r => { const x = r.toLowerCase().replace(/\/+$/, ''); return p === x || p.startsWith(`${x}/`) })

const HOME_FORMS = [
  [/\$\(\s*\$env:(?:userprofile|home)\s*\)|\$\{env:(?:userprofile|home)\}|\$env:(?:userprofile|home)\b|%userprofile%|\$\{?home\}?\b|\$env:homedrive\s*\+?\s*\$env:homepath|%homedrive%%homepath%|\[environment\]::getfolderpath\(\s*['"]userprofile['"]\s*\)\s*\+?\s*/gi, HOME],
  [/\$env:appdata\b|\$\{env:appdata\}|%appdata%/gi, `${HOME}/AppData/Roaming`], [/\$env:localappdata\b|\$\{env:localappdata\}|%localappdata%/gi, `${HOME}/AppData/Local`],
  [/\(\s*join-path\s+(\S+?)\s+['"]?([^'")\s]+)['"]?\s*\)/gi, '$1/$2'],
  [/\$env:systemdrive\b|\$\{env:systemdrive\}|%systemdrive%/gi, 'C:'],
  [/\$env:programfiles\b|\$\{env:programfiles\}|%programfiles%/gi, 'C:/Program Files'], [/\$env:(?:temp|tmp)\b|%(?:temp|tmp)%/gi, TEMP_DIR],
  [/\$\(\s*\)/g, ''],
  [/\$\(\s*\$pwd\s*\)|\$\{pwd\}|\$pwd\b|\(\s*(?:get-location|gl|pwd)\s*\)|%cd%/gi, '.'],
]
const normalize = t => {
  let s = t.replace(/`[tnr0abfv]/g, ' ').replace(/[`^]/g, '').replace(/""|''/g, '').replace(/(?<=\w)["'](?=\w)/g, '')

  s = s.replace(/\[([^\]\\/*?[])\]/g, '$1')
  for (const [re, to] of HOME_FORMS) s = s.replace(re, to)
  s = s.replace(/\b(cd|chdir|pushd)(\.{1,2})(?=[\s;&|\\/]|$)/gi, '$1 $2')

  return s.replace(/(?<=[\w~-])\.+(?=[\\/])/g, '').replace(/(?<=[\w~-])\.+(?=[\s;'"&|)]|$)/g, '')
}

const textsOf = (g, command) => {
  const out = new Set()
  let capped = false
  const add = (t, ps, depth) => {
    if (typeof t !== 'string' || out.has(t)) return
    if (out.size >= TEXT_CAP) return void (capped = true)
    out.add(t)
    out.add(normalize(t))
    try { const r = g.reading2?.(t, ps); if (r) out.add(r) } catch {  }
    if (depth >= 3) return
    let found = []
    try { found = g.payloads?.(t, ps) ?? [] } catch { out.add('\0unreadable') }
    for (const p of found) p.failed || p.undecodable ? out.add('\0unreadable') : add(p.text, p.isPowerShell, depth + 1)
  }
  add(command, true, 0)
  add(command, false, 0)
  const texts = [...out]

  return { texts, wordTexts: [...new Set([...texts, ...texts.map(t => t.replace(/["'`^]/g, ''))])], pathTexts: [...new Set(texts.map(normalize))], capped }
}

const CMDPOS = String.raw`(?:^|[;&|(){}\n\x60]|\$\(|(?<=\s)-filepath\s+|\b(?:ba|z|da|k)?sh(?:\.exe)?\s+-c\s+|\b(?:pwsh|powershell)(?:\.exe)?\s+(?:-\w+\s+)*-c(?:ommand)?\s+|\b(?:python[\d.]*|py)(?:\.exe)?\s+-m\s+|\b(?:cmd(?:\.exe)?\s*(?:/[a-z:]+\s*)+|call\s+|start\s+(?:"[^"]*"\s+)?(?:/\w+\s+)*|start-process\b[^;|&\n]*?\s-(?:f\w*|path|pspath)(?::\s*|\s+)|start-process\s+(?:-\w+\s+(?!-)\S+\s+)*|saps\b[^;|&\n]*?\s-(?:f\w*|path|pspath)(?::\s*|\s+)|filename\s*=\s*|saps\s+(?:-\w+\s+(?!-)\S+\s+)*|exec\s+|nohup\s+|sudo\s+|env\s+(?:-\S+\s+)*(?:\w+=\S*\s+)*|wsl(?:\.exe)?\s+(?:(?:-e|--exec|-u\s+\S+|-d\s+\S+|--)\s+)*|time\s+|timeout\s+\S+\s+|xargs\s+(?:-\S+\s+)*|npx\s+(?:-\S+\s+)*|bunx\s+|uvx\s+|pipx\s+run\s+|(?:npm|pnpm)\s+(?:exec|dlx)\s+(?:-\S+\s+)*(?:--\s+)?|yarn\s+dlx\s+))\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:&\s*|\.\s+)?(?:['"][^'"\n]*[\\/]|['"]?(?:[^\s;&|'"\x60]*[\\/])?)`
const word = (re, rule, why) => ({ re: new RegExp(`${CMDPOS}(?:${re})(?:\\.(?:exe|cmd|bat|ps1|com|lnk))*['"]?(?=[\\s;&|)}]|$)`, 'i'), rule, why })

const literal = re => new RegExp(`['"](?:[^'"\\s]*[\\\\/])?(?:${re})(?:\\.exe)?['"]\\s*[,\\])]`, 'i')
const CLOSED = [
  ['ssh|scp|sftp|plink|pscp|putty', 'H1', 'ssh, scp and sftp are closed for Antigravity (they would use your keys).'],
  ['adb|fastboot', 'S1', 'adb and fastboot are closed for Antigravity (they reach your devices).'],
  ['frida[\\w-]*|objection', 'S2', 'Frida is refused for Antigravity.'],
  ['claude|agy|gemini|antigravity', 'R1', 'Antigravity never starts claude, agy or gemini (no recursion).'],
  ['gh|git-credential[\\w-]*|credential-manager[\\w-]*|cmdkey|certutil', 'P3', 'the GitHub CLI, git credential helpers, cmdkey and certutil are closed for Antigravity (they push, print tokens or decode payloads).'],
  ['wmic|invoke-cimmethod|invoke-wmimethod|rundll32|mshta|cscript|wscript|explorer|conhost|forfiles|invoke-item|ii', 'W3', 'this launcher starts other programs out of the guard\'s sight; run the program directly instead.'],
  ['setx|reg|regedit|schtasks|sc\\.exe|mklink|fsutil|icacls|cacls|xcacls|takeown|set-acl|runas|new-service|register-scheduledtask', 'G4', 'persistent settings (environment variables, registry, scheduled tasks, services), links and ACL changes are refused for Antigravity.'],
].map(([re, rule, why]) => ({ ...word(re, rule, why), lit: literal(re), rule, why }))

const GIT_OK = new Set(('add am apply archive bisect blame branch bundle cat-file check-attr check-ignore checkout cherry cherry-pick ' +
  'clean clone commit commit-tree config count-objects describe diff diff-files diff-index diff-tree difftool fetch for-each-ref ' +
  'format-patch fsck gc grep hash-object help init log ls-files ls-remote ls-tree merge merge-base merge-file mktree mv name-rev ' +
  'notes pull range-diff read-tree rebase reflog reset restore rev-list rev-parse revert rm shortlog show show-branch show-ref ' +
  'sparse-checkout stash status submodule switch symbolic-ref tag update-index update-ref var verify-commit verify-pack ' +
  'verify-tag version whatchanged worktree write-tree --version --help -h').split(' '))

const GIT_SAFE_KEY = /^(?:user\.(?:name|email)|color\.[\w.]+|core\.(?:quotepath|autocrlf|safecrlf|eol|filemode|ignorecase|longpaths)|safe\.directory|log\.[\w.]+|commit\.verbose|init\.defaultbranch|advice\.[\w.]+|status\.[\w.]+|diff\.(?:renames|algorithm|colormoved)|merge\.conflictstyle|pull\.(?:rebase|ff)|fetch\.prune|rerere\.enabled|gc\.auto)$/i
const GIT_CONFIG_READ = /^(?:--get|--get-all|--get-regexp|--list|-l|--show-origin|--show-scope|--name-only|get|list)$/i
const SSH_URL = /^(?:(?:git\+)?ssh|ssh\+git):\/\/|^ext::|^[\w.-]+@[\w.-]+:|^[a-z][\w.-]+:(?![\\/]{2})(?=[\w~./])/i
const VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--exec-path', '--super-prefix'])
const words = s => (s.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? []).map(w => w.replace(/^["']|["']$/g, ''))

const gitWhy = text => {
  const re = new RegExp(`${CMDPOS}git(?:\\.exe)?['"]?(?=\\s|$)`, 'gi')
  for (const m of text.matchAll(re)) {
    const rest = text.slice(m.index + m[0].length).split(/[;&|\n]/)[0]
    const args = words(rest)
    if (args.some(a => /^[$@(]|^%\w+%|^!\w+!/.test(a))) return 'a git command with a computed argument'
    let i = 0
    while (i < args.length && args[i].startsWith('-') && !GIT_OK.has(args[i])) {
      const a = args[i], key = a.split('=')[0]
      if (/^-c./.test(a)) {
        if (!GIT_SAFE_KEY.test(a.slice(2).split('=')[0])) return `git -c ${a.slice(2).split('=')[0]}`
        i += 1
        continue
      }
      if (key === '-c' || key === '--config-env') {
        const v = key === '-c' ? args[i + 1] ?? '' : a.slice(a.indexOf('=') + 1)
        if (!GIT_SAFE_KEY.test(v.split('=')[0])) return `git ${key} ${v.split('=')[0]}`
        i += key === '-c' ? 2 : 1
      } else if (/^--(?:git-dir|work-tree|namespace|exec-path|super-prefix)(?:=|$)/.test(a)) return `git ${key} (it points git at another repo or work tree)`
      else i += VALUE_OPTS.has(key) && !a.includes('=') ? 2 : 1
    }
    const sub = (args[i] ?? '').toLowerCase()
    if (!sub) continue
    if (['push', 'remote', 'credential', 'send-email', 'request-pull', 'daemon', 'http-backend', 'instaweb'].includes(sub)) return `git ${sub}`
    if (!GIT_OK.has(sub)) return `git ${sub} (not a git command Antigravity may run; aliases are refused)`
    const after = args.slice(i + 1)
    if (after.some(a => SSH_URL.test(a))) return `git ${sub} over ssh (it would use your ssh key)`
    if (['fetch', 'clone', 'pull', 'ls-remote', 'archive', 'submodule', 'init'].includes(sub) && after.some(a => /^--(?:upload-pack|receive-pack|exec|template|config|separate-git-dir)\b|^-u$/.test(a))) return `git ${sub} with an option that runs a program or sets config`

    if ((sub === 'rebase' && after.some(a => /^--exec(?:=|$)|^-[a-z]*x/i.test(a))) || (sub === 'bisect' && after[0] === 'run') ||
        (sub === 'difftool' && after.some(a => /^(?:-x|--extcmd)(?:=|$)|^-x./.test(a))) || (sub === 'grep' && after.some(a => /^(?:-O|--open-files-in-pager)/.test(a))) ||
        (['clone', 'fetch', 'pull', 'submodule', 'worktree'].includes(sub) && after.some(a => /^-c$|^-c.|^--config(?:=|$)/.test(a))))
      return `git ${sub} with an option that runs a command or sets config`
    const positional = after.filter(a => !a.startsWith('-'))
    const firstPos = after.findIndex(a => !a.startsWith('-'))
    const configRead = after.slice(0, firstPos < 0 ? after.length : firstPos).some(a => /^(?:--get|--get-all|--get-regexp|--get-urlmatch|--list|-l)$/.test(a)) || /^(?:get|list)$/i.test(positional[0] ?? '')
    if (sub === 'config' && !configRead) {
      if (after.some(a => /^--(?:global|system|file|blob)$|^-f$/.test(a))) return 'git config outside the mirror (--global, --system, --file)'
      const key = positional.find(a => !/^(?:set|unset|unset-all|replace-all|add|rename-section|remove-section|edit)$/i.test(a))
      if (after.some(a => /^--(?:edit|rename-section|remove-section)$|^-e$/.test(a)) || /^(?:edit|rename-section|remove-section)$/i.test(positional[0] ?? '')) return 'git config editing whole sections'
      if (key && (!GIT_SAFE_KEY.test(key) || !SAFE.test(key))) return `git config ${key} (a key outside the allow list would lock this mirror's git)`
    }
    if (sub === 'submodule' && /\bforeach\b/i.test(rest)) return 'git submodule foreach'
    if ((sub === 'worktree' && /\b(?:add|move|repair)\b/i.test(rest)) || (sub === 'submodule' && /\badd\b/i.test(rest))) return `git ${sub} add/move (it would lock this mirror's git; ask Claude)`

    const longOpt = (a, ...opts) => /^--[\w-]{2,}/.test(a) && opts.some(o => o.startsWith(a.split('=')[0].toLowerCase()))
    if (['grep', 'diff'].includes(sub) && after.some(a => longOpt(a, '--no-index', '--untracked', '--no-exclude-standard'))) return `git ${sub} over untracked, ignored or outside files (it prints ignored secrets)`
    if (sub === 'archive' && after.some(a => /^--remote/.test(a))) return 'git archive --remote'
  }
  return undefined
}
const ENV_SET = /\$env:(?:GIT_\w+|NODE_OPTIONS|NODE_PATH|PATH|PATHEXT|PSModulePath|\w*_OPTIONS|AGY_GUARD\w*|SHELL_GUARDS\w*)\s*\+?=|(?:^|[\s;&|])(?:export\s+|set\s+["']?)?(?:GIT_\w+|NODE_OPTIONS|NODE_PATH|AGY_GUARD\w*)=|(?:set-item|si|new-item|ni|sc|set-content)\s+(?:-path\s+)?env:|\[(?:system\.)?environment\]::setenvironmentvariable|\bGIT_CONFIG_(?:PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)\b/i
const REGISTRY = /\b(?:hkcu|hklm|hkey_[a-z_]+|registry)::?|\b(?:new|set|remove)-itemproperty\b|\.setaccesscontrol\s*\(|-used\w*|\busedefaultcredentials\b|--(?:proxy-)?(?:ntlm|negotiate|anyauth)\b|\bnew-item\s+[^;|&]*-itemtype\s+(?:symboliclink|junction|hardlink)/i

const COMPUTED = /(?:^|[;&|(\n{])\s*(?:&|\.)\s*[$(]|(?:^|[;&|(\n{])\s*\$\{?\w+\}?(?=\s+(?!in\b|-)[^\s=+\-*/|;.])|(?:^|[;&|(\n{]|\s)(?:iex|invoke-expression|invoke-command|icm|start-job|scriptblock\]::create)\b|frombase64string|\bbase64\s+(?:-d|--decode)\b|start-process\s+(?:-\w+\s+\S+\s+)*(?:-filepath\s+)?[($]|(?:^|[;&|(\n{])\s*["']\$(?!env:(?:programfiles|systemroot|windir|temp|tmp|localappdata|appdata|userprofile)\b)|%\w+%\s|![\w:~,-]+!|\[char\]|getfolderpath|setcurrentdirectory|['"]\s*-f\s+['"(]|\b(?:set-alias|new-alias|sal|nal)\b|gitdir:|\brg\b[^;|&\n]*\s--pre\b|\.parent\b|createsubdirectory|\[(?:system\.)?io\.(?:path|directory|directoryinfo|file|fileinfo)\]::|%\w+%(?=\w)|\bcall\s+%|\|\s*(?:cmd|powershell|pwsh|bash|sh|zsh|python[\d.]*|py|node|perl|ruby|php)(?:\.exe)?\b(?!\s+-(?:-?version|v|h|-help)\b)|\b(?:cmd|powershell|pwsh|bash|sh|python[\d.]*|node)(?:\.exe)?\s*<|process\]::start|\.startinfo\b|system\.diagnostics\.process|\|\s*(?:set-location|sl|cd|push-location|pushd)\b/i

const INLINE_CODE = /\b(?:python[\d.]*|py|pythonw|node|deno|bun|ruby|perl|php|pwsh|powershell)(?:\.exe)?\s+(?:-\S+\s+)*?(?:-c|-e|--eval|-p|--print|-command|-r)\s+[\s\S]*\b(?:open|write\w*|mkdir\w*|makedirs|rename\w*|chdir|remove|unlink|rmtree|copy\w*|move|subprocess|child_process|exec\w*|spawn\w*|system|popen|eval|fromcharcode|chr|codecs|__import__|require|import|shutil|pathlib|fs\.|startfile|replace|getattr|setattr|__builtins__|globals|binding|dlopen)\s*[.(]/i

const JOINED = /(['"])([^'"\n]*)\1(?:\s*\+\s*(['"])[^'"\n]*\3)+/g
const SENSITIVE = /ssh|scp|adb|fastboot|frida|\bgh\b|git|push|remote|credential|claude|gemini|\bagy\b|\.?_?agents?\b|hooks|\.aws|\.env|f:[\\/]|c:[\\/]|users/i
const joinedSensitive = t => [...t.matchAll(JOINED)].some(m => SENSITIVE.test(m[0].match(/(['"])([^'"\n]*)\1/g).map(q => q.slice(1, -1)).join('')))

const PATH_TOKEN = /(?:(?:microsoft\.powershell\.core\\)?filesystem::[^\s'"`;|&<>(){},]*|(?:(?<![\w/\\.~:-])|(?<=-[A-Za-z][\w-]*:))[\\/](?![\\/])[^\s'"`;|&<>(){},]*|\\\\[?.]\\|\/\/[?.]\/|\\\\[\w.\[\]:-]+\\|(?<![\w/])\/mnt\/[a-z]\/|(?<![\w/.~-])\/[a-z]\/|(?<![\w/.-])(?:filesystem::)?[a-z]:)[^\s'"`;|&<>(){},]*|(?:\.{1,2}[\\/]|[\w~.-]+[\\/])[^\s'"`;|&<>(){},]*|(?<=[\s'"(=,:]|^)(?:\.agents?|_agents?|\.git|\.claude(?:\.json)?|\.gemini|\.ssh|\.aws|\.{1,2})(?=[\s'"`;|&)},]|$)/gi
const CD = /(?:^|[;&|(\n])\s*(?:cd|chdir|pushd|set-location|sl|push-location)(?:\s+(?:-(?:path|literalpath)\s+)?|(?=[\\/.]))['"]?([^'";&|\n]+?)['"]?\s*(?=$|[;&|\n])/gi

const GLUED = /(?<=\s)-{1,2}[A-Za-z][\w-]*[:=]?([a-z]:[\\/][^\s'"`;|&<>(){},]*)/gi
const QUOTED = /(['"])((?:[a-z]:|\.{1,2})?[\\/][^'"\n]*|[^'"\n\s]+[\\/][^'"\n]*)\1/gi
const READ_ARGS = String.raw`(?:[^;&|<>\x60$(){}\n]|\$(?=["'\s]|$))*`
const PLAIN_READ = new RegExp(String.raw`^(?![^\n]*(?:--output|--out-file|-outfile|\s-o\s|\s-o\S|tee))\s*(?:get-content|gc|cat|type|select-string|sls|test-path|get-childitem|gci|ls|dir|get-item|gi|get-filehash|resolve-path|rg|grep|head|tail|more|wc|git\s+(?:log|ls-files|status|diff|show|grep|blame|rev-parse|describe|shortlog))\b${READ_ARGS}` +
  String.raw`(?:\|\s*(?:select-object|select|select-string|sls|sort-object|sort|measure-object|measure|format-\w+|out-string|out-host|head|tail|grep|findstr|wc|more|uniq)\b${READ_ARGS})*$`, 'i')
const AGSYNC_REFRESH = new RegExp(String.raw`^\s*python(?:\.exe)?\s+` + esc(HOME.replace(/\//g, '\\')) + String.raw`\\\.claude\\agsync\\agsync\.py\s+push\s+[\w.-]+\s*$`, 'i')

const TEMP = TEMP_DIR
const READ_ZONES = ['c:/program files', 'c:/program files (x86)', 'c:/windows', 'c:/programdata/chocolatey', `${HOME}/appdata/local/programs`,
  `${HOME}/appdata/roaming/npm`, `${HOME}/appdata/local/microsoft/winget`, `${HOME}/appdata/local/microsoft/windowsapps`,
  `${HOME}/.cargo/bin`, `${HOME}/scoop`, 'c:/python313', 'c:/python314', ...CONFIG.readZones].map(z => z.toLowerCase())
const NULL_ZONES = ['/dev/null', 'nul']
const inZone = (p, zones) => zones.some(z => p === z || p.startsWith(`${z}/`))

const programsOf = (text, cwd) => text.split(/[;&|\n]+/).flatMap(seg => {
  const m = /^\s*(?:[&.]\s*)?(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(seg)
  const tok = m && (m[1] ?? m[2] ?? m[3])
  return tok && /[\\/:]/.test(tok) ? resolveAll(tok, cwd) : []
})

const argsOnly = text => text.split(/([;&|\n]+)/).map((s, i) => i % 2 ? s : s.replace(/^(\s*(?:[&.]\s*)?)(?:"[^"]+"|'[^']+'|\S+)/, '$1 ')).join('')

const INSTALL = new RegExp(`${CMDPOS}(?:(?:pip[\\d.]*|pipx|winget|choco|cinst|cup|scoop|msiexec|rustup(?:-init)?|corepack|install-(?:module|package|script|psresource|packageprovider)|add-appxpackage)(?:\\.exe|\\.cmd|\\.bat|\\.ps1)?['"]?(?=\\s|$)` +
  `|(?:npm|pnpm|yarn|bun)(?:\\.exe|\\.cmd|\\.ps1)?['"]?\\s+(?:(?:-\\S+\\s+)*(?:global|link|ln|unlink|set|(?:config|c)\\s+(?:set|delete|rm|edit|fix))(?=\\s|$)|(?:[^;&|\\n]*?\\s)?(?:-g|--global|--location[= ]?global)(?=\\s|$))` +
  `|(?:cargo|go|gem|deno)(?:\\.exe|\\.cmd)?['"]?\\s+install(?=\\s|$)|dotnet(?:\\.exe)?['"]?\\s+(?:tool\\s+(?:install|update)|new\\s+install|workload\\s+install)(?=\\s|$)` +
  `|uv(?:\\.exe)?['"]?\\s+(?:pip|tool)(?=\\s|$)|code(?:-insiders)?(?:\\.exe|\\.cmd)?['"]?\\s+[^;&|\\n]*--install-extension)|\\b(?:python[\\d.]*|py)(?:\\.exe)?\\s+-mpip\\b`, 'i')

const WILD_CMD = new RegExp(`${CMDPOS}(?![\\x24{}])(?![?%](?:\\s|$))[^\\s;&|'"\\x60=]*[*?\\[\\]{}~\\u0080-\\uffff]`)

const blankArgs = t => t.replace(/(?<=\s)(?<!(?:^|[;&|({]|(?:^|[;&|({])\s*[&.])\s*)("[^"]*"|'[^']*')/g, '""')

const argTexts = t => { const b = blankArgs(t); return [b, b.replace(/["'\x60^]/g, '')] }

const SAFE_TYPE = /\[(?:system\.)?(?:math|int|long|double|decimal|string|char|bool|datetime|timespan|guid|version|regex|convert)\](?=::|\$)/gi
const wildView = t => t.replace(SAFE_TYPE, 'TYPE').replace(/([@%\w])\{([^{}]*)\}/g, '$1;$2;')

const LAUNCH_INSTALL = /\b(?:start-process|saps|start)\b[\s\S]*?(?<![\w-])(?:pip[\d.]*|pipx|winget|choco|cinst|cup|scoop|msiexec|rustup(?:-init)?|corepack|install-(?:module|package|script|psresource|packageprovider)|add-appxpackage)(?:\.exe|\.cmd|\.bat|\.ps1)?(?![\w-])/i
const GIT_DASHED = new RegExp(`${CMDPOS}git-[^\\s;&|'"\\x60]+['"]?(?=\\s|$)`, 'i')
const AGENT_NAMES = [...AGENT_DIRS, 'hooks.json']
const globHitsAgent = text => [...text.matchAll(/[^\s'"`;|&<>(){},]*[*?][^\s'"`;|&<>(){},]*/g)].some(m => {
  const base = slash(m[0]).split('/').pop()
  if (!/^[._][a-z]/i.test(base)) return false
  const re = new RegExp(`^${base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i')
  return AGENT_NAMES.some(n => re.test(n))
})

const cdDirs = (text, cwd) => {
  const dirs = [cwd]
  for (const m of text.matchAll(CD)) dirs.push(/[$([{@%]/.test(m[1]) ? UNKNOWN : cleanPath(m[1], dirs[dirs.length - 1]))
  return dirs.slice(1)
}

const pathsOf = (raw, cwd) => {
  let text = raw.replace(/file:\/{2,3}(?=[a-z]:)/gi, '').replace(/\b[a-z][\w+.-]*:\/\/\S+/gi, ' ')
  const dirs = [cwd]
  for (const m of text.matchAll(CD)) dirs.push(/[$([{@%]/.test(m[1]) ? UNKNOWN : cleanPath(m[1], dirs[dirs.length - 1]))
  const toks = []
  for (const m of text.matchAll(QUOTED)) toks.push(m[2])
  for (const m of text.matchAll(GLUED)) toks.push(m[1])
  text = text.replace(QUOTED, ' ')
  for (const m of text.matchAll(PATH_TOKEN)) {
    const tok = m[0].replace(/^-[\w]+:/, '')
    if (/^\/[^/\\]*$/.test(tok)) {
      const before = text.slice(0, m.index), cmdWord = (before.split(/[;&|\n({]/).pop().trim().replace(/^[&.]\s*/, '').split(/\s+/)[0] ?? '').replace(/^[\w.]+\\/, '')
      if (!/[*?[]/.test(tok) && !/>\s*$/.test(before) && !/^[a-z]+-[a-z]+$/i.test(cmdWord) && !existsSync(`${slash(cwd).slice(0, 2)}${tok}`)) continue
    }
    toks.push(tok)
  }
  const out = []
  for (const tok of toks)
    for (const d of /^(?:filesystem::)?[a-z]:|^\\\\|^\/\/|^\/mnt\/|^\/[a-z]\/|^file:/i.test(tok) ? [cwd] : dirs) out.push(...resolveAll(tok, d))
  return out
}

const gitRawWhy = (text, cwd, mirror) => {
  if (/\.\.(?=[\\/"'\s]|$)/.test(text)) return 'a git command with .. (a parent folder)'
  if (/~[\\/]/.test(text)) return 'a git command with ~/ (your home)'
  if (/\\\\|(?<!:)\/\//.test(text)) return 'a git command with \\\\ or // (a share or rooted path)'
  for (const m of text.matchAll(/[a-z]:(?:\\|\/(?!\/))[^\s"'`;|&<>()]*/gi))
    for (const p of resolveAll(m[0], cwd)) if (!inZone(p, NULL_ZONES) && !inZone(p, [mirror.replace(/\/+$/, '')])) return `a git command naming ${p}, outside this mirror`
}

const gitPathWhy = (text, cwd, mirror, pushOnly = false) => {
  const re = new RegExp(`${CMDPOS}git(?:\\.exe)?['"]?(?=\\s|$)`, 'gi')
  for (const m of text.matchAll(re)) {
    const rest = text.slice(m.index + m[0].length).split(/[;&|\n]/)[0]
    if (/(?:^|\s)--no-i/i.test(rest)) return 'git --no-index (it compares files outside the repo)'
    const ws = words(rest), skip = new Set()
    if (ws.some(a => /^(?:push|send-pack|lfs)$/i.test(a))) return 'git push, send-pack or lfs (Antigravity does not push)'
    if (pushOnly) continue

    const msgSub = ws.some(a => /^(?:commit|tag|merge|notes|stash)$/i.test(a))
    ws.forEach((a, i) => { if ((msgSub && /^(?:-m|--message)$/.test(a) || /^(?:--grep|--author)$/.test(a)) && !/^-/.test(ws[i + 1] ?? '-')) skip.add(i + 1) })

    const parts = a => (msgSub && /^-m[^-]/.test(a)) || /^--(?:message|grep|author)=[^-]/.test(a) ? []
      : /^-[^-]/.test(a) ? [...a.slice(1)].map((_, k) => a.slice(1 + k)).flatMap(x => x.split('=')) : a.split('=')
    for (const w0 of ws.filter((_, i) => !skip.has(i)).flatMap(parts)) {
      if (!w0 || /^[a-z][\w+.-]*:\/\//i.test(w0) && !/^file:/i.test(w0)) continue
      const w = w0.replace(/^file:\/{2,3}/i, '').replace(/^(?![a-z]:)[^\\/:]+:(?=[^\\/])/i, '')
      if (/^-/.test(w) || !/[\\/:~]|^\.\.?$/.test(w)) continue
      for (const p of resolveAll(w, cwd)) if (!inZone(p, NULL_ZONES) && !inZone(p, [mirror.replace(/\/+$/, '')])) return `git naming ${p}, outside this mirror`
    }
  }
}

const WATCHER_STOP = new RegExp([
  String.raw`\b(?:stop-process|spps|taskkill|tskill|pkill|killall)\b`, String.raw`(?<![\w.$-])kill(?![\w-])`, String.raw`\.(?:kill|terminate)\s*\(`,
  String.raw`\bwmic\b[^\n]*\bprocess\b[^\n]*\b(?:delete|terminate)\b`, String.raw`\binvoke-(?:cim|wmi)method\b[^\n]*\bterminate\b`, String.raw`\bremove-(?:ciminstance|wmiobject)\b`,
  String.raw`\b(?:stop|disable|unregister|set)-scheduledtask\b`, String.raw`\bschtasks(?:\.exe)?\b[^\n]*[/-](?:change|end|delete)\b`, String.raw`\bschedule\.service\b`,
].join('|'), 'i')
const commandRules = (g, command, cwd, own = [], root = WORK) => {
  const { texts, wordTexts, pathTexts, capped } = textsOf(g, command)
  if (capped) return { rule: 'W', kind: 'too-many-readings', why: `${NAME}: this command unwraps into more readings than the guard checks (${TEXT_CAP}), so it is refused. Split it into plain commands.` }
  if (texts.includes('\0unreadable')) return { rule: 'W', kind: 'unreadable', why: `${NAME}: part of this command is built at run time or encoded and cannot be read, so it is refused.${END}` }

  for (const t of texts) {
    if (LAUNCH_INSTALL.test(t)) return { rule: 'G2', kind: 'installer', why: `${NAME} rule G2: an installer started through Start-Process, saps or start is refused for Antigravity.` }
    if (argTexts(t).some(x => INSTALL.test(x))) return { rule: 'G2', kind: 'installer', why: `${NAME} rule G2: installers and tools that write outside the mirrors (npm -g/link/config, pip, cargo/go/gem/deno install, winget, choco, scoop, rustup, dotnet tool/new install, code --install-extension, Install-Module, msiexec) are refused for Antigravity. Ask Claude.` }
    if (argTexts(t).some(x => WILD_CMD.test(wildView(x)))) return { rule: 'W2', kind: 'wild-command', why: `${NAME} rule W2: a command word with a wildcard (gi?.exe) runs whatever it matches; write the program name out.` }
  }
  for (const t of wordTexts) {
    for (const r of CLOSED) if (r.re.test(t) || r.lit.test(t)) return { rule: r.rule, kind: 'word', why: `${NAME} rule ${r.rule}: ${r.why}` }
    if (GIT_DASHED.test(t)) return { rule: 'P1', kind: 'git-dashed', why: `${NAME} rule P1: git's dashed programs (git-lfs and the like) are refused for Antigravity.` }
    if (INLINE_CODE.test(t)) return { rule: 'W4', kind: 'inline-code', why: `${NAME} rule W4: inline interpreter code that writes files, runs programs or builds names (python -c, node -e) is refused for Antigravity; put it in a script file in your mirror and run that.` }
  }
  for (const t of texts) {
    if (COMPUTED.test(t) || joinedSensitive(t)) return { rule: 'W2', kind: 'computed', why: `${NAME} rule W2: a command word built at run time (a variable or expression called, iex, decoded text fed to a shell) is refused for Antigravity; write the command out plainly.` }
    const git = gitWhy(t) ?? (literal('git').test(t) && /\b(?:push|remote|credential|config)\b|['"]-c['"]/i.test(t) ? 'git push, remote or config through a launcher API' : undefined)
    if (git) return { rule: 'P1', kind: 'git', why: `${NAME} rule P1/A2: ${git} is refused for Antigravity (no pushes, remotes, credentials, aliases or code-running config until its own agy- repos are set up).` }
    if (WATCHER_STOP.test(t)) return { rule: 'G4', kind: 'watcher-stop', why: `${NAME} rule G4: Antigravity does not stop processes or change scheduled tasks; ask Claude or the user.` }
    if (ENV_SET.test(t)) return { rule: 'G4', kind: 'env', why: `${NAME} rule G4: setting GIT_*, NODE_*, PATH or persistent environment variables is refused for Antigravity (they redirect git or load code into later processes).` }
    if (REGISTRY.test(t)) return { rule: 'G4', kind: 'registry', why: `${NAME} rule G4: registry writes and links are refused for Antigravity.` }
  }
  const mirror = gitRoots([cwd], root)[0] ?? realPath(cwd).toLowerCase()

  const strip = x => [x, x.replace(/["'\x60^]/g, '')]
  const MSG = /(\b(?:commit|tag|merge|notes|stash)\b[^;&|\n]*?\s(?:-m|--message)(?:\s+|=)?|\s--(?:grep|author)(?:\s+|=))("[^"]*"|'[^']*'|[^\s"'-][^\s"']*)/gi
  for (const t of [...new Set(texts.flatMap(strip))]) {
    const pw = gitPathWhy(t, cwd, mirror, true)
    if (pw) return { rule: 'P1', kind: 'git-push-word', why: `${NAME} rule P1: ${pw} is refused for Antigravity.` }
  }
  const gitTexts = [...new Set(texts.map(x => x.replace(MSG, '$1""')).flatMap(strip))]
  if ([command, ...texts].some(t => new RegExp(`${CMDPOS}git(?:\\.exe)?['"]?(?=\\s|$)`, 'i').test(t) || wordTexts.some(w => /(?<![.\w])git\b/i.test(w)))) {
    const raw = [command, ...texts].map(t => gitRawWhy(t, cwd, mirror)).find(Boolean)
    if (raw) return { rule: 'G3', kind: 'git-raw', why: `${NAME} rule G3: ${raw} is refused for Antigravity (git commands are read as raw text).` }
  }
  for (const t of gitTexts) {
    const gp = gitPathWhy(t, cwd, mirror)
    if (gp) return { rule: 'G3', kind: 'git-outside', why: `${NAME} rule G3: ${gp} is refused for Antigravity (it can print files outside the mirror, secrets included).` }
  }
  for (const t of wordTexts) {
    const gp = undefined
    if (gp) return { rule: 'G3', kind: 'git-outside', why: `${NAME} rule G3: ${gp} is refused for Antigravity (it can print files outside the mirror, secrets included).` }
    const git = gitWhy(t)
    if (git) return { rule: 'P1', kind: 'git', why: `${NAME} rule P1/A2: ${git} is refused for Antigravity (no pushes, remotes, credentials, aliases or code-running config until its own agy- repos are set up).` }
  }
  for (const t of pathTexts) {
    if (AGSYNC_REFRESH.test(t)) continue
    const ps = pathsOf(t, cwd)
    const filters = [...t.matchAll(/\s-(?:fi\w*|inc\w*)\s+['"]?([^\s'",;|]+)/gi)].map(m => m[1])
    if ((isSecret(ps) || filters.some(f => /\.env\b|\.pem$|\.key$|\.keystore$|\.jks$|id_(?:rsa|ed25519)|credential|secret|\.npmrc|\.netrc/i.test(f))) && !/^\s*(?:test-path|get-filehash)\b/i.test(t))
      return { rule: 'G3', kind: 'secret-path', why: `${NAME} rule G3: this command names a secret file (.env, ~/.ssh, ~/.aws, keys, keystores, credentials); Antigravity never reads, copies or moves one.` }

    if (/(?:^|[\s'"(=,:])(?:\\\\|\/\/)(?![?.][\\/][a-z]:)[^\s\\/'"]+[\\/]/i.test(t.replace(/\b(?:https?|ftp|wss?|git|ssh):\/\/\S*|\bfile:\/\/(?:\/?[a-z]:|localhost\/)\S*/gi, ' '))) return { rule: 'G2', kind: 'share', why: `${NAME} rule G2: network share paths (\\\\host\\share) are refused for Antigravity, reads included (they send your Windows login to that host).` }
    if (/\$profile\b/i.test(t) && !PLAIN_READ.test(t)) return { rule: 'G2', kind: 'profile', why: `${NAME} rule G2: your PowerShell profile is not Antigravity's to change.` }
    if (PLAIN_READ.test(t)) {

      const wide = /[*?]|\[[^\]]*\]/.test(t) || /\s-(?:r|re[a-z]*|dep[a-z]*)\b|--recursive|^\s*rg\b|\bgrep\s+(?:-\S+\s+)*-[a-z]*r|^\s*(?:get-childitem|gci|dir|ls)\b[^|]*\|\s*(?:select-string|sls|findstr|grep|rg)\b/i.test(t)
      if (wide && (ps.length ? ps : [cwd.toLowerCase()]).some(p => !underWork(p, [TEMP, ...own])))
        return { rule: 'G3', kind: 'wide-read', why: `${NAME} rule G3: a wildcard, recursive or piped read outside your mirrors is refused (it can return secrets); read named files one at a time, or search inside ${WORK_SHOWN}.` }
      continue
    }
    if (globHitsAgent(t)) return { rule: 'G2', kind: 'glob', why: `${NAME} rule G2: a wildcard here could name an agent folder or hooks.json; write the name out.` }
    const hit = protectedHit(ps, own)
    if (hit) return { rule: 'G2', kind: 'protected-root', why: `${NAME} rule G2: this command names ${hit}, which Antigravity may only read with one plain read command (Get-Content, cat, dir, rg) and never write; your versions live in your mirror under ${WORK_SHOWN}.` }

    const progs = new Set(programsOf(t, cwd))
    const outside = ps.find(p => !underWork(p, [TEMP, ...own]) && !inZone(p, NULL_ZONES) && !(inZone(p, READ_ZONES) && progs.has(p))) ??
      pathsOf(argsOnly(t), cwd).find(p => inZone(p, READ_ZONES))
    if (outside) return { rule: 'G2', kind: 'outside-mirrors', why: `${NAME} rule G2: this command names ${outside}, outside your mirrors under ${WORK_SHOWN}. Antigravity works only there (other folders: one plain read command at most).` }
  }
  return undefined
}

const RUNS_FILE = [
  /(?:^|[;&|(]\s*)(?:&\s*|\.\s+)?(\.{0,2}[\\/][^\s;&|'"()]+|[\w.-]+\.(?:ps1|psm1|bat|cmd|sh|py|js|mjs|cjs|ts|vbs))(?=\s|$|[;&|)])/gi,
  /\b(?:python[\d.]*|py|pythonw|node|deno\s+run|bun|tsx|ts-node|bash|sh|zsh|pwsh|powershell|perl|ruby|php|cscript|wscript)(?:\.exe)?\s+(?:-(?:file|f)\s+)?(?:-\S+\s+)*(['"]?)([^\s;&|'"-][^\s;&|'"]*)\1/gi,
  /\bcmd(?:\.exe)?\s+\/[ck]\s*"?([^\s";&|]+)/gi,
]
const scriptFiles = (command, cwd) => {
  const files = new Set()
  for (const re of RUNS_FILE) for (const m of command.matchAll(re)) files.add(cleanPath(m[m.length - 1], cwd))

  if (/\b(?:npm|pnpm|yarn|bun|npx|pnpx|bunx)(?:\.cmd|\.exe|\.ps1)?\b|\bnode(?:\.exe)?\b[^;&|\n]*\s--run\b/i.test(command)) files.add(cleanPath('package.json', cwd))
  return [...files]
}
const fileWhy = (g, command, cwd, root) => {
  for (const f of scriptFiles(command, cwd)) {
    let text
    try { if (!underWork(realPath(f).toLowerCase(), [root]) || statSync(f).size > 512 * 1024) continue; text = readFileSync(f, 'utf8') } catch { continue }
    let lines = text.split(/\r?\n/)
    if (/\.json$/i.test(f)) try { lines = stringsOf(JSON.parse(text).scripts ?? {}).map(([, v]) => v) } catch {  }
    for (const line of lines) {
      const r = line.trim() && !/^\s*(?:#|\/\/|rem\b|::)/i.test(line) && commandRules(g, line, cwd)
      if (r) return { rule: 'W5', kind: `file-${r.rule}`, why: `${NAME} rule W5: ${f} would run something Antigravity may not run directly: ${r.why}` }
    }
  }
}

const WALK_MAX = 20000
const GITMODULES_SSH = /^\s*url\s*=\s*["']?(?:(?:git\+)?ssh:|ext::|[\w.-]+@[\w.-]+:|[a-z][\w.-]+:(?!\/\/))/im

const gitRoots = (dirs, root) => {
  const out = new Set()
  for (const d of dirs) {
    if (String(d).toLowerCase().startsWith(UNKNOWN)) return [UNKNOWN]
    const l = slash(d).replace(/\/+$/, '').toLowerCase(), r = root.toLowerCase()
    if (l === r) out.add(r)
    else if (l.startsWith(`${r}/`)) out.add(`${r}/${l.slice(r.length + 1).split('/')[0]}`)
  }
  return [...out]
}
const gitTreeWhy = roots => {
  let n = 0
  const visit = (d, top) => {
    if (++n > WALK_MAX) return `the workspace has more than ${WALK_MAX} folders, more than the guard reads before git runs`
    let es
    try { es = readdirSync(d, { withFileTypes: true }) } catch (e) { return top && e.code === 'ENOENT' ? undefined : `${d} could not be read (${e.code})` }
    const names = new Set(es.map(e => e.name.toLowerCase()))

    if (/(?:^|\/)\.git$/i.test(d) || (/\/\.git\//i.test(d) && names.has('config')) || (names.has('head') && (names.has('objects') || names.has('commondir')))) {
      let hooks = []
      try { hooks = readdirSync(`${d}/hooks`).filter(x => !x.endsWith('.sample')) } catch {  }
      if (hooks.length) return `${d} has git hooks (${hooks.slice(0, 3).join(', ')}), which run at the next git command`
      const w = localConfigWhy(d)
      if (w) return `the git folder ${d}: ${w}`
    }
    if (names.has('.gitmodules')) {
      let gm = ''
      try { gm = readFileSync(`${d}/.gitmodules`, 'utf8') } catch (e) { return `${d}/.gitmodules could not be read (${e.code})` }
      if (GITMODULES_SSH.test(gm)) return `${d}/.gitmodules has a submodule URL over ssh`
    }
    for (const e of es) {
      const p = `${d}/${e.name}`
      if (e.name.toLowerCase() === '.git' && !e.isDirectory()) return `${p} is a file or link (it points git at another folder)`
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) { const r = visit(p, false); if (r) return r }
    }
  }
  for (const r of roots) {
    if (r === UNKNOWN) return 'git would run in a folder the guard cannot place'
    const w = visit(r, true)
    if (w) return w
  }
}

const isDir = p => { try { return statSync(p).isDirectory() } catch { return false } }

export const plantedHookFiles = (input, root = WORK, extra = [HOME, 'C:', ...CONFIG.drives], now = Date.now()) => {
  const dirs = new Set()
  const addDir = d => { if (d) dirs.add(slash(d).replace(/\/+$/, '')) }
  for (const w of input.workspacePaths ?? []) addDir(w)
  let c = slash(input.cwd ?? '').replace(/\/+$/, '')
  while (c && c.toLowerCase().startsWith(root.toLowerCase())) { addDir(c); const up = c.replace(/\/[^/]*$/, ''); if (up === c) break; c = up }
  addDir(root)
  for (const d of extra) addDir(d)
  try { for (const e of readdirSync(root)) if (isDir(`${root}/${e}`)) addDir(`${root}/${e}`) } catch {  }
  const found = []
  for (const d of dirs) for (const a of AGENT_DIRS) {
    const f = `${d}/${a}/hooks.json`
    try { if (existsSync(f)) found.push(f) } catch { found.push(f) }
  }
  return found
}

const READ_ONLY_TOOLS = new Set(['view_file', 'read_file', 'view_file_outline', 'view_code_item', 'list_dir', 'list_directory', 'grep_search',
  'find_by_name', 'find', 'find_all_references', 'code_search', 'codebase_search', 'search_web', 'read_url_content', 'command_status',
  'read_terminal', 'view_content_chunk', 'read_notebook', 'read_resource', 'list_resources', 'retrieve_memory', 'retrieve_content',
  'list_browser_pages', 'read_browser_page', 'capture_browser_screenshot', 'capture_browser_console_logs', 'browser_get_dom',
  'list_network_requests', 'browser_list_network_requests', 'browser_get_network_request', 'trajectory_search', 'tool_search',
  'internal_search', 'ask_question', 'notify_user', 'exit_plan_mode', 'task_boundary', 'wait', 'checkpoint', 'generate_image'])
const RISKY_TOOL = /notebook|execute|exec|shell|terminal|run|python|sql|deploy|command|script|eval|bash|powershell|cmd|task|swarm|subagent|schedule|workflow|send|publish|upload|install|restart|set_?up|firebase|applet|blaze|rpc|agency|workspace_api|clipboard|javascript|extension|mcp|dak|bigquery|data_agent|cloud/i
const SHELL_TOOLS = /^(?:run_command|shell_exec|execute_command|run_shell_command)$/i

const SCRIPT_FILE = /\.(?:ps1|psm1|bat|cmd|sh|bash|py|js|mjs|cjs|ts|vbs|wsf|json|gradle|kts|groovy|mk)$|(?:^|[\\/])(?:[^\\/.]+|makefile|dockerfile)$/i

const CONTENT_SEARCH = new Set(['grep_search', 'codebase_search'])

const stringsOf = (v, key = '', out = []) => {
  if (typeof v === 'string') out.push([key, v])
  else if (Array.isArray(v)) v.forEach(x => stringsOf(x, key, out))
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) stringsOf(x, k, out)
  return out
}
const PATHISH_KEY = /path|file|target|dir|dest|source|uri|cwd|folder|include|glob|pattern|location|^(?:to|dst|name|from|out|output|new\w*|old\w*)$/i
const looksLikePath = s => /^(?:[a-z]:|\\\\|\/\/|\/mnt\/|\/[a-z]\/|file:|~[\\/]|\.{1,2}[\\/])|[\\/]/i.test(s) && !/\s{2,}|\n/.test(s) && s.length < 1024

const audit = (tool, rule, kind, rawPath) => {
  const field = typeof rawPath === 'string' ? ` pathSha256=${createHash('sha256').update(rawPath).digest('hex')}` : ''
  try { appendFileSync(AUDIT, `${new Date().toISOString()} ${String(tool ?? '?').replace(/[^\w.:-]/g, '_').slice(0, 80)} ${rule} ${kind}${field}\n`) } catch {  }
}

const HEARTBEAT = `${HERE}/watcher.heartbeat`
export const STALE_MS = 30_000
const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/

export const stampWhy = (file, now = Date.now()) => {
  let text
  try { text = readFileSync(file, 'utf8').trim() } catch (e) { return e?.code === 'ENOENT' ? 'missing' : 'unreadable' }
  const t = STAMP.test(text) ? Date.parse(text) : NaN
  if (!Number.isFinite(t)) return 'unreadable'
  if (t > now + 5_000) return 'future'
  if (now - t > STALE_MS) return 'stale'
}

export const bridgeMarked = env => { const v = String(env?.AI_BRIDGE_DEPTH ?? '').trim(); return v !== '' && v !== '0' }
const REMOTE_WORD = /(?<![.\w-])(?:ssh|scp|sftp|adb|fastboot|gh)(?:\.exe)?(?![\w.-])/i
const insideOf = (p, d) => p === d || p.startsWith(`${d}/`)

export const decide = async (input, { root = WORK, remotesFile, pushExt, pushOpen = false, heartbeat = HEARTBEAT, env = process.env } = {}) => {
  const tc = input?.toolCall ?? {}
  const tool = String(tc.name ?? '')
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {}
  const lc = Object.fromEntries(Object.entries(args).map(([k, v]) => [k.toLowerCase(), v]))
  const refuse = (rule, kind, why, rawPath) => (audit(tool, rule, kind, rawPath), { why, rule, kind })

  const down = stampWhy(heartbeat)
  if (down)
    return refuse('G4', 'watcher-down', `${NAME}: the watcher is not running; nothing runs until it is back (its heartbeat is ${down}). The user: start the scheduled task agy-hook-watcher, or sign out and back in. Claude: look at agy-guard.log and the task.`)

  const planted = plantedHookFiles(input, root)
  if (planted.length)
    return refuse('G1', 'planted-hook-file', `${NAME} rule G1: a hooks.json sits in an agent folder (${planted.length} found). It can switch this guard off, so every call is refused until the user or Claude removes it. Tell the user.`)

  if (/claude[-_]?bridge|claude_job|ask_claude/i.test(tool)) return refuse('Q1', 'claude-bridge', `${NAME}: claude-bridge is closed for Antigravity (an omitted model can run on Fable).`)

  if (/^manage_?task$/i.test(tool)) {
    const action = String(lc.action ?? '').toLowerCase().replace(/[_\s-]/g, '')
    const typed = Object.entries(lc).filter(([k]) => /input|text|keys|data/.test(k)).map(([, v]) => String(v ?? ''))
    if (action.includes('input') || action.includes('send') || action.includes('write') || typed.length) {
      if (typed.length === 1 && typed[0].trim().toLowerCase() === 'exit') return undefined
      return refuse('T1', 'send-input', `${NAME}: typing input into a running program is refused (it can be split over calls or typed into an interpreter, which no guard reads). Run each command with run_command instead.`)
    }
    return undefined
  }

  const baseCwd = slash(input.cwd ?? (input.workspacePaths ?? [])[0] ?? root)

  const ws = (input.workspacePaths ?? []).map(w => cleanPath(w, root).toLowerCase())
  const bridgeDir = ws.length === 1 && !underWork(ws[0], [root]) && BRIDGE_ROOTS.some(r => ws[0] === r || ws[0].startsWith(`${r}/`)) && ws[0] !== UNKNOWN ? ws[0] : undefined
  const own = bridgeDir ? [bridgeDir] : []
  const marked = bridgeMarked(env)

  const ownWs = ws.length === 1 && ws[0] !== UNKNOWN ? [ws[0], realPath(ws[0]).toLowerCase()] : []
  if (SHELL_TOOLS.test(tool)) {
    const command = lc.commandline ?? lc.command ?? lc.cmd

    const extraKey = Object.keys(lc).find(k => !['commandline', 'command', 'cmd', 'cwd', 'waitmsbeforeasync', 'toolsummary', 'bypasssandbox', 'safetoautorun', 'blocking'].includes(k))
    if (extraKey || [lc.commandline, lc.command, lc.cmd].filter(x => x !== undefined).length > 1)
      return refuse('E', 'unknown-arg', `${NAME}: ${tool} with an argument the guard does not read (${extraKey ?? 'two command keys'}) is refused.`)
    if (typeof command !== 'string') return refuse('E', 'no-command', `${NAME}: ${tool} without a readable command line is refused.`)
    if (lc.cwd !== undefined && typeof lc.cwd !== 'string') return refuse('E', 'cwd-type', `${NAME}: ${tool} with a Cwd that is not a path is refused.`)
    const cwd = typeof lc.cwd === 'string' ? cleanPath(lc.cwd, baseCwd) : baseCwd
    if (cwd.toLowerCase().startsWith(UNKNOWN)) return refuse('G2', 'cwd-share', `${NAME} rule G2: a share, device or variable path as Cwd is refused.`)
    const realCwd = realPath(cwd).toLowerCase()

    const outsideCwd = !underWork(realCwd, [root]) || bridgeDir || /(?:^|\/)(?:\.agents?|_agents?|\.gemini)(?:\/|$)|(?:^|\/)\.git(?:\/|$)/.test(realCwd)
    if (outsideCwd && !PLAIN_READ.test(normalize(command)))
      return refuse('G2', 'cwd', `${NAME} rule G2: outside your mirrors under ${WORK_SHOWN} (or inside an agent, .gemini or .git folder) Antigravity runs only one plain read command (git log, git status, Get-Content, dir, rg).`)

    if (bridgeDir && BRIDGE_SEARCH.test(normalize(command)))
      return refuse('G3', 'bridge-search', `${NAME} rule G3: in a workspace under a bridge root, content searches (recursive, wildcard or piped) are refused; read named files instead.`)
    const { call, guard } = await loadEngine({ cwd, id: input.conversationId, model: input.modelName })

    const readings = [command, ...textsOf(guard, command).wordTexts]
    const gitWord = readings.some(t => /(?<![.\w])git|\bscalar\b/i.test(t))

    if (marked && !ownWs.some(d => insideOf(realCwd, d)))
      return refuse('B1', 'marker-cwd', `${NAME} rule B1: an agy-bridge job runs commands only inside its own workdir.`)
    if (marked && (gitWord || readings.some(t => /(?<![.\w-])tig(?:\.exe)?(?![\w.-])/i.test(t)))) return refuse('B1', 'marker-git', `${NAME} rule B1: an agy-bridge job runs no git (roots change); the result comes back through Claude's review.`)
    if (marked && readings.some(t => REMOTE_WORD.test(t))) return refuse('B1', 'marker-remote', `${NAME} rule B1: an agy-bridge job never uses ssh, scp, sftp, gh or the phone tools.`)
    if (bridgeDir && gitWord) return refuse('G2', 'bridge-git', `${NAME} rule G2: no git in a workspace under a bridge root; read named files instead.`)

    for (const shell of ['PowerShell', 'Bash']) {
      const { result, reached } = await call({ tool: shell, command })
      if (result?.deny !== undefined) return refuse('shell-guards', shell, String(result.deny))
      if (shell === 'PowerShell' && reached && reached.command !== command)
        return refuse('shell-guards', 'rewrite', `${NAME}: Claude's guard would run this as: ${reached.command}\nRun that form instead.`)
    }

    if (gitWord) {

      const dirs = [cwd, ...[...normalize(command).matchAll(/\bgit(?:\.exe)?\b[^;&|\n]*?\s-C\s*(['"]?)([^\s'";&|]+)\1/gi)].map(m => cleanPath(m[2], cwd)), ...cdDirs(normalize(command), cwd)]
      const gw = gitTreeWhy(gitRoots(dirs, root))
      if (gw) return refuse('G5', 'git-repo', `${NAME} rule G5: git commands are refused here: ${gw}. Tell the user; Claude removes it after a look.`)
    }
    if (PUSH_FORM.test(command) && bridgeDir) return refuse('P1', 'bridge-push', `${NAME} rule P1: an agy-bridge job never pushes.`)

    if (PUSH_FORM.test(command) && !pushOpen) return refuse('P1', 'push-off', `${NAME} rule P1: Antigravity does not push. Claude pushes after review.`)
    if (PUSH_FORM.test(command)) {
      const why = pushWhy(command, cwd, root, remotesFile, pushExt)
      return why ? refuse('A1', 'push', `${NAME} rule A1: this push is refused: ${why}.`) : undefined
    }
    const r = commandRules(guard, command, cwd, own, root) ?? fileWhy(guard, command, cwd, bridgeDir ?? root)
    return r ? refuse(r.rule, r.kind, r.why) : undefined
  }

  const strs = stringsOf(args)
  const pathArgs = strs.filter(([k, s]) => PATHISH_KEY.test(k) || looksLikePath(s))
  const paths = pathArgs.flatMap(([, s]) => resolveAll(s, baseCwd))
  const rawOf = p => pathArgs.find(([, s]) => resolveAll(s, baseCwd).includes(p))?.[1]
  if (paths.includes(UNKNOWN)) return refuse('G3', 'unknown-path', `${NAME} rule G3: ${tool} names a path form the guard cannot place (a variable, device, volume or share path); use a plain path in your mirror.`)
  const extra = [input.artifactDirectoryPath].filter(Boolean).map(p => realPath(cleanPath(p, root)))
  const secretPaths = paths.filter(p => !extra.some(x => p.startsWith(`${x.toLowerCase()}/`)))
  const sshAws = strs.find(([, s]) => /(?:^|[\\/*])\.(?:ssh|aws)(?:[\\/*:]|$)/i.test(s))
  if (isSecret(secretPaths) || sshAws)
    return refuse('G3', 'secret-path', `${NAME} rule G3: ${tool} on a secret file (.env, ~/.ssh, ~/.aws, keys, keystores, credentials, Antigravity's own store) is refused, as Claude's Read denies are.`,
      rawOf(secretPaths.find(p => isSecret([p]))) ?? sshAws?.[1])

  const selfStore = paths.find(p => rxh(String.raw`^@H@\/\.gemini(?:\/|$)`).test(p) && !underWork(p, extra.map(x => x.toLowerCase())) && !rxh(String.raw`^@H@\/\.gemini\/config\/plugins\/claude-skills(?:\/|$)`).test(p))
  if (selfStore) return refuse('G3', 'self-store', `${NAME} rule G3: ${tool} on Antigravity's own store (~/.gemini) is refused, except your artifact folder and the skills.`)
  if (bridgeDir && CONTENT_SEARCH.has(tool)) return refuse('G3', 'bridge-search', `${NAME} rule G3: ${tool} in a workspace under a bridge root is refused (it can return a project's .env); read named files instead.`)
  if (CONTENT_SEARCH.has(tool)) {
    const outside = paths.find(p => !underWork(p, [root, ...extra, ...own]))
    if (outside) return refuse('G3', 'search-outside', `${NAME} rule G3: ${tool} outside your mirrors is refused (it returns file contents, secrets included); search inside ${WORK_SHOWN}.`)
  }
  if (READ_ONLY_TOOLS.has(tool)) return undefined

  if (marked && paths.length) {
    const out = paths.find(p => !ownWs.some(d => insideOf(p, d)))
    if (out !== undefined || !ownWs.length)
      return refuse('B1', 'marker-write', `${NAME} rule B1: an agy-bridge job writes only inside its own workdir.`, rawOf(out ?? paths[0]))
  }
  if (bridgeDir && paths.length) return refuse('G2', 'bridge-readonly', `${NAME} rule G2: in a workspace under a bridge root Antigravity only reads and searches; writes there are Claude's.`, rawOf(paths[0]))

  if (RISKY_TOOL.test(tool) && !/^(?:edit_notebook|file_change|write_blob)$/i.test(tool))
    return refuse('M7', 'unknown-risky-tool', `${NAME}: ${tool} may run code or reach other systems; it stays closed until you add it to the guard's tool list.`)

  if (paths.length) {
    const hit = protectedHit(paths, own)
    const outside = paths.find(p => !underWork(p, [root, ...extra, ...own]))
    if (hit || outside)
      return refuse('G2', 'write-path', `${NAME} rule G2: ${tool} on ${hit ?? outside} is refused: Antigravity writes only in its mirrors under ${WORK_SHOWN}, never in an agent folder, a .git config or hook, or its own settings.`,
        rawOf(hit ? paths.find(p => protectedHit([p], own)) : outside))
    const content = strs.filter(([k]) => /content|code|text|replacement|diff|patch/i.test(k)).map(([, s]) => s).join('\n')
    const targets = strs.filter(([k]) => PATHISH_KEY.test(k)).map(([, s]) => s)
    if (content && targets.some(s => /(?:^|[\\/])\.gitmodules$/i.test(s.trim())) && /^\s*url\s*=\s*["']?(?:(?:git\+)?ssh:|ext::|[\w.-]+@[\w.-]+:|[a-z][\w.-]+:(?!\/\/))/im.test(content))
      return refuse('P1', 'gitmodules-ssh', `${NAME} rule P1: a submodule URL over ssh would use your ssh key at the next submodule update.`)
    if (content && targets.some(s => SCRIPT_FILE.test(s.trim()))) {
      const { guard } = await loadEngine({ cwd: baseCwd })

      let lines = content.split(/\r?\n/)
      if (targets.some(s => /\.json$/i.test(s.trim()))) try { lines = stringsOf(JSON.parse(content)).map(([, v]) => v) } catch {  }
      for (const line of lines) {
        const r = line.trim() && commandRules(guard, line, baseCwd)
        if (r) return refuse(r.rule, `script-${r.kind}`, `${NAME}: this script would run something Antigravity may not run directly. ${r.why}`)
      }
    }
    return undefined
  }
  if (RISKY_TOOL.test(tool)) return refuse('M7', 'unknown-risky-tool', `${NAME}: ${tool} is not on the guard's list and may run code or reach other systems; it stays closed until you add it to the guard's tool list.`)
  audit(tool, 'inventory', 'unknown-tool')
  return undefined
}

export const _internals = { CLOSED, CMDPOS, gitWhy, normalize, pathsOf, PLAIN_READ }
