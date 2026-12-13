import type { DmCtx, DmRoot } from './register'

export type Fa3Deps = {
  roots: readonly DmRoot[]
  writes: (s: string) => boolean
  word: (w: string, shell: 'ps' | 'bash', cds: string[], into: DmRoot | undefined, cwd: string, tempDir: string, ctx: DmCtx, roots: readonly DmRoot[]) => Promise<DmRoot | undefined>
  enc: (s: string) => string | undefined
  path: RegExp
}
let FA_ROOTS: readonly DmRoot[] = []
let faWrites: (s: string) => boolean = () => true
export const fa3Init = (d: Pick<Fa3Deps, 'roots' | 'writes'>) => void ((FA_ROOTS = d.roots), (faWrites = d.writes))

export const FA3_STATS = { throws: 0 }
export const FA3_TEST = { throw: false }
export const fa3Caught = (_: unknown): undefined => void FA3_STATS.throws++

const PY_WORD = /^(?:python[\d.]*|pythonw|py)$/

const DM_PS_LHS = /^\s*(?:\[[\w.]+\](?!:)\s*)*(?:\$(?:[^\s=()|;<>&,'"]|'[^']*'|"[^"]*"|\s*,\s*(?!\s))*\s*(?:[-+*/%]|\?\?)?=(?!=)\s*(?:\[[\w.]+\](?!:)\s*)*)*/

const FA_WRITE_CALL = /^(?:write\w*|append\w*|dump|save\w*|copy\w*|cpSync|move\w*|rename\w*|makedirs|mkdir\w*|symlink\w*|link|linkSync|touch|truncate\w*)$/i

export type FaLang = 'py' | 'js'

export const FA2_READ: readonly string[] = ['readFileSync', 'readFile', 'read_text', 'read_bytes', 'createReadStream', 'readdir', 'readdirSync', 'listdir', 'scandir', 'import', 'require', 'exists', 'existsSync', 'isfile', 'isdir', 'is_file', 'is_dir', 'stat', 'statSync', 'lstat', 'glob', 'iglob', 'walk', 'getsize', 'getmtime']

export const FA2_OPEN: readonly string[] = ['open', 'openSync']
export const FA2_OPEN_RECV: readonly string[] = ['', 'io', 'codecs', 'builtins', 'os', 'fs', 'fsp', 'fs.promises']

export const FA2_COPY_FROM: readonly string[] = ['copytree', 'copyfileobj', 'copyfile', 'copy2', 'copy', 'cpSync', 'copyFileSync', 'cp', 'urlretrieve']

const FA2_REQ_FS = /\brequire\s*\(\s*(['"`])(?:node:)?fs(?:\/promises)?\1\s*\)\s*\.\s*[\w$]+\s*$/

const FA2_SRC_KW = /^(?:(?:src|source|url)\s*=(?!=)|(?![A-Za-z_]\w*\s*=(?!=)))/

const FA2_ARCHIVE_READ = /^(?:mode\s*=\s*)?(['"])r(?:[:|][\w*]*)?\1$/

export const FA2_CTOR: readonly string[] = ['Path', 'PurePath', 'PureWindowsPath', 'join', 'resolve', 'expanduser', 'abspath', 'normpath', 'realpath', 'relpath', 'fspath', 'str', 'URL']
export const FA2_PATH_STEP: readonly string[] = ['resolve', 'absolute', 'expanduser', 'parent', 'joinpath', 'with_name', 'with_suffix', 'with_stem', 'as_posix']
export const FA2_CHAIN_READ: readonly string[] = ['read_text', 'read_bytes', 'exists', 'is_file', 'is_dir', 'stat', 'iterdir', 'glob', 'rglob', 'open']

export const FA2_MENTION: readonly string[] = ['print', 'assert', 'log', 'error', 'warn', 'warning', 'info', 'debug', 'critical', 'exception']
export const FA2_MENTION_RECV: readonly string[] = ['console', 'logging', 'logger', 'log']

export const FA2_TEXT_OP: readonly string[] = ['replace', 'replaceAll', 'sub', 'subn', 'split', 'rsplit', 'startswith', 'endswith', 'includes', 'indexOf', 'find', 'rfind', 'count', 'index', 'rindex', 'search', 'match', 'fullmatch', 'findall', 'finditer', 'compile', 'partition']

export const FA2_COLL_OP: readonly string[] = ['remove']
export const FA2_TEXT_CALLS: readonly string[] = ['read', 'read_text', 'readFileSync', 'readFile', 'str', 'String', 'toString', 'format', 'lower', 'upper', 'strip', 'lstrip', 'rstrip', 'trim', 'replace', 'replaceAll', 'sub', 'join', 'decode', 'getvalue', 'dumps', 'stringify', 'casefold']

export const FA2_WRITE_MODULES: readonly string[] = ['os', 'nt', 'posix', 'shutil', 'pathlib', 'Path', 'PurePath', 'WindowsPath', 'PosixPath', 'py_compile', 'compileall', 'fs', 'fsp', 'fse', 'promises', 'Deno', 'Bun', 'subprocess', 'io', 'tempfile', 'zipfile', 'tarfile', 'sqlite3', 'shelve', 'dbm']
const FA2_S = {
  read: new Set(FA2_READ), open: new Set(FA2_OPEN), openRecv: new Set(FA2_OPEN_RECV), copy: new Set(FA2_COPY_FROM), ctor: new Set(FA2_CTOR),
  step: new Set(FA2_PATH_STEP), chainRead: new Set(FA2_CHAIN_READ), mention: new Set(FA2_MENTION), mentionRecv: new Set(FA2_MENTION_RECV),
  textOp: new Set(FA2_TEXT_OP), textCalls: new Set(FA2_TEXT_CALLS), writeMod: new Set(FA2_WRITE_MODULES), coll: new Set(FA2_COLL_OP),
}

const FA2_GATE = /\b(?:remove|unlink\w*|rmtree|rmdir\w*|rmSync|rm|delete\w*|openSync|chmod\w*|utime\w*|truncate\w*|hardlink_to)\s*\(|\breplace\s*\([^,]{0,256}?\)|\b(?:os|fs|fsp|promises)\s*\.\s*open\s*\(|\bO_(?:WRONLY|RDWR|CREAT|APPEND|TRUNC|EXCL)\b|\b(?:py_compile|compileall)\b|\b(?:cp(?:Sync)?|urlretrieve|link\w*)\s*\(|(?<!\bstr\s*\.\s*)\bextract\w*\s*\(|\bremove(?!prefix\b|suffix\b)\w*\s*[(,)\]]|\bopen\s*\([^)]{0,256}['"][rbt]*[wax+][rwxabt+]*['"]/
const faGate = (s: string): boolean => faWrites(s) || FA2_GATE.test(s)

const FA2_BIND_RHS = String.raw`(?:(?:await[ \t]+)?(?:require|import|__import__|(?:importlib[ \t]*\.[ \t]*)?import_module)[ \t]*\([ \t]*(['"\x60])([\w.\/:@-]{1,128})\2[ \t]*\)|([A-Za-z_$][\w$]*))((?:[ \t]*\.[ \t]*[A-Za-z_$][\w$]*){0,8})[ \t]*(?=[;\n]|$)`
const FA2_BIND_ASSIGN = new RegExp(String.raw`(?:^|[;\n])[ \t]*(?:(?:const|let|var)[ \t]+)?([A-Za-z_$][\w$]*)[ \t]*=[ \t]*` + FA2_BIND_RHS, 'g')
const FA2_BIND_DESTR = new RegExp(String.raw`(?:^|[;\n])[ \t]*(?:const|let|var)[ \t]*\{([^{}=]{0,1024})\}[ \t]*=[ \t]*` + FA2_BIND_RHS, 'g')
const FA2_BIND_ES = /(?:^|[;\n])[ \t]*import(?![\w$])[ \t]*(?:\*[ \t]*as[ \t]+([A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)|\{([^{}]{0,1024})\})[ \t]*from[ \t]*(['"])([\w.\/:@-]{1,128})\4/g
const FA2_BIND_PY = /(?:^|[;\n])[ \t]*(?:from[ \t]+([\w.]{1,128})[ \t]+)?import[ \t]+\(?([\w \t,.]{1,1024})\)?(?=[;\n]|$)/g

const FA2_BIND_THEN = /(?<![\w$.])import[ \t]*\([ \t]*(['"`])((?:node:)?fs(?:\/promises)?)\1[ \t]*\)[ \t]*\.[ \t]*then[ \t]*\([ \t]*(?:\([ \t]*([A-Za-z_$][\w$]*)[ \t]*\)|([A-Za-z_$][\w$]*))[ \t]*=>/g

const FA2_AWAIT_IMPORT = /\(\s*await\s+import\s*\(\s*(['"`])([\w.\/:@-]{1,128})\1\s*\)\s*\)/y

const faBindings = (code: string) => {
  const c = code.slice(0, 65536)
  const alias = new Map<string, string>()
  const rebound = new Set<string>()
  const add = (s: string) => {
    for (const p of s.split(','))
      for (const x of p.split(/[:=]/)[p.includes(':') ? 1 : 0]!.split(/\s+as\s+/).slice(-1)) {
        const m = /^\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(x)
        if (m) rebound.add(m[1]!)
      }
  }
  for (const m of c.matchAll(/\bimport\s+([\w.]+)\s+as\s+([A-Za-z_]\w*)/g)) alias.set(m[2]!, m[1]!)
  for (const m of c.matchAll(/\bimport\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s*(['"])([^'"\n]*)\2/g)) alias.set(m[1]!, m[3]!)
  for (const m of c.matchAll(/\bfrom\s+[\w.]+\s+import\s+\(?([\w \t,]+)/g))
    for (const p of m[1]!.split(',')) {
      const q = /^\s*(\w+)\s+as\s+(\w+)/.exec(p)
      if (q && q[1] !== q[2]) rebound.add(q[2]!)
    }
  for (const m of c.matchAll(/\bimport\s*\{([^}]{0,1024})\}/g))
    for (const p of m[1]!.split(',')) {
      const q = /^\s*([\w$]+)\s+as\s+([\w$]+)/.exec(p)
      if (q && q[1] !== q[2]) rebound.add(q[2]!)
    }
  for (const m of c.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)[ \t]*=[ \t]*(?:await[ \t]+)?(__import__|require|(?:importlib[ \t]*\.[ \t]*)?import_module|import|getattr)[ \t]*\(([^()\n]{0,256})\)([ \t]*[.([]?)/g)) {
    if (m[4]!.trim()) continue
    const lit = /^\s*(['"`])([^'"`]*)\1\s*$/.exec(m[3]!)
    alias.set(m[1]!, m[2] === 'getattr' || !lit ? '?' : lit[2]!.replace(/^node:/, ''))
  }
  for (const m of c.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)[ \t]*=[ \t]*(?:__import__|(?:importlib[ \t]*\.[ \t]*)?import_module|getattr)[ \t]*\(/g)) if (!alias.has(m[1]!)) alias.set(m[1]!, '?')
  for (const m of c.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)[ \t]*=[ \t]*([A-Za-z_$][\w$.]*)[ \t]*(?=[;\n,)]|$)/g)) if (FA2_S.writeMod.has(m[2]!.split('.').pop()!)) alias.set(m[1]!, m[2]!)

  for (const m of c.matchAll(/(?:^|[^\w$.\])'"`])([A-Za-z_$][\w$]*)[ \t]*=(?![=>])/g)) rebound.add(m[1]!)
  for (const part of c.split(/[\n;]/)) {
    const e = part.search(/=(?![=>])/)
    if (e > 0 && part[e - 1] !== '!' && part[e - 1] !== '<' && part[e - 1] !== '>' && /^\s*[A-Za-z_][\w\s,]*$/.test(part.slice(0, e))) add(part.slice(0, e))
  }
  for (const m of c.matchAll(/\b(?:def|function|class|const|let|var)[ \t]+([A-Za-z_$][\w$]*)/g)) rebound.add(m[1]!)
  for (const m of c.matchAll(/\b(?:const|let|var)[ \t]*[{[]([^}\]]{0,1024})[}\]]/g)) add(m[1]!)
  for (const m of c.matchAll(/\b(?:def[ \t]+\w+|function[ \t]*[\w$]*)[ \t]*\(([^)]{0,1024})\)/g)) add(m[1]!)
  for (const m of c.matchAll(/\blambda\b([^:\n]{0,256}):/g)) add(m[1]!)
  for (const m of c.matchAll(/\(([^()\n]{0,256})\)[ \t]*=>|(?<![\w$])([A-Za-z_$][\w$]*)[ \t]*=>/g)) add(m[1] ?? m[2]!)
  for (const m of c.matchAll(/\bas[ \t]+([A-Za-z_]\w*)/g)) rebound.add(m[1]!)

  for (const m of c.matchAll(/(?<=[\w$)\]][ \t]*)\.[ \t]*([A-Za-z_$][\w$]*)[ \t]*=(?![=>])/g)) rebound.add(`.${m[1]!}`)

  const bind = new Map<string, string>()
  const spans: [number, number][] = []
  const put = (m: RegExpMatchArray, kv: (string | undefined)[][]) => {
    for (const [k, v] of kv) bind.set(k!, bind.has(k!) && bind.get(k!) !== v ? '?' : v!)
    spans.push([m.index! + (/^[;\n]/.test(m[0]) ? 1 : 0), m.index! + m[0].length])
  }
  const parts = (s: string, re: RegExp) => (s.trim() ? s.split(',').map(p => re.exec(p)) : [])
  const rhs = (m: RegExpMatchArray) => (m[3] ?? m[4]!) + m[5]!.replace(/[ \t]/g, '')
  for (const m of c.matchAll(FA2_BIND_ASSIGN)) put(m, [[m[1], rhs(m)]])
  for (const m of c.matchAll(FA2_BIND_DESTR)) {
    const ps = parts(m[1]!, /^\s*([A-Za-z_$][\w$]*)\s*(?::\s*([A-Za-z_$][\w$]*))?\s*$/)
    if (ps.length && ps.every(Boolean)) put(m, ps.map(q => [q![2] ?? q![1], `${rhs(m)}.${q![1]}`]))
  }
  for (const m of c.matchAll(FA2_BIND_ES)) {
    const ps = parts(m[3] ?? '', /^\s*([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/)
    if (ps.every(Boolean)) put(m, m[3] === undefined ? [[m[1] ?? m[2], m[5]]] : ps.map(q => [q![2] ?? q![1], `${m[5]}.${q![1]}`]))
  }
  for (const m of c.matchAll(FA2_BIND_PY)) {
    const ps = parts(m[2]!, /^\s*([\w.]+)(?:\s+as\s+(\w+))?\s*$/)
    if (ps.length && ps.every(Boolean)) put(m, ps.filter(q => m[1] || q![2]).map(q => [q![2] ?? q![1], m[1] ? `${m[1]}.${q![1]}` : q![1]]))
  }
  for (const m of c.matchAll(FA2_BIND_THEN)) put(m, [[m[3] ?? m[4], m[2]]])
  return { alias, rebound, bind, spans }
}
type FaFrame = { name: string; recv: string; rk: 'none' | 'id' | 'lit' | 'call' | 'other'; rcall: string; rf?: FaFrame; open: number; end: number; commas: number[]; parent?: FaFrame; inArg: number; group: boolean }
type FaLit = { v: string; frame?: FaFrame; arg: number }
const FA2_READ_MODE = /^(['"])(?:r|rb|rt|br|tr)\1$/
const FA2_OPEN_KW = /^(?:mode\s*=\s*(['"])(?:r|rb|rt|br|tr)\1|(?:encoding|errors|newline)\s*=\s*(?:(['"])[\w.-]*\2|None))$/
const FA2_WRITE_MODE = /^(?:mode\s*=\s*)?(['"])[rbt]*[wax+][rwxabt+]*\1$|\bO_(?:WRONLY|RDWR|CREAT|APPEND|TRUNC)\b/
const FA2_DELETE = /^(?:remove|unlink\w*|rmtree|rmdir\w*|rmSync|rm)$/
const FA2_WRITE_LINK = /^(?:write\w*|touch|mkdir|unlink|rmdir|rename|replace|symlink_to|hardlink_to|chmod|lchmod|truncate)$/

const faIdentBack = (code: string, end: number, lo: number): [number, number] | undefined => {
  const low = Math.max(0, lo)
  let e = end
  while (e > low && /\s/.test(code[e - 1]!)) e--
  let k = e
  while (k > low && /[\w$]/.test(code[k - 1]!)) k--
  while (k < e && /\d/.test(code[k]!)) k++
  return k < e ? [k, e] : undefined
}
export const faCode2 = (code: string, lang?: FaLang): { heads: string[]; rel: string[]; coll: string[]; el: string[]; headsNoEl: string[]; silent: boolean } => {
  const n = Math.min(code.length, 65536)
  const frames: FaFrame[] = []
  const byOpen = new Map<number, FaFrame>()
  const byEnd = new Map<number, FaFrame>()
  const lits: FaLit[] = []
  const litEnd = new Set<number>()
  const hidden: [number, number][] = []
  const stack: FaFrame[] = []
  let i = 0
  while (i < n && lits.length < 8192 && frames.length < 16384) {
    const ch = code[i]!
    if ((lang === 'py' && ch === '#') || (lang === 'js' && ch === '/' && code[i + 1] === '/')) {
      const e = code.indexOf('\n', i)
      const to = e < 0 || e > n ? n : e
      hidden.push([i, to])
      i = to
      continue
    }
    if (lang === 'js' && ch === '/' && code[i + 1] === '*') {
      const e = code.indexOf('*/', i + 2)
      const to = e < 0 || e + 2 > n ? n : e + 2
      hidden.push([i, to])
      i = to
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch !== '`' && code.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch
      let j = i + q.length
      while (j < n && !code.startsWith(q, j) && !(q === ch && ch !== '`' && code[j] === '\n')) j += code[j] === '\\' ? 2 : 1
      const top = stack[stack.length - 1]
      lits.push({ v: code.slice(i + q.length, Math.min(j, n)), frame: top, arg: top ? top.commas.length : 0 })
      const to = j >= n ? n : code.startsWith(q, j) ? j + q.length : j
      hidden.push([i, to])
      litEnd.add(to)
      i = to
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      const top = stack[stack.length - 1]
      const f: FaFrame = { name: '', recv: '', rk: 'none', rcall: '', open: i, end: -1, commas: [], parent: top, inArg: top ? top.commas.length : 0, group: true }

      const nm = ch === '(' ? faIdentBack(code, i, i - 128) : undefined
      if (nm) {
        f.name = code.slice(nm[0], nm[1])
        f.group = false

        let k = nm[0]
        while (k > 0 && /\s/.test(code[k - 1]!)) k--
        if (code[k - 1] === '.') {
          let r = k - 1
          while (r > 0 && /\s/.test(code[r - 1]!)) r--
          const g = code[r - 1] === ')' ? byEnd.get(r - 1) : undefined
          f.rf = g
          if (g && !g.group) (f.rk = 'call'), (f.rcall = g.name)
          else if (litEnd.has(r)) f.rk = 'lit'
          else {

            const segs: string[] = []
            let p = r
            let ok = false
            for (let s = 0; s < 32; s++) {
              const id = faIdentBack(code, p, r - 128)
              if (!id || (id[0] > 0 && /[\w$]/.test(code[id[0] - 1]!))) break
              segs.unshift(code.slice(id[0], id[1]))
              ok = true
              let q = id[0]
              while (q > 0 && q > r - 128 && /\s/.test(code[q - 1]!)) q--
              if (code[q - 1] !== '.' || q - 1 <= r - 128) break
              let q2 = q - 1
              while (q2 > 0 && q2 > r - 128 && /\s/.test(code[q2 - 1]!)) q2--
              const nx = faIdentBack(code, q2, r - 128)
              if (!nx || (nx[0] > 0 && /[\w$]/.test(code[nx[0] - 1]!))) break
              p = q2
            }
            if (ok) (f.rk = 'id'), (f.recv = segs.join('.'))
            else f.rk = 'other'
          }
        }
      }
      stack.push(f)
      frames.push(f)
      byOpen.set(i, f)
    } else if (ch === ',' && stack.length) stack[stack.length - 1]!.commas.push(i)
    else if ((ch === ')' || ch === ']' || ch === '}') && stack.length) {
      const f = stack.pop()!
      f.end = i
      byEnd.set(i, f)
    }
    i++
  }
  const stop = i
  const { alias, rebound, bind, spans } = faBindings(code)

  let others: Set<string> | undefined
  const res = (p: string, d = 0): string | undefined => {
    const h = p.split('.', 1)[0]!
    const b = bind.get(h)
    if (b === undefined) return p
    if (!others) {
      const cs = code.slice(0, 65536).split('')
      for (const [a, e] of spans) cs.fill(' ', a, e)
      others = faBindings(cs.join('')).rebound
    }
    return b === '?' || d > 4 || others.has(h) ? undefined : res(b + p.slice(h.length), d + 1)
  }
  const argsOf = (f: FaFrame): string[] => {
    if (f.end < 0) return []
    const cuts = [f.open, ...f.commas, f.end]
    const out: string[] = []
    for (let k = 0; k + 1 < cuts.length; k++) out.push(code.slice(cuts[k]! + 1, cuts[k + 1]!).trim())
    while (out.length && out[out.length - 1] === '') out.pop()
    return out
  }

  const chainOf = (f: FaFrame): { name: string; frame?: FaFrame }[] => {
    const out: { name: string; frame?: FaFrame }[] = []
    let p = f.end + 1
    for (let k = 0; k < 32 && p > 0 && p < n; k++) {
      const m = /^\s*\.\s*([A-Za-z_$][\w$]*)/.exec(code.slice(p, p + 160))
      if (!m) break
      p += m[0].length
      const g = /^\s*\(/.exec(code.slice(p, p + 64))
      if (!g) {
        out.push({ name: m[1]! })
        continue
      }
      const fr = byOpen.get(p + g[0].length - 1)
      out.push({ name: m[1]!, frame: fr })
      if (!fr || fr.end < 0) break
      p = fr.end + 1
    }
    return out
  }
  const moduleWrites = (mod: string) => mod === '?' || FA2_S.writeMod.has(mod.split(/[./]/)[0]!) || FA2_S.writeMod.has(mod.split(/[./]/).pop()!)

  const textRecv = (f: FaFrame) => {
    if (f.rk === 'lit') return true
    if (f.rk === 'call') return FA2_S.textCalls.has(f.rcall)
    if (f.rk !== 'id') return false
    const segs = f.recv.split('.')
    if (FA2_S.writeMod.has(segs[segs.length - 1]!)) return false
    const a = alias.get(segs[0]!)
    return a === undefined || !moduleWrites(a)
  }

  const ownName = (f: FaFrame) => {
    const a = alias.get(f.recv.split('.')[0]!)
    return a === undefined || a === f.recv.split('.')[0]
  }

  const covered = (f: FaFrame): 'copy' | 'archive' | undefined => {
    const g = f.rf
    let p: string | undefined
    if (g?.group) {
      FA2_AWAIT_IMPORT.lastIndex = g.open
      const m = FA2_AWAIT_IMPORT.exec(code)
      p = m && FA2_AWAIT_IMPORT.lastIndex === g.end + 1 ? `${m[2]}.${f.name}` : undefined
    } else if (g) {
      const a = argsOf(g)
      const m = a.length === 1 ? /^(['"`])([\w.\/:@-]{1,128})\1$/.exec(a[0]!) : null
      p = m && /^(?:require|__import__|import_module)$/.test(g.name) && (g.rk === 'none' ? !rebound.has(g.name) : g.recv === 'importlib' && ownName(g)) ? `${m[2]}.${f.name}` : undefined
    } else p = f.rk === 'id' ? res(`${f.recv}.${f.name}`) : f.rk === 'none' && bind.has(f.name) ? res(f.name) : undefined
    p = p?.replace(/^node:/, '').replace(/\//g, '.')
    const i = p?.lastIndexOf('.') ?? -1
    if (!p || i < 0 || rebound.has(p.slice(i))) return undefined
    const recv = p.slice(0, i), name = p.slice(i + 1)
    if ((name === 'open' && recv === 'tarfile') || (name === 'ZipFile' && recv === 'zipfile')) return 'archive'
    return FA2_S.copy.has(name) && /^(?:shutil|fs|fs\.promises|urllib\.request)$/.test(recv) && (name === 'urlretrieve') === (recv === 'urllib.request') ? 'copy' : undefined
  }
  const kind = (f: FaFrame): 'read' | 'open' | 'copy' | 'archive' | 'ctor' | 'mention' | 'text' | 'unknown' => {
    if (f.group || f.end < 0) return 'unknown'
    if (f.rk !== 'none' && rebound.has(`.${f.name}`)) return 'unknown'
    const cv = covered(f)
    if (cv) return cv
    const name = f.name
    if (f.rk === 'none' && rebound.has(name)) return 'unknown'
    if (FA2_S.read.has(name)) return 'read'

    if ((name === 'open' && f.rk === 'id' && f.recv === 'tarfile' && ownName(f)) || (name === 'ZipFile' && (f.rk === 'none' ? !rebound.has(name) : f.rk === 'id' && f.recv === 'zipfile' && ownName(f)))) return 'archive'
    if (FA2_S.open.has(name)) return (f.rk === 'none' || (f.rk === 'id' && ownName(f))) && FA2_S.openRecv.has(f.recv) ? 'open' : 'unknown'

    if (FA2_S.copy.has(name)) return (f.rk === 'none' || (f.rk === 'id' && ownName(f) && /^(?:shutil|fs|fsp|fse|fs\.promises|promises)$/.test(f.recv)) ||
      (f.rk === 'id' && name === 'urlretrieve' && /^(?:urllib\.request|request)$/.test((ownName(f) ? f.recv : alias.get(f.recv)) ?? '')) ||
      (f.rk === 'call' && f.rcall === 'require' && FA2_REQ_FS.test(code.slice(Math.max(0, f.open - 160), f.open)))) ? 'copy' : 'unknown'
    if (FA2_S.ctor.has(name)) return 'ctor'
    if (FA2_S.mention.has(name)) {
      if (name === 'print' || name === 'assert') return f.rk === 'none' ? 'mention' : 'unknown'
      return f.rk === 'id' && ownName(f) && FA2_S.mentionRecv.has(f.recv.split('.').pop()!) ? 'mention' : 'unknown'
    }
    if (FA2_S.textOp.has(name)) {
      if (name === 'compile') return f.rk === 'id' && /^(?:re|regex)$/.test(f.recv) && ownName(f) ? 'text' : 'unknown'
      if (/^(?:replace|replaceAll|sub|subn)$/.test(name) && argsOf(f).length < 2) return 'unknown'

      if ((name === 'replace' && argsOf(f).length > 3) || (name === 'replaceAll' && argsOf(f).length > 2)) return 'unknown'
      return textRecv(f) ? 'text' : 'unknown'
    }
    if (FA2_S.coll.has(name)) return f.rk === 'id' && argsOf(f).length === 1 && textRecv(f) ? 'text' : 'unknown'
    return 'unknown'
  }
  const writeAfter = (f: FaFrame) => chainOf(f).some(l => /^(?:write\w*|truncate\w*)$/.test(l.name))

  const openReads = (f: FaFrame) => {
    const args = argsOf(f).slice(1)
    if (writeAfter(f)) return false
    if (f.recv === 'os' || (f.recv !== '' && /^(?:fs|fsp|fs\.promises)$/.test(f.recv) && args.length && !/^(['"])/.test(args[0]!)))
      return f.recv === 'os' ? args.length === 1 && /^(?:os\s*\.\s*)?O_RDONLY$/.test(args[0]!) : args.length === 1 && /^(?:[\w$]+\s*\.\s*)*O_RDONLY$/.test(args[0]!)
    return args.every(a => FA2_READ_MODE.test(a) || FA2_OPEN_KW.test(a))
  }

  const ctorSafe = (f: FaFrame, d = 0): boolean => {
    if (d > 32) return false
    for (const l of chainOf(f)) {
      if (FA2_S.step.has(l.name) && (!l.frame || l.frame.end >= 0)) continue
      if (!FA2_S.chainRead.has(l.name)) return false
      return l.name !== 'open' || (!!l.frame && l.frame.end >= 0 && !writeAfter(l.frame) && argsOf(l.frame).every(a => FA2_READ_MODE.test(a) || FA2_OPEN_KW.test(a)))
    }
    return valueSafe(f.parent, f.inArg, d)
  }
  const valueSafe = (p: FaFrame | undefined, arg: number, d: number): boolean => {
    if (!p) return false
    const k = kind(p)
    if (k === 'read' || k === 'mention' || k === 'text') return true
    if (k === 'open') return arg === 0 && openReads(p)

    if (k === 'copy') return arg === 0 && FA2_SRC_KW.test(argsOf(p)[0] ?? '')
    if (k === 'archive') return arg === 0 && !writeAfter(p) && argsOf(p).slice(1).every(a => FA2_ARCHIVE_READ.test(a))
    if (k === 'ctor') return ctorSafe(p, d + 1)
    return false
  }
  const unsafe = lits.filter(l => !valueSafe(l.frame, l.arg, 0))
  const headOf = (v: string) => v.replace(/\\\\/g, '\\').split(/\s/, 1)[0]!
  const headsOf = (ls: FaLit[]) => ls.map(l => headOf(l.v)).filter(h => /^[\w.~$%:\\/+@{}-]+$/.test(h))
  const heads = headsOf(unsafe)

  const collRecv = new Set(lits.filter(l => l.frame && l.arg === 0 && !unsafe.includes(l) && kind(l.frame) === 'text' && FA2_S.coll.has(l.frame.name)).map(l => l.frame!.recv))

  const elGate = collRecv.size > 0 && FA2_GATE.test(code.replace(/(?<![\w$.])([A-Za-z_$][\w$]*)([ \t]*\.[ \t]*)remove([ \t]*\()/g, (m, x: string, d: string, p: string) => (collRecv.has(x) ? `${x}${d}r${p}` : m)))
  const el = collRecv.size && !elGate ? unsafe.filter(l => {
    const g = l.frame
    if (!g || !g.group || g.end < 0 || (code[g.open] !== '[' && code[g.open] !== '{') || !FA_ROOTS.some(r => r.code.test(headOf(l.v)))) return false
    const m = /(?:^|[;\n])[ \t]*([A-Za-z_$][\w$]*)[ \t]*=[ \t]*$/.exec(code.slice(Math.max(0, g.open - 128), g.open))
    return !!m && collRecv.has(m[1]!)
  }) : []
  const headsNoEl = el.length ? headsOf(unsafe.filter(l => !el.includes(l))) : heads
  const nLit = heads.length

  const parts: string[] = []
  let at0 = 0
  for (const [a, b0] of hidden) {
    const b = Math.min(b0, stop)
    if (a >= b || a < at0) continue
    parts.push(code.slice(at0, a), ' '.repeat(b - a))
    at0 = b
  }
  parts.push(code.slice(at0, n))
  const rest = parts.join('')
  for (const r of FA_ROOTS) for (const m of rest.matchAll(new RegExp(r.code.source, 'gi'))) if (heads.length < 8192) heads.push(m[0])
  if (el.length) headsNoEl.push(...heads.slice(nLit))

  const relWrite = (l: FaLit) => {
    const f = l.frame
    if (!f || f.group || f.end < 0) return false
    const k = kind(f)
    if (FA2_S.open.has(f.name)) return l.arg === 0 && argsOf(f).slice(1).some(a => FA2_WRITE_MODE.test(a))
    if (k === 'ctor') return chainOf(f).some(c => FA2_WRITE_LINK.test(c.name) || (c.name === 'open' && !!c.frame && argsOf(c.frame).some(a => FA2_WRITE_MODE.test(a))))
    if (FA2_S.copy.has(f.name)) return l.arg > 0
    if (FA2_DELETE.test(f.name) || f.name === 'replace') return f.rk === 'none' || f.rk === 'call' || (f.rk === 'id' && !textRecv(f))
    return FA_WRITE_CALL.test(f.name)
  }
  const rel = unsafe
    .filter(l => relWrite(l))
    .map(l => l.v.replace(/\\\\/g, '\\'))
    .filter(v => v.length < 260 && !/\s/.test(v) && !/^(?:[A-Za-z]:|[\\/]|~|\$|%|[a-z][\w+.-]*:)/i.test(v) && (/[\\/]/.test(v) || /\.[A-Za-z0-9]{1,8}$/.test(v)))

  const coll = lits.filter(l => l.frame && l.arg === 0 && !unsafe.includes(l) && (kind(l.frame) === 'text' ? FA2_S.coll.has(l.frame.name) : /^(?:copy|archive)$/.test(kind(l.frame)))).map(l => headOf(l.v))

  return { heads, rel, coll, el: el.map(l => headOf(l.v)), headsNoEl, silent: !/['"`]/.test(code) }
}

export type W = { v: string; raw: string; q: boolean; opaque: boolean; bad: boolean }

export type Cmd = { words: W[]; doc?: string | null; from?: Cmd; call?: true }
const ok = (w: W | undefined): w is W => !!w && !w.opaque && !w.bad
const BASH_ESC: Record<string, string> = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' }
const CTRL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/

const decode = (s: string, ps: boolean): Cmd[] | undefined => {

  if (ps ? /[\u2013-\u2015\u2018-\u201e]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s) : /\r/.test(s) || CTRL.test(s)) return undefined
  const out: Cmd[] = []
  let cmd: Cmd = { words: [] }
  let w: W | undefined
  let w0 = 0
  let next: 'word' | 'redir' | 'doc' | 'dash-doc' | 'here' = 'word'
  let join = false
  const pend: { c: Cmd; d: W; strip: boolean; aside: boolean }[] = []
  let aside = false

  const stdinNow = () => void ((cmd.doc = undefined), pend.forEach(p => p.c === cmd && (p.aside = true)))
  const n = s.length
  let i = 0
  const word = () => {
    if (!w) (w = { v: '', raw: '', q: false, opaque: false, bad: false }), (w0 = i)
    return w
  }
  const close = (): boolean => {
    if (!w) return true
    const x = w
    x.raw = s.slice(w0, i)
    w = undefined
    if (ps && x.raw === '--%') return false
    if (next === 'redir') next = 'word'
    else if (next === 'doc' || next === 'dash-doc') pend.push({ c: cmd, d: x, strip: next === 'dash-doc', aside }), (next = 'word')
    else if (next === 'here') (aside || (stdinNow(), (cmd.doc = ok(x) ? `${x.v}\n` : null))), (next = 'word')
    else if (join && cmd.words.length) {
      const p = cmd.words[cmd.words.length - 1]!
      ;(p.v += `,${x.v}`), (p.bad = true), (p.opaque ||= x.opaque), (join = false)
    } else cmd.words.push(x)
    return true
  }
  const endCmd = (pipe: boolean): boolean => {
    if (!close() || next !== 'word' || join) return false
    if (cmd.words.length || cmd.doc !== undefined) {
      out.push(cmd)
      cmd = pipe ? { words: [], from: cmd } : { words: [] }
    } else if (pipe) return false
    return true
  }

  const bodies = (): boolean => {
    for (const p of pend.splice(0)) {
      const delim = p.d.v
      if (!ok(p.d) || delim === '') return false
      const lines: string[] = []
      let found = false
      while (i < n) {
        const e = s.indexOf('\n', i)
        let line = s.slice(i, e < 0 ? n : e)
        i = e < 0 ? n : e + 1
        if (p.strip) line = line.replace(/^\t+/, '')
        if (line === delim) {
          found = true
          break
        }
        lines.push(line)
      }
      if (!found) return false
      let body = lines.length ? `${lines.join('\n')}\n` : ''
      if (!p.d.q) {

        if (/\$\(|`/.test(body)) return false
        body = body.replace(/\\([$`\\\n])/g, (_, c: string) => (c === '\n' ? '' : c))
      }
      if (!p.aside) p.c.doc = body
    }
    return true
  }
  while (i < n) {
    const c = s[i]!
    if (c === '\n') {
      if (!close()) return undefined
      if (cmd.words.length && !endCmd(false)) return undefined
      i++
      if (pend.length && !bodies()) return undefined
      continue
    }
    if (c === ' ' || c === '\t' || (ps && c === '\r')) {
      if (!close()) return undefined
      i++
      continue
    }
    if (c === ';') {
      if (!endCmd(false)) return undefined
      i++
      continue
    }
    if (c === '|') {
      const two = s[i + 1] === '|'
      if (!endCmd(!two)) return undefined
      i += two || (!ps && s[i + 1] === '&') ? 2 : 1
      continue
    }
    if (c === '&') {
      if (s[i + 1] === '&') {
        if (!endCmd(false)) return undefined
        i += 2
        continue
      }
      if (!ps && s[i + 1] === '>') {

        if (!close()) return undefined
        i += s[i + 2] === '>' ? 3 : 2
        next = 'redir'
        continue
      }

      if (ps && !w && !cmd.words.length && !cmd.call) {
        cmd.call = true
        i++
        continue
      }
      if (!endCmd(false)) return undefined
      i++
      continue
    }
    if (c === '(' || c === ')' || (ps && (c === '{' || c === '}'))) return undefined
    if (c === '<' || c === '>') {
      if (ps && c === '<') return undefined

      const fd = w && !w.q && !w.opaque && (/^\d+$/.test(w.v) || (ps && w.v === '*')) ? w.v : undefined
      if (fd !== undefined) w = undefined
      else if (!close()) return undefined
      aside = fd !== undefined && !/^0+$/.test(fd)
      if (!ps && s.startsWith('<<<', i)) (next = 'here'), (i += 3)
      else if (!ps && s.startsWith('<<-', i)) (next = 'dash-doc'), (i += 3)
      else if (!ps && s.startsWith('<<', i)) (next = 'doc'), (i += 2)
      else if (!ps && s[i + 1] === '(') return undefined
      else {
        if (c === '<' && !aside) stdinNow()
        i += /^(?:>>|>\||>&|<&|<>)/.test(s.slice(i, i + 2)) ? 2 : 1

        next = 'redir'
      }
      continue
    }
    if (c === '#' && !w) {
      const e = s.indexOf('\n', i)
      i = e < 0 ? n : e
      continue
    }
    if (c === "'") {
      const x = word()
      let j = i + 1
      let v = ''
      for (;;) {
        const e = s.indexOf("'", j)
        if (e < 0) return undefined
        v += s.slice(j, e)
        if (ps && s[e + 1] === "'") (v += "'"), (j = e + 2)
        else {
          j = e + 1
          break
        }
      }
      ;(x.v += v), (x.q = true), (i = j)
      continue
    }
    if (c === '"') {
      const x = word()
      let j = i + 1
      let v = ''
      for (;;) {
        if (j >= n) return undefined
        const d = s[j]!
        if (d === '"') {
          if (ps && s[j + 1] === '"') (v += '"'), (j += 2)
          else break
        } else if (!ps && d === '\\') {
          const e = s[j + 1]
          if (e === undefined) return undefined
          if (e === '\n') j += 2
          else if ('"\\$`'.includes(e)) (v += e), (j += 2)
          else (v += '\\'), j++
        } else if (ps && d === '`') {
          const e = psEsc(s, j)
          if (e === undefined) return undefined
          ;(v += e[0]), (j = e[1])
        } else if ((!ps && d === '`') || (d === '$' && s[j + 1] === '(')) return undefined
        else (v += d), j++
      }
      ;(x.v += v), (x.q = true), (i = j + 1)
      continue
    }
    if (c === '\\' && !ps) {
      if (s[i + 1] === '\n') {
        i += 2
        continue
      }
      const x = word()
      if (i + 1 >= n) (x.v += '\\'), i++
      else (x.v += s[i + 1]), (x.q = true), (i += 2)
      continue
    }
    if (c === '`') {
      if (!ps) return undefined
      if (s[i + 1] === '\n') {
        i += 2
        continue
      }
      const e = psEsc(s, i)
      if (e === undefined) return undefined
      const x = word()
      ;(x.v += e[0]), (x.q = true), (i = e[1])
      continue
    }
    if (c === '$') {
      const d = s[i + 1]
      if (d === '(' || (!ps && d === '"')) return undefined
      if (!ps && d === "'") {
        const r = ansiC(s, i + 2)
        if (!r) return undefined
        const x = word()
        ;(x.v += r[0]), (x.q = true), (i = r[1])
        continue
      }
      const x = word()
      if (d === '{') {
        const e = s.indexOf('}', i)
        if (e < 0) return undefined
        ;(x.v += s.slice(i, e + 1)), (x.opaque = true), (i = e + 1)
        continue
      }
      const m = /^\$(?:[A-Za-z_][\w]*(?::[A-Za-z_][\w]*)?|[@*#?$!0-9_^-])/.exec(s.slice(i, i + 256))
      if (m) (x.v += m[0]), (x.opaque = true), (i += m[0].length)
      else (x.v += '$'), i++
      continue
    }
    if (ps && c === '@' && !w) {
      const d = s[i + 1]
      if (d === "'" || d === '"') {

        const nl = /^[ \t]*\r?\n/.exec(s.slice(i + 2, i + 258))
        if (!nl) return undefined
        const b0 = i + 2 + nl[0].length
        let p = b0
        while (!s.startsWith(`${d}@`, p)) {
          const e = s.indexOf('\n', p)
          if (e < 0) return undefined
          p = e + 1
        }
        let body = s.slice(b0, p).replace(/\r?\n$/, '')
        if (d === '"') {
          let v = ''
          for (let j = 0; j < body.length; ) {
            if (body[j] === '`') {
              const r = psEsc(body, j)
              if (r === undefined) return undefined
              ;(v += r[0]), (j = r[1])
            } else if (body[j] === '$' && body[j + 1] === '(') return undefined
            else (v += body[j]), j++
          }
          body = v
        }
        const x = word()
        ;(x.v += body.replace(/\r\n/g, '\n')), (x.q = true), (i = p + 2)
        continue
      }
      if (d === '(' || d === '{') return undefined
      if (d !== undefined && /[A-Za-z_]/.test(d)) (word().opaque = true)
    }
    if (ps && c === ',') {
      if (!close()) return undefined
      if (!cmd.words.length) return undefined
      cmd.words[cmd.words.length - 1]!.bad = true
      join = true
      i++
      continue
    }
    const x = word()
    if (!ps && /[*?[{]/.test(c)) x.bad = true
    x.v += c
    i++
  }
  if (!close() || pend.length || next !== 'word' || join) return undefined
  if (cmd.words.length || cmd.doc !== undefined) out.push(cmd)
  return out
}

const psEsc = (s: string, j: number): [string, number] | undefined => {
  const e = s[j + 1]
  if (e === undefined || e === 'u') return undefined
  if (e === '\r' && s[j + 2] === '\n') return ['', j + 3]
  return [({ '0': '\0', a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\n': '' } as Record<string, string>)[e] ?? e, j + 2]
}

const ansiC = (s: string, j: number): [string, number] | undefined => {
  let v = ''
  while (j < s.length) {
    const c = s[j]!
    if (c === "'") return [v, j + 1]
    if (c !== '\\') {
      v += c
      j++
      continue
    }
    const e = s[j + 1]
    if (e === undefined) return undefined
    const m = /^(?:x([0-9a-fA-F]{1,2})|([0-7]{1,3}))/.exec(s.slice(j + 1, j + 4))
    if (m) (v += String.fromCharCode(parseInt(m[1] ?? m[2]!, m[1] ? 16 : 8))), (j += 1 + m[0].length)
    else if (BASH_ESC[e] !== undefined) (v += BASH_ESC[e]), (j += 2)
    else return undefined
  }
  return undefined
}
export const fa3Decode = decode

type Call = { code: string; lang: FaLang; shell: 'bash' | 'ps' }
const base = (w: string) => w.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase()
const langOf = (w: string): FaLang | undefined => {
  const b = base(w)
  return /^(?:node|nodejs|deno|bun)$/.test(b) ? 'js' : PY_WORD.test(b) ? 'py' : undefined
}

const stdinOf = (c: Cmd, shell: boolean): string | undefined => {
  if (c.doc !== undefined) return c.doc ?? undefined
  const f = c.from
  if (!shell || !f || f.doc !== undefined) return undefined

  const [h, ...a] = f.words
  if (f.words.length === 1 && h!.q && ok(h) && !f.call) return `${h.v}\n`
  if (!h || h.q || h.v !== 'echo' || !a.every(ok)) return undefined
  const nl = a[0]?.v === '-n' && !a[0].q
  const rest = nl ? a.slice(1) : a
  if (rest[0] && !rest[0].q && /^-[eE]+$/.test(rest[0].v)) return undefined
  return rest.map(x => x.v).join(' ') + (nl ? '' : '\n')
}

const unprefix = (ws: W[]): W[] | undefined => {
  let k = 0
  const take = (re: RegExp, arg?: RegExp) => {
    while (k < ws.length && ok(ws[k]) && ws[k]!.v.startsWith('-')) {
      const v = ws[k]!.v
      if (v === '--') return k++, true
      if (arg?.test(v)) k += 2
      else if (re.test(v)) k++
      else return false
    }
    return true
  }
  for (let g = 0; g < 16 && k < ws.length; g++) {
    const a = ws[k]!
    if (a.raw === '{') {
      k++
      continue
    }
    if (!ok(a)) return ws.slice(k)
    const v = a.raw === a.v ? a.v : ''
    if (/^[A-Za-z_]\w*=/.test(a.raw)) {
      k++
      continue
    }
    if (/^(?:\{|!|then|do|else|elif|if|while|until|nohup|builtin)$/.test(v)) k++
    else if (v === 'time') (k++, take(/^-p$/))
    else if (v === 'command') {
      k++
      if (ws[k] && /^-[vV]/.test(ws[k]!.v)) return undefined
      take(/^-p$/)
    } else if (v === 'env') {
      k++
      if (!take(/^(?:-i|--ignore-environment|-0|--null)$|^-u./, /^(?:-u|--unset)$/)) return undefined
      while (k < ws.length && ok(ws[k]) && /^[A-Za-z_]\w*=/.test(ws[k]!.v)) k++
    } else if (v === 'timeout') {
      k++
      if (!take(/^(?:--preserve-status|--foreground|-v|--verbose|--signal=.*|--kill-after=.*|-s.+|-k.+)$/, /^(?:-s|--signal|-k|--kill-after)$/)) return undefined
      k++
    } else if (v === 'nice') {
      k++
      if (!take(/^(?:-\d+|--adjustment=.*|-n.+)$/, /^(?:-n|--adjustment)$/)) return undefined
    } else if (v === 'exec') {
      k++
      if (!take(/^-[cl]+$/, /^-a$/)) return undefined
    } else if (v === 'sudo') {
      k++
      if (!take(/^-[AbEHknPSv]+$/, /^-[ugCDhprtUT]$/)) return undefined
    } else if (v === 'runuser') {
      k++
      if (!take(/^(?:-m|-p|--preserve-environment)$/, /^(?:-u|-g|-G|--user|--group)$/)) return undefined
    } else if (v === 'xargs') {
      k++

      if (!take(/^(?:-0|-r|-t|-p|-x|--null|--no-run-if-empty|--verbose|--interactive|--exit|-[nPLsd].+|--max-args=.*|--max-procs=.*|--delimiter=.*)$/, /^(?:-n|-P|-L|-s|-d|-a|--arg-file)$/)) return undefined
    } else break
  }
  return ws.slice(k)
}

const liveStdin = (args: { v: string }[]) => args.every(x => /^-|^\d*<</.test(x.v))

const psLhs = (ws: W[]): W[] => {
  const m = DM_PS_LHS.exec(ws.map(w => w.raw).join(' ') + ' ')![0].length
  let n = 0, k = 0
  while (k < ws.length && n + ws[k]!.raw.length + 1 <= m) n += ws[k++]!.raw.length + 1
  return k && n === m ? ws.slice(k) : ws
}

const codeOf = (h: string, args: W[], c: Cmd): string | undefined => {
  const b = base(h)
  const arg = (k: number) => (ok(args[k]) ? args[k]!.v : undefined)
  if (b === 'deno') {
    if (arg(0) !== 'eval') return undefined
    for (let k = 1; k < args.length; k++) {
      const v = arg(k)
      if (v === undefined) return undefined
      if (!v.startsWith('-')) return v
    }
    return undefined
  }
  if (b === 'bun') {
    for (let k = 0; k < args.length; k++) {
      const v = arg(k)
      if (v === undefined || !/^(?:-e|--eval|-p|--print)$/.test(v)) return undefined
      return arg(k + 1)
    }
    return undefined
  }
  if (/^(?:node|nodejs)$/.test(b)) {
    for (let k = 0; k < args.length; k++) {
      const v = arg(k)
      if (v === undefined) return undefined
      if (v === '-') return liveStdin(args.slice(k + 1)) ? stdinOf(c, false) : undefined

      if (/^(?:-v|--version|-h|--help|-c|--check)$/.test(v)) return undefined
      if (/^(?:-e|--eval|-p|--print|-pe|-ep)$/.test(v)) return arg(k + 1)
      if (/^--(?:eval|print)=/.test(v)) return v.slice(v.indexOf('=') + 1)
      if (/^(?:-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--input-type|--title|--env-file)$/.test(v)) k++
      else if (v === '--' || !v.startsWith('-')) return undefined
    }
    return stdinOf(c, false)
  }

  let k = 0
  if (b === 'py') while (k < args.length && ok(args[k]) && /^-(?:[23](?:\.\d+)?(?:-(?:32|64))?|V:\S+)$/.test(args[k]!.v)) k++
  for (; k < args.length; k++) {
    const v = arg(k)
    if (v === undefined) return undefined
    if (v === '-') return liveStdin(args.slice(k + 1)) ? stdinOf(c, false) : undefined
    if (v === '--' || !v.startsWith('-')) return undefined

    if (v.startsWith('--')) {
      if (v !== '--check-hash-based-pycs') return undefined
      k++
      continue
    }
    for (let j = 1; j < v.length; j++) {
      const f = v[j]!
      if (f === 'c') return j + 1 < v.length ? v.slice(j + 1) : arg(k + 1)
      if (f === 'm') return undefined
      if (f === 'W' || f === 'X') {
        if (j + 1 === v.length) k++
        break
      }
      if (!/[bBdEiIOPqRsSuvx]/.test(f)) return undefined
    }
  }
  return stdinOf(c, false)
}

const shText = (args: W[], c: Cmd): string | undefined => {
  let cflag = false
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!
    if (!ok(a)) return undefined
    const v = a.v
    if (/^[-+]o$|^--(?:rcfile|init-file)$/.test(v)) {
      if (v === '-o' && args[k + 1]?.v === 'noexec') return undefined
      k++
    }
    else if (v === '--' || v === '-') {
      const r = args[k + 1]
      return cflag ? (ok(r) ? r.v : undefined) : r ? undefined : stdinOf(c, true)
    } else if (/^--(?:help|version)$/.test(v) || /^-[A-Za-z]*n/.test(v)) return undefined
    else if (/^--[\w-]+$/.test(v)) continue
    else if (/^[-+][A-Za-z]+$/.test(v)) cflag ||= v[0] === '-' && v.includes('c')
    else return cflag ? v : undefined
  }
  return cflag ? undefined : stdinOf(c, true)
}

const PS_OPTS: [string, number, 'code' | 'enc' | 'file' | 'val' | 'flag'][] = [
  ['command', 1, 'code'], ['encodedcommand', 1, 'enc'], ['executionpolicy', 2, 'val'], ['file', 1, 'file'], ['inputformat', 2, 'val'],
  ['outputformat', 1, 'val'], ['windowstyle', 1, 'val'], ['version', 1, 'val'], ['noprofile', 3, 'flag'], ['nologo', 3, 'flag'],
  ['noninteractive', 4, 'flag'], ['noexit', 3, 'flag'], ['sta', 2, 'flag'], ['mta', 2, 'flag'], ['workingdirectory', 2, 'val'],
  ['configurationname', 4, 'val'], ['psconsolefile', 2, 'val'], ['login', 2, 'flag'], ['interactive', 2, 'flag'],
]
const PS_ALIAS: Record<string, 'enc' | 'val' | 'flag'> = { ec: 'enc', ep: 'val', if: 'val', of: 'val', wd: 'val', l: 'flag', i: 'flag' }

const psText = (args: W[], enc: (s: string) => string | undefined): string | undefined => {
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!
    if (!ok(a)) return undefined
    const v = a.v
    if (v.length > 1 && /^[-/]/.test(v)) {
      const o = v.slice(1).toLowerCase()
      const hits = PS_OPTS.filter(([nm, min]) => o.length >= min && nm.startsWith(o))
      const kind = PS_ALIAS[o] ?? (hits.length === 1 ? hits[0]![2] : undefined)
      if (kind === 'flag') continue
      if (kind === 'val') {
        k++
        continue
      }
      if (kind === 'enc') return ok(args[k + 1]) ? enc(args[k + 1]!.v) : undefined
      if (kind !== 'code') return undefined
      k++
    }
    const rest = args.slice(k)
    if (!rest.length || !rest.every(ok) || rest[0]!.v === '-') return undefined
    return rest.map(x => x.v).join(' ')
  }
  return undefined
}

const read = (text: string, ps: boolean, depth: number, out: Call[], d: Fa3Deps): void => {
  if (depth > 3 || out.length >= 64) return
  const cmds = decode(text, ps)
  if (!cmds) return
  for (const c of cmds) {
    const ws = ps ? psLhs(c.words) : unprefix(c.words)
    if (!ws?.length || !ok(ws[0])) continue
    const h = ws[0]!.v
    const b = base(h)
    const args = ws.slice(1)
    const lang = langOf(h)
    if (lang) {
      const code = codeOf(h, args, c)
      if (code !== undefined) out.push({ code, lang, shell: ps ? 'ps' : 'bash' })
    } else if (/^(?:bash|sh|zsh|dash|ksh)$/.test(b)) {
      const t = shText(args, c)
      if (t !== undefined) read(t, false, depth + 1, out, d)
    } else if (!ps && h === 'eval' && !ws[0]!.q) {
      if (args.every(ok)) read(args.map(x => x.v).join(' '), false, depth + 1, out, d)
    } else if (/^(?:powershell|pwsh)$/.test(b)) {
      const t = psText(args, d.enc)
      if (t !== undefined) read(t, true, depth + 1, out, d)
    }
  }
}
export const fa3Calls = (text: string, ps: boolean, d: Fa3Deps): Call[] => {
  const out: Call[] = []
  read(text, ps, 0, out, d)
  return out
}

const FA3_RUNS = /python|\bpy(?:\.exe)?\b|node|deno|\bbun\b|powershell|pwsh/i

const FA3_OPAQUE = /^\s*(?:\$\{?[\w:]+\}?|%\w+%)\s*$/
const FA3_WHY = 'this interpreter code, which names it and writes,'

export const fa3Why = async (texts: readonly string[], ps: boolean, cwd: string, tempDir: string, ctx: DmCtx, d: Fa3Deps): Promise<string | undefined> => {
  fa3Init(d)
  if (FA3_TEST.throw) throw new Error('F3-5: forced')
  const calls: Call[] = []
  for (const t of new Set(texts)) if (FA3_RUNS.test(t)) read(t, ps, 0, calls, d)
  const seen = new Set<string>()
  for (const c of calls) {
    const key = `${c.lang}\0${c.code}`
    if (seen.has(key) || FA3_OPAQUE.test(c.code) || !faGate(c.code)) continue
    seen.add(key)
    const r = faCode2(c.code, c.lang)

    const heads = faWrites(c.code) ? r.heads : r.headsNoEl
    const named = FA_ROOTS.find(x => heads.some(h => x.code.test(h)))
    if (named) return named.why(FA3_WHY)
    for (const p of heads.flatMap(h => [...h.matchAll(d.path)]).slice(0, 32)) {
      const hit = await d.word(p[0], c.shell, [], undefined, cwd, tempDir, ctx, FA_ROOTS)
      if (hit) return hit.why(FA3_WHY)
    }
  }
  return undefined
}
