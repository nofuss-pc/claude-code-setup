import { readFileSync, existsSync } from 'node:fs'

export const SAFE = /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|symlinks|ignorecase|autocrlf)|user\.(?:name|email)|remote\.origin\.(?:url|fetch)|branch\.\S+\.(?:remote|merge))$/i

export const configPairs = text => {
  const out = []
  let section = ''
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || /^[#;]/.test(line)) continue
    const h = /^\[\s*([^\s\]"]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]\s*(?:[#;].*)?$/.exec(line)
    if (h) { section = h[2] !== undefined ? `${h[1].toLowerCase()}.${h[2]}` : h[1].toLowerCase(); continue }
    const kv = /^([A-Za-z][\w-]*)\s*(?:=\s*(.*))?$/.exec(line)
    out.push(kv && section ? [`${section}.${kv[1].toLowerCase()}`, (kv[2] ?? 'true').trim()] : ['<unreadable line>', line])
  }
  return out
}

export const localConfigWhy = gitDir => {
  for (const f of ['config.worktree', 'commondir']) if (existsSync(`${gitDir}/${f}`)) return `${f} is present (another config or another repo)`
  let text = ''
  try { text = readFileSync(`${gitDir}/config`, 'utf8') } catch { return undefined }

  const bad = configPairs(text).find(([k, v]) => !SAFE.test(k) || (/^branch\..*\.remote$/.test(k) && v !== 'origin') || (/^remote\..*\.url$/.test(k) && !/^https:\/\//i.test(v)))
  return bad ? `its .git/config sets ${bad[0]}, which can run code or redirect git` : undefined
}
