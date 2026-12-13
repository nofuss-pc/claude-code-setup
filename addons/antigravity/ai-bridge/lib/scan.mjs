import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_DIRS, CLAUDE_PARTS, agentDirsIn, protectedName } from './policy.mjs';

export const YIELD_EVERY = 100;
let entries = 0;

const breathe = () => (++entries % YIELD_EVERY ? undefined : new Promise((r) => setImmediate(r)));

const WORKTREE_CONFIG = new Set(['.claude', ...AGENT_DIRS, '.gemini']);

const worktreeDeps = (p, worktrees) => {
  if (!worktrees) return false;
  const relPath = path.relative(worktrees, p);
  if (path.isAbsolute(relPath)) return false;
  const raw = relPath.split(path.sep);
  const rel = raw.map(ntfsName);
  return raw.length >= 2 && !raw.includes('..') && rel.at(-1) === 'node_modules' && !rel.slice(1, -1).some((c) => WORKTREE_CONFIG.has(c));
};

async function hashTree(h, p, budget, worktrees = '', ctx = null) {
  if (++budget.n > budget.max) return void h.update('cap');
  await breathe();
  let st;
  try {
    st = fs.lstatSync(p);
  } catch {
    return;
  }
  h.update(`${p}|${st.isSymbolicLink() ? 'link:' + fs.readlinkSync(p) : st.isDirectory() ? 'dir' : `${st.size}|${st.size > 65536 ? st.mtimeMs : ''}`}`);
  if (st.isSymbolicLink()) ctx?.link(p);
  if (st.isDirectory() && !st.isSymbolicLink() && worktreeDeps(p, worktrees)) {
    h.update('node_modules skipped');
    if (ctx) await ctx.nm(p);
    return;
  }
  try {
    if (st.isDirectory() && !st.isSymbolicLink()) for (const c of fs.readdirSync(p).sort()) await hashTree(h, path.join(p, c), budget, worktrees, ctx);
    else if (st.isFile() && st.size <= 65536) h.update(fs.readFileSync(p));
  } catch {
    h.update('unreadable');
  }
}

function upToTop(workdir, gitTop) {
  const dirs = [];
  let d = path.resolve(workdir);
  for (;;) {
    dirs.push(d);
    if (!gitTop || d.toLowerCase() === path.resolve(gitTop).toLowerCase() || path.dirname(d) === d) break;
    d = path.dirname(d);
  }
  return dirs;
}

export async function agentConfigHash(workdir, gitTop) {
  const h = createHash('sha1');
  const budget = { n: 0, max: 2000 };

  for (const d of upToTop(workdir, gitTop)) for (const n of [...agentDirsIn(d), '.gemini']) await hashTree(h, path.join(d, n), budget);
  return h.digest('hex');
}

const INSTRUCTION_FILES = new Set(['claude.md', 'claude.local.md', 'agents.md', 'gemini.md']);
const ntfsName = (n) => n.toLowerCase().replace(/:.*$/s, '').replace(/[. ]+$/, '');

