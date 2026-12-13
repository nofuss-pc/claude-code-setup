export let HOME = 'C:/Users/user'
export const setHome = (h: string) => {
  HOME = h.replace(/\\/g, '/').replace(/\/+$/, '')
}
export const UNKNOWN = '?:/unknown-path-form'

const slash = (p: unknown) => String(p ?? '').replace(/\\/g, '/')

const posixNormalize = (p: string) => {
  if (p === '') return '.'
  const isAbs = p.startsWith('/')
  const trailing = p.endsWith('/')
  const out: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop()
      else if (!isAbs) out.push('..')
    } else out.push(seg)
  }
  let r = out.join('/')
  if (!r && !isAbs) r = '.'
  if (r && trailing) r += '/'
  return isAbs ? `/${r}` : r
}
const posixJoin = (...parts: string[]) => {
  const joined = parts.filter(x => x.length > 0).join('/')
  return joined === '' ? '.' : posixNormalize(joined)
}
const trimTrailing = (p: string) => {
  let end = p.length
  while (end > 1 && p[end - 1] === '/') end--
  return p.slice(0, end)
}
const posixDirname = (p: string) => {
  if (p === '') return '.'
  const s = trimTrailing(p)
  const i = s.lastIndexOf('/')
  if (i < 0) return '.'
  if (i === 0) return '/'
  return trimTrailing(s.slice(0, i))
}
const posixBasename = (p: string) => {
  const s = trimTrailing(p)
  if (s === '/') return ''
  return s.slice(s.lastIndexOf('/') + 1)
}

export const cleanPath = (p: string, cwd: string) => {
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
  if (/^\/(?!\/)/.test(s)) s = slash(cwd || HOME).slice(0, 2) + s
  s = s.replace(/^~(?=\/|$)/, HOME)
  s = s
    .split('/')
    .map((seg, i) => (i === 0 ? seg : seg.replace(/:.*$/, '').replace(/[. ]+$/, m => (seg === '.' || seg === '..' ? m : ''))))
    .join('/')
  const abs = /^[a-z]:\//i.test(s) ? s : posixJoin(slash(cwd || HOME), s)
  return posixNormalize(abs).replace(/\/+$/, '') || abs
}

export const realPath = (p: string, real: (x: string) => string) => {
  let head = p
  let tail = ''
  for (let i = 0; i < 64; i++) {
    try {
      return slash(real(head)).replace(/\/+$/, '') + tail
    } catch {
      const up = posixDirname(head)
      if (up === head) return p
      tail = `/${posixBasename(head)}${tail}`
      head = up
    }
  }
  return p
}

export const realPathAsync = async (p: string, real: (x: string) => Promise<string>) => {
  let head = p
  let tail = ''
  for (let i = 0; i < 64; i++) {
    try {
      return slash(await real(head)).replace(/\/+$/, '') + tail
    } catch {
      const up = posixDirname(head)
      if (up === head) return p
      tail = `/${posixBasename(head)}${tail}`
      head = up
    }
  }
  return p
}

const homeForms = (tempDir: string): [RegExp, string][] => [
  [/\$\(\s*\$env:(?:userprofile|home)\s*\)|\$\{env:(?:userprofile|home)\}|\$env:(?:userprofile|home)\b|%userprofile%|\$\{?home\}?\b|\$env:homedrive\s*\+?\s*\$env:homepath|%homedrive%%homepath%|\[environment\]::getfolderpath\(\s*['"]userprofile['"]\s*\)\s*\+?\s*/gi, HOME],
  [/\$env:appdata\b|\$\{env:appdata\}|%appdata%/gi, `${HOME}/AppData/Roaming`], [/\$env:localappdata\b|\$\{env:localappdata\}|%localappdata%/gi, `${HOME}/AppData/Local`],
  [/\(\s*join-path\s+(\S+?)\s+['"]?([^'")\s]+)['"]?\s*\)/gi, '$1/$2'],
  [/\$env:systemdrive\b|\$\{env:systemdrive\}|%systemdrive%/gi, 'C:'],
  [/\$env:programfiles\b|\$\{env:programfiles\}|%programfiles%/gi, 'C:/Program Files'], [/\$env:(?:temp|tmp)\b|%(?:temp|tmp)%/gi, tempDir],
  [/\$\(\s*\)/g, ''],
  [/\$\(\s*\$pwd\s*\)|\$\{pwd\}|\$pwd\b|\(\s*(?:get-location|gl|pwd)\s*\)|%cd%/gi, '.'],
]
export const normalize = (t: string, tempDir = `${HOME}/AppData/Local/Temp`) => {
  let s = t.replace(/`[tnr0abfv]/g, ' ').replace(/[`^]/g, '').replace(/""|''/g, '').replace(/(?<=\w)["'](?=\w)/g, '')
  s = s.replace(/\[([^\]\\/*?[])\]/g, '$1')
  for (const [re, to] of homeForms(tempDir)) s = s.replace(re, to)
  s = s.replace(/\b(cd|chdir|pushd)(\.{1,2})(?=[\s;&|\\/]|$)/gi, '$1 $2')
  return s.replace(/(?<=[\w~-])\.+(?=[\\/])/g, '').replace(/(?<=[\w~-])\.+(?=[\s;'"&|)]|$)/g, '')
}

export const PATH_TOKEN =
  /(?:(?:microsoft\.powershell\.core\\)?filesystem::[^\s'"`;|&<>(){},]*|(?:(?<![\w/\\.~:-])|(?<=-[A-Za-z][\w-]*:))[\\/](?![\\/])[^\s'"`;|&<>(){},]*|\\\\[?.]\\|\/\/[?.]\/|\\\\[\w.\[\]:-]+\\|(?<![\w/])\/mnt\/[a-z]\/|(?<![\w/.~-])\/[a-z]\/|(?<![\w/.-])(?:filesystem::)?[a-z]:)[^\s'"`;|&<>(){},]*|(?:\.{1,2}[\\/]|[\w~.-]+[\\/])[^\s'"`;|&<>(){},]*|(?<=[\s'"(=,:]|^)(?:\.agents?|_agents?|\.git|\.claude(?:\.json)?|\.gemini|\.ssh|\.aws|\.{1,2})(?=[\s'"`;|&)},]|$)/gi
