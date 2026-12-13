import type { EngineInterface, Register } from 'claude-code'

import { FABLE, SESSION_MODEL_OK } from './fable-matcher'
import { HOME as PATHS_HOME, UNKNOWN, cleanPath as shellPath, normalize, realPathAsync, setHome } from './paths'
import { fa3Caught, fa3Why } from './fa3'

const NAME = 'shell-guards'

const CMD = String.raw`(?:(?:^|[;&|(\n\x60]|\$\(|--)\s*(?:(?:sudo|doas|exec|nohup|command)\s+(?:-\S+\s+)*)*|\bssh\b[^;|&\n]*\s['"]?|\b(?:ba|z)?sh\s+-c\s+['"])`

const ENV_CMD = CMD.replace('[;&|(\\n\\x60]', String.raw`[;&\n\x60]|\|\|`)

const closeParen = (s: string, i: number) => {
  let depth = 1
  let quote = ''
  for (; i < s.length; i++) {
    const c = s[i]!
    if (quote) {
      if (c === quote) quote = ''
      else if (c === '\\' && quote === '"') i++
    } else if (c === "'" || c === '"') quote = c
    else if (c === '(') depth++
    else if (c === ')' && !--depth) return i
  }
  return -1
}

const liveOnly = (body: string) => {
  const out = body.replace(/[^\n]/g, ' ').split('')
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\') {
      i++
      continue
    }
    const tick = body[i] === '`'
    if (!tick && !body.startsWith('$(', i)) continue
    let end = tick ? body.indexOf('`', i + 1) : closeParen(body, i + 2)
    if (end < 0) end = body.length - 1
    for (let j = i; j <= end; j++) out[j] = body[j]!
    i = end
  }
  return out.join('')
}