export const SCAN_CAPS = { workdir: 100_000, nodeModules: 200_000, git: 20_000 };
export async function claudeScan(workdir, gitTop, max = SCAN_CAPS.workdir, nmMax = SCAN_CAPS.nodeModules, gitMax = SCAN_CAPS.git) {
  const h = createHash('sha1');
  const instr = new Map();
  const links = new Map();
  const gitLinks = new Set();
  const incomplete = [];
  const target = (p) => {
    try {
      return fs.readlinkSync(p);
    } catch {
      return '?';
    }
  };

  const nmBudget = { n: 0, max: nmMax, what: 'node_modules folders' };
  const gitBudget = { n: 0, max: gitMax, what: '.git folders (objects not counted)' };
  const over = (b) => incomplete.push(`${b.what}: more than ${b.max.toLocaleString('en-US')} entries`);

  const isGitDir = (dir) => {
    try {
      return fs.lstatSync(path.join(dir, 'HEAD')).isFile();
    } catch {
      return false;
    }
  };

  const linkWalk = async (dir, bud, inGit) => {
    await breathe();
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      incomplete.push(`a folder that cannot be read: ${dir}`);
      return false;
    }
    for (const e of ents) {
      if (++bud.n > bud.max) {
        over(bud);
        return false;
      }
      await breathe();
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        links.set(p, target(p));
        if (inGit) gitLinks.add(p);
      } else if (e.isDirectory() && !inGit && ntfsName(e.name) === '.git') {

        if ((await linkWalk(p, gitBudget, true)) === false) return false;
      } else if (e.isDirectory() && !(inGit && ntfsName(e.name) === 'objects' && isGitDir(dir) && !isGitDir(p))) {
        if ((await linkWalk(p, bud, inGit)) === false) return false;
      }
    }
    return true;
  };

  const budget = { n: 0, max };

  const fileSha = (p) => {
    try {
      const st = fs.lstatSync(p);
      const v = st.isSymbolicLink() ? 'link:' + fs.readlinkSync(p) : !st.isFile() ? 'not a file' : st.size > 65536 ? `big:${st.size}|${st.mtimeMs}` : fs.readFileSync(p);
      return createHash('sha1').update(v).digest('hex');
    } catch {
      return 'unreadable';
    }
  };
  const ctx = { link: (p) => links.set(p, target(p)), nm: (p) => linkWalk(p, nmBudget, false) };
  const visit = async (p, name, isDir, deep, bud) => {
    const n = ntfsName(name);
    if (CLAUDE_PARTS.has(n)) await hashTree(h, p, bud, n === '.claude' ? path.join(p, 'worktrees') : '', ctx);
    else if (!isDir && INSTRUCTION_FILES.has(n)) instr.set(p, fileSha(p));
    else if (isDir && n === 'node_modules' && deep) await linkWalk(p, nmBudget, false);
    else if (isDir && n === '.git') await linkWalk(p, gitBudget, true);
    else if (isDir && deep) await walk(p);
  };
  let capped = false;
  const walk = async (dir) => {
    await breathe();
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch {
      incomplete.push(`a folder that cannot be read: ${dir}`);
      return;
    }
    for (const e of ents) {
      if (++budget.n > budget.max) {
        if (!capped) incomplete.push(`the workdir outside .git and node_modules: more than ${budget.max.toLocaleString('en-US')} entries`);
        capped = true;
        return void h.update('cap');
      }
      await breathe();
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) links.set(p, target(p));
      await visit(p, e.name, e.isDirectory(), true, budget);
    }
  };
  const [wd, ...above] = upToTop(workdir, gitTop);

  const aboveBudget = { n: 0, max: 2000, what: 'the folders above the workdir' };
  for (const d of above) {
    for (const n of [...CLAUDE_PARTS, ...INSTRUCTION_FILES]) {
      const p = path.join(d, n);
      if (fs.existsSync(p)) await visit(p, n, false, false, aboveBudget);
    }

    try {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isSymbolicLink() && protectedName(e.name)) links.set(p, target(p));
        else if (e.isDirectory() && ntfsName(e.name) === '.git') await linkWalk(p, gitBudget, true);

        else if (e.isDirectory() && protectedName(e.name) && !(CLAUDE_PARTS.has(ntfsName(e.name)) && e.name === ntfsName(e.name))) await linkWalk(p, aboveBudget, false);
      }
    } catch {
      incomplete.push(`a folder that cannot be read: ${d}`);
    }
  }
  await walk(wd);

  if (budget.n > budget.max && !capped) incomplete.push(`the workdir outside .git and node_modules: more than ${budget.max.toLocaleString('en-US')} entries`);
  if (aboveBudget.n > aboveBudget.max && !incomplete.some((x) => x.startsWith(aboveBudget.what))) over(aboveBudget);
  return { config: h.digest('hex'), instr, links, gitLinks, incomplete, complete: !incomplete.length };
}

export function protectedLinks(scan, top) {
  return [...scan.links.keys()].filter((p) => {
    const rel = top ? path.relative(top, p) : p;
    const parts = (rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : p).split(/[\\/]+/).filter(Boolean);
    return parts.some((c) => protectedName(c)) || scan.gitLinks?.has(p);
  });
}

export const changedLinks = (before, after) => [...after.links].filter(([p, t]) => before.links.get(p) !== t).map(([p]) => p);

export function changedInstructions(before, after, workdir) {
  const out = [];
  for (const [p, v] of after.instr) if (before.instr.get(p) !== v) out.push(path.relative(workdir, p) || p);
  for (const p of before.instr.keys()) if (!after.instr.has(p)) out.push(`${path.relative(workdir, p) || p} (removed)`);
  return out;
}
