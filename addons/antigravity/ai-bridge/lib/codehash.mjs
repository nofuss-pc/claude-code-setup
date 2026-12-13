import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CODE_DIRS = ['agy-bridge', 'claude-bridge', 'lib'];

export function codeHash(home) {
  const h = createHash('sha256');
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const p = path.join(dir, e.name);
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(p, r);
      else h.update(`${r}\0`).update(fs.readFileSync(p, 'latin1').replaceAll('\r\n', '\n'), 'latin1').update('\0');
    }
  };
  for (const d of CODE_DIRS) walk(path.join(home, d), d);
  return h.digest('hex');
}

export function reviewedCheck(home, loaded, candidateVar) {
  let reviewed = '';
  try {
    reviewed = String(JSON.parse(fs.readFileSync(path.join(home, 'config', 'reviewed-code.json'), 'utf8')).sha256 ?? '');
  } catch {}
  return { ok: reviewed === loaded, candidate: process.env[candidateVar] === loaded };
}