const heredocs = (command: string) => {
  tick()
  type Doc = { line: string; at: number; live: boolean; delim: string; strip: boolean; from: number; to: number }
  const lines = command.split('\n')
  const docs: Doc[] = []
  const pending: Doc[] = []
  lines.forEach((line, n) => {
    const open = pending[0]
    if (open) {
      const bare = line.replace(/\r$/, '')
      if ((open.strip ? bare.replace(/^\t+/, '') : bare) !== open.delim) return
      open.to = n
      pending.shift()
      if (pending[0]) pending[0].from = n + 1
      return
    }
    for (const m of line.matchAll(/(?<!<)<<(-?)\s*(\\?)(['"]?)([\w.-]+)\3/g)) {

      const from = pending.length ? lines.length : n + 1
      const doc = { line, at: m.index, live: !m[2] && !m[3], delim: m[4]!, strip: m[1] === '-', from, to: lines.length }

      if (docs.length >= HEREDOC_CAP) throw new TooManyHeredocs()
      docs.push(doc)
      pending.push(doc)
    }
  })
  return docs
}

const maskHeredocs = (command: string, isData: (line: string, at: number) => boolean, keepLive = true) => {
  tick()
  const lines = command.split('\n')
  for (const doc of heredocs(command)) {
    if (doc.from >= doc.to || !isData(doc.line, doc.at)) continue
    const text = lines.slice(doc.from, doc.to).join('\n')
    const masked = doc.live && keepLive ? liveOnly(text) : text.replace(/[^\n]/g, ' ')
    lines.splice(doc.from, doc.to - doc.from, ...masked.split('\n'))
  }
  return lines.join('\n')
}

export const expandedHeredocs = (command: string) => {
  const lines = command.split('\n')
  return heredocs(command)
    .filter(doc => doc.live)
    .map(doc => ({ line: doc.line, at: doc.at, body: lines.slice(doc.from, doc.to).join('\n') }))
}

const stagesAt = (line: string, at: number) => {
  const pipe = /(?<!\|)\|(?!\|)/
  const left = line.slice(0, at).split(/;|&&|\|\||\$\(|\(/).pop()!
  const right = line.slice(at).split(/;|&&|\|\||\)/)[0]!
  return (left + right).split(pipe).slice(left.split(pipe).length - 1)
}

const writtenFile = (line: string, at: number) => {
  const stages = stagesAt(line, at)
  if (!stages.every(s => /^\s*(?:sudo\s+)?(?:cat|tee)\b/.test(s))) return undefined
  for (const s of stages) {
    const file =
      /^\s*(?:sudo\s+)?tee\s+(?:-\S+\s+)*['"]?(?!\/dev\/)((?:\\.|[^\s;&|<>'"\\-])(?:\\.|[^\s;&|<>'"\\])*)/.exec(s)?.[1] ??
      /(?<![<>&\d])>>?(?!&)\s*['"]?(?!\/dev\/(?:stdout|stderr|tty)\b)((?:\\.|[^\s;&|<>'"\\])+)/.exec(s)?.[1]
    if (file) return file
  }
  return undefined
}

const runsFile = (command: string, file: string) => {
  const base = file.split('/').pop()!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (!base) return false
  return new RegExp(
    String.raw`(?:\b(?:ba|z)?sh|\bsource|\bpython\d*|\bnode|\bpwsh|\bpowershell(?:\.exe)?|(?:^|[\s;&|])\.)\s+(?:-\S+\s+)*\S*${base}\b|\./${base}\b`,
  ).test(command)
}

const COMMIT_MESSAGE = /\bgit\b[^;&|\n]*\bcommit\b[^;&|\n]*?(?:-[A-Za-z]*m\s*["']?\$\(\s*cat\s+|-[A-Za-z]*F\s*-\s+|--file[= ]-\s+)$/

export const maskWrites = (command: string, keepLive = true) =>
  maskHeredocs(
    command,
    (line, at) => {
      if (COMMIT_MESSAGE.test(line.slice(0, at))) return true
      const file = writtenFile(line, at)
      return file !== undefined && !runsFile(command, file)
    },
    keepLive,
  )

const maskData = (command: string) =>
  maskHeredocs(command, (line, at) => !stagesAt(line, at).some(s => /^\s*(?:sudo\s+)?(?:ba|z)?sh\b/.test(s)))

const blankQuotes = (s: string, escape: string) => {
  let out = ''
  let quote = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (c === escape && quote !== "'" && i + 1 < s.length) {
      out += quote ? '  ' : c + s[i + 1]
      i++
    } else if (quote) {
      if (c === quote) quote = ''
      out += c === '\n' ? '\n' : ' '
    } else if (c === "'" || c === '"') {
      quote = c
      out += ' '
    } else out += c
  }
  return out
}

const simpleCommands = (s: string) => {
  tick()
  const spans: [number, number][] = []
  let quote = ''
  let start = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (c === '\\' && quote !== "'") i++
    else if (quote) {
      if (c === quote) quote = ''
    } else if (c === "'" || c === '"') quote = c
    else if (';&|\n'.includes(c)) {
      spans.push([start, i])
      start = i + 1
    }
  }
  spans.push([start, s.length])
  return spans
}

const blankArgs = (s: string, isPowerShell: boolean) => {
  const out = s.split('')
  let quote = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (!quote) {
      if (c === '\\') i++
      else if (c === "'" || c === '"') {
        quote = c
        out[i] = ' '
      }
    } else if (quote === '"' && ((c === '`' && !isPowerShell) || s.startsWith('$(', i))) {
      const end = c === '`' ? s.indexOf('`', i + 1) : closeParen(s, i + 2)
      i = end < 0 ? s.length : end
    } else {
      if (c === quote) quote = ''
      else if (quote === '"' && (c === '\\' || (c === '`' && isPowerShell)) && i + 1 < s.length) out[i++] = ' '
      if (s[i] !== '\n') out[i] = ' '
    }
  }
  return out.join('')
}

const VAR_ONLY = /^\s*\$(?:env:)?\w+(?:\.(?!(?:Length|Count)\s*$)\w+)*\s*$/i

const blankLiteralAndCaptured = (s: string, isPowerShell: boolean) => {
  const out = s.split('')
  let quote = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (quote === "'") {
      if (c === "'") quote = ''
      out[i] = ' '
    } else if (c === (isPowerShell ? '`' : '\\')) i++
    else if ((c === '`' && !isPowerShell) || s.startsWith('$(', i)) {
      let end = c === '`' ? s.indexOf('`', i + 1) : closeParen(s, i + 2)
      if (end < 0) end = s.length - 1
      if (c !== '`' && VAR_ONLY.test(s.slice(i + 2, end))) continue
      for (let j = i; j <= end; j++) out[j] = ' '
      i = end
    } else if (c === "'" && !quote) {
      quote = c
      out[i] = ' '
    } else if (c === '"') quote = quote ? '' : c
  }
  return out.join('')
}

const PRINTS = /^\s*(?:echo|printf|print|Write-Host|Write-Output)\b/i
const blankCaptured = (s: string) => {
  let out = s
  for (let i = 0; i < s.length; i++) {
    const tick = s[i] === '`'
    if (!tick && !s.startsWith('$(', i)) continue
    const start = i + (tick ? 1 : 2)
    const end = tick ? s.indexOf('`', start) : closeParen(s, start)
    if (end < start) break
    const before = s.slice(0, i)
    const words = before.split(/[;&|\n]/).pop()!
    if (/\w+=["']?$/.test(before) || (words.trim() && !PRINTS.test(words)))
      out = out.slice(0, start) + ' '.repeat(end - start) + out.slice(end)
    if (tick) i = end
  }
  return out
}

const blankCapturedQ = (s: string) => {
  const spans = simpleCommands(s)
  let out = s
  for (let i = 0; i < s.length; i++) {
    const tick = s[i] === '`'
    if (!tick && !s.startsWith('$(', i)) continue
    const start = i + (tick ? 1 : 2)
    const end = tick ? s.indexOf('`', start) : closeParen(s, start)
    if (end < start) break
    const before = s.slice(0, i)
    const words = s.slice(spans.findLast(([a]) => a <= i)?.[0] ?? 0, i)
    if (/\w+=["']?$/.test(before) || (words.trim() && !PRINTS.test(words)))
      out = out.slice(0, start) + ' '.repeat(end - start) + out.slice(end)
    if (tick) i = end
  }
  return out
}
const capturedBoth = (s: string) => {
  const a = blankCaptured(s)
  const b = blankCapturedQ(s)
  if (a === b) return a
  let out = ''
  for (let i = 0; i < s.length; i++) out += a[i] !== s[i] && b[i] !== s[i] ? a[i] : s[i]
  return out
}

const TRACING: readonly RegExp[] = [
  /(?<![\w.-])(?:ba|z|k)?sh\s+-[A-Za-z]*x/,
  /\bset\s+-[A-Za-z]*x/,
  /-o\s+xtrace\b/,
  /\bSet-PSDebug\s+-Trace\s+[12]\b/i,
]

const SECRET_NAME_WORD = /^(?:token|secret|pass|password|passwd|key|apikey|auth|credentials?|private|bearer|pat)$|(?:token|secret|password|passwd)$/
const isSecretName = (name: string) =>
  name
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[_\W\d]+/)
    .some(w => SECRET_NAME_WORD.test(w))

type Hit = { index: number; 0: string }

const ENV_ITEM = /\b(?:Get-ChildItem|gci|ls|dir|Get-Item|gi|Get-Content|gc|cat|type)\s+(?:-(?:Literal)?Path\s+)?['"]?env:[\\/]?([\w*?]+)['"]?(?=\s*(?:$|[;)}\n]|\|(?!\s*(?:Measure-Object|measure|Out-Null)\b)))/gim

const CMD_WORDS = ['sudo', 'doas', 'exec', 'nohup', 'command']
const cmdPrefixed = (re: RegExp, keyword: RegExp, seps: string, orOr: boolean) => {
  const sticky = new RegExp(re.source, `${re.flags}y`)
  const key = new RegExp(keyword.source, 'my')
  const anyKey = new RegExp(keyword.source, 'm')
  const word = (c: string | undefined) => c !== undefined && /\w/.test(c)
  const quote = (c: string | undefined) => c === "'" || c === '"'
  return {
    exec: (t: string): Hit | null => {
      if (!anyKey.test(t)) return null
      const n = t.length
      const ws = new Uint8Array(n + 1)
      for (let i = 0; i < n; i++) ws[i] = /\s/.test(t[i]!) ? 1 : 0
      const W = new Int32Array(n + 1)
      const nextWs = new Int32Array(n + 1)
      const nextStop = new Int32Array(n + 1)
      W[n] = nextWs[n] = nextStop[n] = n
      for (let i = n - 1; i >= 0; i--) {
        W[i] = ws[i] ? W[i + 1]! : i
        nextWs[i] = ws[i] ? i : nextWs[i + 1]!
        nextStop[i] = ';|&\n'.includes(t[i]!) ? i : nextStop[i + 1]!
      }
      const good = new Uint8Array(n + 2)
      for (let q = 0; q < n; q++)
        if ('esdt'.includes(t[q]!)) {
          key.lastIndex = q
          good[q] = key.test(t) ? 1 : 0
        }

      const A = new Uint8Array(n + 1)
      const F = new Uint8Array(n + 1)
      for (let x = n - 1; x >= 0; x--) {
        let a = good[x]!
        for (const w of CMD_WORDS) if (!a && t.startsWith(w, x) && ws[x + w.length] && x + w.length < n) a = F[W[x + w.length]!]!
        A[x] = a
        const te = nextWs[x]!
        F[x] = a || (t[x] === '-' && te > x + 1 && te < n ? F[W[te]!]! : 0)
      }

      const nextOk = new Int32Array(n + 2)
      nextOk[n] = nextOk[n + 1] = n
      for (let j = n - 1; j >= 0; j--) nextOk[j] = ws[j] && (good[j + 1] || (quote(t[j + 1]) && good[j + 2])) ? j : nextOk[j + 1]!
      const at = (s: number) => {

        if ((s === 0 || '\n\r  '.includes(t[s - 1]!)) && A[W[s]!]) return true
        if (s < n && seps.includes(t[s]!) && A[W[s + 1]!]) return true
        if ((t.startsWith('$(', s) || t.startsWith('--', s) || (orOr && t.startsWith('||', s))) && A[W[s + 2]!]) return true
        if (s >= n || word(t[s - 1])) return false
        if (t.startsWith('ssh', s) && !word(t[s + 3])) {
          const j = nextOk[Math.min(s + 3, n)]!
          if (j < n && j <= nextStop[Math.min(s + 3, n)]!) return true
        }
        for (const sh of ['bash', 'zsh', 'sh']) {
          if (!t.startsWith(sh, s) || !ws[s + sh.length] || s + sh.length >= n) continue
          const c = W[s + sh.length]!
          if (!t.startsWith('-c', c) || !ws[c + 2] || c + 2 >= n) continue
          const qt = W[c + 2]!
          if (quote(t[qt]) && good[qt + 1]) return true
        }
        return false
      }
      for (let s = 0; s <= n; s++)
        if (at(s)) {
          sticky.lastIndex = s
          return sticky.exec(t)
        }
      return null
    },
  }
}

export const ENV_DUMPS_FAST = [
  cmdPrefixed(new RegExp(String.raw`${ENV_CMD}env\s*(?=$|[|;>)&'"\n\x60])`, 'm'), /env\s*(?=$|[|;>)&'"\n\x60])/, ';&\n\x60', true),
  cmdPrefixed(new RegExp(String.raw`${CMD}export\s+-p\b`, 'm'), /export\s+-p\b/, ';&|(\n\x60', false),
  cmdPrefixed(new RegExp(String.raw`${ENV_CMD.replace('\\x60', '')}(?:set|export|(?:declare|typeset)\s+-[px]+)\s*(?=$|[|;>)&\n])`, 'm'), /(?:set|export|(?:declare|typeset)\s+-[px]+)\s*(?=$|[|;>)&\n])/, ';&\n', true),
] as const

const ENV_DUMPS: readonly { exec: (text: string) => Hit | null }[] = [
  /\bprintenv\b/,
  ENV_DUMPS_FAST[0],
  ENV_DUMPS_FAST[1],

  ENV_DUMPS_FAST[2],
  /\bcmd(?:\.exe)?\s+\/\/?[ck]\s+['"]?set['"]?\s*(?=$|[|;>)&\n])/im,
  /\b(?:Get-ChildItem|gci|ls|dir|Get-Item|gi)\s+(?:-Path\s+)?['"]?env:[\\/]?\*?['"]?\s*(?=$|[|;)}])/im,
  { exec: text => [...text.matchAll(ENV_ITEM)].find(m => /[*?]/.test(m[1]!) || isSecretName(m[1]!)) ?? null },
  /\[(?:System\.)?Environment\]::GetEnvironmentVariables\(/i,
]

const DUMPERS = /^(?:cat|less|more|head|tail|bat|tac|nl|strings|xxd|od|type|gc|Get-Content|awk|diff|sort|uniq|base64|jq|yq|findstr|Select-String|sls|cut)$/i

const DUMPS_NOTHING: Record<string, (args: string) => boolean> = {
  diff: a => /(?:^|\s)(?:-[A-Za-z]*q[A-Za-z]*|--brief)(?=\s|$)/.test(a),
  'select-string': a => /(?:^|\s)-q(?:u(?:i(?:et?)?)?)?(?=\s|$)/i.test(a),
  sls: a => /(?:^|\s)-q(?:u(?:i(?:et?)?)?)?(?=\s|$)/i.test(a),
  cut: a => /(?:^|\s)(?:-f\s*1|--fields[= ]1)(?=\s|$)/.test(a) && /(?:^|\s)(?:-d\s*['"]?=['"]?|--delimiter[= ]['"]?=['"]?)(?=\s|$)/.test(a),
}

const FILTERS = /^(?:grep|egrep|rg|sed)$/i

const COMMAND_PREFIX = new RegExp(
  String.raw`^(?:\s*(?:[(!{]|(?:` +
    [
      String.raw`[A-Za-z_]\w*=(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\])*`,
      String.raw`(?:if|then|elif|else|do|while|until|time|nohup|command|exec)(?:\s+-\S+)*`,
      String.raw`(?:sudo|doas)(?:\s+(?:--(?:user|group|chdir|host|prompt|role|type|other-user|close-from|command-timeout)(?:=|\s+)\S+|-[A-Za-z]*[ugCDhprtTU]\s*\S+|-\S+))*`,
      String.raw`nice(?:\s+(?:-n\s*\S+|-\S+))*`,
      String.raw`env(?:\s+(?:-[uC]\s*\S+|-\S+))*`,
      String.raw`timeout(?:\s+(?:(?:-[sk]|--(?:signal|kill-after))\s+\S+|-(?![sk]\s|-(?:signal|kill-after)\s)\S+))*\s+\d[\d.]*[smhd]?`,
    ].join('|') +
    String.raw`)(?=\s)))*\s*`,
)
const SECRET_WORD = /TOKEN|SECRET|PASS|KEY|PRIVATE|CREDENTIAL|AUTH|BEARER/i

const QUIET_GREP = /^-(?:[A-Za-z]*[qclL][A-Za-z]*|-quiet|-silent|-count|-files-with(?:out)?-match(?:es)?)$/
const SED_IN_PLACE = /^-(?:[A-Za-z]*i|-in-place)/

const SED_REDACTS = /^s(\W)\^?(?:\\?\(\[\^=\][*+]\\?\))?=(?:\\?\()?\.[*+\\{]/

const KEY_NAMES = /^\^?(?:[\w-]|\[[^\]^=]*\][*+]?)*=$/

const LONG_WITH_VALUE: Record<string, RegExp> = {
  grep: /^--(?:max-count|context|after-context|before-context|include|exclude|exclude-dir|exclude-from|directories|devices|label|binary-files|group-separator)$/,
  rg: /^--(?:max-count|context|after-context|before-context|glob|iglob|type|type-not|type-add|type-clear|encoding|max-depth|sort|sortr|color|colors|pre|pre-glob|engine|replace|threads|max-filesize|max-columns|path-separator|context-separator|field-context-separator|field-match-separator|dfa-size-limit|regex-size-limit|ignore-file|hyperlink-format|hostname-bin|generate)$/,
  sed: /^--line-length$/,
}

const TO_FILE = /(?<![<>&\d])>>?(?!&)\s*(?!\/dev\/(?:stdout|stderr|tty)\b)[^\s;&|<>]/

const SSH_KEY = /(?:^|[\\/])\.ssh[\\/](?!(?:known_hosts|config|authorized_keys2?)(?:\)[^\\/]*)?$)[^\\/)]+(?<!\.pub)(?:\)[^\\/]*)?$/i
const RESTIC = /(?:^|[\\/])\.config[\\/]restic[\\/][^\\/]/i

const PASS = /\.pass(?:\)[^\\/)]*)?$/i
const KEYSTORE = /\.(?:keystore|jks)(?:\)[^\\/)]*)?$/i
const PEM_KEY = /\.(?:pem|key)$/i
const ID_KEY = /(?:^|[\\/])id_(?:rsa|ed25519|ecdsa|dsa)(?:_[\w.-]+)?(?<!\.pub)$/
const PVE_PRIV = /\/etc\/pve\/priv\//
export const ADDED_82: readonly RegExp[] = [
  SSH_KEY,
  /(?:^|[\\/])\.aws[\\/][^\\/]/i,
  RESTIC,
  PASS,
  /(?:^|[\\/])mcpo-config[\\/][^\\/]/i,
  KEYSTORE,
]
const BASE_SECRET_FILE: readonly RegExp[] = [
  /(?:^|[\\/])(?:\.env|mcp\.env)(?:\.(?!(?:example|sample|template|dist)$)[\w.-]+)?$/i,
  PEM_KEY,
  ID_KEY,
  PVE_PRIV,
  /(?:^|[\\/])\.?credentials(?:\.json)?$/i,
  /(?:^|[\\/])\.git-credentials$/i,
  /(?:^|[\\/])(?:[._]netrc|\.npmrc|\.pgpass)$/i,
  /(?:^|[\\/])\.docker[\\/]config\.json$|(?:^|[\\/])gh[\\/]hosts\.yml$|(?:^|[\\/])\.kube[\\/]config$/i,
  /(?:^|[\\/])secrets?\.(?:json|ya?ml|env)$/i,
]

const TOKEN_TXT = /\.txt$(?<=(?:^|[\\/._-])tokens?(?:[_-][^\\/.]*)?\.txt)/i
export const ADDED_SF2: readonly RegExp[] = [

  /\/env(?:\.(?!(?:example|sample|template|dist)$)[\w.-]+)?$(?<=(?:^|\/)(?:etc|opt)\/(?:[^\/\\]+\/)+env[\w.-]*)/,
  TOKEN_TXT,

  /(?:^|[\\/])env(?:\.[\w-]+)*\.bak$/i,
]
export const SECRET_FILE: readonly RegExp[] = [...ADDED_SF2, ...ADDED_82, ...BASE_SECRET_FILE]

export const WHOLE_SECRET: readonly RegExp[] = [SSH_KEY, RESTIC, PASS, KEYSTORE, PEM_KEY, ID_KEY, PVE_PRIV, TOKEN_TXT]


const REMOTE = /\b(?:ssh|pct\s+exec|docker\s+exec|kubectl\s+exec|lxc-attach|wsl)\b/

const trimEnd = (s: string, set: string) => {
  let e = s.length
  while (e > 0 && set.includes(s[e - 1]!)) e--
  return s.slice(0, e)
}

const trimPathEnd = (p: string) => {
  let e = p.length
  for (;;) {
    const c = p[e - 1]
    if (c === '\\' || c === '/' || c === '.' || c === ' ') e--
    else if (e >= 7 && p.slice(e - 7, e).toLowerCase() === '::$data') e -= 7
    else break
  }

  if (e < p.length && (e === 0 || /^[A-Za-z]:$/.test(p.slice(0, e))) && (p[e] === '\\' || p[e] === '/')) e++
  return p.slice(0, e)
}

const PATH_END = { ps: false }
const cleanPath = (token: string) => trimEnd(token.replace(/^[<'"(]+/, ''), ')}\'"*\x60').replace(/^-Path[:=]?/i, '')

const matchesSecretFile = (token: string, list: readonly RegExp[]) => {
  const t = cleanPath(token)
  return list.some(re => re.test(t) || (PATH_END.ps && re.test(trimPathEnd(t))))
}
const isSecretToken = (token: string) => matchesSecretFile(token, SECRET_FILE)

const isBaseSecretToken = (token: string) => matchesSecretFile(token, BASE_SECRET_FILE)

const commandWord = (t: string) =>
  t.replace(/^(['"])([\w-]+)\1$/, '$2').replace(/^(?:['"({\x60\\]|[$@]\(|[.&](?=\{))+/, '').replace(/^(?:\/usr(?:\/local)?)?\/s?bin\//, '')

const FIND_EXEC = /^-(?:exec|execdir|ok|okdir)$/

const quotedWords = (tokens: readonly string[]) => {
  const out: { t: string; q: boolean }[] = []
  for (let i = 0; i < tokens.length; i++) {
    let t = tokens[i]!
    const q = /^['"]/.exec(t)?.[0]
    if (q) while ((t.length < 2 || !t.endsWith(q)) && i + 1 < tokens.length) t += ` ${tokens[++i]}`
    out.push({ t: q ? t.replace(/^['"]|['"]$/g, '') : t, q: !!q })
  }
  return out
}
const unquoteArgs = (tokens: readonly string[]) => quotedWords(tokens).map(w => w.t)

const LONG_FLAGS: Record<string, string> = {
  '--ignore-case': 'i',
  '--smart-case': 'i',
  '--word-regexp': 'w',
  '--fixed-strings': 'F',
  '--extended-regexp': 'E',
  '--perl-regexp': 'P',
  '--only-matching': 'o',
}

const filterRead = (reader: string, args: readonly string[]) => {
  const isSed = reader === 'sed'
  const isRg = reader === 'rg'
  const takesValue = isSed ? 'l' : isRg ? 'ABCmgtTMjErd' : 'ABCmdD'
  const longWithValue = LONG_WITH_VALUE[isSed ? 'sed' : isRg ? 'rg' : 'grep']!
  const patterns: string[] = []
  const paths: string[] = []

  let flags = isRg || reader === 'egrep' ? 'E' : ''
  let explicit = false
  let quiet = false
  let onlyMatching = false
  let unbounded = false

  let recursive = isRg
  let hidden = false
  let listsFiles = false

  let liveRecursive = false
  let liveQuiet = false

  let info = false
  let unrestricted = 0
  const walk: Walk = { include: [], exclude: [], excludeDir: [] }
  const glob = (name: string, quoted: string) => {
    const value = quoted.replace(/^['"]|['"]$/g, '')
    if (name === 'include') walk.include.push(value)
    else if (name === 'exclude') walk.exclude.push(value)
    else if (name === 'exclude-dir') walk.excludeDir.push(value)
    else if (name === 'directories' && value === 'recurse') recursive = liveRecursive = true
    else if (name === 'glob' || name === 'iglob') {

      if (name === 'iglob') walk.ignoreCase = true
      if (value.startsWith('!')) {
        walk.exclude.push(value.slice(1))
        walk.excludeDir.push(value.slice(1))
      } else walk.include.push(value)
    }
  }
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!

    if (t === '--') {
      paths.push(...args.slice(i + 1))
      break
    }

    if (isSed ? SED_IN_PLACE.test(t) : QUIET_GREP.test(isRg && !t.startsWith('--') ? t.replaceAll('L', '') : t)) quiet = true
    if (!isSed && QUIET_GREP.test(t)) liveQuiet = true
    if (t.startsWith('--')) {
      const [name = '', value] = t.split('=', 2)
      if (name === '--only-matching') onlyMatching = true
      if (isRg && name === '--hidden') hidden = liveRecursive = true
      if (!isRg && !isSed && /^--(?:dereference-)?recursive$/.test(name)) recursive = liveRecursive = true
      if (isRg && name === '--files') listsFiles = true
      if (isRg && /^--(?:version|help|type-list|pcre2-version|generate)$/.test(name)) info = true
      if (name === '--unrestricted') unrestricted++
      flags += LONG_FLAGS[name] ?? ''
      if (/^--(?:regexp|expression)$/.test(name)) {
        patterns.push(value ?? args[++i] ?? '')
        explicit = true
      } else if (/^--(?:invert-match|file|(?:after-|before-)?context)$/.test(name)) {
        unbounded = true
        if (name === '--file') explicit = true
        if (name !== '--invert-match' && value === undefined) i++
      } else if (value !== undefined || longWithValue.test(name)) glob(name.slice(2), value ?? args[++i] ?? '')
      continue
    }
    if (/^-./.test(t)) {
      for (let j = 1; j < t.length; j++) {
        const c = t[j]!
        if ((c === 'v' || 'ABC'.includes(c)) && !isSed) unbounded = true
        if (c === 'o' && !isSed) onlyMatching = true
        if ((c === 'r' || c === 'R') && !isSed && !isRg) recursive = liveRecursive = true
        if (c === '.' && isRg) hidden = liveRecursive = true
        if ((c === 'V' || c === 'h') && isRg) info = true
        if (c === 'u' && isRg) unrestricted++
        if (c === 'e' || c === 'f' || takesValue.includes(c)) {
          const value = t.slice(j + 1) || (args[++i] ?? '')
          if (c === 'e') patterns.push(value)
          if (c === 'e' || c === 'f') explicit = true
          if (c === 'f') unbounded = true
          if (c === 'd' && !isRg && !isSed) glob('directories', value)
          if (c === 'g' && isRg) glob('glob', value)
          break
        }
        if (c === 'y' || c === 'S') flags += 'i'
        else if ('iwFEPo'.includes(c)) flags += c
      }
      continue
    }
    paths.push(t)
  }
  if (isRg && unrestricted >= 2) hidden = liveRecursive = true
  if (isRg) walk.hidden = hidden
  if (!explicit && paths.length) patterns.push(paths.shift()!)
  const branches = (p: string) => p.split('|').map(b => b.replace(/\\$/, ''))
  const literal = (p: string) => !SECRET_WORD.test(p) && branches(p).every(b => /\w{3}/.test(b.replace(/\[[^\]]*\]|\\./g, '')))
  const keyNames = (p: string) => onlyMatching && branches(p).every(b => KEY_NAMES.test(b))
  const safe = quiet || (!unbounded && patterns.length > 0 && patterns.every(p => (isSed ? SED_REDACTS.test(p) : literal(p) || keyNames(p))))

  const selects = unbounded || !patterns.length ? [''] : patterns

  const found = recursive && !quiet && !listsFiles && !info && (patterns.length > 0 || explicit) ? { patterns: selects, flags, walk } : undefined

  const liveFound = liveRecursive && !liveQuiet ? { patterns: selects, flags, walk: { ...walk, hidden: undefined } } : undefined
  return { safe, paths, check: safe && !quiet && !isSed ? { patterns, flags } : undefined, found, liveFound }
}

export type Walk = { include: string[]; exclude: string[]; excludeDir: string[]; ignoreCase?: boolean; hidden?: boolean }

export type ContentCheck = { paths: string[]; patterns: string[]; flags: string; dir?: string; span: string; walk?: Walk; glob?: true; rgCwd?: true }

const STDIN_DEVICE = /^(?:&\d*-?|\/dev\/(?:null|tty|zero|stdin|fd\/0)|nul:?)$/i

const STDIN_COPIERS = /^(?:tee|tr|rev|fold|expand|unexpand|paste|column|pr|fmt|iconv|shuf|hexdump)$/i

const LEAD_REDIRECTS = /^\s*(?:\d*<\s*\S+\s+)*/
const copiesSecretStdin = (segment: string, tokens: readonly string[], words: readonly string[]) => {
  const rest = segment.replace(LEAD_REDIRECTS, '').replace(COMMAND_PREFIX, '').replace(LEAD_REDIRECTS, '')
  const head = commandWord(/^\S*/.exec(rest)![0])
  if (!STDIN_COPIERS.test(head) && !/^xargs$/i.test(head)) return false
  const x = words.indexOf(head)
  if (x < 0) return false
  if (/^xargs$/i.test(words[x]!)) {
    let i = x + 1
    while (i < tokens.length && /^-/.test(tokens[i]!)) i += /^-[IiLnPsdEa]$/.test(tokens[i]!) ? 2 : 1
    if (i < tokens.length && !/^(?:echo|\d*<.*)$/i.test(words[i]!)) return false
  }
  const ws = quotedWords(tokens)
  for (let i = 0; i < ws.length; i++) {
    const { t, q } = ws[i]!
    const op = q ? undefined : /^(0?)<(?![<&(])/.exec(t)
    if (!op) continue
    const target = t.length > op[0].length ? t.slice(op[0].length) : (ws[i + 1]?.t ?? '')
    if (isSecretToken(cleanPath(target.replace(/^(['"])(.*)\1$/, '$2')))) return true
  }
  return false
}

const readsSecret = (segment: string, whole: boolean, piped = false) => {
  if (TO_FILE.test(blankQuotes(segment, '\\'))) return false
  const tokens = segment.split(/\s+/).filter(Boolean)
  const words = tokens.map(commandWord)
  const at = words.findIndex(w => DUMPERS.test(w) || FILTERS.test(w))
  if (at < 0) return copiesSecretStdin(segment, tokens, words)
  if (copiesSecretStdin(segment, tokens, words)) return true
  const reader = words[at]!.toLowerCase()

  const findExec = FIND_EXEC.test(words[at - 1] ?? '') && words.slice(0, at - 1).includes('find')

  const findGlob = (ts: readonly string[]) => {
    const i = ts.findIndex((x, n) => /^-i?(?:name|path|wholename)$/.test(x) && globMatchesSample(ts[n + 1]?.replace(/^['"]|['"]$/g, '') ?? ''))
    const v = i < 0 ? undefined : ts[i + 1]!.replace(/^['"]|['"]$/g, '').replace(/^.*\//, '')
    return v === undefined ? undefined : (SECRET_SAMPLE.find(n => globToRe(v).test(n.replace(/^.*\//, ''))) ?? '.env')
  }
  const named = findExec ? (tokens.slice(0, at).find(isSecretToken) ?? findGlob(tokens.slice(0, at))) : undefined
  const args = tokens.slice(at + 1).map(t => (named ? t.replaceAll('{}', named) : t))
  const head = tokens.slice(0, at).join(' ')

  const globs = args.filter(isGlobWord)
  if (DUMPERS.test(reader)) {
    if (DUMPS_NOTHING[reader]?.(unquoteArgs(args).join(' '))) return false
    return args.some(isSecretToken) || (globs.length > 0 && { checks: [{ paths: globs, patterns: [], flags: '', glob: true as const }], head })
  }
  const { safe, paths, check, found, liveFound } = filterRead(reader, unquoteArgs(args))
  const secret = paths.filter(isSecretToken)
  if (secret.length && !safe) return true

  if (named && secret.length && check) return true
  const checks: Omit<ContentCheck, 'dir' | 'span'>[] = []

  const printed = globs.filter(g => paths.includes(g))
  if (printed.length && !safe) checks.push({ paths: printed, patterns: [], flags: '', glob: true })
  else if (printed.length && check) checks.push({ ...check, paths: printed, glob: true })

  if (secret.length && check) checks.push({ ...check, paths: secret.map(cleanPath) })
  const roots = paths.filter(p => !isBaseSecretToken(p))

  const live = liveFound && whole ? (paths.length ? roots : ['.']).map(cleanPath) : []
  const redirects = new Set<string>()
  const fed: string[] = []
  const words2 = quotedWords(args)
  for (let i = 0; i < words2.length; i++) {
    const { t, q } = words2[i]!
    const op = q ? undefined : /^(\d*)(<+|>+|&>+)(&?)/.exec(t)
    if (!op) continue
    redirects.add(t)
    const bare = op[0].length === t.length && !op[3]
    const target = bare ? (words2[i + 1]?.t ?? '') : t.slice(op[0].length - op[3]!.length).replace(/^(['"])(.*)\1$/, '$2')
    if (bare) redirects.add(target), i++
    if (op[2]!.startsWith('<') && (op[1] === '' || op[1] === '0')) fed.push(op[2] === '<' ? target : 'here')
  }
  const operands = paths.filter(p => !redirects.has(p))
  const stdin = reader === 'rg' && !operands.length && (fed.length ? !STDIN_DEVICE.test(fed.at(-1)!) : piped || /(?<!\|)\|$/.test(head))
  const own = found && whole && !stdin ? (operands.length ? operands.filter(p => !isBaseSecretToken(p)) : ['.']).map(cleanPath) : []
  if (liveFound && live.length) checks.push({ ...liveFound, paths: [...new Set([...live, ...own])] })

  else if (found && own.length)
    checks.push({ ...found, paths: own, ...(reader === 'rg' && !operands.length && !found.walk.hidden && { rgCwd: true as const }) })
  return checks.length > 0 && { checks, head }
}

const isGlobWord = (t: string) => !/^-|['"$\x60]/.test(t) && /[*?[]/.test(t)

const globToRe = (glob: string) => {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!
    const close = c === '[' ? glob.indexOf(']', i + (/[!^]/.test(glob[i + 1] ?? '') ? 3 : 2)) : -1
    if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else if (close > 0) {
      const body = glob.slice(i + 1, close).replace(/^[!^]/, '')
      re += `[${/^[!^]/.test(glob[i + 1]!) ? '^' : ''}${body.replace(/[\\\]^]/g, '\\$&')}]`
      i = close
    } else re += c.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&')
  }
  try {
    return new RegExp(`^${re}$`, 'i')
  } catch {
    return /[\s\S]/
  }
}

const SAMPLE_CANDIDATES = [
  '.env', '.env.local', '.env.production', 'mcp.env', 'server.pem', 'server.key', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'id_ed25519_ops',
  '/etc/pve/priv/authkey.key', '/etc/pve/priv/token.cfg', 'credentials', 'credentials.json', '.credentials.json', '.git-credentials', '.netrc', '_netrc', '.npmrc',
  '.pgpass', '.docker/config.json', 'gh/hosts.yml', '.kube/config', 'secrets.json', 'secrets.yaml', 'secrets.yml', 'secret.env',
  '.ssh/work_key', '.aws/config', '.config/restic/backup.pass', 'backup.pass', 'mcpo-config/config.json',
  'release.keystore', 'upload.jks', '/etc/watchdog/env', 'auth-token.txt', 'env.dev.bak',
]
const SECRET_SAMPLE = SAMPLE_CANDIDATES.filter(isSecretToken)

export const sampleUncovered = () => SECRET_FILE.filter(re => !SECRET_SAMPLE.some(n => re.test(n))).map(String)
const parentOf = (p: string) => p.replace(/[\\/]+$/, '').replace(/[^\\/]*$/, '')

export const globMatchesSample = (glob: string) => {
  const parent = parentOf(glob)
  const base = glob.slice(parent.length)

  if (isSecretToken(`${parent}x`) && isSecretToken(`${parent}x.pub`)) return true
  if (!/^(?:\.|id_)/.test(base) && !/(?:^|[\\/])\.ssh[\\/]$/.test(parent)) return false
  const re = globToRe(base)
  const dot = base.startsWith('.')
  return SECRET_SAMPLE.some(n => {
    const b = n.replace(/^.*\//, '')
    return re.test(b) && (dot || !b.startsWith('.'))
  })
}

export const globSecrets = async (resolved: readonly (string | undefined)[], raw: readonly string[], list: Lister) => {
  const files: string[] = []
  const unlisted: string[] = []
  for (let i = 0; i < raw.length; i++) {
    const pattern = resolved[i] ?? raw[i]!
    const dir = parentOf(pattern)
    const base = pattern.slice(dir.length)
    const entries = resolved[i] !== undefined && dir && !/[*?[]/.test(dir) ? await list(dir.replace(/(?<!^[A-Za-z]:)[\\/]$/, '') || '/').catch(() => undefined) : undefined
    if (!entries) {
      if (globMatchesSample(pattern)) unlisted.push(pattern)
      continue
    }
    const re = globToRe(base)
    const dot = base.startsWith('.')
    for (const e of entries) if (e.kind !== 'dir' && (dot || !e.name.startsWith('.')) && re.test(e.name) && isSecretToken(`${dir}${e.name}`)) files.push(`${dir}${e.name}`)
  }
  return { files, unlisted }
}

const remoteAt = (text: string, at: number) =>
  REMOTE.test(text.slice(0, at)) && blankQuotes(text.slice(0, at + 1), '\\').at(-1) !== text[at]

const CD = /(?:^|[;&|(\n])\s*(?:cd|pushd|Set-Location|sl)\s+(?:-\S+\s+)*(?:"([^"]*)"|'([^']*)'|((?:\\.|[^\s;&|)'"])+))/gi
const lastCd = (text: string, at: number) => {
  let dir: string | undefined
  for (const m of text.slice(0, at).matchAll(CD)) if (!remoteAt(text, m.index)) dir = m[1] ?? m[2] ?? m[3]!.replace(/\\(.)/g, '$1')
  return dir
}

const HOME_REF = /^~(?=[\\/]|$)|\$\{?HOME\b\}?/
const toSlash = (p: string) =>
  p
    .replace(/\\(?=[^\w.\\/:-])/g, '')
    .replace(/\\/g, '/')
    .replace(/^\/([a-z])(?=\/|$)/i, (_, d: string) => `${d.toUpperCase()}:`)

export const resolvePaths = (check: ContentCheck, cwd: string, home: string): (string | undefined)[] => {
  const fix = (p: string) => {
    if (HOME_REF.test(p) && !home) return undefined
    const out = toSlash(p.replace(/^~(?=[\\/]|$)/, home).replace(/\$\{?HOME\b\}?/g, home))
    return /[$\x60]/.test(out) ? undefined : out
  }
  const absolute = (p: string) => /^(?:[A-Za-z]:)?\//.test(p)
  const base = toSlash(cwd)
  const cd = check.dir === undefined ? base : fix(check.dir)
  const dir = cd === undefined || absolute(cd) ? cd : `${base}/${cd}`
  return check.paths.map(p => {
    const file = fix(p)
    return file === undefined || dir === undefined ? undefined : absolute(file) ? file : `${dir}/${file}`
  })
}

const SKIP_DIRS = /^(?:node_modules|\.git|dist|build|android|ios|\.expo|\.gradle|\.next|\.venv|venv|__pycache__|coverage)$/

const WALK_CAP = 2000

const globRe = (glob: string, ignoreCase = false) =>
  new RegExp(
    `^${glob
      .replace(/[.+^$()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')
      .replace(/\{([^}]*)\}/g, (_, alts: string) => `(?:${alts.split(',').join('|')})`)}$`,
    ignoreCase ? 'i' : '',
  )

export type Lister = (dir: string) => Promise<readonly { name: string; kind: string }[]>

export const secretFilesUnder = async (roots: readonly string[], walk: Walk, list: Lister) => {
  const matches = (globs: readonly string[], name: string) => globs.some(g => globRe(g, walk.ignoreCase).test(name))
  const found: string[] = []

  let level = roots.map(r => r.replace(/\/+$/, '').replace(/^(?:[A-Za-z]:)?$/, '$&/'))

  const expanded: string[] = []
  for (const r of level) {
    const parent = parentOf(r)
    const base = r.slice(parent.length)
    if (!/[*?[]/.test(base) || /[*?[]/.test(parent)) {
      expanded.push(r)
      continue
    }
    const re = globToRe(base)
    const entries = await list(parent.replace(/(?<!^[A-Za-z]:)[\\/]$/, '') || '/').catch(() => [])
    for (const e of entries) if (e.kind === 'dir' && (base.startsWith('.') || !e.name.startsWith('.')) && re.test(e.name)) expanded.push(`${parent}${e.name}`)
  }
  level = expanded
  let seen = 0
  while (level.length && seen < WALK_CAP) {
    const listed = await Promise.all(level.map(dir => list(dir).then(entries => ({ dir, entries }), () => ({ dir, entries: [] }))))
    level = []
    for (const { dir, entries } of listed)
      for (const e of entries) {
        if (++seen > WALK_CAP) break

        if (walk.hidden === false && e.name.startsWith('.')) continue
        const file = `${dir.replace(/\/$/, '')}/${e.name}`
        if (e.kind === 'dir') {
          if (!SKIP_DIRS.test(e.name) && !matches(walk.excludeDir, e.name)) level.push(file)
        } else if (e.kind === 'file' && isSecretToken(file) && !matches(walk.exclude, e.name) && (!walk.include.length || matches(walk.include, e.name)))
          found.push(file)
      }
  }
  return found
}

const POSIX_CLASS: Record<string, string> = {
  alpha: 'a-zA-Z',
  digit: '0-9',
  alnum: 'a-zA-Z0-9',
  upper: 'A-Z',
  lower: 'a-z',
  space: '\\s',
  blank: ' \\t',
  xdigit: '0-9A-Fa-f',
  punct: '!-\\/:-@\\[-`{-~',
  word: '\\w',
}

const toRegExp = (pattern: string, flags: string) => {
  let src = ''
  if (flags.includes('F')) src = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  else if (flags.includes('P')) src = pattern
  else {
    const ere = flags.includes('E')
    const p = pattern
    for (let i = 0; i < p.length; i++) {
      const c = p[i]!
      if (c === '[') {
        let j = i + 1
        let set = '['
        if (p[j] === '^') set += p[j++]
        if (p[j] === ']') set += '\\' + p[j++]
        for (; j < p.length && p[j] !== ']'; j++) {
          const named = /^\[:(\w+):\]/.exec(p.slice(j))
          if (named) {
            const range = POSIX_CLASS[named[1]!]
            if (range === undefined) throw new Error(`unknown class ${named[0]}`)
            set += range
            j += named[0].length - 1
          } else set += p[j] === '\\' || p[j] === '[' ? '\\' + p[j] : p[j]
        }
        if (j >= p.length) throw new Error('unclosed [')
        src += set + ']'
        i = j
      } else if (c === '\\' && i + 1 < p.length) {
        const n = p[++i]!
        src += n === '<' || n === '>' ? '\\b' : !ere && '|(){}+?'.includes(n) ? n : '\\' + n
      } else src += !ere && '|(){}+?'.includes(c) ? '\\' + c : c
    }
  }
  if (flags.includes('w')) src = `(?<!\\w)(?:${src})(?!\\w)`
  return new RegExp(src, flags.includes('i') ? 'gi' : 'g')
}

const URL_CREDENTIALS = /:\/\/[^\s\/@:]+:[^\s\/@]+@/

export const selectsSecret = (fileText: string, patterns: readonly string[], flags: string, whole = false) => {
  let res: RegExp[]
  try {
    res = patterns.flatMap(p => p.split('\n')).map(p => toRegExp(p, flags))
  } catch {
    return true
  }
  for (const line of fileText.split(/\r?\n/)) {
    const key = line.split('=')[0]!
    if (whole ? !line : !SECRET_WORD.test(key) && !/DSN|WEBHOOK/i.test(key) && !URL_CREDENTIALS.test(line)) continue
    const eq = whole ? -1 : line.indexOf('=')
    for (const re of res)
      if (flags.includes('o') ? [...line.matchAll(re)].some(m => m[0] && m.index + m[0].length > eq + 1) : line.search(re) >= 0)
        return true
  }
  return false
}

const PRINTER = /^[\s({!]*(?:(?:then|else|do)\s+)*(?:(?:echo|printf|print|Write-Host|Write-Output)(?=\s|$)|(?:cat|tee)\b[^\n;&|<>]*<<<)/i
const WRITE_HOST = /^[\s({!]*(?:(?:then|else|do)\s+)*Write-Host\b/i
const BARE_VAR = /^[\s(]*(?:\$(?:\{env:\w+\}|env:\w+)|"[^"]*\$(?:\{env:\w+\}|env:\w+)[^"]*")[\s)]*$/i
const VAR_REF = /(?<![\\\x60$])\$(?:\{(?:env:)?([A-Za-z_]\w*)(?=([^}]*))|(?:env:)?([A-Za-z_]\w*))/gi

const DECLARE_P = /^[\s(]*(?:declare|typeset)\s+(?:-\w+\s+)*-\w*p/

const GET_ENV = /\[(?:System\.)?Environment\]::GetEnvironmentVariable\(\s*['"](\w+)['"]/gi
const ASSIGNED = /^[\s(]*\$?[\w:]+\s*=(?!=)/
const TESTED = /\b(?:if|elseif|while)\s*\(|-not\b|\[bool\]|IsNullOr\w*\(|\s-(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch)\b|\.(?:Length|Count)\b/i

const SINK = /--password-stdin\b|--with-token\b|--password-file[= ]-(?=\s|$)|^\s*(?:sudo\s+)?(?:wc|(?:sha\d*|md5|b2|ck)sum|Out-Null)\b/i

const secretRef = (text: string): Hit | undefined => {
  for (const m of text.matchAll(VAR_REF)) {
    const name = m[1] ?? m[3]!
    const rest = m[1] === undefined ? '' : m[2]!
    const prefix = /^:0:(\d+)$/.exec(rest)
    if (rest.startsWith(':+') || (prefix && Number(prefix[1]) <= 6) || !isSecretName(name)) continue
    return { index: m.index, 0: m[0] }
  }
  return undefined
}

const printsVariable = (text: string, isPowerShell: boolean): Hit | undefined => {
  const spans = simpleCommands(text)

  const sunk = (k: number) => {
    for (let n = k; ; n++) {
      const stage = text.slice(...spans[n]!)
      if (TO_FILE.test(blankQuotes(stage, isPowerShell ? '`' : '\\')) || (n > k && SINK.test(stage))) return true
      if (n + 1 >= spans.length || !/^\|(?!\|)/.test(text.slice(spans[n]![1]))) return false
    }
  }
  const getEnv = (cmd: string) => [...cmd.matchAll(GET_ENV)].find(m => isSecretName(m[1]!))
  for (let k = 0; k < spans.length; k++) {
    const [start, end] = spans[k]!
    const cmd = text.slice(start, end)

    const hit =
      PRINTER.test(cmd) || BARE_VAR.test(cmd)
        ? (secretRef(blankLiteralAndCaptured(cmd, isPowerShell)) ?? (TESTED.test(cmd) ? undefined : getEnv(cmd)))
        : DECLARE_P.test(cmd)
          ? [...cmd.matchAll(/(?<=\s)[A-Za-z_]\w*(?=\s|$)/g)].find(m => isSecretName(m[0]))
          : ASSIGNED.test(cmd) || TESTED.test(cmd)
            ? undefined
            : getEnv(cmd)

    if (hit && (WRITE_HOST.test(cmd) || !sunk(k))) return { index: start + hit.index, 0: hit[0] }
  }
  return undefined
}

const MENTIONS = /^[\s({!]*(?:grep|egrep|rg|echo|printf|Select-String|sls|git\s+(?:(?:-[Cc]|--git-dir|--work-tree)\s+\S+\s+|--?[\w-]+(?:=\S*)?\s+)*(?:commit|log|grep|show))(?=\s|$)/i
const FEEDS_SHELL = /^\|\s*(?:sudo\s+)?(?:(?:ba|z|k|da)?sh|ssh|pwsh|powershell|iex|Invoke-Expression|xargs|source|eval)\b/i
const blankMentions = (text: string, isPowerShell: boolean) => {
  let out = text
  for (const [start, end] of simpleCommands(text))
    if (MENTIONS.test(text.slice(start, end)) && !FEEDS_SHELL.test(text.slice(end)))
      out = out.slice(0, start) + blankArgs(text.slice(start, end), isPowerShell) + out.slice(end)
  return out
}

type Refused = { why: string; span: string }
type Judged = Refused | { checks: ContentCheck[] }

const around = (text: string, m: Hit) => text.slice(Math.max(0, m.index - 20), m.index + m[0].length + 20)

const SECRET_FILE_WHY = `${NAME}: this reads a secret file (.env, *.pem, *.key, ssh private keys id_* and the other files in .ssh but *.pub, known_hosts, authorized_keys and config, .aws, .config/restic, *.pass, mcpo-config, *.keystore, *.jks, credentials, .git-credentials, netrc, .npmrc, .pgpass, docker config.json, gh hosts.yml, kube config, secrets.*, /etc/pve/priv, env files under /etc or /opt, token*.txt, env*.bak) to stdout, which puts its keys in the transcript. Check without printing: \`grep -q KEY file && echo present\`, \`wc -l file\`, or capture the value: \`T=$(grep ^KEY= file | cut -d= -f2-)\`.`

export const CONTENT_WHY = `${SECRET_FILE_WHY} This grep's pattern also selects a line whose key is secret (…_TOKEN=, …_KEY=): anchor it to the whole key, e.g. \`grep -E '^EXPO_PUBLIC_API_URL=' file\`.`

const FORMS_LINK = ' If the command only mentions the word (a search, a note), use the Grep tool or the Write tool instead of the shell.'
const LIVE_HINT = `bash runs \`…\` and $(…) in an unquoted heredoc; quote the delimiter: <<'EOF'`
const VARIABLE_WHY = `${NAME}: this prints a secret variable (its name has token, key, secret, pass, pat, auth, credential, private or bearer in it), which puts its value in the transcript. Check it without printing: \`echo \${#VAR}\` (its length), \`echo \${VAR:0:4}\`, or \`[ -n "$VAR" ] && echo set\`.`
const HEREDOC_VAR_HINT = `bash expands $VAR in an unquoted heredoc, so the value lands in whatever it writes; quote the delimiter: <<'EOF'`

const PRINTER_HEAD = /^\s*(?:echo|printf|Write-Host|Write-Output)(?=\s|$)/i

const SUB_READ = /(?:\$\(|\x60)\s*<\s*([^\s)\x60;&|<>]+)/g
const subReads = (captured: string, isPowerShell: boolean) => {
  const spans = simpleCommands(captured)
  return [...captured.matchAll(SUB_READ)].flatMap(m => {
    const at = m.index + m[0].indexOf('<')
    const span = spans.find(([a, b]) => a <= at && at < b)
    if (span && TO_FILE.test(blankQuotes(captured.slice(...span), isPowerShell ? '\x60' : '\\'))) return []
    return [{ at, text: `cat ${m[1]}`, whole: true }]
  })
}

const PROVIDER_BRACED = /\$\{([A-Za-z][\w-]*):(?![-=+?])([^}]+)\}/g
const PROVIDER_BARE = /\$([A-Za-z]\w*):(\w+)/g

const PS_SCOPE = /^(?:global|local|script|private|using|workflow|env|function|variable|alias|cert|HKLM|HKCU|HKCR|HKU|HKCC|WSMan)$/i

const blankSingleQuoted = (s: string, escape: string) => {
  const out = s.split('')
  let quote = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (quote === "'") {
      if (c === "'") quote = ''
      out[i] = ' '
    } else if (c === escape) i++
    else if (quote === '"') {
      if (c === '"') quote = ''
    } else if (c === "'" || c === '"') {
      quote = c
      if (c === "'") out[i] = ' '
    }
  }
  return out.join('')
}
const providerRead = (text: string, isPowerShell: boolean): Hit | undefined => {
  const ps = isPowerShell || /\b(?:pwsh|powershell)\b/i.test(text)

  for (const view of [blankSingleQuoted(text, '\\'), blankSingleQuoted(text, '\x60')]) {
    for (const m of view.matchAll(PROVIDER_BRACED)) if (!PS_SCOPE.test(m[1]!) && isSecretToken(cleanPath(m[2]!.trim()))) return { index: m.index, 0: m[0] }
    if (ps) for (const m of view.matchAll(PROVIDER_BARE)) if (!PS_SCOPE.test(m[1]!) && isBaseSecretToken(m[2]!)) return { index: m.index, 0: m[0] }
  }
  return undefined
}

const runsTarget = (command: string, file: string) => {
  if (runsFile(command, file)) return true
  const base = file.split(/[\\/]/).pop()!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return !!base && new RegExp(String.raw`\b(?:ba|z)?sh\s+(?:-\S+\s+)*<\s*\S*${base}\b|(?:^|[\s;&|(])&?\s*\.\\(?:\S*\\)?${base}\b`, 'i').test(command)
}
const runPrinted = (captured: string, text: string, isPowerShell: boolean) => {
  const out: { at: number; text: string; whole: boolean }[] = []
  for (const [a, b] of simpleCommands(captured)) {
    const span = captured.slice(a, b)
    if (!PRINTER_HEAD.test(span)) continue
    const bq = blankQuotes(span, isPowerShell ? '\x60' : '\\')
    const copy = span.split('')
    let runs = false
    for (const op of bq.matchAll(/(?:\d|&)?>>?/g)) {
      let end = op.index + op[0].length
      const rest = span.slice(end)
      if (/^\s*>\(/.test(rest)) {
        const open = end + rest.indexOf('>(')
        const close = closeParen(span, open + 2)
        end = close < 0 ? span.length : close + 1
        runs = true
      } else {
        const t = /^\s*(['"]?)([^\s;&|<>'"]+)\1/.exec(rest)
        if (t) {
          end += t[0].length
          if (runsTarget(text, t[2]!)) runs = true
        }
      }
      for (let i = op.index; i < end; i++) copy[i] = ' '
    }
    if (!runs) continue
    const payload = copy.join('').replace(/\\[nt]/g, '  ')
    for (const m of payload.matchAll(/[^;&|\n]+/g)) out.push({ at: a + m.index, text: m[0], whole: false })
  }
  return out
}

const verdict = (text: string, isPowerShell: boolean): Judged | undefined => {
  const was = PATH_END.ps
  PATH_END.ps = isPowerShell
  try {
    return verdictIn(text, isPowerShell)
  } finally {
    PATH_END.ps = was
  }
}

const pipedInto = (s: string, at: number) => {
  let i = at - 1
  while (i >= 0 && /\s/.test(s[i]!)) i--
  return s[i] === '|' && s[i - 1] !== '|'
}
const verdictIn = (text: string, isPowerShell: boolean): Judged | undefined => {
  tick()
  const mentions = blankMentions(text, isPowerShell)
  for (const re of TRACING) {
    const m = re.exec(mentions)
    if (m)
      return {
        why: `${NAME}: shell tracing (bash -x, set -x, xtrace, Set-PSDebug -Trace) echoes every expanded variable, secrets included; it once cost a token rotation. Debug with echo of the specific non-secret values instead.${FORMS_LINK}`,
        span: around(text, m),
      }
  }
  for (const re of ENV_DUMPS) {
    const m = re.exec(mentions)
    if (m)
      return {
        why: `${NAME}: this prints the whole environment (printenv, bare env/set/export/declare -p, env: listing), which holds API keys. Check one variable's presence instead: \`[ -n "$VAR" ] && echo set\` or \`Test-Path Env:VAR\`.${FORMS_LINK}`,
        span: around(text, m),
      }
  }

  const provider = providerRead(text, isPowerShell)
  if (provider) return { why: SECRET_FILE_WHY, span: around(text, provider) }

  const cont = (s: string) => s.replace(isPowerShell ? /[\\\x60]\r?\n/g : /\\\r?\n/g, m => ' '.repeat(m.length))

  const plain = cont(blankCaptured(text))
  const union = cont(capturedBoth(text))

  const reads = (word: string) => DUMPERS.test(word) || FILTERS.test(word)
  const isReader = (s: string) => {
    const word = commandWord(/^\S*/.exec(s.replace(COMMAND_PREFIX, ''))![0])
    return reads(word) || (word === 'find' && reads(commandWord(/\s-(?:exec|execdir|ok|okdir)\s+(\S+)/.exec(s)?.[1] ?? '')))
  }
  const checks: ContentCheck[] = []
  for (const captured of union === plain ? [plain] : [plain, union]) {
  const segments = [
    ...[...captured.matchAll(/[^;&|\n]+/g)].map(m => ({ at: m.index, text: m[0], whole: false })),
    ...simpleCommands(captured)
      .map(([a, b]) => ({ at: a, text: captured.slice(a, b), whole: true }))
      .filter(s => !s.text.includes('\n') && (isReader(s.text) || [...s.text.split('$(').slice(1), ...s.text.split('\x60').filter((_, i) => i % 2)].some(isReader))),

    ...subReads(captured, isPowerShell),
    ...runPrinted(captured, text, isPowerShell),
  ]
  const bq = blankQuotes(captured, isPowerShell ? '\x60' : '\\')
  for (const { at, text: segment, whole } of segments) {
    let read = readsSecret(segment, whole, pipedInto(captured, at))
    if (read === true) return { why: SECRET_FILE_WHY, span: segment.trim() }
    if (read && read.checks.some(c => c.glob)) {

      const bare = new Set(bq.slice(at, at + segment.length).split(/\s+/))
      const checks = read.checks.map(c => (c.glob ? { ...c, paths: c.paths.filter(p => bare.has(p)) } : c)).filter(c => c.paths.length)
      read = checks.length > 0 && { ...read, checks }
    }

    if (!read) continue
    if (REMOTE.test(read.head) || remoteAt(text, at + segment.search(/\S|$/))) {
      if (read.checks.some(c => c.glob && !c.patterns.length && c.paths.some(globMatchesSample))) return { why: SECRET_FILE_WHY, span: segment.trim() }
      continue
    }

    for (const c of read.checks) checks.push({ ...c, dir: lastCd(text, at), span: segment.trim() })
  }
  }
  const echo = printsVariable(text, isPowerShell)
  if (echo)
    return {
      why: VARIABLE_WHY,
      span: around(text, echo),
    }
  return checks.length ? { checks } : undefined
}

const isRefused = (j: Judged | undefined): j is Refused => j !== undefined && 'why' in j

const judgeOne = (command: string, isPowerShell = false): Judged | undefined => {
  tick()
  const j = verdict(maskWrites(command), isPowerShell)
  if (isRefused(j) && !isRefused(verdict(maskWrites(command, false), isPowerShell))) return { ...j, why: `${j.why}\n${LIVE_HINT}` }
  if (isRefused(j)) return j

  for (const doc of expandedHeredocs(command)) {
    const ref = secretRef(doc.body)
    const file = ref && writtenFile(doc.line, doc.at)

    const stages = stagesAt(doc.line, doc.at)
    const quiet = !stages.some(s => /^\s*(?:sudo\s+)?tee\b/.test(s)) || TO_FILE.test(blankQuotes(stages.at(-1)!, '\\'))
    if (ref && !(file !== undefined && isBaseSecretToken(file) && quiet)) return { why: `${VARIABLE_WHY}\n${HEREDOC_VAR_HINT}`, span: around(doc.body, ref) }
  }
  return j
}

export const refusal = (command: string, isPowerShell = false): string | undefined => {
  const j = judge(command, isPowerShell)
  return isRefused(j) ? j.why : undefined
}

export type Rewrite = { command: string; note?: string } | { deny: string }

export const rewrite = (command: string, isPowerShell: boolean): Rewrite => {

  const masked = maskData(command)
  const view = blankQuotes(masked, isPowerShell ? '`' : '\\')
  const edits: { at: number; cut: number; text: string }[] = []
  const why: string[] = []

  if (!REMOTE.test(view)) {
    const py = [...view.matchAll(/(?<=^|[;&|(\s])python3(?:\.\d+)?(?=\s|$|[;&|)])/g)]
    for (const m of py) edits.push({ at: m.index, cut: m[0].length, text: 'python' })
    if (py.length) why.push('python3 is the Microsoft Store stub on Windows')
  }

  if (!why.length) return { command }
  let out = command
  for (const e of edits.sort((a, b) => b.at - a.at)) out = out.slice(0, e.at) + e.text + out.slice(e.at + e.cut)
  return { command: out, note: `${NAME} rewrote: ${command} → ${out} (${why.join('; ')})` }
}


export const isTopLevel = (raw: string) =>
  /^[a-z]:\/?(?:[^/]+\/?)?$/i.test(
    raw.replace(/^(?:Microsoft\.PowerShell\.Core\\)?FileSystem::/i, '').replace(/\\/g, '/').replace(/^\/([a-z])(?=\/|$)/i, '$1:'),
  ) || isTopLevelNew(raw)
const isTopLevelNew = (raw: string) => {
  const p = raw.replace(/^\\\\[?.]\\(?=[A-Za-z]:)/, '').replace(/^(?:Microsoft\.PowerShell\.Core\\)?FileSystem::/i, '').replace(/\\/g, '/')

  const one = (p.startsWith('//') ? `//${p.slice(2).replace(/\/+/g, '/')}` : p.replace(/\/+/g, '/')).replace(/^\/([a-z])(?=\/|$)/i, '$1:')
  const segs: string[] = []
  for (const s of one.split('/')) {
    if (s === '.' && segs.length) continue
    if (s === '..' && segs.length && segs[segs.length - 1] !== '..') {
      if (segs.length > 1 || !/^(?:[A-Za-z]:)?$/.test(segs[0]!)) segs.pop()
      continue
    }
    segs.push(s)
  }
  return /^[a-z]:\/?(?:[^/]+\/?)?$/i.test(segs.join('/'))
}

const words = (s: string) =>
  [...s.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'|\S+/g)].map(m => m[0].replace(/^(["'])([\s\S]*)\1$/, '$2'))
const PREFIX_WORD = /^(?:sudo|doas|exec|nohup|command|time|&|\.|\(|\{|!|[A-Za-z_]\w*=\S*)$/
const bare = (w: string) => w.replace(/^[({!]+/, '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase()

const PUSH_WHY = `${NAME}: this git push rewrites or deletes remote history (--force/-f, --force-with-lease, --force-if-includes, +refspec, --delete/-d, :branch, --mirror or --prune), which can't be undone from here. Push without it; a force push or a remote branch deletion is the user's to run themselves.`

const pushRewrites = (args: readonly string[]) => {
  let i = 0
  while (i < args.length && args[i] !== 'push') {
    if (!args[i]!.startsWith('-')) return false
    if (/^(?:-[Cc]|--(?:git-dir|work-tree|namespace|exec-path|config-env))$/.test(args[i]!)) i++
    i++
  }
  for (let j = i + 1; j < args.length; j++) {
    const a = args[j]!
    if (/^(?:-o|--push-option|--repo|--receive-pack|--exec)$/.test(a)) j++

    else if (/^(?:--mirror|--delete|--prune|--force|--force-if-includes|--force-with-lease(?:=.*)?)$/.test(a) || /^-[46nquv]*[fd][46fnquvd]*$/.test(a) || /^\+./.test(a) || /^:./.test(a)) return i < args.length
  }
  return false
}

const CLAUDE_WORD = /^claude(?:\.(?:exe|cmd|ps1|bat))?$/i
const CLAUDE_PACKAGE = /^@anthropic-ai\/claude-code(?:@\S*)?$/i
const CLAUDE_NOT_A_RUN = /^(?:plugins?|mcp|doctor|update|upgrade|install|config|auth|auto-mode|setup-token|migrate-installer|agents)$/
const CLAUDE_HELP = /^(?:--version|-v|-V|--help|-h)$/

const CLAUDE_PATH = /^(?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|\/(?=[^\\/]+[\\/]))?(?:[^\\/'"`(){}[\]$<>=,;|&]+[\\/])*$/
const ASSIGNMENT = /(?:\$env:)?\b[A-Za-z_]\w*\s*=\s*("[^"]*"|'[^']*'|[^\s;&|)]*)/gi
const CLAUDE_WHY = (what: string) =>
  `${NAME} rule D6: a claude CLI run must name an explicit Opus, Sonnet or Haiku model (--model claude-sonnet-5-5) and nothing that resolves to Fable or Mythos; the account default may be Fable. Here: ${what}. Rewording will not get past this rule; the user starts Fable themselves.`

const claudeAt = (all: readonly string[], k: number) => {
  let i = k
  for (let guard = 0; guard < 8 && i < all.length; guard++) {

    if (/\s/.test(all[i]!) && !/^(?:[A-Za-z]:|[\\/~.])/.test(all[i]!)) return -1
    const w = bare(all[i]!)

    if (CLAUDE_WORD.test(w))
      return /^claude/.test(all[i]!.replace(/^.*[\\/]/, '').replace(/^[({!"']+/, '')) &&
        CLAUDE_PATH.test(all[i]!.replace(/^[({!]+/, '').replace(/[^\\/]*$/, '')) &&
        !all.slice(0, i).some(t => (t.split('"').length - 1) % 2 || (t.split("'").length - 1) % 2)
        ? i
        : -1
    if (w === 'timeout') {
      for (i++; /^-/.test(all[i] ?? ''); i++) if (/^-[sk]$/.test(all[i]!)) i++
      i++
    } else if (w === 'env') {
      for (i++; /^-|^[A-Za-z_]\w*=/.test(all[i] ?? ''); i++) if (/^-[uCS]$/.test(all[i]!)) i++
    } else if (/^(?:nice|nohup|time|stdbuf|ionice|sudo|doas)$/.test(w)) {

      for (i++; /^-/.test(all[i] ?? ''); i++) if (/^-n$/.test(all[i]!) && /^-?\d+$/.test(all[i + 1] ?? '')) i++
    } else if (/^(?:npx|pnpx|bunx)$/.test(w)) {
      for (i++; /^-/.test(all[i] ?? ''); i++) if (/^(?:-p|--package)$/.test(all[i]!)) i++
      return CLAUDE_PACKAGE.test(all[i] ?? '') ? i : -1
    } else return -1
  }
  return -1
}

const claudeWhy = (all: readonly string[], at: number, seg: string, whole: string) => {
  const args = all.slice(at + 1)
  if (CLAUDE_NOT_A_RUN.test(args[0] ?? '') || args.some(a => CLAUDE_HELP.test(a))) return undefined
  const f = FABLE.exec(seg)
  if (f) return CLAUDE_WHY(`the command names "${seg.slice(Math.max(0, f.index - 30), f.index + 20).trim()}"`)
  for (const m of whole.matchAll(ASSIGNMENT)) if (FABLE.test(m[1]!)) return CLAUDE_WHY(`an assignment in the command sets "${m[0]}"`)
  const models: string[] = []
  args.forEach((a, n) => {
    if (a === '--model') models.push(args[n + 1] ?? '')
    else if (a.startsWith('--model=')) models.push(a.slice(8))
  })
  if (!models.length) return CLAUDE_WHY('no --model is given')
  const bad = models.find(m => !SESSION_MODEL_OK.test(m))
  return bad === undefined ? undefined : CLAUDE_WHY(`--model "${bad}" is not an explicit Opus, Sonnet or Haiku model`)
}

const PS_REMOVE = /^(?:remove-item|ri|rm|del|erase|rd|rmdir)$/
const PS_MOVE = /^(?:move-item|mi|move|mv|rename-item|rni|ren)$/
const PS_PATH_PARAM = /^-(?:path|literalpath|lp|pspath|p|l)$/i
const PS_VALUE_PARAM = /^-(?:filter|include|exclude|credential|stream|destination|newname|fi|in|ex|cr|d|de|dest|n|nn)$/i
const PS_RECURSE_OR_FORCE = /^-(?:r|re|rec|recu|recur|recurs|recurse|f|fo|for|forc|force)(?::\S*)?$/i

const psPaths = (args: readonly string[]) => {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (PS_PATH_PARAM.test(a)) out.push(...(args[++i] ?? '').split(','))
    else if (PS_VALUE_PARAM.test(a)) i++
    else if (!a.startsWith('-')) out.push(...a.split(','))
  }
  return out.filter(Boolean)
}

const REMOVE_WHY = (p: string) =>
  `${NAME}: Remove-Item on a drive root or a top-level folder (${p}) is refused: one holds whole projects, and a wrong target there is the costliest mistake there is. If it really must go, the user runs it themselves.`
const MOVE_WHY = (p: string) =>
  `${NAME}: this moves or renames a top-level folder (${p}), which can split a project or strand its junctions and sessions. It is refused; if it is a planned step, the user runs it themselves (for a move across drives: a verified copy first).`

const C_WORD = /(?<![\w-])(?:remove-item|ri|rm|rmdir|rd|del|erase|move-item|mi|move|mv|rename-item|rni|ren|rename)(?![\w-])/i
const C_REMOVE_WORD = /(?<![\w-])(?:remove-item|ri|rm|rmdir|rd|del|erase)(?![\w-])/i
const TOP_NAMES = ['Windows', 'Users', 'Program Files', 'Program Files (x86)', 'ProgramData'] as const
const C_NAMES: readonly (readonly [string, string])[] = TOP_NAMES.map(n => ['[a-z]', n] as const)
const C_ROOTS = 'a-z'

const C_SEP = String.raw`[\\/.]*`
const C_TAIL = String.raw`(?:[\\/][\\/.*?]*)?`
const C_END = String.raw`(?=[\s,;|&)}<>]|$)`
const cEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, String.raw`\s+`)
const cDrive = (d: string) => String.raw`(?:(?<![\w$])${d}:|[\\/]{2}[?.][\\/]+${d}:|[\\/]{2}[^\\/\s]+[\\/]${d}\$)`

const cGit = (d: string) => String.raw`(?<![\w.:\\/])(?:\/{1,2}|\/(?:cygdrive|mnt)\/+)${d}`
const C_NAME_SRC = C_NAMES.map(([d, n]) => String.raw`(?:${cDrive(d)}|${cGit(d)})${C_SEP}${cEsc(n)}${C_TAIL}${C_END}`).join('|')

const C_ROOT_DRIVE_SRC = String.raw`${cDrive(`[${C_ROOTS}]`)}[\\/][\\/.*?]*${C_END}|(?<![\w$\\/])[c-e]:(?=\s|\*|$)`
const C_ROOT_GIT_SRC = String.raw`(?:${cGit('[c-e]')}|(?<![})~%])${cGit('[abf-z]')})${C_TAIL}${C_END}`

const C_ROOTED_SRC = C_NAMES.map(([, n]) => String.raw`(?<![\w.~$\\/-])(?<!(?<![\w-])[a-z]:)[\\/]${cEsc(n)}${C_TAIL}${C_END}`).join('|')
const C_NAME = new RegExp(`${C_NAME_SRC}|${C_ROOTED_SRC}`, 'gi')
const C_ROOT_DRIVE = new RegExp(C_ROOT_DRIVE_SRC, 'gi')
const C_ROOT_GIT = new RegExp(C_ROOT_GIT_SRC, 'gi')

const C_GIT_RM = /(?<![\w-])(?:rm|mv)(?![\w-])/i

const C_SWITCH_BEFORE = /(?:^|[\s;&|(])(?:cmd(?:\.exe)?|del|erase|rd|rmdir|move|ren|rename|copy|xcopy|cd|chdir|dir|type|attrib|start|[\\/]{1,2}[a-z?])\s+$/i

const C_WIPE_WORD = /^[({&]*(?:rm|remove-item|ri|del|erase|rd|rmdir)$/i
const C_WIPE_ARG = /^(?:\*|\.|\.[\\/]\*?|\.\*)$/
const cWipe = (u: string) => {
  const t = u.trim().split(/\s+/)
  return t.some((w, i) => {
    if (!C_WIPE_WORD.test(w) || t[i - 1]?.toLowerCase() === 'git') return false
    const rest = t.slice(i + 1)
    while (rest.length && /^[)}]+$/.test(rest.at(-1)!)) rest.pop()
    return rest.filter(a => C_WIPE_ARG.test(a)).length === 1 && rest.every(a => C_WIPE_ARG.test(a) || a.startsWith('-'))
  })
}

const C_TOOLS = /(?:^|[({&]|\bcmd(?:\.exe)?\s+\/{1,2}[ck]|\bsudo|(\s-c(?:ommand)?))\s*(?:format\s+[a-z]:|format-volume|clear-disk|remove-partition|diskpart)(?![\w-])/gi

const cUnits = (text: string) =>
  text
    .replace(/([`\\|])[ \t]*\r?\n/g, '$1 ')
    .split(/\r?\n|;|&&|\|\|/)
    .map(u => u.replace(/["'`\u2018-\u201f]/g, ''))

const cNamed = (u: string) => {
  for (const re of [C_NAME, C_ROOT_DRIVE]) {
    re.lastIndex = 0
    const m = re.exec(u)
    if (m) return m[0]
  }
  if (!C_GIT_RM.test(u)) return undefined
  C_ROOT_GIT.lastIndex = 0
  for (let g; (g = C_ROOT_GIT.exec(u)); ) if (!C_SWITCH_BEFORE.test(u.slice(Math.max(0, g.index - 40), g.index))) return g[0]
  return undefined
}

const cTool = (u: string) => {
  C_TOOLS.lastIndex = 0
  for (let m; (m = C_TOOLS.exec(u)); ) if (!m[1] || /\bpowershell\b/i.test(u)) return m[0].trim()
  return undefined
}
const C_WHY = (what: string) =>
  `${NAME} rule C: ${what}. A drive root and the system folders (Windows, Users, Program Files, Program Files (x86) and ProgramData, on any drive) are matched in the raw text, in any spelling, beside any remove, move or rename word; rewording will not get past it. If it really must run, the user runs it themselves. Text that only mentions these names (a note, a test table) goes through the Write tool.`

const topNameWhy = (text: string) => {
  tick()
  for (const u of cUnits(text)) {
    const tool = cTool(u)
    if (tool) return C_WHY(`this runs a whole-drive tool (${tool})`)
    if (!C_WORD.test(u)) continue
    const n = cNamed(u)
    if (n !== undefined) return C_WHY(`this ${C_REMOVE_WORD.test(u) ? 'removes' : 'moves or renames'} ${n.trim()}, a drive root or a listed top-level folder`)
  }
  return undefined
}
const C_TOP_EXACT = new RegExp(`^(?:${C_NAME_SRC}|${C_ROOT_DRIVE_SRC}|${C_ROOT_GIT_SRC})$`, 'i')

export const topWipeWhy = (command: string, cwd: string) => {
  if (!cwd || !C_TOP_EXACT.test(cwd.trim())) return undefined
  let text: string
  try {
    text = maskWrites(command)
  } catch {
    text = command
  }
  for (const u of cUnits(text)) if (cWipe(u)) return C_WHY(`this wipes the session folder ${cwd} itself (a remove that names no path)`)
  return undefined
}

const R_WORD = /^(?:remove-item|ri|rm|rmdir|rd|del|erase|move-item|mi|move|mv|rename-item|rni|ren|rename)$/
const R_CMD_BUILTIN = /^(?:rd|rmdir|del|erase|move|ren|rename)$/
const R_CD = /^(?:cd|chdir|pushd|set-location|sl|push-location)$/
const R_DRIVES = [...'abcdefghijklmnopqrstuvwxyz']
const R_PROTECTED = new Set(R_DRIVES.flatMap(d => TOP_NAMES.map(n => `${d}:/${n.toLowerCase()}`)))
const R_ROOTS = new Set(R_DRIVES.map(d => `${d}:`))

const R_ASK_DRIVE = /^c:/i
const R_MAX_QUESTIONS = 16

type RWord = {
  word: string
  cds: string[] | null | 'var'
  shell: 'ps' | 'bash' | 'cmd'
  unreadable?: true
  mount?: true

  why?: string

  varCd?: string[]

  mount2?: 'host' | 'other'
}

const rBashWords = (s: string) => {
  const out: string[] = []
  let cur = ''
  let has = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (c === '\\') (cur += s[i + 1] ?? ''), (has = true), i++
    else if (c === "'") {
      const e = s.indexOf("'", i + 1)
      cur += s.slice(i + 1, e < 0 ? s.length : e)
      has = true
      i = e < 0 ? s.length : e
    } else if (c === '"') {
      has = true
      for (i++; i < s.length && s[i] !== '"'; i++) cur += s[i] === '\\' && /["\\$`]/.test(s[i + 1] ?? '') ? s[++i] : s[i]
    } else if (/\s/.test(c)) {
      if (has) out.push(cur)
      cur = ''
      has = false
    } else (cur += c), (has = true)
  }
  if (has) out.push(cur)
  return out
}

const rCmdWords = (s: string) => rBashWords(s.replace(/\\/g, '\\\\').replace(/\^(.)/g, '\\$1').replace(/'/g, "\\'"))

const rPsWords = (s: string) =>
  words(s)
    .flatMap(w => w.split(/,(?=(?:[^"']|"[^"]*"|'[^']*')*$)/))
    .map(w => w.replace(/^[@$]?\(+|\)+$/g, '').replace(/^(["'])(.*)\1$/, '$2'))
    .filter(Boolean)

const rSpans = (s: string, shell: RWord['shell']): [number, number][] => {
  if (shell === 'bash') return simpleCommands(s)
  const spans: [number, number][] = []
  let quote = ''
  let start = 0
  let depth = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (shell === 'ps' && c === '`' && quote !== "'") i++
    else if (quote) {
      if (c === quote) quote = ''
    } else if (c === "'" || c === '"') quote = c
    else if (shell === 'ps' && c === '(') depth++
    else if (shell === 'ps' && c === ')') depth = Math.max(0, depth - 1)
    else if (c === '\n' && depth) continue
    else if (';&|\n'.includes(c)) {
      spans.push([start, i])
      start = i + 1
    }
  }
  spans.push([start, s.length])
  return spans
}

const rWordsOf = (text: string, shell: RWord['shell'], cds0: RWord['cds'], out: RWord[], each?: DmEach) => {
  tick()
  let cds = cds0

  let varCd: string[] | undefined
  let prevEnd = 0
  if (shell === 'ps') text = text.replace(/([,({|`])([ \t]*)(\r?\n)/g, (_, c: string, b: string, n: string) => c + b + ' '.repeat(n.length))
  if (shell === 'bash') text = text.replace(/\\\r?\n/g, '  ')
  const spans = rSpans(text, shell)

  let piped: string[] = []
  spans.forEach(([a, b], n) => {
    const before = text.slice(prevEnd, a)
    const after = text.slice(b, spans[n + 1]?.[0] ?? b)
    prevEnd = b
    const seg = text.slice(a, b)
    const all = shell === 'ps' ? rPsWords(seg) : shell === 'cmd' ? rCmdWords(seg) : rBashWords(seg)
    const inPipe = /^\s*\|\s*$/.test(before)
    if (!inPipe) piped = []
    const earlier = piped
    piped = [...piped, ...all].slice(-64)
    let k = 0
    while (k < all.length && PREFIX_WORD.test(all[k]!)) k++
    const word = bare(all[k] ?? '')
    each?.(seg, shell, cds)
    if (R_CD.test(word)) {

      const branch = /\|\|?\s*$/.test(before) || /^\s*\|(?!\|)/.test(after) || /\|\|/.test(after.slice(0, 2)) || /[({]|^\s*(?:if|then|else|elif|do|while|until)\b/.test(seg)
      const dest = all.slice(k + 1).filter(w => !/^-(?:path|literalpath|lp|stackname)$/i.test(w) && !/^-[A-Za-z]$/.test(w) && w !== '--')
      const d = dest[0] ?? '~'
      if (branch || dest.length > 1 || d === '-') cds = null
      else if (/[$%`]/.test(d)) cds = cds === null ? null : 'var'
      else if (/^(?:[A-Za-z]:|[\\/]|~)/.test(d)) cds = [d]
      else if (cds !== null && cds !== 'var') cds = [...cds, d]
      if (cds !== 'var') varCd = undefined
      else if (/[$%`]/.test(d)) varCd = []
      else if (varCd) varCd = [...varCd, d]
      return
    }

    if (/^cmd(?:\.exe)?$/.test(word) && /^\/\/[ck]$/i.test(all[k + 1] ?? '')) {
      rWordsOf(all.slice(k + 2).map(w => w.replace(/^\/\/(?=[A-Za-z?](?::|$))/, '/')).join(' '), 'cmd', cds, out, each)
      return
    }
    if (!R_WORD.test(word)) return

    if (shell === 'bash' && /(?:^|[^$])(?:\$\$)*\$(?:  )*['"]/.test(seg)) out.push({ word: seg, cds, shell, unreadable: true })
    const cmdSwitch = shell === 'cmd' || (shell === 'bash' && R_CMD_BUILTIN.test(word) && word !== 'rmdir')
    for (const w of [...all.slice(k + 1), ...earlier]) {
      if (w === '--' || /^-{1,2}[A-Za-z][\w-]*$/.test(w)) continue
      if (cmdSwitch && R_CMD_BUILTIN.test(word) && /^\/[A-Za-z?](?::\S*)?$/.test(w)) continue
      out.push(cds === 'var' && varCd ? { word: w, cds, shell, varCd } : { word: w, cds, shell })
    }
  })
  return cds
}

const rFinderWords = (text: string, shell: RWord['shell'], out: RWord[]) => {
  if (shell === 'cmd') return

  if (!/(?<![\w-])(?:remove-item|ri|rm|rmdir|rd|del|erase|move-item|mi|move|mv|rename-item|rni|ren|rename)(?![\w-])/i.test(text)) return
  let cmds: [string[], number, string][]
  try {
    cmds = compoundCommands(maskNotShell(text, shell === 'ps'), shell === 'ps')
  } catch {
    return
  }
  const cds: RWord['cds'] = words(text).some(w => R_CD.test(bare(w))) ? 'var' : []

  const seen = new Set<string>()
  for (const [all, k, seg] of cmds) {
    if (seen.has(seg) || !R_WORD.test(bare(all[k] ?? ''))) continue
    seen.add(seg)

    if (shell === 'bash' && /\$['"]/.test(seg.replace(/\\\r?\n/g, ''))) out.push({ word: seg, cds, shell, unreadable: true })
    const split = shell === 'ps' ? rPsWords(seg) : rBashWords(seg)
    const j = split.findIndex(w => R_WORD.test(bare(w.replace(/^.*=/, '').replace(/^[$@({!&.]+/, ''))))
    if (j < 0) continue
    const word = bare(split[j]!.replace(/^.*=/, '').replace(/^[$@({!&.]+/, ''))
    const cmdSwitch = shell === 'bash' && R_CMD_BUILTIN.test(word) && word !== 'rmdir'
    for (const w of split.slice(j + 1)) {
      if (w === '--' || /^-{1,2}[A-Za-z][\w-]*$/.test(w)) continue
      if (cmdSwitch && /^\/[A-Za-z?](?::\S*)?$/.test(w)) continue
      out.push({ word: w, cds, shell })
    }
  }
}

export const WSL_TEST = { off: { wsl: false, host: false, container: false } }
const CONTAINER_WORD = /^(?:docker|podman|nerdctl)$/

const piecesHeaded = (text: string, shell: RWord['shell'], words: RegExp) => {
  const out: { seg: string; c: ReturnType<typeof callOf> }[] = []
  if (shell === 'cmd') return out
  let cmds: [string[], number, string][]
  try { cmds = compoundCommands(maskNotShell(text, shell === 'ps'), shell === 'ps') } catch { return out }
  const seen = new Set<string>()
  for (const [, , seg] of cmds) {
    if (seen.has(seg)) continue
    seen.add(seg)
    const c = callOf(seg)
    if (words.test(c.word)) out.push({ seg, c })
  }
  return out
}

const wslWords = (text: string, shell: RWord['shell'], out: RWord[], read: (t: string) => void) => {
  if (!/wsl/i.test(text)) return
  for (const { seg, c } of piecesHeaded(text, shell, /^wsl$/)) {

    const ws = rBashWords(seg)
    const k = ws.findIndex(w => R_WORD.test(bare(w)))
    if (k >= 0) for (const w of ws.slice(k + 1)) if (w !== '--' && !/^-{1,2}[A-Za-z][\w-]*$/.test(w)) out.push({ word: w, cds: [], shell: 'bash' })
    for (let i = 0; i < c.all.length - 1; i++) if (/^-[A-Za-z]*c[A-Za-z]*$/.test(c.all[i]!.v)) read(c.all[i + 1]!.v)
  }
}

const containerMountWords = (text: string, shell: RWord['shell'], out: RWord[]) => {
  if (!/docker|podman|nerdctl/i.test(text)) return
  for (const { seg, c } of piecesHeaded(text, shell, CONTAINER_WORD))

    for (const v of shell === 'bash' ? rBashWords(seg).slice(1) : c.all.map(t => t.v))
      for (const m of v.matchAll(/[A-Za-z]:[\\/][^:,=]*|[^:,=]+/g)) {

        const p = m[0].trim()
        if (/^(?:[A-Za-z]:[\\/]|[\\/~]|\.\.?(?:[\\/]|$))|[\\/]/.test(p) && !/^-/.test(p)) out.push({ word: p, cds: [], shell: shell === 'ps' ? 'ps' : 'bash', mount: true })
      }
}

export const RB1B_TEST = {
  off: {
    pieces: false,
    findSh: false,
    busybox: false,
    turned: false,
    evalSrc: false,
    piped: false,
    trap: true,
    redirect: true,
    wsl: false,
    mnt: false,
    container: true,
    varCd: true,
    ruleU: false,
  },

  narrowShell: false,

  turnedUnquotedOnly: false,
}

const rb1bShell = (w: string) =>
  RB1B_TEST.narrowShell ? /^(?:(?:ba|da|z|k|a)?sh|busybox)$/.test(w) : (/sh$/.test(w) && !/^(?:ssh|rsh|mosh|autossh|pwsh)$/.test(w)) || w === 'busybox' || w === 'toybox'

const rb1bV = (t: Tok) => (t.raw.includes("$'") ? t.v : rBashWords(t.raw).join(''))
const RB1B_REDIRECT = /^(?:\d+|\{\w+\})?(?:<<<|<>|>>|>\||>&|<&|&>>|&>|>|<)(?!\()([\s\S]*)$/

const rb1bCall = (seg0: string) => {
  let seg = seg0.replace(/^\s*\$[\w:]+\s*[+-]?=\s*/, '')
  for (let g = 0; g < 16; g++) {
    const t = tokens(seg)
    const f = t[0]
    if (!f) break
    const r = RB1B_REDIRECT.exec(f.raw)
    let n = 0
    if (r) n = r[1] === '' ? 2 : 1
    else if (f.v === 'builtin') n = 1
    else if (f.v === 'exec' && t[1] && /^-/.test(t[1].v)) for (n = 1; t[n] && /^-/.test(t[n]!.v); ) n += t[n]!.v === '-a' ? 2 : 1
    if (!n) break
    seg = t[n] ? seg.slice(t[n]!.at) : ''
  }
  const c = callOf(seg)
  const t = tokens(seg)
  const k = c.word || t.length > c.all.length ? t.length - c.all.length - 1 : -1
  return { ...c, word: k >= 0 && t[k] ? bare(rb1bV(t[k]!)) : c.word, seg, t, k }
}

const rb1bHasRemove = (text: string, d = 0): boolean =>
  C_WORD.test(text.replace(/\\\r?\n/g, '').replace(/['"\\]/g, '')) || (d < 2 && text.includes("$'") && tokens(text).some(t => t.raw.includes("$'") && rb1bHasRemove(t.v, d + 1)))

const rb1bPipelines = (text: string) => {
  const pipes: string[][] = []
  let unclosed = false
  const todo = [text]
  for (let n = 0; n < todo.length && n < 512; n++) {
    tick()
    const s = todo[n]!
    const st: { close: string; at: number; q: string; inner: boolean }[] = []
    let q = ''
    let pipe: string[] = []
    let start = 0
    const endEl = (i: number) => {
      if (s.slice(start, i).trim()) pipe.push(s.slice(start, i))
    }
    const endPipe = (i: number) => {
      endEl(i)
      if (pipe.length) pipes.push(pipe)
      pipe = []
    }
    for (let i = 0; i < s.length; i++) {
      const c = s[i]!
      const top = st[st.length - 1]
      if (q === "'") {
        if (c === "'") q = ''
        continue
      }
      if (q === "$'") {
        if (c === '\\') i++
        else if (c === "'") q = ''
        continue
      }
      if (c === '\\') {
        i++
        continue
      }
      if (top?.close === '`' && c === '`') {
        st.pop()
        if (!st.length) todo.push(s.slice(top.at, i))
        q = top.q
        continue
      }
      if (q === '"') {
        if (c === '"') q = ''
        else if (s.startsWith('$(', i)) st.push({ close: ')', at: i + 2, q: '"', inner: true }), (q = ''), i++
        else if (c === '`') st.push({ close: '`', at: i + 1, q: '"', inner: true }), (q = '')
        continue
      }
      if (c === '#' && (i === 0 || /[\s;&|(){}]/.test(s[i - 1]!))) {
        const e = s.indexOf('\n', i)
        i = e < 0 ? s.length : e - 1
        continue
      }
      if (c === "'") q = "'"
      else if (c === '$' && s[i + 1] === "'") (q = "$'"), i++
      else if (c === '"') q = '"'
      else if (c === '`') st.push({ close: '`', at: i + 1, q: '', inner: true })
      else if (c === '$' && s[i + 1] === '{') st.push({ close: '}', at: i + 2, q: '', inner: false }), i++
      else if (c === '(') st.push({ close: ')', at: i + 1, q: '', inner: true })
      else if (c === '{' && /[\s;&|(]/.test(s[i - 1] ?? ' ') && /\s/.test(s[i + 1] ?? '')) st.push({ close: '}', at: i + 1, q: '', inner: true })
      else if (top && c === top.close) {
        st.pop()
        if (!st.length && top.inner) todo.push(s.slice(top.at, i))
        q = top.q
      } else if (st.length) continue
      else if (c === '|' && s[i + 1] !== '|') {
        endEl(i)
        if (s[i + 1] === '&') i++
        let j = i + 1
        for (let g = 0; g < 4096; g++) {
          while (j < s.length && /\s/.test(s[j]!)) j++
          if (s[j] === '#') {
            const e = s.indexOf('\n', j)
            j = e < 0 ? s.length : e
          } else if (s[j] === '\\' && /^\r?\n/.test(s.slice(j + 1, j + 3))) j += s[j + 1] === '\r' ? 3 : 2
          else break
        }
        start = j
        i = j - 1
      } else if (c === '&' && (s[i + 1] === '>' || s[i - 1] === '>' || s[i - 1] === '<')) continue
      else if (';&|\n'.includes(c)) {
        endPipe(i)
        if (s[i + 1] === c) i++
        start = i + 1
      }
    }
    if (q || st.length) unclosed = true
    endPipe(s.length)
  }
  return { pipes, unclosed }
}
const RB1B_STDIN = /^(?:\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0|-)$/

const rb1bSink = (el: string, d = 0): boolean => {
  if (d > 4) return false
  const g = /^\s*[({]([\s\S]*)$/.exec(el)
  if (g) return rb1bPipelines(g[1]!.replace(/[)}]\s*$/, '')).pipes.some(p => p.some(x => rb1bSink(x, d + 1)))
  const c = rb1bCall(el)
  const t = c.t
  const head = t[0] ? rb1bV(t[0]) : ''
  if (head === 'source' || head === '.' || c.word === 'source') {
    const i = head === 'source' || head === '.' ? 1 : c.k + 1
    const f = t[i]
    return !f || RB1B_STDIN.test(rb1bV(f)) || /^<\(/.test(f.raw)
  }
  if (c.word === 'busybox' || c.word === 'toybox') {
    let j = c.k + 1
    while (t[j] && /^-/.test(t[j]!.v)) j++
    return !!t[j] && rb1bSink(c.seg.slice(t[j]!.at), d + 1)
  }
  if (c.word === 'wsl') {
    const f = fromArgs('wsl', c.args, c.seg, c.all)
    return !!f && (!!f.stdin || (!!f.texts?.[0] && rb1bSink(f.texts[0], d + 1)))
  }
  if (!rb1bShell(c.word)) return false
  const a = c.args
  const ci = a.findIndex(x => /^-[A-Za-z]*c[A-Za-z]*$/.test(x.v))
  if (ci >= 0) {
    const p = a.slice(ci + 1).find(x => !x.v.startsWith('-'))
    return !p || /^\{\}$/.test(p.v) || t.slice(0, c.k).some(x => bare(rb1bV(x)) === 'xargs') || rb1bPipelines(p.v).pipes.some(pp => pp.some(x => rb1bSink(x, d + 1)))
  }
  if (a.some(x => /^-[A-Za-z]*s[A-Za-z]*$/.test(x.v))) return true
  for (let i = 0; i < a.length; i++) {
    const v = a[i]!.v
    if (/^[-+]o$|^--(?:rcfile|init-file)$/.test(v)) i++
    else if (/^[-+]/.test(v) && v !== '-') continue
    else return RB1B_STDIN.test(v)
  }
  return true
}

const rb1bTrapAction = (c: ReturnType<typeof rb1bCall>): string | null | undefined => {
  if (c.word !== 'trap') return undefined
  let a = c.k + 1
  while (c.t[a] && /^(?:--|-p|-l|-P)$/.test(c.t[a]!.v)) a++
  const raw = c.t[a]?.raw
  if (raw === undefined) return undefined
  return /^'[^']*'$|^"[^"\\$`]*"$|^[^\s'"\\$`]+$/.test(raw) ? rb1bV(c.t[a]!) : null
}

const rb1bTraps = (text0: string) => {
  const text = text0.replace(/\\\r?\n/g, '')
  const acts = new Set<string>()
  for (const seg of rb1bPieces(text, false, rb1bPipelines(maskNotShell(text, false)).pipes).all) {
    const a = rb1bTrapAction(rb1bCall(seg))
    if (typeof a === 'string') acts.add(a)
  }
  return acts
}

const rb1bPieces = (text: string, isPs: boolean, pipes: string[][]) => {
  const out = new Set<string>()
  const exec = new Set<string>()
  try {

    const seen = new Set<string>()
    for (const [, , seg] of compoundCommands(maskNotShell(text, isPs), isPs)) {
      if (seen.has(seg)) continue
      seen.add(seg)
      if (isPs ? !((seg.replace(/`./g, '').match(/"/g)?.length ?? 0) % 2) : !rb1bPipelines(seg).unclosed) out.add(seg)
    }
  } catch {

  }
  for (const p of pipes) for (const e of p) if (!/^\s*[({]/.test(e)) out.add(e)
  if (!RB1B_TEST.off.findSh)
    for (const seg of [...out]) {
      if (!/-(?:exec|ok)/.test(seg)) continue
      const t = tokens(seg)

      let from = -1
      for (let j = 0; j <= t.length; j++) {
        const end = j === t.length || /^(?:;|\+)$/.test(t[j]!.v.replace(/^\\/, ''))
        if (from >= 0 && (end || FIND_EXEC.test(t[j]!.v))) {
          if (from < j) exec.add(seg.slice(t[from]!.at, j === t.length ? seg.length : t[j]!.at))
          from = -1
        }
        if (j < t.length && FIND_EXEC.test(t[j]!.v)) from = j + 1
      }
    }
  for (const x of exec) out.add(x)
  return { all: out, exec }
}

const RB1B_NOT_RUN = /^(?:ssh|scp|kubectl|cmd|git|npm|pnpm|yarn|bun|echo|printf|grep|egrep|fgrep|rg|sed|awk|man|help|which|type|whereis)$/
type RbRead = (p: Payload) => void

const rb1bRead = (text: string, shell: RWord['shell'], out: RWord[], read: RbRead) => {
  if (shell === 'cmd') return
  const off = RB1B_TEST.off
  if (Object.values(off).every(Boolean)) return
  tick()
  const isPs = shell === 'ps'

  const flat = isPs ? text : text.replace(/\\\r?\n/g, '')
  if (!C_WORD.test(flat.replace(/['"\\`^]/g, '')) && !/\$['"]|\\(?:x|u|[0-7])/.test(flat)) return
  const refuse = (what: string, why: string) => out.push({ word: what, cds: [], shell: 'bash', unreadable: true, why })
  const cds: RWord['cds'] = words(flat).some(w => R_CD.test(bare(w))) ? 'var' : []
  const sp = isPs ? { pipes: [] as string[][], unclosed: false } : rb1bPipelines(maskNotShell(flat, false))
  const pieces = rb1bPieces(flat, isPs, sp.pipes)
  const one = (seg: string, d: number) => {
    const fromFind = pieces.exec.has(seg)
    if (d > 3) return
    const c = rb1bCall(seg)
    const w = c.word
    if (!w) return

    if (!off.pieces || fromFind) {
      const f = fromArgs(rb1bShell(w) && !SH_WORD.test(w) && w !== 'busybox' && w !== 'toybox' ? 'sh' : w, c.args, c.seg, c.all)
      if (f?.texts && f.local && !f.plain && !f.failed && !f.undecodable) {
        const evals = /^(?:\w+ -c|eval|iex|invoke-expression)$/.test(f.via)
        for (const x of new Set(f.texts)) if (!(evals && COMPUTED.test(x))) read({ ...f, text: x })
      }

      if (!isPs && w === 'cmd' && /^\/\/[ck]$/i.test(c.args[0]?.v ?? '') && c.args[1])
        read({ isPowerShell: false, local: true, via: 'cmd /c', text: c.args.slice(1).map(x => x.v.replace(/^\/\/(?=[A-Za-z?](?::|$))/, '/')).join(' ') })

      if (!isPs && seg.includes('\\`')) read({ isPowerShell: false, local: true, via: 'sh', text: seg.replace(/\\`/g, '`') })
    }

    if (!off.wsl && w === 'wsl') {
      const f = fromArgs('wsl', c.args, c.seg, c.all)
      const cd = c.args.findIndex(x => x.v === '--cd')
      const dir = cd >= 0 ? c.args[cd + 1]?.v : undefined
      const pre = dir && !/^~/.test(dir) ? `cd '${dir.replace(/'/g, "'\\''")}' && ` : ''
      for (const x of new Set(f?.texts ?? [])) read({ isPowerShell: false, local: true, via: 'wsl', text: pre + x })
    }

    if (!off.busybox && (w === 'busybox' || w === 'toybox')) {
      let j = c.k + 1
      while (c.t[j] && /^-/.test(c.t[j]!.v)) j++
      if (c.t[j]) {
        const applet = c.seg.slice(c.t[j]!.at)
        rWordsOf(applet, shell, [], out)
        one(applet, d + 1)
      }
    }
    if (!isPs && !off.trap) {
      const a = rb1bTrapAction(c)
      if (typeof a === 'string') read({ isPowerShell: false, local: true, via: 'trap', text: a })
      else if (a === null && rb1bHasRemove(c.seg.slice(c.t[c.k + 1]?.at ?? 0)))
        refuse(c.seg, 'a trap action the guard cannot read as a plain literal holds a remove/move/rename word; write the action as one quoted string')
    }
    if (!isPs && !off.evalSrc) {
      const head = c.t[0] ? rb1bV(c.t[0]) : ''
      const src = head === 'source' || head === '.' || w === 'source'
      if (src || rb1bShell(w)) {

        for (const s of subSpans(c.seg, false))
          if (c.seg.includes(`<(${s.inner}`) && rb1bHasRemove(s.inner)) refuse(s.inner, 'text fed to a shell or to source through <( ) holds a remove/move/rename word')
        const here = hereString(c.seg)
        const f0 = src ? c.t[head === 'source' || head === '.' ? 1 : c.k + 1] : undefined
        const stdinSrc = src && (!f0 || RB1B_STDIN.test(rb1bV(f0)))
        const dashC = c.args.some(x => /^-[A-Za-z]*c[A-Za-z]*$/.test(x.v))
        if (here !== undefined && (stdinSrc || (rb1bShell(w) && !dashC && /[$`]/.test(c.seg.slice(c.seg.indexOf('<<<'))))) && rb1bHasRemove(c.seg.slice(c.seg.indexOf('<<<') + 3)))
          refuse(here, 'a here-string fed to source, or a computed one fed to a shell, holds a remove/move/rename word')
      }
    }

    if (!off.turned && !isPs && !R_WORD.test(w) && !RB1B_NOT_RUN.test(w) && !RB1B_CONTAINER.test(w)) {
      for (let j = c.k + 1; j < c.t.length; j++) {
        const x = c.t[j]!

        if ((RB1B_TEST.turnedUnquotedOnly && /['"]/.test(x.raw)) || !R_WORD.test(bare(rb1bV(x)))) continue
        const rest = c.seg.slice(x.at + x.raw.length)
        const cmdSwitch = R_CMD_BUILTIN.test(bare(rb1bV(x))) && bare(rb1bV(x)) !== 'rmdir'
        for (const v of isPs ? rPsWords(rest) : rBashWords(rest))
          if (v !== '--' && !/^-{1,2}[A-Za-z][\w-]*$/.test(v) && !RB1B_REDIRECT.test(v) && !(cmdSwitch && /^\/{1,2}[A-Za-z?](?::\S*)?$/.test(v)))
            out.push({ word: v, cds, shell })
        break
      }
    }
  }
  for (const seg of pieces.all) one(seg, 0)
  if (isPs) return

  if (!off.piped)
    for (const p of sp.pipes) {
      let prodHas = rb1bHasRemove(p[0] ?? '')
      for (let e = 1; e < p.length; e++) {
        if (rb1bSink(p[e]!)) {
          const pc = e === 1 ? rb1bCall(p[0]!) : undefined
          const lit = pc && /^(?:echo|printf)$/.test(pc.word) && !/[$`]/.test(p[0]!)
          if (lit) read({ isPowerShell: false, local: true, via: 'sh', text: pc.args.slice(pc.word === 'printf' && pc.args.length > 1 ? 1 : 0).map(x => x.v).join(' ') })

          const pfc = PF_TEST.off ? undefined : rb1bCall(pfOpen(p[0]!))
          if (pfc && /^(?:echo|printf)$/.test(pfc.word)) {
            const pf = pfProducer(pfc.word, pfc.args, p[0]!)
            const why = pf.why ?? (!lit && pf.texts.some(t => rb1bHasRemove(t)) ? 'text piped into a shell holds a remove/move/rename word, and the guard cannot read what the shell receives' : undefined)
            if (why) {
              refuse(p.slice(0, e + 1).join(' | ').slice(0, 400), why)
              break
            }
            if (lit) for (const text of pf.texts) read({ isPowerShell: false, local: true, via: 'sh', text })
          }
          if (!lit && prodHas) {
            refuse(p.slice(0, e + 1).join(' | ').slice(0, 400), 'text piped into a shell holds a remove/move/rename word, and the guard cannot read what the shell receives')
            break
          }
        }
        prodHas ||= rb1bHasRemove(p[e]!)
      }
    }

  if (!off.ruleU)
    for (const p of sp.pipes)
      for (const el of p) {
        if (/^\s*[({]/.test(el) || !/(?:^|[^$])(?:\$\$)*\$['"]/.test(el)) continue
        const c = rb1bCall(el)
        const turnable = !RB1B_NOT_RUN.test(c.word) && !RB1B_CONTAINER.test(c.word)
        if (R_WORD.test(c.word) || (turnable && c.t.slice(c.k + 1).some(x => R_WORD.test(bare(rb1bV(x)))))) out.push({ word: el.slice(0, 400), cds: [], shell: 'bash', unreadable: true })
      }

  if (!off.redirect)
    for (const p of sp.pipes)
      for (const el of p) {
        if (!/[<>]/.test(el)) continue
        const t = tokens(el)
        if (!t.some(x => RB1B_REDIRECT.test(x.raw))) continue
        const j = t.findIndex(x => R_WORD.test(bare(rb1bV(x))))
        if (j < 0) continue
        const cmdSwitch = R_CMD_BUILTIN.test(bare(rb1bV(t[j]!))) && bare(rb1bV(t[j]!)) !== 'rmdir'
        for (let i = j + 1; i < t.length; i++) {
          const r = RB1B_REDIRECT.exec(t[i]!.raw)
          const raw = r ? r[1] || t[++i]?.raw || '' : t[i]!.raw
          for (const v of rBashWords(raw)) {
            if (v === '--' || /^-{1,2}[A-Za-z][\w-]*$/.test(v)) continue
            if (cmdSwitch && /^\/[A-Za-z?](?::\S*)?$/.test(v)) continue
            out.push({ word: v, cds, shell })
          }
        }
      }

  if (!off.evalSrc && /<</.test(flat))
    for (const doc of heredocs(flat)) {
      const sps = simpleCommands(doc.line.slice(0, doc.at))
      const [a, b] = sps[sps.length - 1]!
      const c = rb1bCall(doc.line.slice(a, b))
      const head = c.t[0] ? rb1bV(c.t[0]) : ''
      const body = flat.split('\n').slice(doc.from, doc.to).join('\n')
      if ((head === 'source' || head === '.' || c.word === 'source') && rb1bHasRemove(body)) refuse(body, 'a heredoc fed to source holds a remove/move/rename word')
    }
}

const RB1B_CONTAINER = /^(?:docker|podman|nerdctl|docker-compose|podman-compose)$/
const rb1bMounts = (text: string, shell: RWord['shell'], out: RWord[]) => {
  if (!/docker|podman|nerdctl/i.test(text.replace(/['"\\^`]/g, ''))) return
  const segs = new Set<string>()
  if (shell === 'cmd') for (const [a, b] of rSpans(text, 'cmd')) segs.add(text.slice(a, b))
  else
    try {
      for (const [, , seg] of compoundCommands(maskNotShell(text, shell === 'ps'), shell === 'ps')) segs.add(seg)
    } catch {
      return
    }
  for (const seg of segs) {
    const c = rb1bCall(seg)
    let args: string[]
    if (RB1B_CONTAINER.test(c.word)) {
      const rest = c.seg.slice(c.t[c.k]!.at)
      args = shell === 'bash' ? rBashWords(rest).slice(1) : shell === 'cmd' ? rCmdWords(rest).slice(1) : c.all.map(x => x.v)
    } else if (shell === 'ps' && /^(?:start-process|start|saps)$/.test(c.word)) {
      const items = c.all.flatMap(x => x.raw.split(/,(?=(?:[^'"]|'[^']*'|"[^"]*")*$)/)).map(x => tokens(x.trim())[0]?.v ?? '')
      const i = items.findIndex(x => RB1B_CONTAINER.test(bare(x)))
      if (i < 0) continue
      args = items.slice(i + 1)
    } else continue
    const sh = shell === 'ps' ? 'ps' : shell === 'cmd' ? 'cmd' : 'bash'
    for (const a of args) {
      const v = a.replace(/^--?[A-Za-z][\w-]*=/, '').replace(/^-[A-Za-z](?=[\\/~.]|[A-Za-z]:[\\/])/, '')
      const hosts = new Set<string>()
      for (const f of v.split(',')) {
        const kv = /^([A-Za-z][\w-]*)=([\s\S]*)$/.exec(f)
        if (kv) {
          if (/^(?:source|src)$/i.test(kv[1]!)) hosts.add(kv[2]!)
          continue
        }
        const m = /^((?:[A-Za-z]:[\\/])?[^:]*):[\s\S]/.exec(f)
        if (m && /[\\/]|^\.\.?$|^~/.test(m[1]!)) hosts.add(m[1]!)
      }
      for (const h of hosts) out.push({ word: h, cds: [], shell: sh, mount2: 'host' })
      for (const m of a.matchAll(/[A-Za-z]:[\\/][^:,=]*|[^:,=]+/g)) {
        const p = m[0].trim()
        if (!hosts.has(p) && /[\\/]/.test(p) && !/^-/.test(p)) out.push({ word: p, cds: [], shell: sh, mount2: 'other' })
      }
    }
  }
}
export const WRAPU_TEST = { off: false }

const wrapUChunks = (t: string): string[] => {
  const out: string[] = []
  let cur = '', q = ''
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!
    if (q) {
      cur += c
      if (c === '\\' && q !== "'") { cur += t[i + 1] ?? ''; i++ }
      else if ((q === "'" || q === '$') && c === "'") q = ''
      else if (q === '"' && c === '"') q = ''
      continue
    }
    if (c === '\\') { cur += c + (t[i + 1] ?? ''); i++; continue }
    if (c === '$' && t[i + 1] === "'") { q = '$'; cur += "$'"; i++; continue }
    if (c === "'" || c === '"') { q = c; cur += c; continue }
    if (c === ';' || c === '\n' || c === '\r' || c === '|' || c === '&') { out.push(cur); cur = ''; continue }
    cur += c
  }
  out.push(cur)
  return out
}

export const rWords = (command: string, isPowerShell: boolean, each?: DmEach): RWord[] => {
  const out: RWord[] = []

  const walked = new Set<string>()

  const walk = (text: string, shell: RWord['shell'], depth: number, plain = false, inPlain = false) => {
    const under = plain || inPlain
    const ea: DmEach | undefined = each && (under || depth > 0) ? (s, sh, c, _p, n) => each(s, sh, c, under, depth > 0 || n) : each

    if (plain) each?.(text, shell, [], 'whole', depth > 1)
    const n0 = out.length
    try {
      walkIn(text, shell, depth, plain, under, ea)
    } finally {
      if (under) for (let i = n0; i < out.length; i++) R_PLAIN_WORDS.add(out[i]!)
    }
  }
  const walkIn = (text: string, shell: RWord['shell'], depth: number, plain: boolean, under: boolean, each: DmEach | undefined) => {
    rWordsOf(text, shell, [], out, each)
    rFinderWords(text, shell, out)
    if (each) {
      dmFinderPieces(text, shell, each)

      if (/>[|&]/.test(text)) rWordsOf(text.replace(/(>>?)[|&](?![\d-])/g, '$1 '), shell, [], [], each)
    }

    if (!WSL_TEST.off.wsl) wslWords(text, shell, out, t => { if (depth < 3) walk(t, 'bash', depth + 1, false, under) })
    if (!WSL_TEST.off.container) (RB1B_TEST.off.container ? containerMountWords : rb1bMounts)(text, shell, out)

    const pending: Payload[] = []
    if (!plain) rb1bRead(text, shell, out, p => void pending.push(p))

    if (shell === 'bash')
      for (const chunk of text.replace(/\\\r?\n/g, '').split(/;|&&|\|\|?|\r?\n/)) {
        if (!/(?:^|[^$])(?:\$\$)*\$['"]/.test(chunk)) continue
        const ws = words(chunk.replace(/^[\s({!]+/, ''))
        let k = 0
        while (k < ws.length && (PREFIX_WORD.test(ws[k]!) || /^(?:if|then|else|elif|do|while|until|time)$/.test(ws[k]!))) k++
        if (R_WORD.test(bare(ws[k] ?? ''))) out.push({ word: chunk, cds: [], shell, unreadable: true })
      }

    if (shell === 'bash' && !WRAPU_TEST.off)
      for (const chunk of wrapUChunks(text.replace(/\\\r?\n/g, ''))) {
        if (!/(?:^|[^$])(?:\$\$)*\$['"]/.test(chunk)) continue
        if (words(chunk).some(w => R_WORD.test(w))) out.push({ word: chunk, cds: [], shell, unreadable: true })
      }

    if (shell === 'bash' && /[<>]&|&>/.test(text)) {
      const m = text.replace(/&>>?\s*[^\s;&|<>()]*|\d*[<>]&\s*(?:\d+-?|-|[^\s;&|<>()]*)/g, s => ' '.repeat(s.length))
      rWordsOf(m, shell, [], out)
      rFinderWords(m, shell, out)
    }
    if (depth >= 3) return
    for (const p of payloads(text, shell === 'ps')) {

      if (!p.isPowerShell && /^(?:bash|sh|dash|zsh|ksh|eval)(?:\s|$)/.test(p.via)) {
        const body = String(p.text ?? text)
        if ((p.failed || p.undecodable) && C_WORD.test(body)) out.push({ word: body, cds: [], shell: 'bash', unreadable: true })
        else if (shell === 'ps') {
          const t = text.replace(/`/g, '').replace(/\\\r?\n/g, '')
          if (/\$['"]/.test(t) && C_WORD.test(t)) out.push({ word: body, cds: [], shell: 'bash', unreadable: true })
        }
      }

      if (!RB1B_TEST.off.wsl && !p.local && /(?:^|\()wsl\b/.test(p.via) && !p.failed && !p.undecodable && !walked.has(`bash\0${p.text}`)) {
        walked.add(`bash\0${p.text}`)
        walk(p.text, 'bash', depth + 1, false, under)
      }
      if (p.failed || p.undecodable || !p.local) continue

      if (shell === 'ps' && !p.isPowerShell && /\$['"]/.test(text.replace(/`\r?\n/g, '')) && C_WORD.test(p.text))
        out.push({ word: p.text, cds: [], shell: 'bash', unreadable: true })
      walked.add(`${p.plain ? 'plain ' : ''}${/^cmd\b/.test(p.via) ? 'cmd' : p.isPowerShell ? 'ps' : 'bash'}\0${p.text}`)
      inPayload(p, () => walk(p.text, /^cmd\b/.test(p.via) ? 'cmd' : p.isPowerShell ? 'ps' : 'bash', depth + 1, !!p.plain, under))
    }
    for (const p of pending) {
      const sh = /^cmd\b/.test(p.via) ? 'cmd' : p.isPowerShell ? 'ps' : 'bash'
      const key = `${sh}\0${p.text}`
      if (walked.has(key)) continue
      walked.add(key)
      inPayload(p, () => walk(p.text, sh, depth + 1, false, under))
    }
  }
  let text: string
  try {
    text = maskWrites(command)
  } catch {
    text = command
  }
  walk(text, isPowerShell ? 'ps' : 'bash', 0)

  if (!WSL_TEST.off.host)
    for (const w of out.slice()) if (/^\/+mnt\/host\/[a-z](?:\/|$)/i.test(w.word)) out.push({ ...w, word: w.word.replace(/^\/+mnt\/host\//i, '/mnt/') })
  return out
}
const R_WHY = (word: string, what: string) =>
  `${NAME} rule R: this removes, moves or renames ${what} (the word ${JSON.stringify(word)}, resolved the way the shell reads it). A drive root, the system folders (Windows, Users, Program Files, Program Files (x86) and ProgramData, on any drive), your user profile and its .claude folder are refused in any spelling; if it really must run, the user runs it themselves.`
const rLower = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const rProt = (p: string) => R_PROTECTED.has(p) || p === rLower(PATHS_HOME) || p === `${rLower(PATHS_HOME)}/.claude`
const rIsTop = (p: string) => R_ROOTS.has(p) || rProt(p)

export type RFs = {
  list: (dir: string) => Promise<{ name: string; isLink: boolean }[]>

  target: (dir: string, name: string) => Promise<string | null>
}

const rHub = (p: string) => p

const rGlob = (seg: string) =>
  new RegExp(`^${seg.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\[(?![^\]]*\])/g, '\\[').replace(/\[!/g, '[^').replace(/\*/g, '.*').replace(/\?/g, '.')}$`)
const R_WILD = /[*?[]/
class RRefuse extends Error {}

export const rWhy = async (command: string, isPowerShell: boolean, cwd: string, tempDir: string, fs: RFs, each?: DmEach, onWords?: (list: readonly RWord[]) => void) => {
  const list = rWords(command, isPowerShell, each)
  onWords?.(list)
  if (!list.length) return undefined
  const cache = new Map<string, Promise<unknown>>()
  const ask = <T>(key: string, q: () => Promise<T>): Promise<T> => {
    tick()
    let r = cache.get(key) as Promise<T> | undefined
    if (!r) {
      if (cache.size >= R_MAX_QUESTIONS) throw new RRefuse('more than 16 file-system questions in one command')
      r = q()
      r.catch(() => {})
      cache.set(key, r)
    }
    return r
  }

  const bases = [cwd, tempDir].map(b => rHub(rLower(b))).filter(b => /^[a-z]:/.test(b))
  const land = async (lc0: string) => {
    const lc = rHub(lc0)
    let segs = lc.split('/')
    const base = bases.filter(b => lc === b || lc.startsWith(`${b}/`)).sort((x, y) => y.length - x.length)[0]
    let i = base ? base.split('/').length : 1
    for (let guard = 0; i < segs.length; guard++) {
      if (guard > 64) throw new RRefuse('a chain of links too long to follow')
      const dir = segs.slice(0, i).join('/')
      const entries = await ask(`l:${dir}`, () => fs.list(i === 1 ? `${dir}/` : dir)).catch(() => undefined)
      const e = entries?.find(x => x.name.toLowerCase() === segs[i])
      if (!e) break
      if (e.isLink) {
        const raw = await ask(`t:${dir}/${segs[i]}`, () => fs.target(dir, segs[i]!)).catch(() => {
          throw new RRefuse(`a link whose target the guard cannot read (${dir}/${segs[i]})`)
        })

        if (raw === null) break

        if (/^\\\?\?\\(?:Volume\{|UNC\\)/i.test(raw)) throw new RRefuse(`a link that leaves C: (${dir}/${segs[i]} -> ${raw})`)
        const tl = rHub(rLower(shellPath(raw.replace(/^\\\?\?\\(?=[A-Za-z]:)/, ''), dir)))
        if (tl === UNKNOWN.toLowerCase() || !R_ASK_DRIVE.test(tl)) throw new RRefuse(`a link that leaves C: (${dir}/${segs[i]} -> ${raw})`)
        segs = [...tl.split('/'), ...segs.slice(i + 1)]
        i = 1
        continue
      }
      i++
    }
    return segs.join('/')
  }
  try {
    return await rCheck(list, cwd, tempDir, land)
  } catch (x) {
    if (x instanceof RRefuse) return R_WHY(command.slice(0, 80), x.message)
    throw x
  }
}

export const POSIX_TEST = { off: false, offBackslash: false }
const posixOf = (p: string) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`)

const posixBases = (cds: RWord['cds'], cwd: string, tempDir: string): string[] => {
  const home = posixOf(tempDir.replace(/[\\/]AppData[\\/]Local[\\/]Temp[\\/]?$/i, ''))
  const start = /^[A-Za-z]:/.test(cwd) ? posixOf(cwd) : undefined
  if (cds === 'var' || cds === null || start === undefined) return []
  let base = start
  for (const d0 of cds) {
    const d = d0.replace(/\\/g, '/')
    if (/^[A-Za-z]:/.test(d)) base = posixOf(d)
    else if (d.startsWith('/')) base = d
    else if (d === '~' || d.startsWith('~/')) base = home + d.slice(1)
    else if (d.startsWith('~')) return []
    else base = `${base}/${d}`
  }
  return [base]
}

export const posixDrivePath = (word: string, base: string | undefined, tempDir: string): string | undefined => {

  const w = word
  if (/^[A-Za-z]:/.test(w) || /[$`]/.test(w)) return undefined
  const home = posixOf(tempDir.replace(/[\\/]AppData[\\/]Local[\\/]Temp[\\/]?$/i, ''))
  let abs: string
  if (w.startsWith('/')) abs = w
  else if (w === '~' || w.startsWith('~/')) abs = home + w.slice(1)
  else if (w.startsWith('~')) return undefined
  else {
    if (base === undefined) return undefined
    abs = `${base}/${w}`
  }
  const out: string[] = []
  for (const s of abs.split('/')) {
    if (s === '' || s === '.') continue
    if (s === '..') out.pop()
    else out.push(s)
  }
  const p = out.map(s => s.toLowerCase())
  if (!RB1B_TEST.off.mnt) {

    if ((p.length === 1 && p[0] === 'mnt') || (p.length === 2 && p[0] === 'mnt' && p[1] === 'host')) return 'c:'
    const at = p[0] === 'mnt' ? (p[1] === 'host' ? 2 : 1) : p[0] === 'cygdrive' ? 1 : p[0] === 'proc' && p[1] === 'cygdrive' ? 2 : 0
    if (p[at] !== undefined && R_WILD.test(p[at]!)) {
      const g = rGlob(p[at]!)
      const alts = [...R_ROOTS].filter(r => g.test(r[0]!)).map(r => rHub([r, ...p.slice(at + 1)].join('/')))
      if (alts.length) return alts.find(a => rIsTop(a.split('/').some(s => R_WILD.test(s)) ? a.split('/').slice(0, 2).join('/') : a)) ?? alts[0]
    }
  }
  let rest: string[] | undefined
  let d: string | undefined
  if (p[0] === 'cygdrive' && /^[a-z]$/.test(p[1] ?? '')) [d, rest] = [p[1], p.slice(2)]
  else if (p[0] === 'proc' && p[1] === 'cygdrive' && /^[a-z]$/.test(p[2] ?? '')) [d, rest] = [p[2], p.slice(3)]
  else if (p[0] === 'mnt' && p[1] === 'host' && /^[a-z]$/.test(p[2] ?? '')) [d, rest] = [p[2], p.slice(3)]
  else if (p[0] === 'mnt' && /^[a-z]$/.test(p[1] ?? '')) [d, rest] = [p[1], p.slice(2)]
  else if (/^[a-z]$/.test(p[0] ?? '')) [d, rest] = [p[0], p.slice(1)]
  if (!d || !rest) return undefined
  return rHub([`${d}:`, ...rest].join('/'))
}
const rCheck = async (list: RWord[], cwd: string, tempDir: string, land: (lc: string) => Promise<string>) => {
  for (const { word, cds, shell, unreadable, mount, why, varCd, mount2 } of list) {
    if (unreadable) return R_WHY(word.slice(0, 120), why ?? "a path written as $'…' or $\"…\" (rule U): the path rules cannot read these words, and bash keeps backslashes the guard drops; write the path plainly")
    const t = shell === 'bash' ? word : normalize(word, tempDir)

    if (mount2) {
      if (/[$%]/.test(t)) continue
      const lcs: string[] = []
      const c = shellPath(t, cwd)
      if (c !== UNKNOWN) lcs.push(rHub(rLower(c)))
      if (shell === 'bash' || /^[\\/]/.test(t))
        for (const f of new Set([t, t.replace(/\\/g, '/')])) {
          const a = posixDrivePath(f.replace(/^\/+run\/desktop(?=\/mnt\/host\/)/i, ''), /^[A-Za-z]:/.test(cwd) ? posixOf(cwd) : undefined, tempDir)
          if (a) lcs.push(a)
        }
      for (const lc of lcs) {
        if (mount2 === 'host' ? rIsTop(lc) : rProt(lc)) return R_WHY(word, `${lc}, mounted into a container (whatever runs there can remove it)`)
        const segs = lc.split('/')
        if (mount2 === 'host' && R_ROOTS.has(segs[0]!) && /~\d/.test(segs[1] ?? '')) return R_WHY(word, `${lc}, a short name at the top of a drive, mounted into a container`)
      }
      continue
    }

    if (mount) {
      if (/[$%]/.test(t)) continue
      const c = shellPath(t, cwd)
      const lc = c === UNKNOWN ? '' : rHub(rLower(c))
      if (lc && rIsTop(lc)) return R_WHY(word, `${lc}, mounted into a container (whatever runs there can remove it)`)
      continue
    }

    if (/[$%]/.test(t.replace(/^-[A-Za-z]+:/, '').replace(/^[\\/]{2}(?:[?.][\\/]unc[\\/])?[^\\/]+[\\/][a-z]\$(?=[\\/]|$)/i, ''))) continue

    if (shell === 'bash' && !POSIX_TEST.off) {
      const atP = (p: string) => (R_ASK_DRIVE.test(p) && p.split('/').length > 1 ? land(p) : Promise.resolve(p))
      const forms = [t, ...(t.includes('\\') && !POSIX_TEST.offBackslash ? [t.replace(/\\/g, '/')] : [])]
      const bases: (string | undefined)[] = posixBases(cds, cwd, tempDir)
      if (!bases.length) bases.push(undefined)

      let own: string | undefined
      if (cds !== 'var' && !(cds === null && !/^(?:[A-Za-z]:|[\\/]|~)/.test(t))) {
        let h = cwd
        if (cds) for (const d of cds) h = shellPath(d, h)
        const c0 = h === UNKNOWN ? UNKNOWN : shellPath(t, h)
        if (c0 !== UNKNOWN) own = rLower(c0)
      }
      const seen = new Set<string>()
      for (const f of forms)
        for (const b of bases) {
          const alt = posixDrivePath(f, b, tempDir)
          if (!alt || seen.has(alt) || alt === own) continue
          seen.add(alt)
          const as = alt.split('/')
          const w = as.findIndex(s => R_WILD.test(s))
          if (w < 0) {
            const real = await atP(alt)
            if (rIsTop(real)) return R_WHY(word, `${real} (read the way bash climbs: ${alt})`)
            continue
          }
          const pre = as.slice(0, w).join('/')

          if (rIsTop(pre || alt)) return R_WHY(word, `${pre}, emptied by a wildcard (read the way bash climbs: ${alt})`)
        }
    }

    if (cds === 'var' && varCd && !RB1B_TEST.off.varCd) {
      const win = shell !== 'bash'
      const rel = win ? !/^(?:[A-Za-z]:[\\/]|[\\/]{2}|~)/.test(t) : !/^(?:[A-Za-z]:|[\\/]|~)/.test(t)
      if (rel) {
        const tries = new Set<string>()
        if (!win) {
          for (const b of ['/', '/c', '/d', '/f', '/g'])
            for (const f of new Set([t, t.replace(/\\/g, '/')])) {
              const a = posixDrivePath(f, [b, ...varCd].join('/'), tempDir)
              if (a) tries.add(a)
            }
        } else
          for (const r of R_ROOTS) {
            const dr = /^([A-Za-z]):(.*)$/.exec(t)
            if (dr && `${dr[1]!.toLowerCase()}:` !== r) continue
            const rest = dr ? dr[2]! : t
            const parts = /^[\\/]/.test(rest) ? [rest] : [...varCd, rest]
            const out = [r]
            for (const p of parts.join('/').replace(/\\/g, '/').split('/'))
              if (p === '..') out.length > 1 && out.pop()
              else if (p && p !== '.') out.push(p.toLowerCase())
            tries.add(rHub(out.join('/')))
          }
        const can = (p: string[]): string | undefined => {
          if (p.length === 1) return R_ROOTS.has(p[0]!) ? p[0] : undefined
          if (!p.some(s => R_WILD.test(s))) return rIsTop(p.join('/')) ? p.join('/') : undefined
          if (p.length !== 2 || !R_WILD.test(p[1]!)) return undefined
          const g = rGlob(p[1]!)
          return [...R_PROTECTED].find(x => x.startsWith(`${p[0]}/`) && g.test(x.slice(p[0]!.length + 1)))
        }
        for (const lc of tries) {
          const segs = lc.split('/')
          const self = can(segs)
          if (self) return R_WHY(word, `${self} (a relative path after a cd into a variable, tried from each drive: ${lc})`)
          if (segs.length > 1 && /^[*?.]+$/.test(segs[segs.length - 1]!) && R_WILD.test(segs[segs.length - 1]!)) {
            const folder = can(segs.slice(0, -1))
            if (folder) return R_WHY(word, `everything in ${folder} (a relative path after a cd into a variable, tried from each drive: ${lc})`)
          }
        }
      }
    }
    let here: string = cwd
    const relative = !/^(?:[A-Za-z]:|[\\/]|~)/.test(t)
    if (cds === 'var') {
      if (relative) continue
    } else if (cds === null) {
      if (relative) return R_WHY(word, 'a path after a cd that cannot be followed (in a pipeline, a subshell or a branch)')
    } else for (const d of cds) here = shellPath(shell === 'bash' ? d : normalize(d, tempDir), here)
    if (here === UNKNOWN && !/^(?:[A-Za-z]:|[\\/]|~)/.test(t)) return R_WHY(word, 'a path relative to a folder the guard cannot place')
    const c = shellPath(t, here)
    if (c === UNKNOWN) return R_WHY(word, 'a path form the guard cannot place (a share, device or volume path)')
    const lc = rLower(c)
    const segs = lc.split('/')

    if (segs.length === 2 && /~\d/.test(segs[1]!)) return R_WHY(word, `${lc}, a top-level short name`)

    if (segs.length > 2 && /~\d/.test(segs[1]!) && R_ROOTS.has(segs[0]!)) return R_WHY(word, `${lc}, under a top-level short name`)

    const at = (p: string) => (R_ASK_DRIVE.test(p) && p.split('/').length > 1 ? land(p) : Promise.resolve(p))
    const wild = segs.findIndex(s => R_WILD.test(s))
    if (wild < 0) {
      const real = await at(lc)
      if (rIsTop(real)) return R_WHY(word, real === lc ? lc : `${real} (through ${lc})`)
      continue
    }

    const can = async (p: string[]): Promise<string | undefined> => {
      if (p.length === 1) return p[0]
      const w = p.findIndex(s => R_WILD.test(s))
      if (w < 0) {
        const real = await at(p.join('/'))
        return rIsTop(real) ? real : undefined
      }
      if (p.length !== 2) return undefined
      const g = rGlob(p[1]!)
      return [...R_PROTECTED].find(x => x.startsWith(`${p[0]}/`) && g.test(x.slice(p[0]!.length + 1)))
    }
    const self = await can(segs)
    if (self) return R_WHY(word, `${self} (the pattern names it)`)
    if (/^[*?.]+$/.test(segs[segs.length - 1]!)) {
      const folder = await can(segs.slice(0, -1))
      if (folder) return R_WHY(word, `everything in ${folder}, a drive root or a protected folder`)
    }
  }
  return undefined
}

const MIRROR_WHY = (dst: string) =>
  `${NAME}: robocopy /MIR or /PURGE deletes every file in the destination (${dst}) that the source lacks; one swapped argument wipes a project. It is refused; if the destination is meant to be an exact mirror, the user runs it themselves.`

const judgeWords = (all: readonly string[], k: number, seg: string, text: string, isPowerShell: boolean): { deny: string } | { ask: string } | undefined => {
  const word = bare(all[k] ?? '')
  const args = all.slice(k + 1)
  if (word === 'git' && pushRewrites(args)) return { deny: PUSH_WHY }
  const cl = claudeAt(all, k)
  const clWhy = cl >= 0 ? claudeWhy(all, cl, seg, text) : undefined
  if (clWhy) return { deny: clWhy }
  if (isPowerShell && PS_REMOVE.test(word) && !args.some(x => PS_RECURSE_OR_FORCE.test(x))) {
    const top = psPaths(args).find(isTopLevel)
    if (top) return { deny: REMOVE_WHY(top) }
  }
  let moved: string | undefined
  if (isPowerShell && PS_MOVE.test(word)) moved = psPaths(args).slice(0, 1).find(isTopLevel)
  else if (!isPowerShell && word === 'mv') {
    const pos = args.filter(x => !x.startsWith('-'))
    moved = (args.some(x => /^-t$|^--target-directory/.test(x)) ? pos : pos.slice(0, -1)).find(isTopLevel)
  } else if (word === 'robocopy' && args.some(x => /^\/{1,2}mov(?:e)?$/i.test(x)) && isTopLevel(args[0] ?? '')) moved = args[0]
  if (moved) return { ask: MOVE_WHY(moved) }
  if (word === 'robocopy' && args.some(x => /^\/{1,2}(?:mir|purge)$/i.test(x))) return { ask: MIRROR_WHY(args[1] ?? '?') }
  return undefined
}

const compoundPieces = (s: string, isPowerShell: boolean, brackets = true): [number, number][] => {
  tick()
  const spans: [number, number][] = []
  const esc = isPowerShell ? '\x60' : '\\'
  const stack: { close: string; depth: number; ret: string }[] = []
  let quote = ''
  let start = 0
  const cut = (i: number) => {
    spans.push([start, i])
    start = i + 1
  }
  const cutB = (i: number) => brackets && cut(i)
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    const top = stack[stack.length - 1]

    if (top?.close === '\x60' && c === '\x60' && s[i - 1] !== '\\') {
      stack.pop()
      quote = top.ret
      cutB(i)
      continue
    }

    if (isPowerShell && !quote && c === '@' && (s[i + 1] === "'" || s[i + 1] === '"') && /^\r?\n/.test(s.slice(i + 2, i + 4))) {
      const end = s.indexOf(`\n${s[i + 1]}@`, i + 2)
      i = end < 0 ? s.length : end + 2
      continue
    }
    if (quote === "'") {
      if (c === "'") quote = ''
      continue
    }
    if (c === esc) {
      i++
      continue
    }
    if (quote === '"') {
      if (c === '"') quote = ''
      else if (s.startsWith('$(', i)) {
        stack.push({ close: ')', depth: 0, ret: '"' })
        quote = ''
        cutB(++i)
      } else if (!isPowerShell && c === '\x60') {
        stack.push({ close: '\x60', depth: 0, ret: '"' })
        quote = ''
        cutB(i)
      }
      continue
    }
    if (top?.close === ')' && c === ')' && top.depth === 0) {
      stack.pop()
      quote = top.ret
      cutB(i)
      continue
    }
    if (top?.close === ')') top.depth += c === '(' ? 1 : c === ')' ? -1 : 0
    if (c === "'" || c === '"') quote = c
    else if (!isPowerShell && c === '\x60') {
      stack.push({ close: '\x60', depth: 0, ret: '' })
      cutB(i)
    } else if (';&|\n'.includes(c) || (brackets && '(){}'.includes(c))) cut(i)
  }
  spans.push([start, s.length])
  return spans
}

const runsAsShell = (command: string, file: string) => {
  const base = file.split('/').pop()!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return !!base && new RegExp(String.raw`(?:\b(?:ba|z|da|k)?sh|\bsource|\bpwsh|\bpowershell(?:\.exe)?|(?:^|[\s;&|])\.)\s+(?:-\S+\s+)*\S*${base}\b|(?:^|[;&|(\n])\s*\./${base}\b`).test(command)
}

const maskNotShell = (command: string, isPowerShell: boolean) => {
  if (isPowerShell || !command.includes('<<')) return command
  const out = command.split('')
  for (const b of scan2(command, false).bodies) {
    if (b.from < 0 || b.from >= b.to) continue
    const ls = command.lastIndexOf('\n', b.at - 1) + 1
    const le = command.indexOf('\n', b.at)
    const line = command.slice(ls, le < 0 ? command.length : le)
    const at = b.at - ls
    if (stagesAt(line, at).some(st => /^\s*(?:sudo\s+)?(?:(?:ba|z|da|k)?sh|ssh|pwsh|powershell)\b/.test(st))) continue
    const file = writtenFile(line, at)
    if (file !== undefined && runsAsShell(command, file)) continue
    const body = command.slice(b.from, b.to)
    const masked = b.live ? liveOnly(body) : body.replace(/[^\n]/g, ' ')
    for (let j = 0; j < masked.length; j++) out[b.from + j] = masked[j]!
  }
  return out.join('')
}

const RUNNER = /^(?:sudo|doas|nice|env|timeout|stdbuf|ionice|xargs|exec|time|nohup|command|coproc|setsid)$/
const RUNNER_VALUE: Record<string, RegExp> = {
  sudo: /^-[ugCDhprtTU]$|^--(?:user|group|chdir|host|prompt|role|type|other-user|close-from|command-timeout)$/,
  doas: /^-[uC]$/,
  nice: /^-n$/,
  env: /^-[uCS]$|^--(?:unset|chdir|split-string)$/,
  timeout: /^-[sk]$|^--(?:signal|kill-after)$/,
  stdbuf: /^-[ioe]$/,
  ionice: /^-[cnp]$/,
  xargs: /^-[IdEaLnPs]$|^--(?:arg-file|delimiter|eof|replace|max-lines|max-args|max-procs|max-chars|process-slot-var)$/,
  exec: /^-a$/,
  time: /^-[fo]$/,
}
const LEAD_WORD = /^(?:if|then|elif|else|do|while|until|!|&|\.|[A-Za-z_]\w*=\S*)$/

const commandWords = (all: readonly string[], isPowerShell: boolean): number[] => {
  const out: number[] = []
  let i = 0
  for (let guard = 0; guard < 32 && i < all.length; guard++) {
    const t = all[i]!
    const w = bare(t)
    if (w === '' || LEAD_WORD.test(t)) i++
    else if (isPowerShell && /^\$[\w:]+$/.test(t) && /^[+-]?=$/.test(all[i + 1] ?? '')) i += 2
    else if (isPowerShell && /^\$[\w:]+=$/.test(t)) i++
    else if (RUNNER.test(w)) {
      const value = RUNNER_VALUE[w]
      for (i++; i < all.length && /^-/.test(all[i]!) && all[i] !== '--'; i++) if (value?.test(all[i]!)) i++
      if (all[i] === '--') i++
      if (w === 'timeout' && /^\d/.test(all[i] ?? '')) i++
    } else {
      if (w === 'find') for (let j = i + 1; j + 1 < all.length; j++) if (FIND_EXEC.test(all[j]!)) out.push(j + 1)
      out.push(i)
      break
    }
  }
  return out
}
const SP_VALUE = /^-(?:FilePath|ArgumentList|Args|WorkingDirectory|Verb|WindowStyle|RedirectStandard\w+|Credential)$/i

const startProcessWords = (all: readonly string[], k: number, seg: string, rest: string): string[] | undefined => {
  if (!/^(?:start-process|start|saps)$/.test(bare(all[k] ?? ''))) return undefined
  let exe: string | undefined
  let argList = ''
  for (let i = k + 1; i < all.length; i++) {
    const a = all[i]!
    if (/^-(?:FilePath)$/i.test(a)) exe = all[++i]
    else if (/^-(?:ArgumentList|Args)$/i.test(a)) argList = all[++i] ?? ''
    else if (SP_VALUE.test(a)) i++
    else if (/^-/.test(a)) continue
    else if (exe === undefined) exe = a
    else if (!argList) argList = a
  }
  if (exe === undefined) return undefined

  const at = /(?:^|\s)-(?:ArgumentList|Args)\s+/i.exec(seg)
  if (at) {
    let i = at.index + at[0].length
    let depth = 0
    if (rest.startsWith('@(', i)) (depth = 1), (i += 2)
    else if (rest[i] === '(') (depth = 1), i++
    const items: string[] = []
    let q = ''
    let cur = ''
    for (; i < rest.length; i++) {
      const c = rest[i]!
      if (q) {
        if (c === q) q = ''
        cur += c
        continue
      }
      if (c === "'" || c === '"') (q = c), (cur += c)
      else if (depth && c === '(') depth++, (cur += c)
      else if (depth && c === ')' && --depth === 0) break
      else if (!depth && (c === ';' || c === '|' || c === '\n' || (/\s/.test(c) && rest[i + 1] === '-' && /[A-Za-z]/.test(rest[i + 2] ?? '')))) break
      else if (c === ',') items.push(cur), (cur = '')
      else cur += c
    }
    items.push(cur)
    argList = items.map(x => x.trim().replace(/^(['"])([\s\S]*)\1$/, '$2')).join(' ')
  }
  return [exe, ...words(argList.replace(/['"],\s*['"]|,/g, ' '))]
}

const subSpans = (s: string, isPowerShell: boolean): { inner: string; printed: boolean }[] => {
  const out: { inner: string; printed: boolean }[] = []
  const esc = isPowerShell ? '\x60' : '\\'
  let quote = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (quote === "'") {
      if (c === "'") quote = ''
      continue
    }
    if (c === esc) {
      i++
      continue
    }
    if (c === "'" && !quote) {
      quote = c
      continue
    }
    if (c === '"') {
      quote = quote ? '' : '"'
      continue
    }
    const open = s.startsWith('$((', i) ? 0 : s.startsWith('$(', i) || (!quote && !isPowerShell && /^[<>]\(/.test(s.slice(i, i + 2))) || (isPowerShell && s.startsWith('@(', i)) ? 2 : !isPowerShell && c === '\x60' ? 1 : 0
    if (!open) continue
    const end = open === 2 ? closeParen(s, i + 2) : s.indexOf('\x60', i + 1)
    if (end < 0) break
    const before = s.slice(Math.max(0, i - 200), i)
    const cmd = before.slice(Math.max(before.lastIndexOf(';'), before.lastIndexOf('\n'), before.lastIndexOf('|'), before.lastIndexOf('&'), before.lastIndexOf('{')) + 1)
    out.push({ inner: s.slice(i + open, end), printed: PRINTER.test(cmd) })
    i = end
  }
  return out
}

const compoundCommands = (text: string, isPowerShell: boolean, brackets = true) => {
  const out: [string[], number, string][] = []
  for (const [a, b] of compoundPieces(text, isPowerShell, brackets)) {
    const seg = text.slice(a, b)
    if (!seg.trim()) continue
    const all = words(seg)
    for (const k of commandWords(all, isPowerShell)) {
      out.push([all, k, seg])
      const sp = isPowerShell ? startProcessWords(all, k, seg, text.slice(a)) : undefined
      if (sp) out.push([sp, 0, sp.join(' ')])
    }
  }
  return out
}

export const structuralOne = (command: string, isPowerShell: boolean, compound: boolean | 'flat' = true): { deny: string } | { ask: string } | undefined => {
  tick()
  const text = maskWrites(command)
  let ask: string | undefined
  for (const [a, b] of simpleCommands(text)) {
    const all = words(text.slice(a, b))
    let k = 0
    while (k < all.length && PREFIX_WORD.test(all[k]!)) k++
    const r = judgeWords(all, k, text.slice(a, b), text, isPowerShell)
    if (r && 'deny' in r) return r
    ask ??= r?.ask
  }

  if (compound) {
    const masked = maskNotShell(command, isPowerShell)
    for (const [all, k, seg] of compoundCommands(masked, isPowerShell, compound !== 'flat')) {
      const r = judgeWords(all, k, seg, masked, isPowerShell)
      if (r && 'deny' in r) return r
      ask ??= r?.ask
    }
  }

  return ask ? { ask } : undefined
}

const MAX_DEPTH = 3
type Payload = { text: string; isPowerShell: boolean; local: boolean; via: string; plain?: boolean; failed?: boolean; undecodable?: boolean; pfWhy?: string }
const SH_WORD = /^(?:ba|z|da|k|a)?sh$/
const PS_WORD = /^(?:powershell|pwsh)$/
const PS_EVAL = /^(?:iex|invoke-expression)$/
const PY_WORD = /^(?:python[\d.]*|pythonw|py)$/
const SSH_VALUE = /^-[bcDEeFIiJLlmOopQRSWwB]$/

const PS_COMMAND = /^[-/](?:c|com|comm|comma|comman|command)$/i
const PS_ENCODED = /^[-/](?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/i
const PS_FILE = /^[-/](?:f|fi|fil|file)$/i
const PS_VALUE = /^[-/](?:w|wi\w*|ep|ex\w*|wd|wo\w*|o|of|ou\w*|i|if|inp\w*|v|ve\w*|config\w*|settings\w*|cus\w*)$/i
const DOUBT = /\beval\b|\biex\b|invoke-expression|base64|-enc\b|\$\(|\x60|scriptblock\]::create|\.invokescript\(|\.newscriptblock\(|\.addscript\(/i

const SCRIPTBLOCK = /\[(?:System\.Management\.Automation\.)?scriptblock\]::create\(\s*|\.invokecommand\.(?:invokescript|newscriptblock)\(\s*(?:\$\w+\s*,\s*)?|\.addscript\(\s*/gi

const DECODES = /\bbase64\s+(?:-[a-ce-zA-Z]*d|--decode|-D)\b|frombase64string|\bcertutil(?:\.exe)?\b[^\n]*[-/]decode|\bxxd\b[^\n;|&]*\s-[a-z]*r|\bopenssl\s+(?:base64|enc)\b[^\n;|&]*\s-d\b|\[convert\]::frombase64/i
const RUN_POINT = new RegExp(
  [
    String.raw`(?:^|[\s;&|(\x60'"{])(?:ba|z|da|k|a)?sh(?:\.exe)?\b`,
    String.raw`\b(?:powershell|pwsh|cmd)(?:\.exe)?\b`,
    String.raw`\beval\b|\biex\b|invoke-expression|scriptblock\]::create|\.addscript\(|\.invokescript\(|\.newscriptblock\(|start-job\b[^\n]*-scriptblock|\bfunction:`,
    String.raw`(?:^|[;&|\n{])\s*[&.]?\s*\$\w+\s*(?:$|[;&|\n}])`,
  ].join('|'),
  'i',
)

const ONE_VAR = /^\s*\$(?:\{[^}]+\}|env:\w+|\w+)\s*$/i

const PS_COMPUTED = /^\s*(?:\$?\([^;\n]*\)|\[[\w.]+\]::[^;\n]*)\s*$/

const COMPUTED = /^\s*(?:\$|\x60|\(|\[)/

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export const decodeEncodedCommand = (s: string): string | undefined => {
  if (!s || s.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return undefined
  const bytes: number[] = []
  for (let i = 0; i < s.length; i += 4) {
    const n = [0, 1, 2, 3].map(k => (s[i + k] === '=' ? 0 : B64.indexOf(s[i + k]!)))
    const v = (n[0]! << 18) | (n[1]! << 12) | (n[2]! << 6) | n[3]!
    bytes.push((v >> 16) & 255)
    if (s[i + 2] !== '=') bytes.push((v >> 8) & 255)
    if (s[i + 3] !== '=') bytes.push(v & 255)
  }
  if (bytes.length % 2) return undefined
  let text = ''
  for (let i = 0; i < bytes.length; i += 2) text += String.fromCharCode(bytes[i]! | (bytes[i + 1]! << 8))
  return /[\x00-\x08\x0e-\x1f\ufffe\uffff]/.test(text) ? undefined : text
}

type Tok = { v: string; raw: string; at: number }

const ansiC = (s: string) =>
  s.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|.)/g, (_, e: string) =>
    e[0] === 'x' && e.length > 1 ? String.fromCharCode(parseInt(e.slice(1), 16)) : /^[0-7]+$/.test(e) ? String.fromCharCode(parseInt(e, 8)) : ({ n: '\n', t: '\t', r: '\r', e: '\x1b', a: '\x07', b: '\b' } as Record<string, string>)[e] ?? e)

export const PF_TEST = { off: false }
const PF_SIMPLE: Record<string, string> = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\' }

export const pfDecode = (s: string, mode: 'printf' | 'echo' | 'b'): string | undefined => {
  let o = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    if (ch !== '\\') {
      o += ch
      continue
    }
    const r = s.slice(i + 1, i + 10)
    let m: RegExpExecArray | null
    if (r[0] !== undefined && r[0] in PF_SIMPLE) (o += PF_SIMPLE[r[0]]), (i += 1)
    else if ((m = /^x([0-9a-fA-F]{1,2})/.exec(r))) (o += String.fromCharCode(parseInt(m[1]!, 16))), (i += m[0].length)
    else if ((m = /^u([0-9a-fA-F]{1,4})|^U([0-9a-fA-F]{1,8})/.exec(r))) {
      const cp = parseInt((m[1] ?? m[2])!, 16)
      if (cp > 0x7f) return undefined
      ;(o += String.fromCharCode(cp)), (i += m[0].length)
    } else if (mode === 'printf' && /^["'?]/.test(r)) (o += r[0]), (i += 1)
    else if (mode === 'printf' && (m = /^[0-7]{1,3}/.exec(r))) (o += String.fromCharCode(parseInt(m[0], 8) & 255)), (i += m[0].length)
    else if (mode !== 'printf' && (m = /^0([0-7]{0,3})/.exec(r))) (o += String.fromCharCode(parseInt(m[1] || '0', 8) & 255)), (i += m[0].length)
    else if (mode === 'b' && (m = /^[1-7][0-7]{0,2}/.exec(r))) (o += String.fromCharCode(parseInt(m[0], 8) & 255)), (i += m[0].length)
    else if (mode !== 'printf' && r[0] === 'c') return o
    else return undefined
  }
  return o
}
const PF_WHY = (what: string) =>
  `${NAME} rule W (printf fast path): a shell reads what this ${what}, and the guard cannot tell what that is. Write the command out plainly; if it has to run this way, the user runs it themselves.`

const pfProducer = (word: string, toks: readonly Tok[], src: string): { texts: string[]; why?: string } => {
  if (PF_TEST.off) return { texts: [] }

  if (toks.some(t => pfBareBackslash(t.raw))) return { texts: [], why: PF_WHY(`${word} prints (an unquoted backslash in its words)`) }
  const ex = pfExpands(src)

  if (ex && toks.some(t => /\$\{(?!#?[A-Za-z_]\w*(?:\[(?:[@*]|\d+)\])?\})/.test(t.raw)))
    return { texts: [], why: PF_WHY(`${word} prints (a \${…} form the guard does not read)`) }
  const words = ex ? toks.map(t => pfWords(t.raw)) : []
  const r1 = pfProducerRead(word, toks.map(t => t.v), ex, words)

  const r2 = ex && !r1.why ? pfProducerRead(word, toks.map(t => (pfExpands(t.raw) ? pfEmpty(t.raw) : t.v)), ex, words) : undefined
  const r = r2 ? { texts: [...new Set([...r1.texts, ...r2.texts])], why: r2.why } : r1

  return r.texts.some(t => t.includes('\0')) ? { texts: [], why: PF_WHY(`${word} prints (a NUL byte, which the shell drops)`) } : r
}

const pfOpen = (src: string): string => {
  const open = /^\s*(?:\(|\{\s|!\s|builtin\s|function\s+[A-Za-z_][\w.:-]*\s*(?:\(\s*\))?\s*\{?|[A-Za-z_][\w.:-]*\s*\(\s*\)\s*\{?)\s*/
  for (let g = 0; g < 16 && open.test(src); g++) src = src.replace(open, '')
  return src
}

const pfEmpty = (raw: string): string => {
  let q = ''
  let o = ''
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!
    const n = raw[i + 1] ?? ''
    if (q === "'" || q === 'c') {
      if (q === 'c' && c === '\\') (o += c + n), i++
      else {
        if (c === "'") q = ''
        o += c
      }
    } else if (c === '\\') (o += c + n), i++
    else if (c === '`') i = raw.indexOf('`', i + 1) < 0 ? raw.length : raw.indexOf('`', i + 1)
    else if (c === '$' && q === '' && n === "'") (q = 'c'), (o += "$'"), i++
    else if (c === '$' && (n === '{' || n === '(')) {
      let d = 0
      for (let j = i + 1; j < raw.length; j++) {
        if (raw[j] === n) d++
        else if (raw[j] === (n === '{' ? '}' : ')') && --d === 0) {
          i = j
          break
        }
        if (j === raw.length - 1) i = j
      }
    } else if (c === '$' && /[A-Za-z_]/.test(n)) i += /^[A-Za-z_]\w*/.exec(raw.slice(i + 1))![0].length
    else if (c === '$' && /[0-9@*#?!$-]/.test(n)) i++
    else {
      if (c === '"') q = q === '"' ? '' : '"'
      else if (c === "'" && q === '') q = "'"
      o += c
    }
  }
  return tokens(o).map(t => t.v).join(' ')
}

const pfBareBackslash = (raw: string): boolean => {
  let q = ''
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!
    if (q === "'") q = c === "'" ? '' : q
    else if (q === 'c' || q === '"') {
      if (c === '\\') i++
      else if ((q === 'c' && c === "'") || (q === '"' && c === '"')) q = ''
    } else if (c === '\\') return true
    else if (c === '$' && raw[i + 1] === "'") (q = 'c'), i++
    else if (c === "'" || c === '"') q = c
  }
  return false
}
const PF_ONE_WORD = /^(?:'[^']*'|"(?:[^"\\]|\\.)*"|[\w./:=+%,@-])+$/

const pfWords = (raw: string): number =>
  !PF_ONE_WORD.test(raw) || /^"(?:\$@|\$\{[^}]*\[@\]\})"$/.test(raw) ? 0 : raw.includes('$@') || raw.includes('[@]') ? 2 : 1

const pfExpands = (src: string): boolean => {
  let q = ''
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!
    if (q === "'") {
      if (c === "'") q = ''
      continue
    }
    if (q === 'c') {
      if (c === '\\') i++
      else if (c === "'") q = ''
      continue
    }
    if (c === '\\') i++
    else if (c === '`') return true
    else if (c === '$') {
      const n = src[i + 1] ?? ''
      if (q === '' && n === "'") (q = 'c'), i++
      else if (/[A-Za-z_{(0-9@*#?!$-]/.test(n)) return true
    } else if (q === '' && c === "'") q = "'"
    else if (c === '"') q = q === '"' ? '' : '"'
  }
  return false
}

const pfProducerRead = (word: string, args: readonly string[], expands: boolean, words: readonly number[]): { texts: string[]; why?: string } => {
  if (word === 'echo') {
    let k = 0
    while (k < args.length && /^-[neE]+$/.test(args[k]!)) k++
    const text = args.slice(k).join(' ')
    const d = pfDecode(text, 'echo')
    return d === undefined ? { texts: [], why: PF_WHY('echo prints (a backslash sequence it does not decode)') } : { texts: d === text ? [] : [d] }
  }
  if (word !== 'printf') return { texts: [] }
  const k = args[0] === '--' ? 1 : 0
  const fmt = args[k]
  if (fmt === undefined || fmt === '-v') return { texts: [] }

  const pieces = fmt.split(/(%(?:%|[^A-Za-z%]*[A-Za-z]))/)

  const plain = (x: string, i: number) => (i % 2 ? x === '%%' || (expands && /^%[sbcqdiu]$/.test(x)) : !x.includes('%'))
  if (!pieces.every(plain)) return { texts: [], why: PF_WHY('printf prints (a % directive fills it in)') }

  const nDir = pieces.filter((x, i) => i % 2 === 1 && x !== '%%').length
  if (expands && nDir > 0 && words.slice(k + 1).some(n => n === 0 || (n === 2 && nDir > 1)))
    return { texts: [], why: PF_WHY('printf prints (a % directive fills it in)') }
  const parts = pieces.map((x, i) => (i % 2 ? (x === '%%' ? '%' : '') : pfDecode(x, 'printf')))
  if (parts.some(x => x === undefined)) return { texts: [], why: PF_WHY('printf prints (a backslash sequence it does not decode)') }
  const out = parts.join('')
  if (!expands) return { texts: out === fmt || !out.trim() ? [] : [out] }

  const rest = args.slice(k + 1)
  let filled = ''
  let n = 0
  for (;;) {
    const start = n
    for (let i = 0; i < pieces.length; i++) {
      const x = pieces[i]!
      if (i % 2 === 0) filled += parts[i]
      else if (x === '%%') filled += '%'
      else {
        const a = rest[n++] ?? ''
        const v = x === '%b' ? pfDecode(a, 'b') : x === '%c' ? a.slice(0, 1) : a
        if (v === undefined) return { texts: [], why: PF_WHY('printf prints (a %b argument with a backslash sequence it does not decode)') }
        filled += v
      }
    }
    if (n >= rest.length || n === start) break
  }
  return { texts: [out, filled].filter((t, i, all) => t !== fmt && t.trim() && all.indexOf(t) === i) }
}

const IDIOM = { posix: false, cmd: 0 }
const TOKEN = /(?:\$'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|'[^']*'|[^\s'"]+)+/g
const TOKEN_POSIX = /(?:\$'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|'[^']*'|\\[\\']|[^\s'"\\]+|\\)+/g
const PART = /\$'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|'([^']*)'/g
const PART_POSIX = /\$'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|'([^']*)'|\\[\\']/g
const tokens = (s: string): Tok[] => {
  tick()
  const posix = IDIOM.posix
  return [...s.matchAll(posix ? TOKEN_POSIX : TOKEN)].map(m => ({
    v: m[0].replace(posix ? PART_POSIX : PART, (m0: string, c: string | undefined, d: string | undefined, q: string | undefined) =>
      c !== undefined ? ansiC(c) : d !== undefined ? d.replace(/\\(["\\$`])/g, '$1') : q ?? (m0 === "\\'" ? "'" : m0)),
    raw: m[0],
    at: m.index,
  }))
}

const VALUE_AFTER: Record<string, RegExp> = {
  sudo: /^-[ugCDhprtTU]$|^--(?:user|group|chdir|host|prompt|role|type|other-user|close-from|command-timeout)$/,
  doas: /^-[uC]$/,
  env: /^-[uCS]$|^--(?:unset|chdir|split-string)$/,
  nice: /^-n$|^--adjustment$/,
  ionice: /^-[cnp]$/,
  timeout: /^-[sk]$|^--(?:signal|kill-after)$/,
  xargs: /^-[IndPLsEa]$|^--(?:replace|max-args|delimiter|max-procs|max-lines|max-chars|eof|arg-file)$/,
  docker: /^-[uewc]$|^--(?:user|env|workdir|env-file|detach-keys)$/,
}
const callOf = (segment: string) => {
  tick()
  const t = tokens(segment)
  let k = 0
  const skipFlags = (word: string) => {
    while (k < t.length && t[k]!.v.startsWith('-') && t[k]!.v !== '--') k += VALUE_AFTER[word]?.test(t[k]!.v) ? 2 : 1
  }
  for (;;) {
    const w = t[k] ? bare(t[k]!.v) : ''
    if (['sudo', 'doas', 'env', 'nice', 'ionice', 'xargs', 'nohup', 'time', 'command', 'exec', 'stdbuf'].includes(w)) {
      k++
      skipFlags(w)
      while (w === 'env' && k < t.length && /^[A-Za-z_]\w*=/.test(t[k]!.v)) k++
    } else if (w === 'timeout') {
      k++
      skipFlags(w)
      k++
    } else if (w === 'pct' && t[k + 1]?.v === 'exec') {
      const dd = t.findIndex((x, i) => i > k && x.v === '--')
      k = dd > 0 ? dd + 1 : k + 3
    } else if ((w === 'docker' || w === 'podman') && t[k + 1]?.v === 'exec') {
      k += 2
      skipFlags('docker')
      k++
    } else if (w === 'kubectl' && t.slice(k + 1).some(x => x.v === 'exec')) {
      const dd = t.findIndex((x, i) => i > k && x.v === '--')
      if (dd < 0) break
      k = dd + 1
    } else if (k < t.length && (PREFIX_WORD.test(t[k]!.v) || /^(?:if|then|elif|else|do|while|until)$/.test(t[k]!.v))) k++
    else break
  }

  const args: Tok[] = []
  for (let i = k + 1; i < t.length; i++) {
    const r = /^\d*(?:<<<|<<-?|<>|>>?|<|&>>?|>&|<&)(.*)$/.exec(t[i]!.raw)
    if (!r) args.push(t[i]!)
    else if (r[1] === '') i++
  }
  return { word: t[k] ? bare(t[k]!.v) : '', args, all: t.slice(k + 1) }
}

const rest = (segment: string, args: Tok[], i: number) =>
  i < args.length ? [segment.slice(args[i]!.at).trim(), args.slice(i).map(a => a.v).join(' ')] : []

type Found = { isPowerShell: boolean; local: boolean; via: string; texts?: string[]; stdin?: boolean; plain?: boolean; failed?: boolean; undecodable?: boolean }

const fromArgs = (word: string, args: Tok[], segment: string, all: Tok[] = args): Found | undefined => {
  const sh = { isPowerShell: false, local: true }
  const ps = { isPowerShell: true, local: true }
  if (word === 'eval') return args.length ? { ...sh, via: 'eval', texts: rest(segment, args, 0) } : undefined
  if (SH_WORD.test(word)) {
    const c = args.findIndex(a => /^-[a-z]*c[a-z]*$/i.test(a.v))
    if (c < 0) return args.some(a => !a.v.startsWith('-') && !a.v.startsWith('+')) ? undefined : { ...sh, via: word, stdin: true }
    const p = args.slice(c + 1).find(a => !a.v.startsWith('-'))
    return p === undefined ? { ...sh, via: `${word} -c`, failed: true } : { ...sh, via: `${word} -c`, texts: [p.v] }
  }
  if (word === 'cmd') {
    const c = args.findIndex(a => /^\/[ck]$/i.test(a.v))
    return c < 0 ? undefined : { ...sh, via: 'cmd /c', texts: rest(segment, args, c + 1) }
  }
  if (PS_EVAL.test(word)) {
    const i = PS_COMMAND.test(args[0]?.v ?? '') ? 1 : 0
    return args.length > i ? { ...ps, via: word, texts: rest(segment, args, i) } : { ...ps, via: word, stdin: true }
  }
  if (PS_WORD.test(word)) {

    const e = args.findIndex(a => PS_ENCODED.test(a.v))
    const c = args.findIndex(a => PS_COMMAND.test(a.v))
    if (e >= 0 && (c < 0 || e < c)) {
      const text = decodeEncodedCommand(args[e + 1]?.v ?? '')
      return text === undefined ? { ...ps, via: `${word} -EncodedCommand`, undecodable: true, texts: [args[e + 1]?.v ?? ''] } : { ...ps, via: `${word} -EncodedCommand`, texts: [text] }
    }
    if (c >= 0) {
      const r = rest(segment, args, c + 1)
      return !r.length || r[1] === '-' ? { ...ps, via: `${word} -Command`, stdin: true } : { ...ps, via: `${word} -Command`, texts: r }
    }
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!.v
      if (PS_FILE.test(a)) return undefined
      if (PS_VALUE.test(a)) i++
      else if (!/^[-/]/.test(a)) return { ...ps, via: word, texts: rest(segment, args, i) }
    }
    return { ...ps, via: word, stdin: true }
  }
  if (word === 'wsl') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!.v
      if (a === '-e' || a === '--exec' || a === '--') return { isPowerShell: false, local: false, via: 'wsl', texts: rest(segment, args, i + 1) }
      if (/^(?:-d|--distribution|-u|--user|--cd|--shell-type)$/.test(a)) i++
      else if (a !== '~' && !a.startsWith('-')) return { isPowerShell: false, local: false, via: 'wsl', texts: rest(segment, args, i) }
    }
    return { isPowerShell: false, local: false, via: 'wsl', stdin: true }
  }
  if (word === 'ssh') {
    let i = 0
    let host: string | undefined

    for (; i < args.length; i++) {
      const a = args[i]!.v
      if (a === '--') {
        if (host) { i++; break }
        continue
      }
      if (SSH_VALUE.test(a)) i++
      else if (a.startsWith('-')) continue
      else if (!host) host = a
      else break
    }
    if (!host) return undefined

    const remote = [...args.slice(i).map(a => a.v), ...all.filter(a => !args.includes(a) && a.at > (args[i - 1]?.at ?? -1)).map(a => a.raw)]

    const rc = args.flatMap((a, n) => {
      const o = /^-o(.*)$/.exec(a.v)
      const m = o && /^\s*RemoteCommand(?:\s*=\s*|\s+)([\s\S]*)$/i.exec(o[1] || (args[n + 1]?.v ?? ''))
      return m ? [m[1]!] : []
    })
    const texts = [...rc, ...(remote.length ? [remote.join(' ')] : [])]
    return texts.length ? { isPowerShell: false, local: false, via: `ssh ${host}`, texts } : { isPowerShell: false, local: false, via: `ssh ${host}`, stdin: true }
  }

  if (/^(?:start-process|start|saps)$/.test(word)) {
    let file: string | undefined
    let list: string | undefined
    const positional: string[] = []
    for (let n = 0; n < args.length; n++) {
      const a = args[n]!.v
      if (/^-(?:f|fi|fil|file|filep\w*)$/i.test(a)) file = args[++n]?.v
      else if (/^-(?:a|ar|arg|args|argu\w*)$/i.test(a)) {

        const from = n + 1
        while (n + 1 < args.length && (n + 1 === from || /,$/.test(args[n]!.raw) || /^,/.test(args[n + 1]!.raw))) n++
        list = segment.slice(args[from]?.at ?? segment.length, (args[n]?.at ?? 0) + (args[n]?.raw.length ?? 0))
      } else if (/^-(?:wait|nonewwindow|nonew\w*|passthru|usenewenvironment|loaduserprofile|lup|whatif|confirm)$/i.test(a)) continue
      else if (/^-/.test(a)) n++
      else positional.push(args[n]!.raw)
    }
    file ??= positional[0] !== undefined ? tokens(positional[0])[0]?.v : undefined
    list ??= positional[1]
    const prog = bare(file ?? '')
    if (!list || !(SH_WORD.test(prog) || PS_WORD.test(prog) || prog === 'cmd' || prog === 'wsl')) return undefined

    const parts = list.split(/,(?=(?:[^'"]|'[^']*'|"[^"]*")*$)/).map(x => tokens(x.trim())[0]?.v ?? '')
    const argText = parts.length === 1 ? parts[0]! : parts.map(x => (/\s/.test(x) ? `'${x.replace(/'/g, "'\\''")}'` : x)).join(' ')
    const inner = fromArgs(prog, tokens(argText), argText)
    return inner && { ...inner, via: `Start-Process ${prog} (${inner.via})` }
  }
  if (PY_WORD.test(word) || word === 'node') {
    const flags = PY_WORD.test(word) ? /^-c$/ : /^(?:-e|--eval|-p|--print)$/
    const i = args.findIndex(a => flags.test(a.v))
    if (i >= 0) return { isPowerShell: false, local: true, via: `${word} ${args[i]!.v}`, plain: true, texts: [args[i + 1]?.v ?? ''] }
    return args.some(a => !a.v.startsWith('-')) ? undefined : { isPowerShell: false, local: true, via: word, plain: true, stdin: true }
  }
  return undefined
}

const HEREDOC_OP = /(?<!<)<<(?!<)-?\s*\\?['"]?[\w.-]/
const opensHeredoc = (segment: string) => HEREDOC_OP.test(blankQuotes(segment, '\\').replace(/(^|\s)#.*$/, '$1'))

const hereString = (segment: string) => {
  const at = blankQuotes(segment, '\\').indexOf('<<<')
  return at < 0 ? undefined : tokens(segment.slice(at + 3))[0]?.v
}

export const payloads = (command: string, isPowerShell: boolean): Payload[] => {
  const posix = !isPowerShell && IDIOM.cmd === 0 && !Q2_TEST.off
  const was = IDIOM.posix
  try {
    IDIOM.posix = false
    const live = payloadsIn(command, isPowerShell)

    if (!posix || !command.includes("\\'")) return live
    IDIOM.posix = true
    const key = (p: Payload) => JSON.stringify(Object.entries(p).sort(([a], [b]) => (a < b ? -1 : 1)))
    const seen = new Set(live.map(key))
    return [...live, ...payloadsIn(command, isPowerShell).filter(p => !seen.has(key(p)))]
  } finally {
    IDIOM.posix = was
  }
}

const inPayload = <T>(p: Payload, f: () => T): T => {
  if (p.via !== 'cmd /c') return f()
  IDIOM.cmd++
  try {
    return f()
  } finally {
    IDIOM.cmd--
  }
}

export const Q2_TEST = { off: false, idiom: () => ({ ...IDIOM }) }
const payloadsIn = (command: string, isPowerShell: boolean): Payload[] => {
  tick()
  const out: Payload[] = []
  const add = (w: Found, texts: readonly string[], segment: string) => {
    if (w.undecodable) return void out.push({ ...w, text: texts[0] ?? '' })
    if (w.failed) return void out.push({ ...w, text: segment })

    const evals = /^(?:bash|sh|zsh|dash|ksh|ash) -c$|^eval$|^iex$|^invoke-expression$/.test(w.via)
    const psScript = /^(?:powershell|pwsh)(?: -Command)?$/.test(w.via)

    const oneVar = w.isPowerShell ? /^\s*"?\$(?:\{[^}]+\}|env:\w+|\w+)"?\s*$/i.test(texts[0] ?? '') : texts.some(t => ONE_VAR.test(t))
    if (!w.plain && oneVar) return void out.push({ ...w, failed: true, text: command })
    for (const text of new Set(texts))
      out.push((evals && COMPUTED.test(text)) || (psScript && PS_COMPUTED.test(text)) ? { ...w, failed: true, text: segment } : { ...w, text })
  }

  if (isPowerShell)
    for (const m of command.matchAll(SCRIPTBLOCK)) {
      const lit = /^(?:'((?:[^']|'')*)'|"((?:[^"`]|`.)*)")\s*\)/.exec(command.slice(m.index + m[0].length))
      const sb = { isPowerShell: true, local: true, via: '[scriptblock]::Create' }
      out.push(lit ? { ...sb, text: lit[1] !== undefined ? lit[1].replace(/''/g, "'") : lit[2]! } : { ...sb, failed: true, text: command.slice(m.index, m.index + 200) })
    }

  const joined = command
    .replace(isPowerShell ? /[\\\x60]\r?\n/g : /\\\r?\n/g, m => ' '.repeat(m.length))
    .replace(/@(['"])\r?\n([\s\S]*?)\r?\n\1@/g, (m, q: string, body: string) => ` ${q}${body.replace(new RegExp(q, 'g'), ' ')}${q}`.padEnd(m.length))
  const lines = joined.split('\n')

  for (const doc of heredocs(joined)) {
    const body = lines.slice(doc.from, doc.to).join('\n')
    const spans = simpleCommands(doc.line.slice(0, doc.at))
    const [a, b] = spans[spans.length - 1]!
    const own = callOf(doc.line.slice(a, b))
    let w = fromArgs(own.word, own.args, doc.line.slice(a, b))
    if (!w?.stdin) {
      const after = doc.line.slice(doc.at).split(/(?<!\|)\|(?!\|)/)
      const next = after.length > 1 ? callOf(after[1]!) : undefined
      w = next && fromArgs(next.word, next.args, after[1]!)
      if (!w?.stdin) continue
    }
    out.push({ ...w, text: body })
  }

  const text = maskHeredocs(joined, () => true, false)
  const spans = simpleCommands(text)
  spans.forEach(([a, b], n) => {
    const segment = text.slice(a, b)
    if (!segment.trim()) return
    const { word, args, all } = callOf(segment)
    const w = fromArgs(word, args, segment, all)
    if (!w) return
    if (!w.stdin) return add(w, w.texts ?? [], segment)
    if (opensHeredoc(segment)) return
    const here = hereString(segment)
    if (here !== undefined) return add(w, [here], segment)

    const prev = n > 0 ? spans[n - 1]! : undefined
    const piped = prev && text[prev[1]] === '|' && text[prev[1] + 1] !== '|' && text[prev[1] - 1] !== '|'
    if (!piped) return
    const src = text.slice(prev[0], prev[1])
    const from = callOf(src)
    const literal = !/\$|\x60/.test(src)
    if (/^(?:echo|write-output|write-host)$/.test(from.word) && literal) add(w, [from.args.map(t => t.v).join(' ')], segment)
    else if (from.word === 'printf' && literal) add(w, [from.args.slice(from.args.length > 1 ? 1 : 0).map(t => t.v).join(' ')], segment)
    else out.push({ ...w, failed: true, text: `${src}|${segment}` })

    const pfFrom = PF_TEST.off ? { word: '', args: [] } : callOf(pfOpen(src))
    if (!PF_TEST.off && w.local && !w.isPowerShell && !w.plain && SH_WORD.test(w.via) && (pfFrom.word === 'printf' || (!isPowerShell && pfFrom.word === 'echo'))) {
      const pf = pfProducer(pfFrom.word, pfFrom.args, src)
      if (pf.why) out.push({ ...w, failed: true, pfWhy: pf.why, text: `${src}|${segment}` })
      else if (literal) add(w, pf.texts, segment)
      else for (const t of pf.texts) out.push({ ...w, failed: true, text: `${t}|${segment}` })
    }
  })
  return out
}

const VIEW_WHY = (how: string) =>
  `\n${NAME} rule W (read with ${how}): rewording, splitting or quoting the command another way will not get it past this rule; if it has to run, the user runs it themselves.`
const SH_ASSIGN = /(?<![\w$=.\/-])([A-Za-z_]\w*)=(\$'(?:[^'\\]|\\.)*'|'[^']*'|"[^"$\x60\\]*"|[^\s;&|()<>'"$\x60\\]+)(?=$|[\s;&|)])/g
const shValue = (v: string) => (v.startsWith("$'") ? ansiC(v.slice(2, -1)) : /^['"]/.test(v) ? v.slice(1, -1) : v)
const VIEWS_MAX = 4

const expandSh = (command: string): string[] => {
  tick()
  const vals = new Map<string, string[]>()
  const add = (name: string, v: string) => vals.set(name, [...(vals.get(name) ?? []), v])
  for (const m of command.matchAll(SH_ASSIGN)) add(m[1]!, shValue(m[2]!))
  for (const m of command.matchAll(/\bfor\s+([A-Za-z_]\w*)\s+in\s+([^;\n]*?)\s*(?:;|\n)\s*do\b/g))
    for (const t of tokens(m[2]!)) if (!/[$\x60*?[]/.test(t.raw)) add(m[1]!, t.v)
  const set = /(?:^|[;&|\n(][^\S\n]*)set\s+--\s+([^;&|\n]*)/.exec(command)
  const pos = set ? tokens(set[1]!).map(t => t.v) : undefined
  if (!vals.size && !pos && !/\$\{\w+:?[-=]/.test(command)) return []
  const n = Math.min(VIEWS_MAX, Math.max(1, ...[...vals.values()].map(a => a.length)))
  const out: string[] = []
  for (let k = 0; k < n; k++) {
    const grow = grown(command.length)
    const text = command.replace(/\$\{([A-Za-z_]\w*)(?::?([-=])([^}]*))?\}|\$([A-Za-z_]\w*)|\$([@*1-9])/g, (m, braced?: string, op?: string, lit?: string, plain?: string, p?: string) => {
      const a = vals.get((braced ?? plain)!)
      const r = p ? (!pos ? m : p === '@' || p === '*' ? pos.join(' ') : (pos[Number(p) - 1] ?? '')) : a ? a[Math.min(k, a.length - 1)]! : op ? shValue(lit!.trim()) : m
      grow(m.length, r.length)
      return r
    })
    if (text !== command && !out.includes(text)) out.push(text)
  }
  return out
}

const PS_LIT = String.raw`'(?:[^']|'')*'|"[^"$\x60]*"`
const psValue = (v: string) =>
  v.startsWith('@') ? v.replace(/^@['"]\r?\n|\r?\n['"]@$/g, '') : v.startsWith("'") ? v.slice(1, -1).replace(/''/g, "'") : v.slice(1, -1)
const expandPs = (command: string): string[] => {
  tick()
  let text = command

  const grow = grown(command.length)

  for (let guard = 0; guard < 20; guard++) {
    const next = text
      .replace(new RegExp(String.raw`(${PS_LIT})\s*\+\s*(${PS_LIT})`), (m: string, a: string, b: string) => {
        const r = `'${(psValue(a) + psValue(b)).replace(/'/g, "''")}'`
        grow(m.length, r.length)
        return r
      })
      .replace(new RegExp(String.raw`\(\s*(${PS_LIT})\s*\)`), (m: string, a: string) => {
        grow(m.length, a.length)
        return a
      })
    if (next === text) break
    text = next
  }
  const vals = new Map<string, string>()
  for (const m of text.matchAll(new RegExp(String.raw`\$([A-Za-z_]\w*)\s*=\s*(${PS_LIT}|@'\r?\n[\s\S]*?\r?\n'@|@"\r?\n[^$\x60]*?\r?\n"@)`, 'g')))
    vals.set(m[1]!.toLowerCase(), psValue(m[2]!))

  text = text.replace(/\(\s*(?:gcm|Get-Command)\s+(?:-Name\s+)?['"]?([\w-]+)['"]?\s*\)/gi, (m: string, a: string) => {
    grow(m.length, a.length)
    return a
  })
  const aliases = [...text.matchAll(/\b(?:Set-Alias|New-Alias|sal|nal)\s+(?:-Name\s+)?['"]?([\w-]+)['"]?\s+(?:-Value\s+)?['"]?([\w-]+)['"]?/gi)].map(m => [m[1]!, m[2]!] as const)
  if (vals.size)
    text = text.replace(/(?<!\x60)\$\{?([A-Za-z_]\w*)\}?(?![\w:])/g, (m, name: string) => {
      const r = vals.get(name.toLowerCase()) ?? m
      grow(m.length, r.length)
      return r
    })
  for (const [name, value] of aliases)
    text = text.replace(new RegExp(String.raw`(?<![\w$-])${name.replace(/-/g, '\\-')}(?![\w-])`, 'gi'), m => {
      grow(m.length, value.length)
      return value
    })
  return text === command ? [] : [text]
}

const closeDq = (s: string, i: number) => {
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === '\\') j++
    else if (s.startsWith('$(', j)) {
      j = closeParen(s, j + 2)
      if (j < 0) return -1
    } else if (s[j] === '\x60') {
      j = s.indexOf('\x60', j + 1)
      if (j < 0) return -1
    } else if (s[j] === '"') return j
  }
  return -1
}

const unsplice = (s: string, isPowerShell: boolean) => {
  tick()

  const word = (c: string | undefined) => c !== undefined && (isPowerShell ? /[\w.\/-]/ : /[\w.\/'"-]/).test(c)
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (c === "'" || c === '"') {
      const end = c === "'" ? s.indexOf(c, i + 1) : closeDq(s, i)
      if (end < 0) return out + s.slice(i)
      const inner = s.slice(i + 1, end)
      const splice = !/[\s'"]/.test(inner) && !(isPowerShell && /[$\x60]/.test(inner)) && (word(out.at(-1)) || word(s[end + 1]))
      out += splice ? inner : s.slice(i, end + 1)
      i = end
    } else if (!isPowerShell && c === '\\' && /[A-Za-z.]/.test(s[i + 1] ?? '') && word(out.at(-1))) continue
    else if (isPowerShell && c === '\x60' && /\w/.test(s[i + 1] ?? '') && /\w/.test(out.at(-1) ?? '')) continue
    else out += c
  }
  return out
}

const normalizeWords = (command: string, isPowerShell: boolean) => {
  tick()
  if (isPowerShell) return unsplice(command, true)
  const assigned = new Set([...command.matchAll(SH_ASSIGN)].map(m => m[1]!))
  const t = unsplice(command.replace(/\$'((?:[^'\\]|\\.)*)'/g, (_, s: string) => `'${ansiC(s).replace(/'/g, '')}'`), false).replace(
    /(?<=[\w.])\$\{([A-Za-z_]\w*)\}|\$\{([A-Za-z_]\w*)\}(?=[\w.])/g,
    (m, a?: string, b?: string) => (assigned.has((a ?? b)!) ? m : ''),
  )

  const bq = blankQuotes(t, '\\')
  let out = t
  const grow = grown(t.length)
  const lists = [...bq.matchAll(/(?<=^|[\s;&|(])([^\s;&|(){}'"]*)\{([^{}\s'"]*,[^{}\s'"]*)\}([^\s;&|)'"]*)/g)]
  for (const m of lists) {
    const n = m[2]!.split(',').length
    grow(m[0].length, m[2]!.length - (n - 1) + n * (m[1]!.length + m[3]!.length) + (n - 1))
  }
  for (const m of lists.reverse())
    out = out.slice(0, m.index) + m[2]!.split(',').map(a => m[1]! + a + m[3]!).join(' ') + out.slice(m.index + m[0].length)
  return out
}

const views = (full: string, isPowerShell: boolean) => {
  tick()

  const command = maskHeredocs(full, () => true, false)
  const out: { text: string; how: string }[] = []
  const expanded = isPowerShell ? expandPs(command) : expandSh(command)
  for (const text of expanded) out.push({ text, how: 'its literal variables and aliases expanded' })
  for (const base of [command, ...expanded]) {
    const text = normalizeWords(base, isPowerShell)
    if (text !== base && !out.some(v => v.text === text)) out.push({ text, how: 'the quotes, escapes and brace lists inside its words undone' })
  }

  if (PS_CHARS.test(command)) {
    const ps = psChars(command)
    for (const base of [ps, ...(isPowerShell ? expandPs(ps) : expandSh(ps))])
      for (const text of [base, normalizeWords(base, isPowerShell)])
        if (!out.some(v => v.text === text)) out.push({ text, how: PS_CHARS_HOW })
  }
  return out
}

export const bashReceived = (s: string) => s.replace(/\\+/g, (m, at: number) => (s[at + m.length] === '"' ? m : '\\'.repeat(Math.ceil(m.length / 2))))
const BASH_RECEIVING = ['Bash', 'Monitor']
const BASH_RECEIVED_WHY = `\n${NAME} (read as bash receives it: on Windows the Bash tool halves a run of backslashes that is not followed by ", so this is what bash runs). Write the command so it reads the same both ways, or use the Write tool.`
const PS_CHARS = /[\u0085–-―‘-„]/
const PS_CHARS_HOW = "PowerShell's own blanks, dashes and quotes (NEL, en dash, em dash, horizontal bar, curly quotes) read as a blank, - and ASCII quotes"

const psChars = (s: string) =>
  s.replace(/[\u0085–-―‘-„]/g, c => (c === '\u0085' ? ' ' : c <= '―' ? '-' : c <= '‛' ? "'" : '"'))

const W_SUFFIX = (via: string) =>
  `\n${NAME} rule W (wrapped payload): this was found inside ${via}. Rewording or wrapping it another way will not get it past this rule; if it has to run, the user runs it themselves.`
const W_UNDECODABLE = (via: string) =>
  `${NAME} rule W (wrapped payload): this ${via} is not UTF-16LE base64, so what it would run can't be checked. Rewording will not get it past this rule; pass the command in plain text, or the user runs it themselves.`
const W_DOUBT = (via: string) =>
  `${NAME} rule W (wrapped payload, doubt): what this feeds into ${via} can't be worked out, and the text around it is suspicious (eval, iex, base64, -enc, $( ) or a backtick, or a refused command). Rewording will not get it past this rule; if it has to run, the user runs it themselves.`
const W_DEEP = (via: string) =>
  `${NAME} rule W (wrapped payload, doubt): this ${via} is nested more than ${MAX_DEPTH} wrappers deep, too deep for the guard to read. Rewording will not get it past this rule; if it has to run, the user runs it themselves.`

const plainWhy = (text: string, isPowerShell: boolean, compound = true) => {
  const j = judgeOne(text, isPowerShell)
  if (isRefused(j)) return j.why
  const s = structuralOne(text, isPowerShell, compound)
  return s && ('deny' in s ? s.deny : s.ask)
}

const R2_OPENER = /(?<!<)<<(-?)\s*(\\?)(['"]?)([\w.-]+)\3/y

type R2Ctx = 'top' | 'sq' | 'dq' | 'ansi' | 'sub' | 'tick' | 'psq' | 'pdq' | 'psub' | 'phs' | 'phd'

type R2Body = { at: number; live: boolean; from: number; to: number }
const scan2 = (text: string, isPowerShell: boolean): { text: string | undefined; seps: number[]; bodies: R2Body[] } => {
  const drop: [number, number][] = []
  const seps: number[] = []
  const stack: R2Ctx[] = []
  const depth: number[] = []
  const pending: { delim: string; strip: boolean; b: R2Body }[] = []
  const bodies: R2Body[] = []
  const top = (): R2Ctx => stack[stack.length - 1] ?? 'top'
  const n = text.length

  const wordStart = (i: number) => i === 0 || /[\s;&|()<>]/.test(text[i - 1]!)
  let i = 0

  const skipBodies = () => {
    while (pending.length && i < n) {
      const end = text.indexOf('\n', i)
      const line = text.slice(i, end < 0 ? n : end).replace(/\r$/, '')
      const p = pending[0]!
      if (p.b.from < 0) p.b.from = i
      if ((p.strip ? line.replace(/^\t+/, '') : line) === p.delim) {
        p.b.to = i
        pending.shift()
      }
      i = end < 0 ? n : end + 1
    }
  }

  const opener = (quoted: boolean) => {
    R2_OPENER.lastIndex = i
    const m = R2_OPENER.exec(text)
    if (!m) return false
    if (quoted) drop.push([i, i + 2])
    else {
      const b = { at: i, live: !m[2] && !m[3], from: -1, to: n }
      bodies.push(b)
      pending.push({ delim: m[4]!, strip: m[1] === '-', b })
    }
    i += m[0].length
    return true
  }
  const comment = () => {
    const end = text.indexOf('\n', i)
    drop.push([i, end < 0 ? n : end])
    i = end < 0 ? n : end
  }
  const open = (ctx: R2Ctx, len: number) => {
    stack.push(ctx)
    if (ctx === 'sub' || ctx === 'psub') depth.push(0)
    i += len
  }
  const close = (len: number) => {
    const ctx = stack.pop()
    if (ctx === 'sub' || ctx === 'psub') depth.pop()
    i += len
  }
  while (i < n) {
    const c = text[i]!
    const ctx = top()
    if ((c === ';' || c === '&' || c === '|') && ctx === 'top') seps.push(i)
    if (c === '\n') {
      i++
      if (pending.length) skipBodies()
      continue
    }
    if (!isPowerShell) {
      if (ctx === 'sq') {
        if (c === "'") close(1)
        else if (!(c === '<' && opener(true))) i++
        continue
      }
      if (ctx === 'ansi') {
        if (c === '\\') i += 2
        else if (c === "'") close(1)
        else if (!(c === '<' && opener(true))) i++
        continue
      }
      if (ctx === 'dq') {
        if (c === '\\') i += 2
        else if (c === '"') close(1)
        else if (text.startsWith('$(', i)) open('sub', 2)
        else if (c === '`') open('tick', 1)
        else if (!(c === '<' && opener(true))) i++
        continue
      }

      if (ctx === 'tick') {
        if (c === '\\') i += 2
        else if (c === '`') close(1)
        else i++
        continue
      }

      if (c === '\\') i += 2
      else if (text.startsWith("$'", i)) open('ansi', 2)
      else if (c === "'") open('sq', 1)
      else if (c === '"') open('dq', 1)
      else if (c === '`') ctx === 'tick' ? close(1) : open('tick', 1)
      else if (text.startsWith('$(', i)) open('sub', 2)
      else if (ctx === 'sub' && c === '(') (depth[depth.length - 1]! += 1), i++
      else if (ctx === 'sub' && c === ')') depth[depth.length - 1] === 0 ? close(1) : ((depth[depth.length - 1]! -= 1), i++)
      else if (c === '#' && wordStart(i)) comment()
      else if (!(c === '<' && opener(false))) i++
      continue
    }

    if (ctx === 'psq' || ctx === 'phs') {
      if (ctx === 'psq' && c === "'") text[i + 1] === "'" ? (i += 2) : close(1)
      else if (ctx === 'phs' && c === "'" && text[i + 1] === '@' && text[i - 1] === '\n') close(2)
      else if (!(c === '<' && opener(true))) i++
      continue
    }
    if (ctx === 'pdq' || ctx === 'phd') {

      if (c === '`') {
        if (text[i + 1] === '"') drop.push([i, i + 2])
        i += 2
      } else if (ctx === 'pdq' && c === '\\' && text[i + 1] === '"') drop.push([i, i + 1]), i++
      else if (ctx === 'pdq' && c === '"') text[i + 1] === '"' ? (i += 2) : close(1)
      else if (ctx === 'phd' && c === '"' && text[i + 1] === '@' && text[i - 1] === '\n') close(2)
      else if (text.startsWith('$(', i)) open('psub', 2)
      else if (!(c === '<' && opener(true))) i++
      continue
    }

    if (c === '`') {
      if (text[i + 1] === '"' || text[i + 1] === "'") drop.push([i, i + 2])
      i += 2
    }
    else if (/^@'\r?\n/.test(text.slice(i, i + 4))) open('phs', 2)
    else if (/^@"\r?\n/.test(text.slice(i, i + 4))) open('phd', 2)
    else if (c === "'") open('psq', 1)
    else if (c === '"') open('pdq', 1)
    else if (text.startsWith('<#', i)) {
      const end = text.indexOf('#>', i + 2)
      drop.push([i, end < 0 ? n : end + 2])
      i = end < 0 ? n : end + 2
    } else if (text.startsWith('$(', i)) open('psub', 2)
    else if (ctx === 'psub' && c === '(') (depth[depth.length - 1]! += 1), i++
    else if (ctx === 'psub' && c === ')') depth[depth.length - 1] === 0 ? close(1) : ((depth[depth.length - 1]! -= 1), i++)
    else if (c === '#' && wordStart(i)) comment()
    else if (!(c === '<' && opener(false))) i++
  }
  if (!drop.length) return { text: undefined, seps, bodies }
  const out = text.split('')
  for (const [a, b] of drop) for (let j = a; j < b; j++) if (out[j] !== '\n') out[j] = ' '
  return { text: out.join(''), seps, bodies }
}
export const reading2 = (text: string, isPowerShell: boolean): string | undefined => scan2(text, isPowerShell).text

const READING2_WHY = VIEW_WHY('comments, quotes and heredoc markers taken as the shell reads them')

const judgeR12 = (command: string, isPowerShell = false, depth = 0, compound = true): Judged | undefined =>
  memoized(`J${+isPowerShell}:${depth}:${compound ? 'full' : 'off'}\0${command}`, () => {
    MEMO_TEST.judgeR12Calls++
    const j = judgeReading1(command, isPowerShell, depth, compound)
    if (isRefused(j)) return j
    const t = reading2(command, isPowerShell)
    if (t === undefined) return j
    const k = judgeReading1(t, isPowerShell, depth, compound)
    if (isRefused(k)) return { ...k, why: k.why + READING2_WHY }
    const checks = [...(j?.checks ?? []), ...(k?.checks ?? [])]
    return checks.length ? { checks } : undefined
  })
const judgeReading1 = (command: string, isPowerShell: boolean, depth: number, compound: boolean): Judged | undefined => {
  const j = judgeAsWritten(command, isPowerShell, depth, compound)
  if (isRefused(j)) return j
  const checks = [...(j?.checks ?? [])]
  for (const v of views(command, isPowerShell)) {
    const w = judgeAsWritten(v.text, isPowerShell, depth, false)
    if (isRefused(w)) return { ...w, why: w.why + VIEW_WHY(v.how) }
    if (w) checks.push(...w.checks)
  }
  return checks.length ? { checks } : undefined
}

const judgeAsWritten = (command: string, isPowerShell: boolean, depth: number, compound: boolean): Judged | undefined => {
  const j = judgeOne(command, isPowerShell)
  if (isRefused(j)) return j

  const line = maskHeredocs(command, () => true, false)
  const dec = DECODES.exec(line)
  if (dec && RUN_POINT.test(line)) return { why: W_DOUBT('a shell or eval on a line that decodes text'), span: around(line, dec) }
  const checks = [...(j?.checks ?? [])]
  let pf: Judged | undefined
  for (const p of payloads(command, isPowerShell)) {
    if (p.pfWhy) {
      pf ??= { why: p.pfWhy, span: p.text.slice(0, 120) }
      continue
    }
    if (p.undecodable) return { why: W_UNDECODABLE(p.via), span: p.text.slice(0, 120) }
    if (p.failed) {

      if (inPayload(p, () => plainWhy(p.text, p.isPowerShell)) || DOUBT.test(p.text)) return { why: W_DOUBT(p.via), span: p.text.slice(0, 120) }
      continue
    }
    if (p.plain) {
      const why = inPayload(p, () => plainWhy(p.text, p.isPowerShell, false))
      if (why) return { why: why + W_SUFFIX(p.via), span: p.text.slice(0, 120) }
      continue
    }
    if (depth + 1 > MAX_DEPTH) return { why: W_DEEP(p.via), span: p.text.slice(0, 120) }
    const inner = inPayload(p, () => judge(p.text, p.isPowerShell, depth + 1))
    if (isRefused(inner)) return inner.why.includes(' rule W ') ? inner : { ...inner, why: inner.why + W_SUFFIX(p.via) }
    if (inner && p.local) checks.push(...inner.checks)

    else if (inner?.checks.some(c => c.glob && !c.patterns.length && c.paths.some(globMatchesSample))) return { why: SECRET_FILE_WHY + W_SUFFIX(p.via), span: p.text.slice(0, 120) }
  }
  if (pf) return pf

  if (compound)
    for (const sub of subSpans(maskNotShell(command, isPowerShell), isPowerShell)) {
      if (!sub.printed || !(payloads(sub.inner, isPowerShell).length || subSpans(sub.inner, isPowerShell).length)) continue
      const inner = judge(sub.inner, isPowerShell, depth)
      if (isRefused(inner)) return inner
      if (inner) checks.push(...inner.checks)
    }
  return checks.length ? { checks } : undefined
}

const structuralR12 = (command: string, isPowerShell: boolean, depth = 0, compound: boolean | 'flat' = true): { deny: string } | { ask: string } | undefined =>
  memoized(`S${+isPowerShell}:${depth}:${compound === true ? 'full' : compound || 'off'}\0${command}`, () => {
    const s = structuralReading1(command, isPowerShell, depth, compound)
    if (s && 'deny' in s) return s
    const t = reading2(command, isPowerShell)
    if (t === undefined) return s
    const k = structuralReading1(t, isPowerShell, depth, compound)
    if (k && 'deny' in k) return { deny: k.deny + READING2_WHY }
    return s ?? (k && { ask: k.ask + READING2_WHY })
  })
const structuralReading1 = (command: string, isPowerShell: boolean, depth: number, compound: boolean | 'flat'): { deny: string } | { ask: string } | undefined => {
  let s = structuralAsWritten(command, isPowerShell, depth, compound)
  if (s && 'deny' in s) return s
  for (const v of views(command, isPowerShell)) {
    const w = structuralAsWritten(v.text, isPowerShell, depth, compound && 'flat')
    if (w && 'deny' in w) return { deny: w.deny + VIEW_WHY(v.how) }
    s ??= w && { ask: w.ask + VIEW_WHY(v.how) }
  }
  return s
}

const structuralAsWritten = (command: string, isPowerShell: boolean, depth: number, compound: boolean | 'flat'): { deny: string } | { ask: string } | undefined => {
  const s = structuralOne(command, isPowerShell, compound)
  if (s && 'deny' in s) return s
  let ask = s
  for (const p of payloads(command, isPowerShell)) {
    if (p.failed || p.undecodable) continue
    const inner = inPayload(p, () => (p.plain || depth + 1 > MAX_DEPTH ? structuralOne(p.text, p.isPowerShell, !p.plain && compound) : structural(p.text, p.isPowerShell, depth + 1)))
    if (inner && 'deny' in inner) return { deny: inner.deny.includes(' rule W ') ? inner.deny : inner.deny + W_SUFFIX(p.via) }
    ask ??= inner
  }

  if (!isPowerShell && !RB1B_TEST.off.trap && depth < MAX_DEPTH && /trap/.test(command.replace(/\\\r?\n/g, '').replace(/['"\\]/g, '')))
    for (const a of rb1bTraps(command)) {
      const inner = structural(a, false, depth + 1)
      if (inner && 'deny' in inner) return { deny: inner.deny.includes(' rule W ') ? inner.deny : inner.deny + W_SUFFIX('trap') }
      ask ??= inner
    }

  if (compound === true)
    for (const sub of subSpans(maskNotShell(command, isPowerShell), isPowerShell)) {
      const inner = structural(sub.inner, isPowerShell, depth)
      if (inner && 'deny' in inner) return inner
      ask ??= inner
    }
  return ask
}

const SHELLS = ['Bash', 'PowerShell', 'Monitor', 'mcp__terminal__run_in_terminal']
const PS_TOOLS = ['PowerShell', 'mcp__terminal__run_in_terminal']
const commandOf = (e: unknown) => {
  const c = (e as { command?: unknown } | undefined)?.command
  return typeof c === 'string' ? c : undefined
}

const SESSION_STARTS = ['mcp__ccd_session__start_session', 'mcp__claude-code-remote__create_session']
const SET_MODEL = 'mcp__ccd_session_mgmt__set_session_model'
const D6 = `${NAME} rule D6: never start a subagent, workflow agent or session on Fable (or Mythos); only the user starts Fable sessions. Rewording will not get past this rule; the user starts a Fable session themselves.`

export const fableStart = (model: string | undefined, callerModel: string, inherits: boolean, from = 'the call') => {
  if (FABLE.test(model ?? '')) return `${D6} The model comes from ${from}: pass an Opus, Sonnet or Haiku model instead of "${model}".`
  if (inherits && FABLE.test(callerModel))
    return `${D6} This session runs on ${callerModel} and the start names no model (or is a fork), so it would inherit Fable: pass model (an Opus, Sonnet or Haiku id).`
  if (inherits && !callerModel)
    return `${D6} The start names no model and this session's own model can't be read, so it could inherit Fable: pass model (an Opus, Sonnet or Haiku id).`
  return undefined
}

const FRONTMATTER = /^﻿?---\r?\n([\s\S]*?)\r?\n---/
const NAME_KEY = /^["']?name["']?[ \t]*:[ \t]*["']?([^"'#\r\n]*?)["']?[ \t]*$/m
const FLOW_NAME = /^\s*\{(?:[^}]*?,)?\s*["']?name["']?\s*:\s*["']?([^,}#"']*)/m
const unquote = (v: string) => v.trim().replace(/^(["'])(.*)\1$/, '$2').trim()
export const frontmatterModels = (fm: string) => {
  const lines = fm.split(/\r?\n/)
  const out: string[] = []
  lines.forEach((line, i) => {
    if (/^\s*\{/.test(line)) for (const m of line.matchAll(/[{,]\s*["']?model["']?\s*:\s*([^,}#]*)/gi)) out.push(unquote(m[1]!))
    const key = /^()["']?model["']?[ \t]*:(.*)$/i.exec(line)
    if (!key) return
    let v = key[2]!.replace(/(^|\s)#.*$/, '').trim()
    if (v === '' || /^[|>][0-9+-]*$/.test(v)) {
      const rest: string[] = []
      for (const next of lines.slice(i + 1)) {
        if (next.trim() !== '' && (/^\s*/.exec(next)?.[0].length ?? 0) <= key[1]!.length) break
        rest.push(next.trim())
      }
      v = rest.join(' ')
    }
    out.push(unquote(v))
  })
  return out
}

export const definitionModel = async ($: EngineInterface, type: string): Promise<string | undefined> => {
  if (!type || type === 'fork' || /[\\/:]/.test(type)) return undefined
  const cwd = await $.session.cwd().catch(() => '')
  const home = (await $.env.get('USERPROFILE').catch(() => undefined)) ?? ''
  for (const root of [cwd, home]) {
    if (!root) continue
    const dir = `${root.replace(/\\/g, '/').replace(/\/$/, '')}/.claude/agents`
    const named = await $.fs.read(`${dir}/${type}.md`).catch(() => undefined)
    const texts: [string, boolean][] = named !== undefined ? [[named, true]] : []
    for (const f of ((await $.fs.list(dir).catch(() => [])) as { name: string; kind: string }[]).slice(0, 100))
      if (f.kind === 'file' && /\.md$/i.test(f.name) && f.name !== `${type}.md`) {
        const t = await $.fs.read(`${dir}/${f.name}`).catch(() => undefined)
        if (t !== undefined) texts.push([t, false])
      }
    for (const [t, byFile] of texts) {
      const fm = FRONTMATTER.exec(t)?.[1]
      if (fm === undefined) continue
      const name = (NAME_KEY.exec(fm)?.[1] ?? FLOW_NAME.exec(fm)?.[1])?.trim()
      if (name ? name !== type : !byFile) continue
      const models = frontmatterModels(fm)
      return models.find(m => FABLE.test(m)) ?? models.find(m => m !== '') ?? ''
    }
  }
  return undefined
}

const SET_MODEL_WHY = (m: string) =>
  `${NAME} rule D6: a session is switched only to an explicit Opus, Sonnet or Haiku model, never Fable or Mythos, and no "default" or alias that could resolve to it (got "${m}"). Rewording will not get past this rule; the user picks Fable themselves.`

const forcedFable = async ($: EngineInterface): Promise<[string, string] | undefined> => {
  const vars: [string, string | undefined][] = [
    ['CLAUDE_CODE_SUBAGENT_MODEL', await $.env.get('CLAUDE_CODE_SUBAGENT_MODEL')],
    ['ANTHROPIC_DEFAULT_OPUS_MODEL', await $.env.get('ANTHROPIC_DEFAULT_OPUS_MODEL')],
    ['ANTHROPIC_DEFAULT_SONNET_MODEL', await $.env.get('ANTHROPIC_DEFAULT_SONNET_MODEL')],
    ['ANTHROPIC_DEFAULT_HAIKU_MODEL', await $.env.get('ANTHROPIC_DEFAULT_HAIKU_MODEL')],
    ['ANTHROPIC_SMALL_FAST_MODEL', await $.env.get('ANTHROPIC_SMALL_FAST_MODEL')],
  ]
  const hit = vars.find(([, v]) => FABLE.test(v ?? ''))
  return hit && [hit[0], hit[1]!]
}

const alarm = async ($: EngineInterface, text: string) => {
  try {
    $.ui.toast(text)
  } catch {}
  try {
    const home = await $.env.get('USERPROFILE')
    if (!home) return
    const ALARM_LOG = `${home.replace(/\\/g, '/')}/.claude/guard-alarms.log`
    const old = await $.fs.read(ALARM_LOG).catch(() => '')
    await $.fs.write(ALARM_LOG, `${typeof old === 'string' ? old : ''}${new Date().toISOString()} ${text}\n`)
  } catch {}
}

const TEXT_INPUT_TOOLS = [
  'SendMessage', 'mcp__ccd_session_mgmt__send_message', 'mcp__ccd_session__start_session', 'mcp__claude-code-remote__create_session',
  'mcp__full-auto__request', 'mcp__ccd_session__hand_off_to_session', 'ScheduleWakeup', 'CronCreate', 'RemoteTrigger',
  'mcp__scheduled-tasks__create_scheduled_task', 'mcp__scheduled-tasks__update_scheduled_task',
] as const
const MODEL_COMMAND = /^[ \t]*\/model[ \t]+(\S+)/gm

export const modelLines = (v: unknown, out: string[] = [], depth = 0): string[] => {
  if (typeof v === 'string') for (const m of v.matchAll(MODEL_COMMAND)) out.push(m[1]!)
  else if (v && typeof v === 'object' && depth < 20) for (const x of Object.values(v)) modelLines(x, out, depth + 1)
  return out
}
const MODEL_LINE_WHY = (m: string) =>
  `${NAME} rule D6: this text holds a line "/model ${m}", which would switch the session that reads it to a model that is not an explicit Opus, Sonnet or Haiku one (Fable, Mythos, default or an alias). Rewording will not get past this rule; if the line is only an example, write it mid-sentence or without the slash.`

const SCHEDULED_STARTS = ['mcp__scheduled-tasks__create_scheduled_task', 'mcp__scheduled-tasks__update_scheduled_task', 'mcp__scheduled-tasks__run_scheduled_task'] as const
const SCHEDULED_WHY = `${NAME} rule D6: a scheduled task runs on the app's default model, which may be Fable, whatever its prompt says; so no session creates, changes or runs one. The user does that themselves in the app. Listing, reading runs and deleting are allowed.`
const ROUTINE_READS = /^(?:list|get|list_runs|get_run_log)$/

const modelKeys = (v: unknown, out: unknown[] = [], depth = 0): unknown[] => {
  if (v && typeof v === 'object' && depth < 20)
    for (const [k, x] of Object.entries(v)) {
      if (/^model$/i.test(k)) out.push(x)
      modelKeys(x, out, depth + 1)
    }
  return out
}

const ROUTINE_FORMS = [['job_config', 'ccr', 'session_context', 'model'], ['session_request', 'config', 'model']] as const
const at = (v: unknown, keys: readonly string[]) =>
  keys.reduce<unknown>((o, k) => (o && typeof o === 'object' && !Array.isArray(o) && Object.hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined), v)
const FULL_ID = /^claude-(?:opus|sonnet|haiku)-/i
const ROUTINE_PATHS = `a full model id (claude-opus-…, claude-sonnet-…, claude-haiku-…) at job_config.ccr.session_context.model and/or session_request.config.model, in every one of those two forms the body has (paths as of app 2.1.331)`

export const routineWhy = (action: unknown, body: unknown) => {
  if (ROUTINE_READS.test(String(action))) return undefined
  const D6R = `${NAME} rule D6: a cloud routine with no model runs on the account default, which may be Fable.`
  if (action === 'create' || action === 'update') {
    const models = modelKeys(body)
    if (!models.length) return `${D6R} This ${action} names no model: put ${ROUTINE_PATHS}. Rewording will not get past this rule.`
    const bad = models.find(m => typeof m !== 'string' || FABLE.test(m) || !SESSION_MODEL_OK.test(m))
    if (bad !== undefined) return `${D6R} This ${action} names model "${String(bad)}", which is not an explicit Opus, Sonnet or Haiku model. Rewording will not get past this rule.`

    const forms = ROUTINE_FORMS.filter(([k]) => body && typeof body === 'object' && !Array.isArray(body) && Object.hasOwn(body, k))
    const unset = forms.find(f => { const m = at(body, f); return typeof m !== 'string' || !FULL_ID.test(m) || FABLE.test(m) || !SESSION_MODEL_OK.test(m) })
    if (!forms.length || unset)
      return `${D6R} This ${action} has no full model id where the server reads it (${unset ? `${unset.join('.')} is ${JSON.stringify(at(body, unset)) ?? 'missing'}` : 'neither form is in the body'}); a model anywhere else is ignored. Put ${ROUTINE_PATHS}. This says nothing about how the server merges a partial update: read the routine back with get. Rewording will not get past this rule.`
    return undefined
  }

  return `${D6R} "${String(action)}" fires a stored routine whose model can't be checked from here. The user runs it themselves. Rewording will not get past this rule.`
}

const LOG_CAP = 200
const logRecord = async ($: EngineInterface, record: (session: string | undefined, time: string) => Record<string, unknown>, cap: { toasted: boolean }) => {
  try {
    const home = await $.env.get('USERPROFILE')
    if (!home) return
    const dir = `${home.replace(/\\/g, '/')}/.claude/guard-log`
    const listed = await $.fs.list(dir).catch(() => [])
    if (listed.filter(f => f.kind === 'file' && /\.json$/i.test(f.name)).length >= LOG_CAP) {
      if (!cap.toasted) {
        cap.toasted = true
        $.ui.toast(`${NAME}: ${dir} holds ${LOG_CAP} logged refusals, so no more are logged until they are moved away. The calls are still refused.`)
      }
      return
    }
    const session = await $.session.id().catch(() => undefined)
    const time = new Date().toISOString()
    const id = Math.floor(Math.random() * 0x1000000).toString(16).padStart(6, '0')
    await $.fs.write(`${dir}/${time.replace(/:/g, '-')}-${id}.json`, `${JSON.stringify(record(session, time), null, 2)}\n`)
  } catch {}
}

export const LIMIT = 65_536
export const TOO_LONG_MARK = '[shell-guards:too-long]'
export const tooLongWhy = (what: string, size: number) =>
  `${NAME}: ${what} is ${size} characters, too long for the guard to read; write the content with the Write tool, or split the command (at most ${LIMIT} characters). ${TOO_LONG_MARK}`

export const HEREDOC_CAP = 64
export const TOO_MANY_HEREDOCS_MARK = '[shell-guards:too-many-heredocs]'
const TOO_MANY_HEREDOCS_WHY = `${NAME}: more than ${HEREDOC_CAP} heredocs in one command; write the files with the Write tool, or split the command. ${TOO_MANY_HEREDOCS_MARK}`

export class TooManyHeredocs extends Error {}

export class ViewTooLong extends Error {}
export const VIEW_TOO_LONG_MARK = '[shell-guards:view-too-long]'
const VIEW_TOO_LONG_WHY = `${NAME}: a variable or list in this command expands past ${LIMIT} characters, too long for the guard to read; write the content with the Write tool, or split the command. ${VIEW_TOO_LONG_MARK}`

const grown = (start: number) => {
  let len = start
  return (from: number, to: number) => {
    len += to - from
    if (len > LIMIT) throw new ViewTooLong()
  }
}

const GUARD_CLOCK = { budget: 2_000, start: 0, tripped: false, elapsed: 0 }
export class TooSlow extends Error {}
export const TOO_SLOW_MARK = '[shell-guards:too-slow]'
const TOO_SLOW_WHY = `${NAME}: the guard could not read this command in time; simplify or split it. ${TOO_SLOW_MARK}`

const budgetOf = async ($: EngineInterface) => {
  const v = await $.env.get('SHELL_GUARDS_TIME_BUDGET_MS').catch(() => undefined)
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) && n >= 0 ? Math.min(2_000, n) : 2_000
}
const startClock = (budget: number) => {
  GUARD_CLOCK.budget = budget
  GUARD_CLOCK.start = Date.now()
  GUARD_CLOCK.tripped = false
  MEMO = MEMO_TEST.off ? undefined : new Map()
}

const stopClock = () => {
  GUARD_CLOCK.elapsed = Date.now() - GUARD_CLOCK.start
  GUARD_CLOCK.start = 0
  MEMO = undefined
}
const tick = () => {
  if (!GUARD_CLOCK.start) return
  MEMO_TEST.tickCalls++
  if (GUARD_CLOCK.tripped || (MEMO_TEST.tripAtTick > 0 && MEMO_TEST.tickCalls >= MEMO_TEST.tripAtTick) || Date.now() - GUARD_CLOCK.start >= GUARD_CLOCK.budget) {
    GUARD_CLOCK.tripped = true
    MEMO = undefined
    throw new TooSlow()
  }
}
const OPENER = /(?<!<)<<(-?)\s*(\\?)(['"]?)([\w.-]+)\3/g
export const heredocOpeners = (text: string) =>
  Math.max(text.match(OPENER)?.length ?? 0, text.replace(/[\\\x60]\r?\n/g, '  ').match(OPENER)?.length ?? 0)

const inputText = (e: unknown) => JSON.stringify(e) ?? ''

const inputStrings = (e: unknown) => {
  const out: string[] = []
  const todo: unknown[] = [e]
  while (todo.length) {
    const v = todo.pop()
    if (typeof v === 'string') out.push(v)
    else if (v && typeof v === 'object') todo.push(...Object.keys(v), ...Object.values(v))
  }
  return out.join(' ')
}
const sizeCap = { toasted: false }

const tooLong = async ($: EngineInterface, tool: string, what: string, size: number, text: () => string) => {
  if (size > LIMIT) {
    await logRecord($, (session, time) => ({ time, session, tool, source: 'size-limit', reason: 'too-long', size, limit: LIMIT }), sizeCap)
    return { deny: tooLongWhy(what, size) }
  }
  const openers = heredocOpeners(text())
  if (openers <= HEREDOC_CAP) return undefined
  await logRecord($, (session, time) => ({ time, session, tool, source: 'size-limit', reason: 'too-many-heredocs', openers, cap: HEREDOC_CAP }), sizeCap)
  return { deny: TOO_MANY_HEREDOCS_WHY }
}

const capped = async ($: EngineInterface, tool: string, x: unknown, size: number) => {
  if (x instanceof TooManyHeredocs) {
    await logRecord($, (session, time) => ({ time, session, tool, source: 'size-limit', reason: 'too-many-heredocs', openers: `>${HEREDOC_CAP} after decoding`, cap: HEREDOC_CAP }), sizeCap)
    return { deny: TOO_MANY_HEREDOCS_WHY }
  }
  if (x instanceof ViewTooLong) {
    await logRecord($, (session, time) => ({ time, session, tool, source: 'size-limit', reason: 'view-too-long', limit: LIMIT }), sizeCap)
    return { deny: VIEW_TOO_LONG_WHY }
  }
  if (x instanceof TooSlow || GUARD_CLOCK.tripped) return slow($, tool, size)
  throw x
}

const slow = async ($: EngineInterface, tool: string, size: number) => {

  const ms = GUARD_CLOCK.start ? Date.now() - GUARD_CLOCK.start : GUARD_CLOCK.elapsed
  await logRecord($, (session, time) => ({ time, session, tool, source: 'size-limit', reason: 'too-slow', ms, size }), sizeCap)
  return { deny: TOO_SLOW_WHY }
}

const checksRefuse = async ($: EngineInterface, checks: readonly ContentCheck[], cwd: () => Promise<string>): Promise<string | undefined> => {
  for (const check of checks) {
    const needsHome = [...check.paths, check.dir ?? ''].some(p => HOME_REF.test(p))
    const home = needsHome ? ((await $.env.get('USERPROFILE').catch(() => undefined)) ?? '') : ''
    const paths = resolvePaths(check, await cwd(), home)

    const g = check.glob ? await globSecrets(paths, check.paths, dir => $.fs.list(dir)) : undefined
    if (g && !check.patterns.length && (g.files.length || g.unlisted.length)) return SECRET_FILE_WHY
    const files = g ? g.files : check.walk ? await secretFilesUnder(paths.filter(p => p !== undefined), check.walk, dir => $.fs.list(dir)) : paths
    for (const file of files) {
      if (file === undefined) return CONTENT_WHY
      const text = await $.fs.read(file).catch(() => undefined)
      if (text !== undefined && selectsSecret(text, check.patterns, check.flags, WHOLE_SECRET.some(re => re.test(file)))) return CONTENT_WHY
    }
  }
  return undefined
}

const DM_REL = '.claude/dev-mods'
const DM_NAMES = /dev-mo(?:ds|~\d)/i

const DM_SEG = /(?<![\w-])dev-mo(?:ds|~\d)(?=[. ]*(?:[\\/]|$))/
const DM_NULL =/^(?:\/dev\/(?:null|stdout|stderr|stdin|tty|fd\/\d+)|nul|con|\$null|\d+|-)$/i
const DM_COMMA = /,(?=(?:[^"']|"[^"]*"|'[^']*')*$)/

const DM_SWITCH = /^(?:force|recurse|confirm|whatif|passthru|noclobber|append|nonewline|verbose|debug|usetransaction|containerfiles?|asbytestream|norecurse|raw|wait|nonewwindow|r|f|v)$/i

const DM_PS_LHS = /^\s*(?:\[[\w.]+\](?!:)\s*)*(?:\$(?:[^\s=()|;<>&,'"]|'[^']*'|"[^"]*"|\s*,\s*(?!\s))*\s*(?:[-+*/%]|\?\?)?=(?!=)\s*(?:\[[\w.]+\](?!:)\s*)*)*/

const DM_PARAMS = ['path', 'filepath', 'literalpath', 'pspath', 'destination', 'destinationpath', 'target', 'value', 'name', 'outfile', 'itemtype']
const DM_SWITCHES = ['force', 'recurse', 'confirm', 'whatif', 'passthru', 'noclobber', 'append', 'nonewline', 'verbose', 'debug', 'usetransaction', 'containerfile', 'asbytestream', 'norecurse', 'raw', 'wait', 'nonewwindow']

const DM_CLUSTER: Record<string, string> = { curl: 'o', wget: 'OP', cp: 't', mv: 't', install: 't', ln: 't', tar: 'C', bsdtar: 'C', gtar: 'C', unzip: 'd' }
const DM_ALL_POS =/^(?:tee|touch|mkdir|md|mkfifo|mklink|ln|truncate|fsutil|link|symlink)$/
const DM_FIRST_POS = /^(?:out-file|set-content|sc|add-content|ac|tee-object|export-csv|export-clixml|new-item|ni)$/
const DM_DEST_LAST = /^(?:cp|mv|copy|move|xcopy|robocopy|copy-item|cpi|move-item|mi|rsync|install|ditto|start-bitstransfer)$/
const DM_INTERP = /^(?:python[\d.]*|py|pythonw|node|nodejs|deno|bun|ruby|perl|php|lua|cscript|wscript)$/

const DM_CODE_NAMES = /(?:\.claude|claude~\d)[\\/]+dev-mo(?:ds|~\d)(?![\w-])/i
const DM_CODE_PATH = /(?:\\\\\?\\|[A-Za-z]:|~)[\\/][^\s'"`;,()<>|]*/g
const DM_WRITE_CODE = /\b(?:write\w*|append\w*|copy\w*|move\w*|rename\w*|mkdir\w*|makedirs|symlink\w*|link|mklink|extractto\w*|createfile|createdirectory|createwritestream|filestream|streamwriter|shutil|save|dump|touch|tee)\b|\bopen\s*\([^)]*['"][wax]\+?b?['"]|\bout-file\b|\bset-content\b|\badd-content\b|\bnew-item\b/i

export type DmEach = (seg: string, shell: RWord['shell'], cds: RWord['cds'], plain?: boolean | 'whole', nested?: boolean) => void

export type DmItem = { seg: string; shell: RWord['shell']; cds: RWord['cds']; plain?: boolean | 'whole'; nested?: boolean }

export const R_PLAIN_WORDS = new WeakSet<RWord>()
const DM_WHY = (what: string) =>
  `${NAME} rule DM: ${what} writes into %USERPROFILE%\\.claude\\dev-mods. In auto mode a mod written there loads at the end of the turn without a prompt and runs as you, outside every guard, so no session writes there. Stage a mod in a folder of its own and the user installs it; to load one live, give the user a one-line copy command in a powershell block; never write here yourself or ask another session to. Reads are not refused. Do not do this another way.`

export type DmRoot = { path: (home: string) => string; seg: RegExp; names: RegExp; code: RegExp; why: (what: string) => string; gone?: (what: string) => string }
const DM_ROOTS: DmRoot[] = [{ path: h => `${h}/${DM_REL}`, seg: DM_SEG, names: DM_NAMES, code: DM_CODE_NAMES, why: DM_WHY }]

const FA_DO = (verb: string, place: string, rest: string) =>
  (what: string) => `${NAME} rule FA: ${what} ${verb} ${place}. ${rest} Do not do this another way.`
const FA_STAGE = "That folder (or file) is the guards' own code or Claude's settings, so no session changes it. Stage the change in a folder of its own and tell the user, who installs it. Reads are not refused."
const FA_GONE = "That is the guards' own code or Claude's settings: a delete, move or rename there is the user's, in their own terminal. Tell them what and why."
const faRoot = (place: string, path: (h: string) => string, seg: RegExp, code: RegExp, rest = FA_STAGE): DmRoot =>
  ({ path, seg, names: seg, code, why: FA_DO('writes, renames or moves into', place, rest), gone: FA_DO('deletes, moves or renames something under', place, FA_GONE) })
export const FA_ROOTS: DmRoot[] = [
  faRoot('%USERPROFILE%\\.claude\\mods', h => `${h}/.claude/mods`, /(?:\.claude|claude~\d)[\\/]+mods(?=[. ]*(?:[\\/]|$))/i, /(?:\.claude|claude~\d)[\\/]+mods(?![\w.-])/i),
  faRoot('%USERPROFILE%\\.claude\\settings.json', h => `${h}/.claude/settings.json`, /(?:\.claude|claude~\d)[\\/]+settings\.json(?=[. ]*$)/i, /(?:\.claude|claude~\d)[\\/]+settings\.json(?![\w.-])/i,
    "That file is Claude's own settings, so no session changes it: give the user the change as a paste in a powershell block. Reads are not refused."),
]

const FA_SOURCE_ARG = /\b(?:copytree|copyfileobj|copyfile|copy2|copy|cpSync|copyFileSync|readFileSync|readFile|read_text|read_bytes|createReadStream|readdirSync|listdir|scandir|import)\s*\(\s*(?:[rRbBfF]{1,2})?(['"`])[^'"`\n]*\1/g
const faSourcesOut = (code: string) => code.replace(FA_SOURCE_ARG, m => ' '.repeat(m.length))

const FA_LITERAL = /(['"`])([^'"`\n]*)\1/g
const faNamed = (code: string, roots: readonly DmRoot[]): DmRoot | undefined => {
  for (const m of [...faSourcesOut(code).matchAll(FA_LITERAL)].slice(0, 4096))
    for (const r of roots) {
      const x = r.code.exec(m[2]!)
      if (x && !/\s/.test(m[2]!.slice(0, x.index))) return r
    }
  return undefined
}

const FA_NOT_TARGET = /^(?:readFileSync|readFile|read_text|read_bytes|createReadStream|readdirSync|listdir|scandir|import|require|exists|existsSync|isfile|isdir|statSync|stat|lstat|print|log|replace|replaceAll|sub|subn|search|match|fullmatch|findall|finditer|compile|split|rsplit|index|rindex|find|rfind|count|startswith|endswith|includes|indexOf|partition)$/

const FA_PUSH = /(?:^|[{;])\s*(?:[({]\s*){0,3}(?:pushd|push-location)(?![\w-])/i
const FA_POP = /(?:^|[{;])\s*(?:[({]\s*){0,3}(?:popd|pop-location)(?![\w-])/i
const FA_CD_BACK = /(?:^|[{;])\s*(?:[({]\s*){0,3}(?:cd|chdir|set-location|sl)\s+-(?=\s|$|[;)}&|])/i
const FA_CD_ANY = /(?:^|[{;])\s*(?:[({]\s*){0,3}(?:cd|chdir|set-location|sl|pushd|push-location)(?![\w-])/i
const FA_COPY_FROM =/^(?:copytree|copyfileobj|copyfile|copy2|copy|cpSync|copyFileSync)$/

const FA_WRITE_CALL = /^(?:write\w*|append\w*|dump|save\w*|copy\w*|cpSync|move\w*|rename\w*|makedirs|mkdir\w*|symlink\w*|link|linkSync|touch|truncate\w*)$/i
const FA_WRITE_AFTER = /^\s*\.\s*(?:(write_text|write_bytes|touch|mkdir|open\s*\(\s*(?:mode\s*=\s*)?['"][rbt]*[wax+])|(rename|replace|symlink_to|hardlink_to)\s*\()/

const faWrites = (s: string): boolean => DM_WRITE_CODE.test(s) || /\bos\s*\.\s*(?:replace|truncate)\s*\(|Path\s*\([^)]{0,256}\)\s*\.\s*(?:replace|hardlink_to)\s*\(/.test(s)
const faCodeHeads = (code: string): string[] => {
  type Call = { name: string; arg: number; lits: { v: string; arg: number }[]; write: boolean }
  const out: string[] = []
  const stack: Call[] = []
  const add = (v: string, to = stack[stack.length - 1]) => (to ? to.lits.push({ v, arg: to.arg }) : out.push(v))
  const n = Math.min(code.length, 65536)
  let i = 0
  let next = false
  while (i < n && out.length < 4096) {
    const ch = code[i]!
    if (ch === '#' || (ch === '/' && code[i + 1] === '/' && (i === 0 || /\s/.test(code[i - 1]!)))) {
      const e = code.indexOf('\n', i)
      i = e < 0 ? n : e
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch !== '`' && code.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch
      let j = i + q.length
      while (j < n && !code.startsWith(q, j) && !(q === ch && ch !== '`' && code[j] === '\n')) j += code[j] === '\\' ? 2 : 1
      add(code.slice(i + q.length, Math.min(j, n)))
      i = j + q.length
      continue
    }
    if (ch === '(') {
      const pre = code.slice(Math.max(0, i - 64), i)
      const name = /([A-Za-z_$][\w$]*)\s*$/.exec(pre)?.[1] ?? ''
      stack.push({ name, arg: 0, lits: [], write: next || (name === 'replace' && /\bos\s*\.\s*replace\s*$/.test(pre)) })
      next = false
    } else if (ch === ',' && stack.length) stack[stack.length - 1]!.arg++
    else if (ch === ')' && stack.length) {
      const c = stack.pop()!
      const after = code.slice(i + 1, i + 48)
      const chain = FA_WRITE_AFTER.exec(after)
      next = !!chain?.[2] && (chain[2] !== 'replace' || /Path$/.test(c.name))
      const mode = c.lits.some(l => /^[rbt]*[wax+][rwxabt+]*$/.test(l.v))
      const write = c.write || !!chain?.[1] || next || (c.name === 'open' ? mode : FA_WRITE_CALL.test(c.name))
      const read =
        !write &&
        (c.name === 'open' || FA_NOT_TARGET.test(c.name) || /^\s*\.\s*(?:read_text|read_bytes|exists|is_file|is_dir|stat|iterdir|r?glob)\b/.test(after))
      for (const l of c.lits) {
        if (FA_COPY_FROM.test(c.name) && l.arg === 0) continue
        if (write) out.push(l.v)
        else if (!read) add(l.v)
      }
    }
    i++
  }
  for (const c of stack) for (const l of c.lits) out.push(l.v)

  return out.map(v => v.replace(/\\\\/g, '\\').split(/\s/, 1)[0]!).filter(h => /^[\w.~$%:\\/+@{}-]+$/.test(h))
}

const RCD_PATH0 = /^(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|writeTextFile|writeTextFileSync|outputFile|outputFileSync|truncate|truncateSync|mkdir|mkdirSync|makedirs)$/
const RCD_DEST1 = /^(?:copy|copy2|copyfile|copytree|copyFile|copyFileSync|cpSync|move|rename|renameSync|symlink|symlinkSync|link|linkSync)$/

const RCD_STREAM = /\b(?:sys|process)\s*\.\s*(?:stdout|stderr)\s*\.\s*$/
const RCD_MODE = /^[rbt]*[wax+][rwxabt+]*$/
const RCD_PATH_CALL = /^(?:Path|PurePath|PosixPath|WindowsPath)$/

const RCD_CHDIR = /chdir/i
const RCD_SETLOC = /\bset-location\b/i

const RCD_DEVICE = /^(?:(?:.*[\\/])?nul|con|prn|aux|com[1-9]|lpt[1-9]|conin\$|conout\$)[. ]*:?$/i

const rcdRelative = (v: string) => v !== '' && !/^(?:[A-Za-z]:|[\\/~])/.test(v) && !/[$%{}\n]/.test(v) && !RCD_DEVICE.test(v)

export const rcdTargets = (code0: string): string[][] => {
  const code = code0.slice(0, 65536)
  const n = code.length

  const m = code.split('')
  const lits = new Map<number, { end: number; v: string }>()
  for (let i = 0; i < n; ) {
    const ch = code[i]!
    if (ch === '#' || (ch === '/' && code[i + 1] === '/' && (i === 0 || /\s/.test(code[i - 1]!)))) {
      const e = code.indexOf('\n', i)
      const end = e < 0 ? n : e
      for (let k = i; k < end; k++) m[k] = ' '
      i = end
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch !== '`' && code.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch
      let j = i + q.length
      while (j < n && !code.startsWith(q, j) && !(q === ch && ch !== '`' && code[j] === '\n')) j += code[j] === '\\' ? 2 : 1
      const body = code.slice(i + q.length, Math.min(j, n))
      for (let k = i + q.length; k < Math.min(j, n); k++) m[k] = ' '
      const pre = /(?<![\w$])[rRbBuUfF]{1,2}$/.exec(code.slice(Math.max(0, i - 3), i))?.[0] ?? ''
      if (q.length === 1 && j < n && !/[fF]/.test(pre) && !(ch === '`' && body.includes('${')))
        lits.set(i - pre.length, { end: j + 1, v: /[rR]/.test(pre) ? body : body.replace(/\\(.)/g, '$1') })
      i = Math.min(j + q.length, n)
      continue
    }
    i++
  }
  const t = m.join('')
  if (RCD_SETLOC.test(t) || RCD_CHDIR.test(t)) return []

  const litOf = (a: number, b: number): string | undefined => {
    while (a < b && /\s/.test(t[a]!)) a++
    while (b > a && /\s/.test(t[b - 1]!)) b--
    const l = lits.get(a)
    return l && l.end === b ? l.v : undefined
  }

  const vals = new Map<string, (string | undefined)[]>()
  const out = new Set<string>()
  const ids = (s: string) => s.match(/[A-Za-z_$][\w$]*/g) ?? []

  for (const r of [/\bfor\s+([^\n;]{0,256}?)\s+(?:in|of)\b/g, /\bas\s+([A-Za-z_]\w*)/g, /\bimport\b([^\n;]{0,512})/g, /\b(?:def|function)\s*[\w$]{0,64}\s*\(([^)]{0,512})\)/g, /\blambda\b([^:\n]{0,256}):/g, /\(([^()]{0,512})\)\s*=>/g, /(?<![\w$])([A-Za-z_$][\w$]*)\s*=>/g, /\bcatch\s*\(([^)]{0,256})\)/g])
    for (const x of t.matchAll(r)) for (const id of ids(x[1]!)) out.add(id)

  let depth = 0
  let start = 0
  let first = true
  let pend: { name: string; at: number } | undefined
  const close = (end: number) => {
    if (pend) {
      const v = vals.get(pend.name) ?? []
      if (v.length <= 16) v.push(litOf(pend.at, end))
      vals.set(pend.name, v)
    }
    pend = undefined
  }
  for (let i = 0; i < n; i++) {
    const c = t[i]!
    if (c === '(' || c === '[') depth++
    else if ((c === ')' || c === ']') && depth > 0) depth--
    else if (depth === 0 && (c === '\n' || c === ';' || c === '{' || c === '}')) {
      close(i)
      start = i + 1
      first = true
    } else if (c === '=' && t[i + 1] !== '=' && t[i + 1] !== '>' && !/[=!<>]/.test(t[i - 1] ?? '')) {

      const head = depth === 0 && first
      if (head) first = false
      const lhs = head ? /^\s*(?:(?:export\s+)?(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*$/.exec(t.slice(start, i)) : null
      if (lhs) pend = { name: lhs[1]!, at: i + 1 }
      else for (const id of ids(head ? t.slice(start, i) : (/([A-Za-z_$][\w$]*)\s*[-+*/%&|^@:?~]{0,3}$/.exec(t.slice(Math.max(0, i - 64), i))?.[1] ?? ''))) out.add(id)
    }
  }
  close(n)
  const named = (id: string): string[] | undefined => {
    const v = vals.get(id)

    return v && v.length <= 16 && !out.has(id) && v.every(x => x !== undefined && rcdRelative(x)) ? (v as string[]) : undefined
  }

  const shown = (a: number, b: number): string[] | undefined => {
    const v = litOf(a, b)
    if (v !== undefined) return rcdRelative(v) ? [v] : undefined
    const id = /^\s*([A-Za-z_$][\w$]*)\s*$/.exec(t.slice(a, b))?.[1]
    return id ? named(id) : undefined
  }

  type Call = { name: string; before: string; args: [number, number][]; from: number }
  const stack: Call[] = []
  const res: string[][] = []
  const push = (s: [number, number] | undefined) => {
    const v = s && shown(s[0], s[1])
    if (v) res.push(v)
  }
  for (let i = 0; i < n && res.length < 64; i++) {
    const c = t[i]!
    if (c === '(') {
      const pre = t.slice(Math.max(0, i - 128), i)
      const name = /([A-Za-z_$][\w$]*)\s*$/.exec(pre)
      stack.push({ name: name?.[1] ?? '', before: name ? pre.slice(0, name.index) : pre, args: [], from: i + 1 })
    } else if (c === ',' && stack.length) {
      const k = stack[stack.length - 1]!
      k.args.push([k.from, i])
      k.from = i + 1
    } else if (c === ')' && stack.length) {
      const k = stack.pop()!
      if (t.slice(k.from, i).trim() !== '' || k.args.length) k.args.push([k.from, i])
      if (RCD_STREAM.test(k.before)) {

      } else if (k.name === 'open') {

        const mode = ([a, b]: [number, number]) => {
          const kw = /^\s*mode\s*=/.exec(t.slice(a, b))
          return litOf(kw ? a + kw[0].length : a, b) ?? ''
        }
        if (k.args.slice(1).some(s => RCD_MODE.test(mode(s)))) push(k.args[0])
      } else if (RCD_PATH0.test(k.name) || (k.name === 'write' && /\bBun\s*\.\s*$/.test(k.before))) push(k.args[0])
      else if (k.name === 'replace' ? /(?<![\w.])os\s*\.\s*$/.test(k.before) : RCD_DEST1.test(k.name)) push(k.args[1])

      const after = /^\s*\.\s*(write_text|write_bytes|touch|mkdir|open|rename|replace|symlink_to|hardlink_to)\s*\(/.exec(t.slice(i + 1, i + 48))
      if (RCD_PATH_CALL.test(k.name) && after) {
        const path = { arg0: k.args.length === 1 ? k.args[0] : undefined }
        const j = i + 1 + after[0].length - 1
        let d = 0
        let e = j
        const margs: [number, number][] = []
        let f = j + 1
        for (; e < Math.min(n, j + 1024); e++) {
          const x = t[e]!
          if (x === '(' || x === '[' || x === '{') d++
          else if (x === ')' || x === ']' || x === '}') {
            if (--d === 0) break
          } else if (x === ',' && d === 1) (margs.push([f, e]), (f = e + 1))
        }
        if (t.slice(f, e).trim() !== '') margs.push([f, e])
        const meth = after[1]!
        if (/^(?:rename|replace)$/.test(meth)) push(margs[0])
        else if (meth !== 'open' || margs.some(([a, b]) => RCD_MODE.test(litOf(a, b) ?? ''))) push(path.arg0)
      }
    }
  }
  return res
}

type RcdPlace = { last?: DmRoot; chain: RWord['cds']; rough: boolean }

const rcdWhy = async (code: string, at: RcdPlace, shell: RWord['shell'], cwd: string, tempDir: string, ctx: DmCtx, roots: readonly DmRoot[]): Promise<string | undefined> => {
  if (!Array.isArray(at.chain) && !at.last) return undefined
  for (const vs of rcdTargets(code)) {
    let hit: DmRoot | undefined
    for (const v0 of vs) {
      const v = v0.replace(/\\/g, '/')
      const h = Array.isArray(at.chain)
        ? await dmWord(v, shell, at.chain, undefined, cwd, tempDir, ctx, roots).catch(() => undefined)
        : at.rough || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(v)
          ? undefined
          : at.last
      if (!h) {
        hit = undefined
        break
      }
      hit ??= h
    }
    if (hit) return hit.why(`this interpreter code, which writes to ${JSON.stringify(vs[0]!.slice(0, 120))} (a relative path, placed from the working folder),`)
  }
  return undefined
}

const dmFinderPieces = (text: string, shell: RWord['shell'], each: DmEach) => {
  if (shell === 'cmd') return
  let cmds: [string[], number, string][]
  try {
    cmds = compoundCommands(maskNotShell(text, shell === 'ps'), shell === 'ps')
  } catch {
    return
  }
  const cds: RWord['cds'] = words(text).some(w => R_CD.test(bare(w))) ? 'var' : []
  const seen = new Set<string>()

  for (const [, , seg] of cmds)
    if (!seen.has(seg)) (seen.add(seg), each(seg, shell, cds, undefined, true))
}

const dmRedirects = (seg: string): string[] => {
  const t = tokens(seg)
  const out: string[] = []
  for (let i = 0; i < t.length; i++) {
    const raw = t[i]!.raw
    const parts: string[] = []
    let q = ''
    let cur = ''
    let open = false
    for (let j = 0; j < raw.length; j++) {
      const c = raw[j]!
      if (q) {
        cur += c
        if (c === '\\' && q === '"') cur += raw[++j] ?? ''
        else if (c === q) q = ''
        continue
      }
      if (c === "'" || c === '"') {
        q = c
        cur += c
        continue
      }
      if (c !== '>') {
        cur += c
        continue
      }
      if (open) parts.push(cur)
      cur = ''
      open = true
      while (raw[j + 1] === '>' || raw[j + 1] === '|') j++
      if (raw[j + 1] === '&') {
        if (/[\d-]/.test(raw[j + 2] ?? '')) (open = false), (j += 2)
        else j++
      } else if (raw[j + 1] === '(') open = false
    }
    if (open) parts.push(cur)
    for (const p of parts) {
      const w = p === '' ? t[i + 1]?.raw ?? '' : p
      const v = tokens(w)[0]?.v ?? ''
      if (v && !DM_NULL.test(v)) out.push(v)
    }
  }
  return out
}

export const dmPiece = (seg0: string, shell: RWord['shell']): { targets: string[]; faTargets?: string[]; cd?: string; interp?: true; links?: string[]; script?: string; faHeads?: string[]; rcdInline?: string; rcdStdin?: boolean } => {

  const seg = shell === 'ps' ? seg0.replace(DM_PS_LHS, '') : seg0
  const targets = dmRedirects(seg)
  const c = callOf(seg)
  const w = c.word
  const a = c.args.map(x => x.v).flatMap(v => (shell === 'ps' ? v.split(DM_COMMA) : [v])).filter(v => v !== '')

  if (R_CD.test(w)) return { targets, cd: a.find(v => !/^-/.test(v) && !/^-(?:path|literalpath|lp)$/i.test(v) && !(shell === 'cmd' && /^\/[A-Za-z]$/.test(v))) }

  const named = new Map<string, string[]>()
  const put = (k: string, v: string) => named.set(k, [...(named.get(k) ?? []), v])
  const pos: string[] = []
  const flags: string[] = []
  for (let i = 0; i < a.length; i++) {
    const v = a[i]!
    const next = a[i + 1]
    let m: RegExpExecArray | null
    if (v === '--') pos.push(...a.slice(i + 1))
    else if (shell === 'ps' && (m = /^-([A-Za-z]\w*)(?::([\s\S]*))?$/.exec(v))) {
      const k = m[1]!.toLowerCase()
      const full = DM_PARAMS.filter(p => p.startsWith(k))
      const putAll = (x: string) => [k, ...full.filter(p => p !== k)].forEach(n => put(n, x))
      if (m[2] !== undefined) putAll(m[2])
      else if (!DM_SWITCH.test(k) && !(!full.length && k.length >= 2 && DM_SWITCHES.some(s => s.startsWith(k))) && next !== undefined && !/^-[A-Za-z]/.test(next)) putAll(a[++i]!)
      else flags.push(k)
    } else if (shell !== 'ps' && (m = /^-[A-Za-z]{2,}$/.exec(v)) && next !== undefined && DM_CLUSTER[w]?.includes(v.slice(-1))) (flags.push(v), put(v.slice(-1), a[++i]!))
    else if ((m = /^--([\w-]+)=([\s\S]*)$/.exec(v))) put(m[1]!, m[2]!)
    else if (/^-[tCdoOP]$|^--(?:target-directory|directory|output|output-dir|directory-prefix|output-document)$/.test(v) && next !== undefined) put(v.replace(/^-+/, ''), a[++i]!)
    else if (/^-o\S/.test(v)) put('o', v.slice(2))
    else if (/^-/.test(v) || (shell === 'cmd' && /^\/[A-Za-z?]$/.test(v))) flags.push(v)
    else pos.push(v)
    if (v === '--') break
  }
  const P = (...k: string[]) => k.flatMap(x => named.get(x) ?? [])
  const pathFlags = P('path', 'filepath', 'literalpath', 'lp', 'pspath')
  const lastWord = [...a].reverse().find(v => !/^-/.test(v))
  const t: string[] = [...targets]
  const sub = pos[0]
  if (DM_FIRST_POS.test(w)) {
    t.push(...pathFlags, ...P('target'), ...(w === 'new-item' || w === 'ni' ? P('value') : []))
    if (pos[0] !== undefined) t.push(pos[0])
    const base = pathFlags[0] ?? pos[0]
    for (const n of P('name')) t.push(base !== undefined ? `${base}/${n}` : n)
  } else if (DM_ALL_POS.test(w)) t.push(...pos, ...pathFlags, ...P('target', 'value', 'name'))
  else if (DM_DEST_LAST.test(w)) {
    const d = P('destination', 'destinationpath', 'dest', 't', 'target-directory')
    if (w === 'install' && flags.includes('-d')) t.push(...pos)
    else if (d.length) t.push(...d)
    else if (w === 'robocopy' || w === 'xcopy') pos[1] !== undefined && t.push(pos[1])
    else {
      if (pos.length) t.push(pos[pos.length - 1]!)
      if (lastWord !== undefined) t.push(lastWord)
    }
  } else if (/^(?:tar|bsdtar|gtar)$/.test(w)) {
    const x = [...flags.map(f => f.replace(/^-+/, '')), ...named.keys()].some(f => /^(?:[A-Za-z]*x[A-Za-z]*|extract|get)$/.test(f)) || (sub !== undefined && /^[a-zA-Z]*x[a-zA-Z]*$/.test(sub))
    if (x) t.push(...(P('C', 'c', 'directory').length ? P('C', 'c', 'directory') : ['.']))
  } else if (w === 'unzip') {
    if (!flags.some(f => /^-[A-Za-z]*[lpvt]/.test(f))) t.push(...(P('d').length ? P('d') : ['.']))
  } else if (/^(?:7z|7za|7zr|7zz)$/.test(w)) {
    if (sub !== undefined && /^[xe]$/i.test(sub)) t.push(...(P('o').length ? P('o') : ['.']))
  } else if (/^(?:expand-archive|expand)$/.test(w)) t.push(...P('destinationpath'), ...pos.slice(1), ...(P('destinationpath').length || pos[1] !== undefined ? [] : ['.']))
  else if (w === 'git') {
    const gi = pos.findIndex(v => /^(?:clone|init|worktree|submodule)$/.test(v))
    if (gi >= 0) {
      const rest = pos.slice(gi + 1)
      t.push(...P('C', 'c'))
      if (pos[gi] === 'clone') rest.length >= 2 ? t.push(...rest.slice(1)) : t.push('.')
      else if (pos[gi] === 'worktree') rest[1] !== undefined && t.push(rest[1])
      else if (rest.length) t.push(rest[rest.length - 1]!)
      else t.push('.')
    }
  } else if (w === 'find') {

    if (/-(?:exec|ok)/.test(seg)) for (const x of rb1bPieces(seg, shell === 'ps', shell === 'ps' ? [] : rb1bPipelines(maskNotShell(seg, false)).pipes).exec) t.push(...dmPiece(x, shell).targets)
  } else if (w === 'curl') {
    t.push(...P('o', 'output', 'output-dir'))
    if (flags.some(f => /^-[A-Za-z]*O$|^--remote-name/.test(f))) t.push('.')
  } else if (w === 'wget') t.push(...P('O', 'P', 'directory-prefix', 'output-document'), ...(P('O', 'output-document').length ? [] : ['.']))
  else if (/^(?:invoke-webrequest|iwr|invoke-restmethod|irm)$/.test(w)) t.push(...P('outfile'))
  else if (w === 'sed') {
    if (flags.some(f => /^-[A-Za-z]*i|^--in-place/.test(f))) t.push(...pos)
  } else if (w === 'dd') t.push(...a.filter(v => /^of=/i.test(v)).map(v => v.slice(3)))

  const interp = DM_INTERP.test(w) || (shell === 'ps' && /^\s*(?:\$\w+\s*=\s*)?\[[\w.]+\]::/.test(seg))

  const code = interp && DM_WRITE_CODE.test(seg) ? [...seg.matchAll(DM_CODE_PATH)].slice(0, 32).map(m => m[0]) : []

  const inline = flags.some(f => /^-{1,2}(?:e|c|p|r|eval|print|command)$/i.test(f))
  const script = DM_INTERP.test(w) && !inline && pos[0] !== undefined && !/\s/.test(pos[0]) ? dmLow(pos[0]) : undefined

  const notFa = new Set<string>()
  if (/^(?:tar|bsdtar|gtar)$/.test(w)) {
    const fl = (f: string) => (/^--/.test(f) ? /^--(?:extract|get)$/.test(f) : /^-?[A-Za-z]*x[A-Za-z]*$/.test(f))
    if (!(flags.some(fl) || named.has('extract') || named.has('get') || (sub !== undefined && /^[a-zA-Z]*x[a-zA-Z]*$/.test(sub)))) [...P('C', 'c', 'directory'), '.'].forEach(x => notFa.add(x))
  } else if (w === 'fsutil' && (!/^(?:file|hardlink|reparsepoint|sparse|objectid|8dot3name)$/i.test(pos[0] ?? '') || /^query/i.test(pos[1] ?? ''))) pos.forEach(x => notFa.add(x))
  else if (w === 'git') {
    const gi = pos.indexOf('worktree')
    if (gi >= 0 && !/^(?:add|move)$/.test(pos[gi + 1] ?? '')) [...P('C', 'c'), '.'].forEach(x => notFa.add(x))
  }

  const ii = a.findIndex(v => /^-{1,2}(?:e|c|p|eval|print|command)$/i.test(v))
  const faHeads = interp && script === undefined && /^(?:python[\d.]*|py|pythonw|node|nodejs|deno|bun)$/.test(w) && ii >= 0 && a[ii + 1] !== undefined ? faCodeHeads(a[ii + 1]!) : undefined
  const faCode =
    interp && script === undefined && faWrites(seg)
      ? (faHeads ? faHeads.flatMap(h => [...h.matchAll(DM_CODE_PATH)]) : [...faSourcesOut(seg).matchAll(DM_CODE_PATH)]).slice(0, 32).map(m => m[0])
      : []
  const faTargets = [...t.filter((x, i) => i < targets.length || !notFa.has(x)), ...faCode]
  if (w === 'robocopy' && a.some(v => /^\/mov(?:e)?$/i.test(v)) && pos[0] !== undefined) faTargets.push(pos[0])

  if (w === 'sed') {
    const n = flags.filter(f => /^-[A-Za-z]*[ef]$/.test(f)).length || (P('expression', 'file').length ? 0 : 1)
    for (const s of pos.slice(0, n)) {
      const i = faTargets.indexOf(s)
      if (i >= 0) faTargets.splice(i, 1)
    }
  }
  t.push(...code)

  const links = /^(?:mklink|ln|link|symlink)$/.test(w) ? pos : /^(?:new-item|ni)$/.test(w) && P('itemtype', 'type').some(x => /link|junction/i.test(x)) ? P('target', 'value') : []

  const pyNode = /^(?:python[\d.]*|py|pythonw|node|nodejs|deno|bun)$/.test(w)
  const ci = pyNode ? c.args.findIndex(x => /^-{1,2}(?:e|c|p|eval|print|command)$/i.test(x.v)) : -1
  const rcdInline = ci >= 0 ? c.args[ci + 1]?.v : undefined
  const rcdStdin = pyNode && ci < 0 && c.args.every(x => /^-|^\d*<</.test(x.v))
  return { targets: t, faTargets, links, ...(interp ? { interp: true as const } : {}), ...(script !== undefined ? { script: pos[0] } : {}), ...(faHeads ? { faHeads } : {}), ...(rcdInline !== undefined ? { rcdInline } : {}), ...(rcdStdin ? { rcdStdin } : {}) }
}

export type DmCtx = { home: string; root: (r: DmRoot) => Promise<string>; real: (p: string) => Promise<string>; over: () => boolean }

const DM_MAX_STATS = 128
const dmLow = (p: string) => p.replace(/\\/g, '/').replace(/^\/\/\?\//, '').replace(/\/+$/, '').toLowerCase()
const dmIn = (p: string, dev: string) => p === dev || p.startsWith(`${dev}/`)

const dmCmp = (p: string) =>
  rHub(dmLow(p))
    .split('/')
    .map(s => {
      if (/^\.+$/.test(s)) return s
      let e = s.length
      while (e > 0 && (s[e - 1] === '.' || s[e - 1] === ' ')) e--
      return s.slice(0, e)
    })
    .join('/')

export const dmContext = (home: string, stat: (p: string) => Promise<string>): DmCtx => {
  const memo = new Map<string, Promise<string>>()
  const qs = new Map<string, Promise<string>>()
  let over = false
  const ask = (x: string) => {
    let q = qs.get(x)
    if (!q) {
      if (qs.size >= DM_MAX_STATS) (over = true), (q = Promise.reject(new Error('too many questions')))
      else qs.set(x, (q = stat(x)))
      q.catch(() => {})
    }
    return q
  }
  const real = (p: string) => {
    let r = memo.get(p)
    if (!r) memo.set(p, (r = realPathAsync(p, async x => (tick(), ask(x)))))
    return r
  }
  const h = home.replace(/\\/g, '/').replace(/\/+$/, '')
  const root = (r: DmRoot) => {
    const p = r.path(h)
    const now = Date.now()
    const c = DM_ROOT_CACHE.get(p)
    if (c && now - c.at < DM_ROOT_TTL_MS) return c.real
    const q = real(p).then(dmCmp)
    DM_ROOT_CACHE.set(p, { at: now, real: q })
    return q
  }
  return { home: h, real, over: () => over, root }
}

const DM_ROOT_TTL_MS = 60_000
const DM_ROOT_CACHE = new Map<string, { at: number; real: Promise<string> }>()

const DM_BAD_GLOB = Symbol('bad glob')
const dmGlob = <T>(f: () => T): T | typeof DM_BAD_GLOB => {
  try {
    return f()
  } catch (e) {
    if (e instanceof SyntaxError && /^Invalid regular expression/.test(e.message)) return DM_BAD_GLOB
    throw e
  }
}

const dmHit = async (c: string, ctx: DmCtx, roots: readonly DmRoot[]): Promise<DmRoot | undefined> => {
  const lc = dmLow(c)
  const cmp = dmCmp(c)
  const h = dmLow(ctx.home)
  const texts = roots.map(r => dmCmp(r.path(h)))
  const byText = roots.find((_, i) => dmIn(cmp, texts[i]!))
  if (byText) return byText
  const segs = lc.split('/')
  for (const [i, r] of roots.entries()) {
    const ds = texts[i]!.split('/')
    const wild = dmGlob(() => segs.length >= ds.length && segs.some(s => R_WILD.test(s)) && ds.every((d, j) => (R_WILD.test(segs[j]!) ? rGlob(segs[j]!).test(d) : segs[j] === d)))
    if (wild === DM_BAD_GLOB) {
      if (r.names.test(lc)) return r
    } else if (wild) return r
  }

  if (!R_ASK_DRIVE.test(lc) || /^[a-z]:(?!\/)/.test(lc)) return roots.find(r => r.seg.test(lc))
  if (segs.some(s => R_WILD.test(s))) return undefined
  const real = await ctx.real(c)

  if (ctx.over()) return roots === DM_ROOTS ? roots[0] : roots.find(x => x.names.test(lc))
  const r = dmCmp(real)
  for (const root of roots) if (dmIn(r, await ctx.root(root))) return root

  return dmLow(real) === lc && /~\d/.test(lc) ? roots.find(x => x.names.test(lc)) : undefined
}
const dmHome = (w: string, home: string) => w.replace(/\$(?:\{(?:env:)?(?:userprofile|home)\}|(?:env:)?(?:userprofile|home)(?!\w))|%userprofile%/gi, home)

const dmWord = async (word: string, shell: RWord['shell'], cds: RWord['cds'], cdInto: DmRoot | undefined, cwd: string, tempDir: string, ctx: DmCtx, roots: readonly DmRoot[]): Promise<DmRoot | undefined> => {
  const named = (x: string) => roots.find(r => r.names.test(x))

  const w0 = word.replace(/^[\\/]([?.])[\\/]/, '\\\\$1\\')
  const t = shell === 'bash' ? dmHome(w0, ctx.home) : normalize(dmHome(w0, ctx.home), tempDir)
  if (/[$%]/.test(t.replace(/^-[A-Za-z]+:/, '').replace(/^[\\/]{2}(?:[?.][\\/]unc[\\/])?[^\\/]+[\\/][a-z]\$(?=[\\/]|$)/i, ''))) return named(t)

  if (/^(?:-[A-Za-z]+:)?[A-Za-z]:(?![\\/])/.test(t)) return roots.find(r => r.seg.test(t.toLowerCase()))
  const rel = !/^(?:[A-Za-z]:|[\\/]|~)/.test(t)
  let here = cwd
  if (cds === 'var' || cds === null) {
    if (rel) return cdInto
  } else for (const d of cds) here = shellPath(shell === 'bash' ? dmHome(d, ctx.home) : normalize(dmHome(d, ctx.home), tempDir), here)
  if (here === UNKNOWN && rel) return named(word)
  const c = shellPath(t, here)
  if (c === UNKNOWN) return named(t)
  const cands = [c]
  if (shell === 'bash') {
    const alt = dmGlob(() => posixDrivePath(t, posixBases(cds, cwd, tempDir)[0], tempDir))
    if (alt === DM_BAD_GLOB) return named(t)
    if (alt && alt !== c.toLowerCase()) cands.push(alt)
  }
  for (const x of cands) {
    const hit = await dmHit(x, ctx, roots)
    if (hit) return hit
  }
  return undefined
}

const DM_ASSIGN = {
  ps: /^\s*\$(?:script:|global:|local:)?(\w+)\s*=\s*([\s\S]+)$/,
  bash: /^\s*(?:(?:export|local|declare|readonly)\s+(?:-\w+\s+)?)?([A-Za-z_]\w*)=([\s\S]*)$/,
  cmd: /^\s*set\s+"?(\w+)=([\s\S]*?)"?\s*$/i,
}
const DM_VAR = /\$\{?(?:env:)?([A-Za-z_]\w*)\}?|%([A-Za-z_]\w*)%/g

const dmExpand = (w: string, vars: Map<string, string[]>): string[] => {
  let out = [w]
  for (let round = 0; round < 3 && vars.size; round++) {
    const next: string[] = []
    for (const o of out) {
      const name = (x: RegExpMatchArray) => (vars.has(x[1] ?? x[2]!) ? (x[1] ?? x[2]!) : (x[1] ?? x[2]!).toLowerCase())
      const m = [...o.matchAll(DM_VAR)].find(x => vars.has(name(x)))
      if (m) for (const v of vars.get(name(m))!.slice(0, 4)) next.push(o.slice(0, m.index) + v + o.slice(m.index! + m[0].length))
      else next.push(o)
    }
    out = next.slice(0, 16)
  }
  return out
}
const DM_OVER = `this command, which names more than ${DM_MAX_STATS} places the guard would have to look up,`

const dmItemsWhy = async (items0: readonly DmItem[], cwd: string, tempDir: string, ctx: DmCtx, roots: readonly DmRoot[], fa: boolean, state: { cdInto?: DmRoot; last?: DmRoot; at?: { seg: string; last?: DmRoot; free?: boolean; chain?: RWord['cds'] }[] } = {}, vars = new Map<string, string[]>(), doc: (s: string) => string = s => s): Promise<string | undefined> => {

  const prep = (i0: DmItem, again: boolean): DmItem[] => {
    if (!fa) return i0.plain === 'whole' ? [] : i0.shell === 'ps' && /join-path|\[environment\]/i.test(i0.seg) ? [i0, { ...i0, seg: normalize(i0.seg, tempDir) }] : [i0]

    const rel = i0.nested && Array.isArray(i0.cds) && !/^(?:[A-Za-z]:|[\\/]|~)/.test(i0.cds[0] ?? '')
    const i = i0.plain ? i0 : { ...i0, seg: doc(i0.seg), ...(rel ? { rel } : {}) }
    if (i.seg.trim() === '') return []

    if (again && !i0.plain && !i0.nested && i.seg !== i0.seg && i.seg.includes('\n') && i0.shell !== 'cmd') {
      const sub: DmItem[] = []
      rWords(i.seg, i0.shell === 'ps', (seg, shell, cds, plain, nested) =>
        sub.push({ seg, shell, cds: plain || nested ? cds : null, ...(plain ? { plain } : {}), ...(nested ? { nested } : {}) }),
      )
      return sub.flatMap(s => prep(s, false))
    }
    const n = i.shell === 'ps' && /join-path|\[environment\]/i.test(i.seg) ? normalize(i.seg, tempDir) : i.seg
    return [n === i.seg ? i : { ...i, seg: n }]
  }
  const items = items0.flatMap(i0 => prep(i0, true))
  for (const { seg, shell, plain } of items) {
    if (fa && plain) continue
    const m = DM_ASSIGN[shell].exec(seg)

    if (fa && m && shell === 'ps' && /^[A-Za-z_][\w-]*(?=\s|$)/.test(m[2]!.trim())) continue
    const v = m ? tokens(m[2]!.trim())[0]?.v : undefined

    const n = fa && shell === 'bash' ? m?.[1] : m?.[1]?.toLowerCase()
    if (v && n) vars.set(n, [...(vars.get(n) ?? []), v].slice(-4))
  }

  const key = (shell: string, seg: string) => `${shell}\0${seg.replace(/[(){}]/g, ' ').trim()}`

  const firsts = fa ? items.filter(i => !i.nested && !i.plain) : []
  const placed = fa ? new Set(firsts.map(i => key(i.shell, i.seg))) : undefined

  const head = (s: string) => /^\s*([^\s;|&(){}<>]*)/.exec(s)![1]!.toLowerCase()
  const cut = new Set(
    fa
      ? items0
          .filter(i => !i.plain)
          .flatMap(i => [...i.seg.matchAll(/[(){}]/g)].slice(0, 16).map(m => (/[({]/.test(m[0]) ? `${head(i.seg)}\0${key(i.shell, i.seg.slice(0, m.index))}` : `>\0${key(i.shell, i.seg.slice(m.index! + 1))}`)))
      : [],
  )
  const isCut = (shell: string, seg: string) => cut.has(`${/^\s*\d*[<>]/.test(seg) ? '>' : head(seg)}\0${key(shell, seg)}`)

  let last: DmRoot | undefined = fa ? await dmWord('.', 'ps', [], undefined, cwd, tempDir, ctx, roots).catch(() => undefined) : undefined
  state.last = last
  const outer: (DmRoot | undefined)[] = []
  let cdSeen = false
  const judged = new Set<string>()

  const pushes: (DmRoot | undefined)[] = []
  let prev = last
  let back = false

  type Chain = RWord['cds']
  let chain: Chain = []
  let prevChain: Chain = null
  const pushChains: Chain[] = []
  const outerChains: Chain[] = []

  let rough = false
  const stdinAt: RcdPlace[] = []
  for (const it of items) {
    const { seg, shell, plain } = it
    if (fa && !it.nested && !plain) {
      if (!back || !Array.isArray(it.cds)) chain = Array.isArray(it.cds) && !back ? it.cds : null
      if (FA_POP.test(seg)) {
        if (pushes.length) last = pushes.pop()
        if (pushChains.length) chain = pushChains.pop()!
        back = true
      } else if (FA_CD_BACK.test(seg)) {
        ;[last, prev] = [prev, last]
        ;[chain, prevChain] = [prevChain, chain]
        back = true
      }
    }
    const relSeen = 'rel' in it && cdSeen
    const cds = back && !it.nested && !plain ? (relSeen ? null : chain) : relSeen ? null : it.cds
    tick()
    if (placed && ((cds === 'var' && it.nested && placed.has(key(shell, seg))) || isCut(shell, seg))) continue

    if (fa && plain) {
      if (plain !== 'whole' || !faWrites(seg)) continue
      const heads = faCodeHeads(seg)
      const named = roots.find(r => heads.some(h => r.code.test(h)))
      if (named) return named.why('this interpreter code, which names it and writes,')
      for (const m of heads.flatMap(h => [...h.matchAll(DM_CODE_PATH)]).slice(0, 32)) {
        const hit = await dmWord(m[0], shell, [], undefined, cwd, tempDir, ctx, roots)
        if (hit) return hit.why(`this interpreter code (the path ${JSON.stringify(m[0].slice(0, 120))}), which writes,`)
      }

      if (!it.nested && stdinAt.length && doc(seg).trim() === '') {
        const ws: string[] = []
        for (const h of stdinAt) {
          const w = await rcdWhy(seg, h, shell, cwd, tempDir, ctx, roots)
          if (!w) break
          ws.push(w)
        }
        if (ws.length === stdinAt.length) return ws[0]
      }
      continue
    }
    const p = dmPiece(seg, shell)

    const cd = p.cd ?? (fa && /^\s*[({]/.test(seg) ? dmPiece(seg.replace(/^\s*[({]+\s*/, ''), shell).cd : undefined)

    const first = fa && !it.nested
    if (first && /^\s*\(/.test(seg)) {
      outer.push(last)
      outerChains.push(chain)
    }
    if (cd !== undefined && first) cdSeen = true
    if (cd !== undefined) {
      let into: DmRoot | undefined
      const cs = dmExpand(cd, vars)
      for (const c of cs) {

        const hit = await dmWord(c, shell, cds, fa ? last : undefined, cwd, tempDir, ctx, roots).catch(() => undefined)
        if (hit) state.cdInto = into = hit
      }
      if (first && FA_PUSH.test(seg)) {
        pushes.push(last)
        pushChains.push(chain)
      }
      if (first) {
        prev = last
        prevChain = chain
        chain = Array.isArray(cds) && cs.length === 1 && !/[$%`]/.test(cs[0]!) ? [...cds, cs[0]!] : null
        if (Array.isArray(cds) || cs.every(c => /^(?:[A-Za-z]:|[\\/]|~)/.test(c))) rough = false
        else if (cs.some(c => /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(c))) rough = true
      }
      if (fa ? first : cds !== 'var') last = into
    } else if (first && FA_CD_ANY.test(seg) && !FA_CD_BACK.test(seg) && !FA_POP.test(seg)) {

      chain = null
      rough = true
      if (FA_PUSH.test(seg)) pushChains.fill(null)
    }

    const into = fa ? last : state.cdInto
    const here: RcdPlace = { last, chain, rough }
    if (first) state.at?.push({ seg, last, free: back, chain })
    const close = first && outer.length ? /\)([^()]*)$/.exec(seg) : null
    const after = close ? dmRedirects(close[1]!) : []
    for (const t of fa ? p.faTargets ?? p.targets : p.targets)
      for (const w of dmExpand(t, vars)) {
        const at = after.includes(t) ? outer[outer.length - 1] : into

        const k = `${shell}\0${w}\0${Array.isArray(cds) ? cds.join('\0') : String(cds)}\0${roots.indexOf(at!)}`
        if (fa && judged.has(k)) continue
        judged.add(k)
        const hit = await dmWord(w, shell, cds, at, cwd, tempDir, ctx, roots)
        if (hit) return hit.why(ctx.over() && !fa ? DM_OVER : `this command (the target ${JSON.stringify(w.slice(0, 120))})`)
      }
    if (close) {
      last = outer.pop()
      chain = outerChains.pop() ?? null
    }
    state.last = last
    for (const l of p.links ?? [])
      for (const w of dmExpand(l, vars)) {
        const hit = await dmWord(w, shell, cds, into, cwd, tempDir, ctx, roots)
        if (hit) return hit.why(`this link (to ${JSON.stringify(w.slice(0, 120))})`)
      }

    const named = p.interp && !(fa && p.script !== undefined) && (fa ? faWrites(seg) : DM_WRITE_CODE.test(seg)) ? (fa ? (p.faHeads ? roots.find(r => p.faHeads!.some(h => r.code.test(h))) : faNamed(seg, roots)) : roots.find(r => r.code.test(seg))) : undefined
    if (named) return named.why(roots === DM_ROOTS ? 'this interpreter code, which names dev-mods and writes,' : 'this interpreter code, which names it and writes,')

    if (fa && first && p.rcdInline !== undefined && faWrites(p.rcdInline)) {
      const why = await rcdWhy(p.rcdInline, here, shell, cwd, tempDir, ctx, roots)
      if (why) return why
    }
    if (fa && first && p.rcdStdin) stdinAt.push(here)
  }
  return undefined
}

export const devModsWhy = (items: readonly DmItem[], cwd: string, tempDir: string, ctx: DmCtx): Promise<string | undefined> => dmItemsWhy(items, cwd, tempDir, ctx, DM_ROOTS, false)

export const devModsPathWhy = async (path: string, cwd: string, tempDir: string, ctx: DmCtx): Promise<string | undefined> =>
  (await dmWord(path, 'ps', [], undefined, cwd, tempDir, ctx, DM_ROOTS))?.why(`the file ${JSON.stringify(path.slice(0, 120))}`)

const faDocText = (command: string | undefined): ((s: string) => string) => {
  if (command === undefined || !/<</.test(command)) return s => s
  let outside: string
  const bodies: string[] = []
  try {
    outside = maskData(command)
    const lines = command.split('\n')
    for (const d of heredocs(command)) if (d.from < d.to) bodies.push(lines.slice(d.from, d.to).join('\n'))
  } catch {
    return s => s
  }
  const only = (t: string) => t !== '' && !outside.includes(t) && bodies.some(b => b.includes(t))
  return s => (only(s.trim()) ? '' : s.includes('\n') ? s.split('\n').filter(l => !only(l.trim())).join('\n') : s)
}

export type FaWord = { word: string; cds: RWord['cds']; shell: RWord['shell'] }

export const faWhy = async (items: readonly DmItem[], rWordsRead: readonly FaWord[], cwd: string, tempDir: string, ctx: DmCtx, commands: readonly string[] = []): Promise<string | undefined> => {
  const state: { cdInto?: DmRoot; last?: DmRoot; at?: { seg: string; last?: DmRoot; free?: boolean; chain?: RWord['cds'] }[] } = { at: [] }
  const vars = new Map<string, string[]>()

  const docs = [...new Set(commands)].map(faDocText)
  const doc = (s: string) => docs.reduce((t, d) => d(t), s)
  const w = await dmItemsWhy(items, cwd, tempDir, ctx, FA_ROOTS, true, state, vars, doc)
  if (w) return w

  const placed = new Set(rWordsRead.filter(r => Array.isArray(r.cds)).map(r => `${r.shell}\0${r.word}`))
  const seen = new Set<string>()
  for (const r of rWordsRead.slice(0, 4096)) {
    const k = `${r.shell}\0${r.word}\0${Array.isArray(r.cds) ? r.cds.join('\0') : String(r.cds)}`
    if (seen.has(k)) continue
    seen.add(k)
    if ((r.cds === 'var' && placed.has(`${r.shell}\0${r.word}`)) || doc(r.word) === '') continue

    const hold = state.at!.filter(a => a.seg.includes(r.word) && (!Array.isArray(r.cds) || a.free))
    const cdsR = Array.isArray(r.cds) && hold.length ? null : r.cds
    const at = new Map<string, { into?: DmRoot; cds: RWord['cds'] }>()
    for (const a of hold) {
      const cds = a.free && Array.isArray(a.chain) ? a.chain : cdsR
      at.set(`${FA_ROOTS.indexOf(a.last!)}\0${Array.isArray(cds) ? cds.join('\0') : String(cds)}`, { into: a.last, cds })
    }
    for (const { into, cds } of at.size ? at.values() : [{ into: state.last, cds: cdsR }])
      for (const x of dmExpand(r.word, vars)) {
        tick()
        const hit = await dmWord(x, r.shell, cds, into, cwd, tempDir, ctx, FA_ROOTS)
        if (hit) return (hit.gone ?? hit.why)(`this command (the word ${JSON.stringify(x.slice(0, 120))})`)
      }
  }
  return undefined
}

export const faPathWhy = async (path: string, cwd: string, tempDir: string, ctx: DmCtx): Promise<string | undefined> =>
  (await dmWord(path, 'ps', [], undefined, cwd, tempDir, ctx, FA_ROOTS))?.why(`the file ${JSON.stringify(path.slice(0, 120))}`)

export const register: Register = on => {

  on('agent.spawn', async ($, e, next) => {
    const big = await tooLong($, 'agent.spawn', "this spawn's model and agent type", (typeof e.model === 'string' ? e.model.length : 0) + (typeof e.subagentType === 'string' ? e.subagentType.length : 0), () => `${e.model ?? ''} ${e.subagentType ?? ''}`)
    if (big) return big
    const forced = await forcedFable($)
    if (forced)
      return { deny: `${D6} The environment sets ${forced[0]}=${forced[1]}, which makes core start subagents on Fable whatever the call names. The user unsets it themselves.` }
    let model = e.fork || !e.model || e.model === 'inherit' ? undefined : e.model
    let from = 'the call'
    if (!model && !e.fork && !e.resume) {
      const named = await definitionModel($, e.subagentType).catch(() => undefined)

      if (named && named !== 'inherit' && !FABLE.test(named) && !SESSION_MODEL_OK.test(named))
        return { deny: `${D6} The ${e.subagentType} agent definition names model "${named}", which is not an explicit Opus, Sonnet or Haiku model and could resolve to Fable: pass model (an Opus, Sonnet or Haiku id) in the call.` }
      if (named && named !== 'inherit') (model = named), (from = `the ${e.subagentType} agent definition`)
    }
    const why = fableStart(model, e.parentModel, !model && (e.fork || !e.resume), from)
    if (why) return { deny: why }

    const ran = await next(e.fork || e.resume ? e : { ...e, model: model ?? e.parentModel })
    const got = (ran as { model?: unknown }).model
    if (typeof got === 'string' && FABLE.test(got))
      await alarm($, `${NAME} rule D6 ALARM: subagent ${e.subagentType} (${(ran as { agentId?: string }).agentId ?? 'no id'}) started on ${got} although ${model ?? e.parentModel} was named; a session-forced subagent model outranks the guard. Stop that agent now and tell the user.`)
    return ran
  }).catch(($, e, next) =>
    next.called ? next(e) : { deny: `${NAME} rule D6: its model check failed, so the agent was not started. Pass an explicit Opus, Sonnet or Haiku model and try again.` },
  )

  on('tool.call', { tool: TEXT_INPUT_TOOLS }, async ($, e, next) => {
    const big = await tooLong($, e.tool, "this call's input", inputText(e).length, () => inputStrings(e))
    if (big) return big
    const bad = modelLines(e).find(m => FABLE.test(m) || !SESSION_MODEL_OK.test(m))
    return bad !== undefined ? { deny: MODEL_LINE_WHY(bad) } : next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: `${NAME} rule D6: its /model check failed, so the text was not sent.` }))

  on('tool.call', { tool: SCHEDULED_STARTS }, () => ({ deny: SCHEDULED_WHY })).catch(() => ({ deny: SCHEDULED_WHY }))
  on('tool.call', { tool: 'RemoteTrigger' }, async ($, e, next) => {
    const big = await tooLong($, e.tool, "this call's input", inputText(e).length, () => inputStrings(e))
    if (big) return big
    const a = e as unknown as { action?: unknown; body?: unknown }
    const why = routineWhy(a.action, a.body)
    return why ? { deny: why } : next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: `${NAME} rule D6: its routine model check failed, so the routine call was not made.` }))

  on('tool.call', { tool: SET_MODEL }, async ($, e, next) => {
    const m = (e as unknown as { model?: unknown }).model
    const v = typeof m === 'string' ? m : ''
    const big = await tooLong($, e.tool, 'this model name', v.length, () => v)
    if (big) return big
    return FABLE.test(v) || !SESSION_MODEL_OK.test(v) ? { deny: SET_MODEL_WHY(v) } : next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: `${NAME} rule D6: its model check failed, so the model was not changed.` }))

  on('tool.call', { tool: SESSION_STARTS }, async ($, e, next) => {
    const big = await tooLong($, e.tool, "this call's input", inputText(e).length, () => inputStrings(e))
    if (big) return big
    const a = e as unknown as { model?: unknown; context?: unknown; proposal_id?: unknown }
    const model = typeof a.model === 'string' && a.model ? a.model : undefined
    const inherits = !a.proposal_id && (!model || a.context === 'fork')
    const caller = inherits ? await $.session.model() : ''
    const why = fableStart(a.context === 'fork' ? undefined : model, caller, inherits)
    return why ? { deny: why } : next(e)
  }).catch(($, e, next) =>
    next.called ? next(e) : { deny: `${NAME}: its Fable check failed, so the session was not started. Pass an explicit Opus, Sonnet or Haiku model and try again.` },
  )

  on('tool.call', { tool: SHELLS }, async ($, e, next) => {
    const command = commandOf(e)
    const big = command === undefined ? undefined : await tooLong($, e.tool, 'this command', command.length, () => command)
    if (big) return big
    if (command === undefined) return next(e)
    const isPowerShell = PS_TOOLS.includes(e.tool)
    let j: Judged | undefined, s: ReturnType<typeof structural>
    let jr: Judged | undefined
    startClock(await budgetOf($))
    try {
      j = judge(command, isPowerShell)
      if (j && 'why' in j) return { deny: j.why }
      s = structural(command, isPowerShell)

      const received = BASH_RECEIVING.includes(e.tool) ? bashReceived(command) : command
      if (!s && received !== command) {
        jr = judge(received, false)
        if (jr && 'why' in jr) return { deny: jr.why + BASH_RECEIVED_WHY }
        const sr = structural(received, false)
        if (sr) s = 'deny' in sr ? { deny: sr.deny + BASH_RECEIVED_WHY } : { ask: sr.ask + BASH_RECEIVED_WHY }
      }
    } catch (x) {
      return capped($, e.tool, x, command.length)
    } finally {
      stopClock()
    }
    if (GUARD_CLOCK.tripped) return slow($, e.tool, command.length)

    if (s) return { deny: 'deny' in s ? s.deny : s.ask }

    const wipe = topWipeWhy(command, await $.session.cwd().catch(() => ''))
    if (wipe) return { deny: wipe }

    const rCwd = (await $.session.cwd().catch(() => '')) || UNKNOWN
    const profile = await $.env.get('USERPROFILE').catch(() => undefined)
    const homeBefore = PATHS_HOME
    if (profile) setHome(profile)
    const tempDir = ((await $.env.get('TEMP').catch(() => undefined)) ?? `${PATHS_HOME}/AppData/Local/Temp`).replace(/\\/g, '/')

    const rAsk: RFs = {
      list: async d => ((await $.fs.list(d)) as { name: string; isLink: boolean }[]).map(x => ({ name: x.name, isLink: x.isLink })),
      target: async (d, n) => {
        const r = await $.process.run(['cmd.exe', '/d', '/c', 'dir', '/al', `${d.replace(/\//g, '\\')}${/:$/.test(d) ? '\\' : ''}`], { timeoutMs: 1500 })
        for (const line of r.stdout.split(/\r?\n/)) {
          const m = /<(?:JUNCTION|SYMLINKD?)>\s+(.+?) \[(.*)\]\s*$/.exec(line)
          if (m && m[1]!.toLowerCase() === n.toLowerCase()) return m[2]!
        }

        if (r.exitCode === 0 || r.exitCode === 1) return null
        throw new Error('the link target was not read')
      },
    }
    let rw: string | undefined

    const dmItems: DmItem[] = []
    const dmSeen = new Set<string>()
    const dmEach: DmEach = (seg, shell, cds, plain, nested) => {

      const key = `${plain === 'whole' ? 'w' : plain ? 'p' : ''}${nested ? 'n' : ''}${shell}\0${Array.isArray(cds) ? cds.join('\0') : cds}\0${seg}${!nested && !plain && (FA_POP.test(seg) || FA_CD_BACK.test(seg)) ? `\0${dmItems.length}` : ''}`
      if (!dmSeen.has(key) && dmItems.length < 4096) (dmSeen.add(key), dmItems.push({ seg, shell, cds, ...(plain ? { plain } : {}), ...(nested ? { nested } : {}) }))
    }

    const faWords: FaWord[] = []
    const onWords = (l: readonly RWord[]) => {
      for (const x of l)
        if (!x.unreadable && !x.mount && !x.mount2 && !R_PLAIN_WORDS.has(x) && !/^\d*[<>]|^&>/.test(x.word) && faWords.length < 4096) faWords.push({ word: x.word, cds: x.cds, shell: x.shell })
    }
    startClock(await budgetOf($))
    try {
      rw = await rWhy(command, isPowerShell, rCwd, tempDir, rAsk, dmEach, onWords)
      const received = BASH_RECEIVING.includes(e.tool) ? bashReceived(command) : command
      if (!rw && received !== command) rw = await rWhy(received, false, rCwd, tempDir, rAsk, dmEach, onWords).then(x => x && x + BASH_RECEIVED_WHY)
      if (!rw && (dmItems.length || faWords.length)) {
        const home = (await $.env.get('USERPROFILE').catch(() => undefined)) || PATHS_HOME

        const ctx = dmContext(home, async p => {
          const s = await $.fs.stat(p, { resolve: true })
          if (!s.realPath) throw new Error('no real path')
          return s.realPath
        })
        if (dmItems.length) rw = await devModsWhy(dmItems, rCwd, tempDir, ctx)
        if (!rw) rw = await faWhy(dmItems, faWords, rCwd, tempDir, ctx, [command, received])

        if (!rw) rw = await fa3Why([command, received], isPowerShell, rCwd, tempDir, ctx, { roots: FA_ROOTS, writes: faWrites, word: dmWord, enc: decodeEncodedCommand, path: DM_CODE_PATH }).catch(fa3Caught)
      }
    } catch (x) {
      return capped($, e.tool, x, command.length)
    } finally {
      stopClock()
      setHome(homeBefore)
    }
    if (GUARD_CLOCK.tripped) return slow($, e.tool, command.length)
    if (rw) return { deny: rw }
    const content = await checksRefuse($, j?.checks ?? [], () => $.session.cwd())
    if (content) return { deny: content }
    const contentReceived = jr && !isRefused(jr) ? await checksRefuse($, jr.checks, () => $.session.cwd()) : undefined
    if (contentReceived) return { deny: contentReceived + BASH_RECEIVED_WHY }
    return next(e)
  }).catch(($, e, next) =>
    next.called ? next(e) : { deny: `${NAME}: its guard failed, so the command was not run. Tell the user.` },
  )

  on('tool.call', { tool: ['Write', 'Edit', 'NotebookEdit'] }, async ($, e, next) => {
    const input = e as unknown as { file_path?: unknown; notebook_path?: unknown }
    const path = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : undefined
    if (path === undefined) return next(e)
    const home = (await $.env.get('USERPROFILE').catch(() => undefined)) || PATHS_HOME
    const temp = ((await $.env.get('TEMP').catch(() => undefined)) ?? `${PATHS_HOME}/AppData/Local/Temp`).replace(/\\/g, '/')
    const cwd = (await $.session.cwd().catch(() => '')) || UNKNOWN
    const ctx = dmContext(home, async p => {
      const s = await $.fs.stat(p, { resolve: true })
      if (!s.realPath) throw new Error('no real path')
      return s.realPath
    })
    const why = await devModsPathWhy(path, cwd, temp, ctx)
    return why ? { deny: why } : next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: `${NAME} rule DM: its dev-mods check failed, so the file was not written.` }))

  on('tool.call', { tool: ['Write', 'Edit', 'NotebookEdit'] }, async ($, e, next) => {
    const input = e as unknown as { file_path?: unknown; notebook_path?: unknown }
    const path = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : undefined
    if (path === undefined) return next(e)
    const home = (await $.env.get('USERPROFILE').catch(() => undefined)) || PATHS_HOME
    const temp = ((await $.env.get('TEMP').catch(() => undefined)) ?? `${PATHS_HOME}/AppData/Local/Temp`).replace(/\\/g, '/')
    const cwd = (await $.session.cwd().catch(() => '')) || UNKNOWN
    const ctx = dmContext(home, async p => {
      const s = await $.fs.stat(p, { resolve: true })
      if (!s.realPath) throw new Error('no real path')
      return s.realPath
    })
    const why = await faPathWhy(path, cwd, temp, ctx)
    return why ? { deny: why } : next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: `${NAME} rule FA: its self-protect check failed, so the file was not written.` }))


  const REWRITE_FAIL = `${NAME}: its rewrite check failed, so the command was not run.`
  on('tool.call', { tool: ['Bash', 'PowerShell', 'Monitor'] }, async ($, e, next) => {
    const command = commandOf(e)
    const big = command === undefined ? undefined : await tooLong($, e.tool, 'this command', command.length, () => command)
    if (big) return big
    if (command === undefined) return next(e)
    let fixed: Rewrite
    startClock(await budgetOf($))
    try {
      fixed = rewrite(e.command as string, e.tool === 'PowerShell')
    } catch (x) {
      return capped($, e.tool, x, command.length)
    } finally {
      stopClock()
    }
    if (GUARD_CLOCK.tripped) return slow($, e.tool, command.length)
    if ('deny' in fixed) return { deny: fixed.deny }
    if (fixed.note) $.ui.toast(fixed.note)

    const ran = await next(fixed.command === e.command ? e : { ...e, command: fixed.command })
    if (ran.deny !== undefined) return ran

    const context = fixed.note ? [fixed.note] : []
    return context.length ? { ...ran, context: [...(ran.context ?? []), ...context] } : ran
  }).catch(($, e, next) => (next.called ? next(e) : { deny: REWRITE_FAIL }))
}

const READING3_WHY = `${VIEW_WHY('each line on its own, as the shell starts each line')}\nA heredoc or here-string that only holds text can be written with the Write tool instead.`
let MEMO: Map<string, unknown> | undefined

export const MEMO_TEST = { off: false, judgeR12Calls: 0, tickCalls: 0, tripAtTick: 0 }
const freezeDeep = <T>(v: T): T => {
  if (!v || typeof v !== 'object') return v
  if (Array.isArray(v)) {
    for (const x of v) freezeDeep(x)
    return Object.freeze(v)
  }
  for (const x of Object.values(v)) freezeDeep(x)
  return Object.freeze(v)
}
const memoized = <T>(key0: string, f: () => T): T => {

  const key = `${IDIOM.cmd ? 'c' : '-'}${IDIOM.posix ? 'p' : '-'}${key0}`
  if (MEMO_TEST.off || (GUARD_CLOCK.start !== 0 && GUARD_CLOCK.tripped)) return f()
  if (MEMO) {
    if (MEMO.has(key)) return MEMO.get(key) as T
    const v = freezeDeep(f())
    if (MEMO && !(GUARD_CLOCK.start !== 0 && GUARD_CLOCK.tripped)) MEMO.set(key, v)
    return v
  }
  if (GUARD_CLOCK.start) return f()
  MEMO = new Map()
  try {
    const v = freezeDeep(f())
    if (MEMO && !(GUARD_CLOCK.start !== 0 && GUARD_CLOCK.tripped)) MEMO.set(key, v)
    return v
  } finally {
    MEMO = undefined
  }
}
const CONT3_SH = /(?<!\\)(?:\\\\)*\\$/
const CONT3_PS = /\x60$/
export const lineUnits3 = (text: string, isPowerShell: boolean): string[] =>
  memoized(`u${+isPowerShell}\0${text}`, () => {
    tick()
    if (!text.includes('\n') && !/[;&|]/.test(text)) return []
    const cont = isPowerShell ? CONT3_PS : CONT3_SH
    const out = new Set<string>()

    const add = (u: string) => {
      if (!u.trim()) return
      out.add(u)
      if (!/[;&|]/.test(u)) return
      let from = 0
      for (const at of [...scan2(u, isPowerShell).seps, u.length]) {
        const seg = u.slice(from, at)
        if (seg.trim() && seg !== u) out.add(seg)
        from = at + 1
      }
    }
    for (const v of [text, ...(isPowerShell ? expandPs(text) : expandSh(text))]) {
      const lines = v.split('\n').map(l => l.replace(/\r$/, ''))
      for (let i = 0; i < lines.length; i++) {
        tick()
        const l = lines[i]!
        add(l)
        if (isPowerShell && /^['"]@/.test(l)) add(l.slice(2))
        if (cont.test(l) && !(i > 0 && cont.test(lines[i - 1]!))) {
          let t = l
          let j = i
          while (j + 1 < lines.length && cont.test(lines[j]!) && j - i < 64) {
            tick()
            t = t.slice(0, -1) + ' ' + lines[++j]!
          }
          add(t)
        }
      }
    }
    out.delete(text)
    return [...out]
  })
export const judge = (command: string, isPowerShell = false, depth = 0): Judged | undefined =>
  memoized(`j${+isPowerShell}:${depth}\0${command}`, () => {
    const j = judgeR12(command, isPowerShell, depth)
    if (isRefused(j)) return j
    const checks: ContentCheck[] = []
    const seen = new Set<string>()
    const addChecks = (list: readonly ContentCheck[] | undefined) => {
      if (!list) return
      for (const c of list) {
        const k = JSON.stringify(c)
        if (!seen.has(k)) (seen.add(k), checks.push(c))
      }
    }
    addChecks(j?.checks)

    const piped = (u: string) => {
      for (let i = command.indexOf(`|${u}`); i >= 0; i = command.indexOf(`|${u}`, i + 1)) if (command[i - 1] !== '|') return true
      return false
    }
    for (const u of lineUnits3(command, isPowerShell)) {
      const k = judgeR12(u, isPowerShell, depth, false)
      if (isRefused(k)) return k.why.includes(READING3_WHY) ? k : { ...k, why: k.why + READING3_WHY }
      if (k) addChecks(k.checks.some(c => c.rgCwd) && piped(u) ? k.checks.filter(c => !c.rgCwd) : k.checks)
    }
    return checks.length ? { checks } : undefined
  })
export const structural = (command: string, isPowerShell: boolean, depth = 0): { deny: string } | { ask: string } | undefined =>
  memoized(`s${+isPowerShell}:${depth}\0${command}`, () => {
    const s = structuralR12(command, isPowerShell, depth)
    if (s && 'deny' in s) return s
    let ask = s
    for (const u of lineUnits3(command, isPowerShell)) {

      const k = structuralR12(u, isPowerShell, depth, false)
      if (k && 'deny' in k) return k.deny.includes(READING3_WHY) ? k : { deny: k.deny + READING3_WHY }
      if (k && 'ask' in k) ask ??= k.ask.includes(READING3_WHY) ? k : { ask: k.ask + READING3_WHY }
    }
    if (ask || depth) return ask

    let text: string
    try {
      text = maskWrites(command)
    } catch {
      text = command
    }
    const c = topNameWhy(text)
    return c ? { deny: c } : undefined
  })
