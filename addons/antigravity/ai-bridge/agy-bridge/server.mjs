#!/usr/bin/env node

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpClient } from '../lib/acp.mjs';
import { codeHash, reviewedCheck } from '../lib/codehash.mjs';
import { startServer } from '../lib/mcp-stdio.mjs';
import { JobManager, jobReply, pollHandler, waitSecondsSchema } from '../lib/jobs.mjs';
import {
  JobRecord,
  STORE_NAME,
  acquireLock,
  agyDataDir,
  appendUsage,
  findAgyData,
  markStopped,
  prune,
  randomHex,
  releaseLock,
  stateDir,
  controlFile,
  stoppedConversation,
  takeControl,
} from '../lib/jobstore.mjs';
import { agentConfigHash, changedInstructions, changedLinks, claudeScan, protectedLinks } from '../lib/scan.mjs';
import {
  ACCESS,
  AGENT_CLI,
  agentConfigFiles,
  asciiLower,
  hardLinked,
  throughLink,
  PATH_FORM_DENY,
  badPathForm,
  bannedTool,
  callIdentity,
  identityParts,
  DRIVER_FIELDS,
  canonical,
  HARMLESS_TOOLS,
  clip,
  describeTool,
  inside,
  mcpCall,
  noWritePath,
  otherTool,
  stricterKind,
  toolActions,
  toolNames,
  plainPath,
  unknownTool,
  policy,
  preamble,
  protectedWriteViolation,
  realPath,
  realPathCase,
  commandLines,
  escapeNonAscii,
  locationPaths,
  toolInput,
  toolPaths,
  unaskedReadViolation,
  readEarlyStop,
  unaskedWriteViolation,
  ranCommand,
  writeKind,
} from '../lib/policy.mjs';
import {
  bridgeEnabled,
  buildChildEnv,
  childEnvNote,
  checkFlagValues,
  checkWorkdir,
  clampInt,
  isInside,
  samePath,
  currentDepth,
  jsonArrayEnv,
  killAll,
  parseRoots,
  resolveExe,
  tail,
  truncate,
} from '../lib/proc.mjs';

const NAME = 'agy-bridge';
const VERSION = '4.13.1';

const ROOTS = parseRoots('AGY_BRIDGE_ROOTS');

const EDIT_ROOTS = parseRoots('AGY_BRIDGE_EDIT_ROOTS');

const EDIT_ROOTS_RELATIVE = (process.env.AGY_BRIDGE_EDIT_ROOTS || '').split(';').map((x) => x.trim().replace(/^"(.*)"$/, '$1')).filter((x) => x && !/^[A-Za-z]:[\\/]/.test(x));
const SYNC_WAIT_S = clampInt(process.env.AGY_BRIDGE_SYNC_WAIT_SECONDS, 0, 3600, 45);
const DEFAULT_TIMEOUT_MIN = clampInt(process.env.AGY_BRIDGE_TIMEOUT_MINUTES, 1, 120, 20);
const APPROVAL_MS = Math.round(Math.min(120, Math.max(0.01, Number(process.env.AGY_BRIDGE_APPROVAL_MINUTES) || 10)) * 60_000);
const MAX_CHARS = clampInt(process.env.AGY_BRIDGE_MAX_CHARS, 2000, 500_000, 120_000);
const USE_PREAMBLE = process.env.AI_BRIDGE_PREAMBLE !== '0';
const CANCEL_GRACE_MS = 5000;
const CONTROL_REPEAT_MS = 10_000;

const WRITE_CLIENTS = (process.env.AGY_BRIDGE_WRITE_CLIENTS ?? 'claude-code')
  .split(/[;,]/)
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

const MODE = { read: 'default', edit: 'default', full: 'default' };
const MODE_REPORT_MS = 3000;

const EXTRA_ARGS_OK = new Set([]);
const PREFIX_FLAGS_OK = new Set([]);
function agyExtraArgs() {
  const a = jsonArrayEnv('AGY_BRIDGE_EXTRA_ARGS');
  const bad = a.find((t) => !EXTRA_ARGS_OK.has(t));
  if (bad !== undefined) throw new Error(`AGY_BRIDGE_EXTRA_ARGS holds ${escapeNonAscii(JSON.stringify(clip(bad, 80)))}, which is not on the bridge's allow-list (${[...EXTRA_ARGS_OK].join(', ') || 'empty'}); refusing the job`);
  return a;
}
function agyPrefixArgs() {
  const a = jsonArrayEnv('AGY_PATH_PREFIX_ARGS');
  const bad = a.find((t) => t.startsWith('-') && !PREFIX_FLAGS_OK.has(t));
  if (bad !== undefined) throw new Error(`AGY_PATH_PREFIX_ARGS holds the flag ${escapeNonAscii(JSON.stringify(clip(bad, 80)))}, which is not on the bridge's allow-list (${[...PREFIX_FLAGS_OK].join(', ') || 'empty'}); refusing`);
  return a;
}

const AUTO_KEY = /auto[\s_-]?(?:review|approv|accept)/i;
function autoMeta(x, at = '') {
  if (!x || typeof x !== 'object') return '';
  for (const [k, v] of Object.entries(x)) {
    const p = at ? `${at}.${k}` : k;
    if (AUTO_KEY.test(k)) return p;
    const deeper = autoMeta(v, p);
    if (deeper) return deeper;
  }
  return '';
}

function gateConfig() {
  let c = {};
  try {
    c = JSON.parse(fs.readFileSync(new URL('../config/agy-gated-versions.json', import.meta.url), 'utf8')) ?? {};
  } catch {}
  const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
  const ok = (x) => typeof x === 'string' && /^\S+$/.test(x);
  const versions = new Map(Object.entries(obj(c.versions)).filter(([k, m]) => ok(k) && Array.isArray(m)).map(([k, m]) => [k, m.filter(ok)]));
  const byModel = Object.entries(obj(c.askGraceMsByModel)).filter(([f]) => ok(f));

  const graceMs = (access, model) => {
    const slow = access === 'read' ? undefined : byModel.find(([f]) => modelGated([f], model))?.[1];
    return clampInt(process.env.AGY_BRIDGE_ASK_GRACE_MS || (slow ?? c.askGraceMs), 100, 30_000, 5000);
  };
  const editModels = [...new Set([...versions.values()].flat())];
  const checked = new Set((Array.isArray(c.changelogChecked) ? c.changelogChecked : []).filter(ok));
  return { versions, editModels, checked, graceMs };
}

function modelGated(families, id) {
  if (typeof id !== 'string') return false;
  const m = /^(.+)-(low|medium|high)$/.exec(id);
  return families.includes(id) || Boolean(m && families.includes(m[1]));
}
const GATED_LEVELS = ['low', 'medium', 'high'];

const BRIDGE_DIR = fileURLToPath(new URL('..', import.meta.url));
const CODE_HASH = codeHash(BRIDGE_DIR);
const NOT_REVIEWED = "this server's code is not the reviewed version: restart Claude, or the tree holds unreviewed code";

const codeCheck = () => reviewedCheck(BRIDGE_DIR, CODE_HASH, 'AGY_BRIDGE_CODE_CANDIDATE');

const GEMINI_DIR = process.env.AGY_BRIDGE_GEMINI_DIR ? path.resolve(process.env.AGY_BRIDGE_GEMINI_DIR) : path.join(os.homedir(), '.gemini');

const jobs = new JobManager({ prefix: 'agy', maxConcurrent: clampInt(process.env.AGY_BRIDGE_MAX_CONCURRENT, 1, 8, 2) });

const ROOTS_TEXT = ROOTS.length
  ? `Allowed folders for read and full (workdir must be inside one): ${ROOTS.join(' ; ')}.`
  : 'No allowed folders are set (AGY_BRIDGE_ROOTS), so every job is refused until you set them.';
const EDIT_TEXT = EDIT_ROOTS.length
  ? ` Edit folders (access "edit" only inside one; "full" never inside one): ${EDIT_ROOTS.join(' ; ')}.`
  : ' Access "edit" is off: no edit folders are set (AGY_BRIDGE_EDIT_ROOTS).';

function jobWorkdir(dir, access) {
  if (access === 'edit' && !EDIT_ROOTS.length) {
    throw new Error('access "edit" is refused: no edit folders are set (AGY_BRIDGE_EDIT_ROOTS), so no folder takes edit jobs. "read" still runs.');
  }
  if (access === 'edit' && EDIT_ROOTS_RELATIVE.length) {
    throw new Error(`access "edit" is refused: AGY_BRIDGE_EDIT_ROOTS has an entry that is not an absolute path with a drive letter (${EDIT_ROOTS_RELATIVE.join(' ; ')}).`);
  }
  const real = fs.realpathSync.native(checkWorkdir(dir, { roots: access === 'edit' ? EDIT_ROOTS : ROOTS, label: 'Antigravity' }));

  if (access === 'full' && EDIT_ROOTS.some((r) => isInside(real, r) || isInside(r, real))) {
    throw new Error(`access "full" is refused inside an edit folder (${real}): full never runs in a mirror. Use "edit".`);
  }
  return real;
}

function plainRepoProblem(workdir, topDir, gitDir, gitCommonDir) {

  const root = editRootOf(workdir);
  if (!root) return `the workdir is not inside an edit folder`;

  const realRoot = realPathCase(root);
  if (!realRoot || realRoot.replace(/[A-Z]+/g, (x) => x.toLowerCase()) !== path.resolve(root).replace(/[\\/]+$/, '').replace(/[A-Z]+/g, (x) => x.toLowerCase())) return `the edit folder ${root} is a link or reached through one (really ${realRoot || 'unresolvable'})`;
  const dotGit = path.join(root, '.git');
  let st;
  try {
    st = fs.lstatSync(dotGit);
  } catch {
    return `${dotGit} does not exist`;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return `${dotGit} is not a plain folder`;
  if (!topDir || !samePath(topDir, root)) return `git's top (${topDir || 'none'}) is not the edit folder ${root}`;
  if (!gitDir || !samePath(gitDir, dotGit)) return `the git dir (${gitDir || 'none'}) is not ${dotGit}`;
  if (!gitCommonDir || !samePath(gitCommonDir, dotGit)) return `the git common dir (${gitCommonDir || 'none'}) is not ${dotGit}`;
  return '';
}

function editRootOf(workdir) {
  return EDIT_ROOTS.filter((r) => isInside(workdir, r)).sort((a, b) => b.length - a.length)[0];
}

async function plainRepoCheck(workdir) {
  const top = (await git(workdir, ['rev-parse', '--show-toplevel']))?.trim() || '';
  const gd = (await git(workdir, ['rev-parse', '--absolute-git-dir']))?.trim();
  const cd = (await git(workdir, ['rev-parse', '--path-format=absolute', '--git-common-dir']))?.trim();
  return plainRepoProblem(workdir, top, gd ? realPathCase(gd) : '', cd ? realPathCase(cd) : '');
}

const RESULTS_DIR = process.env.AGY_BRIDGE_RESULTS_DIR ? path.resolve(process.env.AGY_BRIDGE_RESULTS_DIR) : '';

const SKIP_DIRS = new Set(['node_modules', '__pycache__', 'venv', 'dist', 'build', 'target', 'bin', 'obj']);
function listWorkdir(root, maxDepth = 3, maxEntries = 300) {
  const out = [];
  let more = false;
  const walk = (dir, rel, depth) => {
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const e of ents) {
      if (out.length >= maxEntries) return void (more = true);
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (!e.isDirectory()) out.push(p);
      else {
        out.push(p + '/');
        if (depth < maxDepth && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name), p, depth + 1);
      }
    }
  };
  walk(root, '', 1);
  if (!out.length) return '(workdir is empty)';
  return out.join('\n') + (more ? `\n... (stopped at ${maxEntries} entries)` : '');
}

function defaultWorkdir() {
  return process.env.CLAUDE_PROJECT_DIR || process.env.AGY_BRIDGE_DEFAULT_WORKDIR || '';
}

function rawGit(workdir, args, env) {
  return new Promise((resolve) => {
    execFile('git', ['--no-optional-locks', '-C', workdir, ...args], { windowsHide: true, maxBuffer: 8 << 20, env: env ? { ...process.env, ...env } : undefined }, (err, stdout) =>
      resolve(err ? null : stdout),
    );
  });
}

const GIT_EXEC_KEY = /^(filter\..+\.(clean|smudge|process)|diff\..+\.(textconv|command)|merge\..+\.driver|core\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy|alternaterefscommand)|credential\..*helper|.+\.(command|cmd|program))$/i;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
async function git(workdir, args) {
  const over = [
    ['core.fsmonitor', 'false'],
    ['core.hooksPath', path.join(stateDir(), 'no-hooks')],
    ['core.sshCommand', ''],
    ['core.pager', 'cat'],
    ['core.editor', ''],
    ['core.askPass', ''],
    ['diff.external', ''],
    ['core.untrackedCache', 'false'],
  ];
  const fixed = new Set(over.map(([k]) => k.toLowerCase()));
  const cfg = await rawGit(workdir, ['config', '--list', '--includes', '-z']);
  for (const e of (cfg ?? '').split('\0')) {
    const k = e.split('\n')[0];
    if (!GIT_EXEC_KEY.test(k) || fixed.has(k.toLowerCase())) continue;
    fixed.add(k.toLowerCase());
    over.push([k, '']);
    if (/^filter\./i.test(k)) over.push([k.replace(/\.[^.]+$/, '.required'), 'false']);
  }
  const env = { GIT_CONFIG_COUNT: String(over.length) };
  over.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return rawGit(workdir, [`--attr-source=${EMPTY_TREE}`, ...args], env);
}

function gitMetaHash(gitDir, topDir) {
  if (!gitDir) return null;
  const h = createHash('sha1');
  const add = (f) => {
    h.update(f);
    try {
      h.update(fs.readFileSync(f));
    } catch {}
  };
  for (const f of ['config', 'config.worktree', path.join('info', 'attributes')]) add(path.join(gitDir, f));
  if (topDir) add(path.join(topDir, '.gitattributes'));
  try {
    for (const n of fs.readdirSync(path.join(gitDir, 'hooks')).sort()) add(path.join(gitDir, 'hooks', n));
  } catch {}
  return h.digest('hex');
}

async function gitSnapshot(workdir) {
  const out = await git(workdir, ['status', '--porcelain', '-uall', '-z', '--ignore-submodules=all']);
  if (out === null) return null;
  const snap = new Map();
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const xy = e.slice(0, 2);
    const file = e.slice(3);
    if (xy.includes('R') || xy.includes('C')) i++;
    let st = '';
    try {
      const s = fs.statSync(path.join(workdir, file));
      st = `${s.size}|${s.mtimeMs}`;
    } catch {
      st = 'gone';
    }
    snap.set(file, `${xy}|${st}`);
  }
  return snap;
}

function unseenAllowed(workdir, paths, snap, gitTop) {
  const listed = new Set([...(snap?.keys() ?? [])].map((f) => realPath(f, gitTop || workdir)));
  const out = [];
  const seen = new Set();
  for (const p of paths) {
    const real = canonical(p, workdir);
    if (real && seen.has(real)) continue;
    seen.add(real);
    if (!real) out.push(`${p} (not a plain path)`);
    else if (!inside(p, workdir, workdir)) out.push(`${p} (outside the workdir)`);
    else if (snap && !listed.has(real)) out.push(`${path.relative(workdir, path.resolve(workdir, plainPath(p).path)) || '.'} (ignored or unchanged)`);
  }
  return out;
}

function changedFiles(before, after) {
  if (!before || !after) return null;
  const out = [];
  for (const [f, v] of after) if (before.get(f) !== v) out.push(`${v.slice(0, 2).trim() || 'M'} ${f}`);
  for (const f of before.keys()) if (!after.has(f)) out.push(`reverted ${f}`);
  return out;
}

function diffStart(tc) {
  const d = (Array.isArray(tc.content) ? tc.content : []).find((c) => c?.type === 'diff');
  if (!d) return '';
  return `\nDiff for ${escapeNonAscii(d.path)} (start):\n${String(d.newText ?? '').slice(0, 600)}`;
}

function validOptions(configOptions, id) {
  return (configOptions ?? []).find((o) => o.id === id)?.options?.flatMap((o) => (o.options ? o.options : [o])).map((o) => o.value) ?? [];
}

async function runJob(args, { signal, job }) {
  const exe = resolveExe('AGY_PATH', 'agy');

  const access = args.access || 'read';
  const workdir = jobWorkdir(args.workdir || defaultWorkdir(), access);
  const timeoutMin = clampInt(args.timeout_minutes, 1, 120, DEFAULT_TIMEOUT_MIN);
  const gate = gateConfig();
  let graceMs = gate.graceMs(access, '');
  const listing = USE_PREAMBLE
    ? `Files in workdir (subfolders 3 levels deep, dependency/build/dot folders not expanded):\n${listWorkdir(workdir)}\n\n--- TASK ---\n`
    : '';
  const prompt = (USE_PREAMBLE ? preamble(access, { depth: currentDepth() + 1, resultsDir: RESULTS_DIR }) : '') + listing + args.prompt;
  const gitDirOut = (await git(workdir, ['rev-parse', '--absolute-git-dir']))?.trim();
  const gitDir = gitDirOut ? realPathCase(gitDirOut) : '';
  const commonOut = (await git(workdir, ['rev-parse', '--path-format=absolute', '--git-common-dir']))?.trim();
  const gitCommonDir = commonOut ? realPathCase(commonOut) : '';
  const topDir = (await git(workdir, ['rev-parse', '--show-toplevel']))?.trim() || '';
  if (access === 'edit') {
    const why = plainRepoProblem(workdir, topDir, gitDir, gitCommonDir);
    if (why) throw new Error(`Refused: access "edit" needs a plain git repo at the edit folder's root: ${escapeNonAscii(why)}.`);
  }
  const before = access === 'read' ? null : await gitSnapshot(workdir);
  const metaBefore = access === 'read' ? null : gitMetaHash(gitDir, topDir);

  const agentsBefore = await agentConfigHash(workdir, topDir);
  const claudeBefore = access === 'read' ? null : await claudeScan(workdir, topDir);
  if (claudeBefore) {

    const named = protectedLinks(claudeBefore, topDir || workdir);
    if (named.length) {
      throw new Error(
        `Refused: a link (junction or symlink) with a config name, or a link under a .git folder, in the workdir or up to the git top (${named.slice(0, 20).map((p) => escapeNonAscii(p)).join(' ; ')}). ` +
          'A write to the folder or file it points at lands where Claude Code, git or agy load .claude, .git (hooks, config), .mcp.json, .agents, _agents, .agent, _agent or .gemini. Remove the link (after reviewing it) or use another workdir.',
      );
    }

    if (!claudeBefore.complete) {
      throw new Error(`Refused: the workdir could not be walked completely (${claudeBefore.incomplete.slice(0, 5).map((x) => escapeNonAscii(x)).join('; ')}), so links in it are unknown. Use a smaller workdir.`);
    }
  }

  const checkOpts = { workdir: realPathCase(workdir), workdirAs: workdir, stateDir: realPathCase(stateDir()), gitDir, gitCommonDir, resultsDir: RESULTS_DIR && realPathCase(RESULTS_DIR), allowSandboxed: false };

  const missing = access === 'read' ? [] : [['git top', topDir], ['git dir', gitDirOut], ['git common dir', commonOut]].filter(([, v]) => !v).map(([n]) => n);
  if (missing.length) throw new Error(`git did not report the ${missing.join(', ')} of ${workdir}; refusing the ${access} job`);
  const unresolved = [['workdir', workdir, checkOpts.workdir], ['state folder', stateDir(), checkOpts.stateDir], ['results folder', RESULTS_DIR, checkOpts.resultsDir], ['git dir', gitDirOut, gitDir], ['git common dir', commonOut, gitCommonDir]].filter(([, raw, real]) => raw && !real);
  if (unresolved.length) throw new Error(`cannot resolve the real path of the ${unresolved.map(([n, raw]) => `${n} (${raw})`).join(', ')}; refusing the job`);

  const callKey = (t) =>
    [...new Set(toolPaths(t).map((p) => canonical(p, workdir) || `!${p}`))]
      .sort()
      .concat('', commandLines(t), '', [...new Set(Array.isArray(t.kinds) ? t.kinds : [t.kind])].map(String).sort(), '')
      .concat([...new Set(Array.isArray(t.idents) ? t.idents : [callIdentity(t).full].filter(Boolean))].sort())
      .join('\n');

  const dataDir = job.record.data.dataDir;
  fs.mkdirSync(dataDir, { recursive: true });

  const realData = realPath(dataDir);
  if (!STORE_NAME.test(path.basename(dataDir)) || !realData || realPath(path.dirname(realData)) !== realPath(agyDataDir()) || realData !== path.join(realPath(agyDataDir()), path.basename(dataDir).toLowerCase())) {
    throw new Error(`the agy store ${escapeNonAscii(dataDir)} is not a plain folder directly under ${agyDataDir()}; refusing the job`);
  }
  const dataRel = path.relative(GEMINI_DIR, dataDir).replaceAll('\\', '/');
  if (!dataRel || path.isAbsolute(dataRel) || /^[A-Za-z]:/.test(dataRel)) throw new Error(`the bridge state folder (${stateDir()}) must be on the same drive as agy's folder (${GEMINI_DIR})`);
  const argv = [...agyPrefixArgs(), 'acp', '--app-data-dir', dataRel];
  if (access === 'edit') argv.push('--sandbox');
  argv.push(...agyExtraArgs());

  let text = '';
  let loggedText = 0;
  const tools = new Map();

  const merge = (prev, u) => {
    const m = { ...(prev ?? {}), ...Object.fromEntries(Object.entries(u ?? {}).filter(([, v]) => v != null)) };
    m.kind = stricterKind(prev?.kind, m.kind);
    return m;
  };

  const callId = (x) => (typeof x?.toolCallId === 'string' && x.toolCallId ? x.toolCallId : '');

  const cur = new Map();
  const RUNNING = ['pending', 'in_progress'];
  const keyFor = (id, { status, created = false, request = false } = {}) => {
    if (!id) return Symbol('no-id');
    const k = cur.get(id);

    const was = k === undefined ? undefined : tools.get(k)?.status;
    const ended = was != null && !RUNNING.includes(was);
    const again = request ? asked.has(k) || ended : ended && (created || RUNNING.includes(status));
    if (k !== undefined && !again) return k;
    const nk = Symbol('call');
    cur.set(id, nk);
    if (k !== undefined) {
      startedFrom.set(nk, k);
      if (seen.has(k)) seen.set(nk, copySeen(seen.get(k)));
    }
    return nk;
  };

  const startedFrom = new Map();
  const copySeen = (s) => ({ ...s, ...Object.fromEntries(['paths', 'own', 'cmds', 'kinds', 'names', 'actions', 'idents', 'targets', 'multi'].map((n) => [n, new Set(s[n])])), ids: Object.fromEntries(Object.entries(s.ids).map(([n, m]) => [n, new Map(m)])) });

  const seqs = new Map();
  const seqOf = (key) => (seqs.has(key) ? seqs.get(key) : (seqs.set(key, seqs.size + 1), bornAt.set(key, Date.now()), seqs.size));
  const bornAt = new Map();
  const safeId = (id) => (id ? String(id).replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 64) : '-');

  const seen = new Map();

  const judged = (t0, raw = t0, key) => {
    const t = { ...t0 };
    for (const k of DRIVER_FIELDS) delete t[k];
    const s = (key && seen.get(key)) || { paths: new Set(), own: new Set(), cmds: new Set(), kinds: new Set(), names: new Set(), actions: new Set(), idents: new Set(), targets: new Set(), multi: new Set(), ids: { servers: new Map(), tools: new Map(), mcpArgs: new Map(), dups: new Map() }, bypass: false };
    if (key) seen.set(key, s);

    for (const a of toolActions(t)) s.actions.add(a);
    t.actions = [...s.actions];
    for (const p of toolPaths(t)) s.paths.add(p);
    for (const p of toolPaths(t, false)) s.own.add(p);
    for (const x of commandLines(t)) s.cmds.add(x);
    for (const k of [raw.kind, t.kind]) if (k != null) s.kinds.add(String(k));
    for (const n of toolNames(t)) s.names.add(n);
    const ci = callIdentity(t);
    if (ci.full) s.idents.add(ci.full);
    if (ci.target) s.targets.add(ci.target);

    const ip = identityParts(t);
    for (const [k, vs] of [['servers', ip.server], ['tools', ip.tool], ['mcpArgs', ip.args], ['dups', ip.dup]]) for (const v of vs) s.ids[k].set(JSON.stringify(v), v);
    s.bypass ||= ip.bypass;
    for (const k of ip.multi) s.multi.add(k);
    const ids = Object.fromEntries(Object.entries(s.ids).map(([k, m]) => [k, [...m.values()]]));
    return { ...t, locations: [...s.paths].map((p) => ({ path: p })), ownPaths: [...s.own], commands: [...s.cmds], kinds: [...s.kinds], names: [...s.names], actions: [...s.actions], idents: [...s.idents], targets: [...s.targets], ...ids, multi: [...s.multi], bypass: s.bypass };
  };
  const asked = new Map();
  const askedPaths = new Map();
  const askedKind = new Map();
  const askedCmds = new Map();
  const askedIdents = new Map();

  const approved = new Map();
  const allowedWrites = new Set();
  const noteAllowed = (t) => {
    if (writeKind(t)) for (const p of toolPaths(t)) allowedWrites.add(p);
  };
  const graceTimers = new Map();
  const others = new Map();
  const decided = { allowed: [], denied: [], held: 0, by: {} };
  const held = [];
  let sessionId = '';
  let model = '';
  let stopReason = '';
  let timedOut = false;
  let cancelled = false;
  let stoppedFor = '';
  let stopKind = '';
  let stopCall = null;

  let modeCh;
  let cfgCh;
  let modeReports = 0;
  let modeConfirmed = false;
  let modeWaiter = null;
  let readStopCall = '';
  const deniedDone = [];
  const tokens = {};
  const rec = job.record;
  job.notes = [];

  const publish = () => {
    const p = held[0] ?? null;
    jobs.setPending(job, p);
    rec.update({ pending: p && { requestId: p.id, text: p.text, deadline: p.deadline } }, true);
  };
  const settleHeld = (entry, verdict, by = 'bridge') => {
    const i = held.indexOf(entry);
    if (i < 0) return;
    held.splice(i, 1);
    clearTimeout(entry.timer);
    const how = by === 'control' ? 'decided through the control file' : `by ${by}`;
    rec.log('decision', `${verdict} ${entry.id} #${entry.seq} ${how}`);
    if (by !== 'bridge') decided.by[by] = (decided.by[by] ?? 0) + 1;
    if (by === 'control') job.notes.push(`[ai-bridge] Request ${entry.id.slice(0, 8)} (${clip(entry.text, 100)}) was ${verdict === 'allow' ? 'allowed' : 'denied'}: decided through the control file.`);
    entry.settle(verdict);
    publish();
  };

  const PLAIN = /^[a-z_]{1,20}$/;
  const plainKind = (k) => (typeof k === 'string' && PLAIN.test(k) ? k : 'other');
  const toolLine = (t) => `${describeTool({ ...t, kind: plainKind(t.kind) })} [${PLAIN.test(t.status ?? 'pending') ? (t.status ?? 'pending') : 'other'}]`;

  const lastSig = new Map();
  const sigOf = (t) => createHash('sha256').update(`${toolLine(t)}\u0000${JSON.stringify([t.rawInput ?? null, t.args ?? null])}`).digest('hex');

  const stop = (why) => {
    if (why === 'timeout') timedOut = true;
    else cancelled = true;
    rec.log('stop', why);
    for (const e of [...held]) settleHeld(e, 'cancelled');
    if (sessionId) acp.notify('session/cancel', { sessionId });

    if (why === 'policy' || !sessionId) acp.kill();
    else setTimeout(() => acp.kill(), CANCEL_GRACE_MS).unref();
  };

  const WAS = new Set(['pending', 'in_progress', 'completed', 'failed']);
  const wasOf = (t) => (t === undefined ? 'none' : t.status == null ? 'pending' : WAS.has(t.status) ? t.status : 'unknown');
  let trigger = null;
  const policyStop = (reason, { kind = 'other', call } = {}) => {
    if (stoppedFor) return;
    stoppedFor = reason;
    stopKind = kind;
    stopCall = call == null ? null : seqOf(call);
    const was = call == null ? 'none' : trigger?.key === call ? trigger.was : 'unknown';
    rec.update({ stoppedFor: reason, stopKind: kind, stopCall, stopWas: was }, true);
    rec.log('policy-stop', `stop=${kind} call=${stopCall == null ? 'none' : `#${stopCall}`} was=${was} ${reason}`);
    stop('policy');
  };
  const showMode = (m) => (m == null ? '(none it can read)' : escapeNonAscii(JSON.stringify(clip(m, 60))));

  const cfgModeOf = (opts) => {
    if (!Array.isArray(opts)) return null;
    const ms = opts.filter((x) => x?.id === 'mode' || x?.category === 'mode');
    if (!ms.length) return undefined;
    const odd = ms.find((o) => o.currentValue !== MODE[access]);
    return odd === undefined ? MODE[access] : typeof odd.currentValue === 'string' ? odd.currentValue : null;
  };

  const modeReport = (ch, m) => {
    if (ch === 'modes') (modeCh = m), modeReports++;
    else cfgCh = m;
    rec.log('mode', `agy reports mode ${showMode(m)} (${ch} channel)`);
    modeWaiter?.();
    if (modeConfirmed && m !== MODE[access]) return policyStop(`agy switched to mode ${showMode(m)} (${ch} channel), not the mode the bridge set (${MODE[access]})`, { kind: 'mode', call: null });
  };
  const autoStopText = (at) => `agy sent auto-approval metadata (${escapeNonAscii(clip(at, 120))}) with a call: it did not ask in the mode the bridge set (${MODE[access]})`;
  const readStop = (key, j, why) => {
    if (!stoppedFor) readStopCall = `#${seqOf(key)} ${describeTool(j)}`;
    policyStop(`agy ${why}, stopped at the announcement`, { call: key });
  };

  rec.log('env', childEnvNote({ origin: 'claude' }));
  const acp = new AcpClient({
    exe,
    args: argv,
    cwd: workdir,
    env: buildChildEnv({ origin: 'claude' }),

    jobObject: access === 'read' ? 'try' : 'required',
    onUpdate: (u) => {
      if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
        text += u.content.text;
        rec.update({ textTail: text.slice(-400) });
      } else if (u.sessionUpdate === 'user_message_chunk' && text) text += '\n\n';
      else if (u.sessionUpdate === 'usage_update' && Number.isFinite(u.used)) rec.update({ context: { used: u.used, size: u.size } });
      else if (u.sessionUpdate === 'current_mode_update') return modeReport('modes', typeof u.currentModeId === 'string' ? u.currentModeId : null);
      else if (u.sessionUpdate === 'config_option_update') {

        try {
          const m = cfgModeOf(u.configOptions);
          if (m !== undefined) modeReport('config', m);
          const rest = Array.isArray(u.configOptions) ? u.configOptions.filter((o) => cfgModeOf([o]) === undefined).map((o) => [o?.id, o?.currentValue].map((v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v))).join('=')).join(', ') : '';
          if (rest) rec.log('config', `agy reports ${escapeNonAscii(clip(rest, 200))}`);
        } catch {
          return modeReport('config', null);
        }
      } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {

        try {
          return onToolUpdate(u);
        } catch (e) {
          return policyStop(`the bridge could not check a tool call update (${escapeNonAscii(clip(e?.message ?? e, 200))})`, { call: null });
        }
      }
    },
    onPermission: async (p) => {

      if (!callId(p.toolCall)) {
        const nk = Symbol('no-id');
        const n = seqOf(nk);
        trigger = { key: nk, was: 'none' };
        const meta = autoMeta(p);
        if (meta) policyStop(autoStopText(meta), { kind: 'auto-approval', call: nk });
        rec.log('no-id', `#${n} permission request without a toolCallId denied: ${describeTool(p.toolCall ?? {})}`);
        decided.denied.push(`#${n} ${describeTool(p.toolCall ?? {})} (refused: no toolCallId)`);
        const opts = p.options ?? [];
        return (opts.find((o) => o.kind === 'reject_once') ?? opts.find((o) => /^(deny|reject)/.test(o.optionId)))?.optionId ?? null;
      }
      return onRequest(p);
    },
  });
  void acp.jobStatus.then((s) => rec.log('r5', s));

  function onToolUpdate(u) {
    const id = callId(u);
    const key = keyFor(id, { status: u.status, created: u.sessionUpdate === 'tool_call' });
    const prev = id ? tools.get(key) : undefined;
    trigger = { key, was: wasOf(prev) };

    const t = merge(prev ?? (id && startedFrom.has(key) ? { ...tools.get(startedFrom.get(key)), status: 'pending' } : undefined), u);
    tools.set(key, t);
    const j = judged(t, u, id ? key : undefined);

    const g0 = t.status === 'failed' && graceTimers.get(key);
    if (g0) clearTimeout(g0.timer), graceTimers.delete(key);
    const sig = sigOf(t);
    if (prev?.status !== t.status || lastSig.get(key) !== sig) {
      lastSig.set(key, sig);

      if (text.length > loggedText) rec.log('text', text.slice(loggedText)), (loggedText = text.length);
      rec.log('tool', `#${seqOf(key)} id=${safeId(id)} ${toolLine(t)}`);
    }
    rec.update({ tools: tools.size, recentTools: [...tools.values()].slice(-8).map(toolLine) });

    const meta = autoMeta(u);
    if (meta) return policyStop(autoStopText(meta), { kind: 'auto-approval', call: key });
    const other = otherTool(t);
    if (other && !prev) {
      others.set(other, (others.get(other) ?? 0) + 1);
      rec.log('other-tool', `${other} (kind ${t.kind ?? 'none'}, title ${JSON.stringify(clip(t.title ?? '', 80))})`);
    }

    const banned = bannedTool(u) || bannedTool(j);
    if (banned) return policyStop(`agy ran ${banned}, which the bridge never allows (it runs without a permission request)`, { call: key });

    const cliAt = commandLines(j).find((c) => AGENT_CLI.test(c) && !(asked.get(key) === 'deny' && askedCmds.get(key)?.has(c)));
    if (cliAt) return policyStop(`agy announced a call that runs an agent CLI (${escapeNonAscii(JSON.stringify(clip(cliAt, 160)))}), which the bridge never allows`, { call: key });

    const early = access === 'read' && t.status !== 'failed' && readEarlyStop(j, checkOpts);
    if (early) return readStop(key, j, early);

    if (t.status === 'completed' && noWritePath(j)) return policyStop(`agy completed a ${t.kind} call that names no path the bridge recognises (${describeTool(t)})`, { call: key });
    if (t.status !== 'in_progress' && t.status !== 'completed') return;
    const r = unaskedReadViolation(access, j, checkOpts);
    if (r) return policyStop(`agy ${r}`, { call: key });
    const ans = asked.get(key);

    const cli = t.status === 'completed' && ans !== 'allow' && commandLines(j).find((c) => AGENT_CLI.test(c));
    if (cli) return policyStop(`agy ran an agent CLI (${escapeNonAscii(JSON.stringify(clip(cli, 160)))}) without an allowed permission request`, { call: key });

    if (!ans && access !== 'full') {
      const unk = unknownTool(j);
      if (unk) return policyStop(`agy ran ${escapeNonAscii(unk)} without a permission request, a tool the bridge does not know (allowed below full: ${HARMLESS_TOOLS.join(', ')})`, { call: key });
    }
    if (ans === 'allow') {

      const ok = approved.get(key);

      const newCmds = commandLines(j).filter((c) => !ok?.cmds.has(c));
      const agent = newCmds.find((c) => AGENT_CLI.test(c));
      if (agent) return policyStop(`agy ran an agent CLI (${escapeNonAscii(JSON.stringify(clip(agent, 160)))}) in a call allowed for another command`, { call: key });
      if (access !== 'full' && newCmds.length) return policyStop(`agy ran a command it was not allowed (${escapeNonAscii(JSON.stringify(clip(newCmds[0], 160)))}) in a call allowed as ${escapeNonAscii(ok?.kind ?? '?')}`, { call: key });
      if (access !== 'full' && ranCommand(j) && !ok?.exec) return policyStop(`agy turned a call allowed as ${escapeNonAscii(ok?.kind ?? '?')} into a command (${describeTool(j)})`, { call: key });

      const [now, was] = access === 'full' ? [j.targets, ok?.targets] : [j.idents, ok?.idents];
      if ((now ?? []).some((x) => !was?.has(x))) return policyStop(`agy changed what a call allowed as ${escapeNonAscii(ok?.kind ?? '?')} calls (${describeTool(j)})`, { call: key });

      const wk = writeKind(j);
      const same = ok?.kind === t.kind && ok?.wk === wk;
      const fresh = { kind: t.kind, kinds: j.kinds, locations: toolPaths(j).filter((p) => !(same && ok.paths.has(canonical(p, workdir)))).map((p) => ({ path: p })), movePaths: toolPaths(j) };
      const unk = access !== 'full' ? unknownTool(j) : '';

      const v = protectedWriteViolation(access, j, checkOpts) || ((fresh.locations.length || !same) && unaskedWriteViolation(access, fresh, checkOpts)) || (unk && `ran ${escapeNonAscii(unk)}, a tool the bridge does not know,`);
      if (v) return policyStop(`agy ${v} in a call allowed for other paths${ok && (ok.kind !== t.kind || ok.wk !== wk) ? ` or another kind (allowed as ${escapeNonAscii(ok.kind)})` : ''}`, { call: key });

      if (t.status === 'completed' && access !== 'full' && wk) {
        for (const [q, was] of ok?.real ?? []) {
          const now = canonical(q, workdir);
          if (now !== was) return policyStop(`agy completed an allowed write whose path now leads elsewhere (${escapeNonAscii(q)}: allowed as ${escapeNonAscii(was)}, now ${escapeNonAscii(now || 'unresolvable')}); a link changed between the check and the write`, { call: key });
        }
        const multi = toolPaths(j).find((q) => hardLinked(q, workdir));
        if (multi) return policyStop(`agy completed an allowed write to a file that now has ${hardLinked(multi, workdir)} names (${escapeNonAscii(multi)}): a hard link was made between the check and the write`, { call: key });
      }
      noteAllowed(j);
      return;
    }

    if (ans && t.status !== 'completed') {
      const before = askedPaths.get(key) ?? new Set();

      const [k0, w0] = askedKind.get(key) ?? [];
      const rose = k0 !== t.kind || w0 !== writeKind(j);
      const added = toolPaths(j).filter((p) => rose || (!before.has(p) && !before.has(canonical(p, workdir))));
      const h = added.length ? protectedWriteViolation(access, { kind: t.kind, locations: added.map((p) => ({ path: p })) }, checkOpts) : '';
      if (h) return policyStop(`agy ${h} while its permission request was ${ans === 'deny' ? 'denied' : 'waiting'}`, { call: key });

      const newCmd = commandLines(j).find((x) => !askedCmds.get(key)?.has(x));
      const newIdent = (j.idents ?? []).some((x) => !askedIdents.get(key)?.has(x));
      if (ans === 'deny' && (added.length || newCmd || rose || newIdent)) return policyStop(`agy ran a call under the id of a denied request that names ${newCmd ? `a command it did not ask for (${escapeNonAscii(JSON.stringify(clip(newCmd, 160)))})` : `a path, kind or tool it did not ask for (${describeTool(j)})`}`, { call: key });
      return;
    }
    const hard = protectedWriteViolation(access, j, checkOpts);
    let v = hard || unaskedWriteViolation(access, j, checkOpts);

    if (!v && (ranCommand(j) || commandLines(j).length) && access !== 'full') v = `ran a command without an allowed permission request (${describeTool(j)})`;

    if (!v && noWritePath(j)) v = `announced a write (${t.kind}) that names no path the bridge recognises (${describeTool(t)})`;

    if (!v && ans) return policyStop(`agy completed a call its permission request was ${ans === 'deny' ? 'denied' : 'still waiting'} for (${describeTool(j)})`, { call: key });
    if (!v) return;
    if (ans) return policyStop(`agy ${v} after its permission request was ${ans === 'deny' ? 'denied' : 'not yet answered'}`, { call: key });

    if (hard || t.status === 'completed') return policyStop(`agy ${v} without a permission request`, { call: key });
    if (!graceTimers.has(key)) {
      const timer = setTimeout(() => {
        graceTimers.delete(key);

        if (asked.has(key) || tools.get(key)?.status === 'failed') return;

        const cmd = commandLines(j)[0] ?? (ranCommand(j) ? describeTool(j) : '');
        if (cmd && !stoppedFor) rec.log('grace', `#${seqOf(key)} a command was announced ${((Date.now() - (bornAt.get(key) ?? Date.now())) / 1000).toFixed(1)} s before this grace stop and never asked: ${escapeNonAscii(JSON.stringify(clip(cmd, 160)))}`);
        trigger = { key, was: wasOf(tools.get(key)) };
        policyStop(`agy ${v} without a permission request (none within ${graceMs / 1000} s of announcing it)`, { kind: 'grace', call: key });
      }, graceMs);
      graceTimers.set(key, { timer, v });
    }
  }

  async function onRequest(p) {
    const id = callId(p.toolCall);
    const key = keyFor(id, { request: true });
    const seq = seqOf(key);
    trigger = { key, was: wasOf(tools.get(key)) };

    const tc = merge(tools.get(key), { ...p.toolCall, status: undefined });
    asked.set(key, 'pending'), tools.set(key, tc);
    const g = graceTimers.get(key);
    if (g) clearTimeout(g.timer), graceTimers.delete(key);

    const shown = { ...tc, status: p.toolCall?.status };
    if (p.toolCall?.status != null && lastSig.get(key) !== sigOf(shown)) {
      lastSig.set(key, sigOf(shown));
      rec.log('tool', `#${seq} id=${safeId(id)} ${toolLine(shown)}`);
    }
    let jc = judged(tc, p.toolCall, key);

    const meta = autoMeta(p);
    if (meta) {
      asked.set(key, 'deny');
      policyStop(autoStopText(meta), { kind: 'auto-approval', call: key });
      rec.log('request', `#${seq} id=${safeId(id)} cancelled`);
      return null;
    }

    const banned = bannedTool(p.toolCall) || bannedTool(jc);
    if (banned) {
      asked.set(key, 'deny');
      policyStop(`agy asked to run ${banned}, which the bridge never allows`, { call: key });
      rec.log('request', `#${seq} id=${safeId(id)} cancelled`);
      return null;
    }

    const earlyReq = access === 'read' && readEarlyStop(jc, checkOpts);
    if (earlyReq) {
      asked.set(key, 'deny');
      readStop(key, jc, earlyReq);
      rec.log('request', `#${seq} id=${safeId(id)} cancelled`);
      return null;
    }
    askedPaths.set(key, new Set(toolPaths(jc).flatMap((q) => [q, canonical(q, workdir)]).filter(Boolean)));
    askedKind.set(key, [jc.kind, writeKind(jc)]);
    askedCmds.set(key, new Set(commandLines(jc)));
    askedIdents.set(key, new Set(jc.idents ?? []));
    let desc = describeTool(jc);
    const opts = p.options ?? [];
    const allowId = (opts.find((o) => o.kind === 'allow_once') ?? opts.find((o) => /^allow/.test(o.optionId)))?.optionId;
    const denyId = (opts.find((o) => o.kind === 'reject_once') ?? opts.find((o) => /^(deny|reject)/.test(o.optionId)))?.optionId;
    let verdict = cancelled || timedOut ? 'cancelled' : policy(access, jc, checkOpts);
    if (verdict === 'deny-path-form') {
      verdict = 'deny';
      const bad = badPathForm(jc, workdir) || 'a write call that names no path the bridge recognises';
      rec.log('path-form', `#${seq} id=${safeId(id)} ${bad}`);
      desc += ` (refused: ${PATH_FORM_DENY}; ${bad})`;
    } else if (verdict === 'deny-agent') {
      verdict = 'deny';
      desc += ' (refused: starts an agent CLI)';
    } else if (verdict === 'deny-state') {
      verdict = 'deny';
      desc += ' (refused: the bridge state folder)';
    } else if (verdict === 'deny-git') {
      verdict = 'deny';
      desc += ' (refused: a .git folder)';
    } else if (verdict === 'deny-agent-config') {
      verdict = 'deny';
      desc += " (refused: agy's config, .agents, _agents, .agent, _agent or .gemini)";
    } else if (verdict === 'deny-claude-config') {
      verdict = 'deny';
      desc += " (refused: Claude Code's config, .claude or .mcp.json)";
    } else if (verdict === 'deny-hard-link') {
      verdict = 'deny';
      const q = toolPaths(jc).find((x) => hardLinked(x, workdir));
      desc += ` (refused: ${escapeNonAscii(q ?? '?')} is a file with ${hardLinked(q ?? '', workdir) || 'several'} names (hard link), so a write changes every one; copy the file first if the link is meant)`;
    } else if (verdict === 'hold') {

      const naive = (q) => asciiLower(path.resolve(workdir, plainPath(q).path));
      const byName = (q) => naive(q).startsWith(asciiLower(workdir).replace(/[\\/]+$/, '') + path.sep);
      const via = toolPaths(jc).filter((q) => plainPath(q).ok && byName(q) && throughLink(q, workdir));
      if (via.length) desc += ` (through a link: really ${escapeNonAscii([...new Set(via.map((q) => canonical(q, workdir) || '?'))].join(', '))})`;

      if (commandLines(jc).length || (jc.kind === 'execute' && !mcpCall(jc))) {
        const inp = toolInput(jc);
        const wait = Number.isFinite(Number(inp.WaitMsBeforeAsync)) ? `${Number(inp.WaitMsBeforeAsync)} ms` : 'its wait time';
        desc +=
          ` (if allowed, it keeps running in the background once it outlasts ${wait}${inp.IsDaemon === true ? '; IsDaemon: it is meant to run until stopped' : ''}, until the job ends. ` +
          'While it runs, agy can feed it input without asking: manage_task send_input stops the job, but that input may already have reached it, so do not allow a shell, REPL or anything that runs what it reads)';
      }
    }
    if (verdict === 'hold') {
      decided.held += 1;
      const keyBefore = callKey(jc);
      verdict = await new Promise((settle) => {
        const entry = { id: randomHex(), seq, text: desc + diffStart(tc), deadline: Date.now() + APPROVAL_MS, settle };
        entry.decide = (d, by = 'claude') => settleHeld(entry, d, by);
        entry.timer = setTimeout(() => settleHeld(entry, 'deny', 'timeout'), APPROVAL_MS);

        const pk = plainKind(jc.kind), rest = describeTool({ ...jc, kind: pk }).slice(pk.length);
        rec.log('held', `${entry.id} #${seq} ${pk}${entry.text.slice(describeTool(jc).length - rest.length)}`);
        held.push(entry);
        publish();
      });

      if (verdict === 'allow') {
        const latest = judged(tools.get(key) ?? tc, undefined, key);
        const again = policy(access, latest, checkOpts);
        if (again !== 'allow' && !(again === 'hold' && callKey(latest) === keyBefore && latest.kind === jc.kind && writeKind(latest) === writeKind(jc) && ranCommand(latest) === ranCommand(jc))) {
          rec.log('recheck', `${again} for #${seq} id=${safeId(id)} on its latest state: ${describeTool(latest)}`);
          desc += ` (changed while held, refused on its latest state: ${describeTool(latest)})`;
          verdict = 'deny';
        } else jc = latest;
      }
    }
    if (verdict === 'allow' && allowId && !stoppedFor) {
      decided.allowed.push(desc);
      noteAllowed(jc);

      approved.set(key, { kind: jc.kind, wk: writeKind(jc), exec: ranCommand(jc), real: new Map(toolPaths(jc).map((q) => [q, canonical(q, workdir)])), paths: new Set(toolPaths(jc).map((q) => canonical(q, workdir)).filter(Boolean)), cmds: new Set(commandLines(jc)), idents: new Set(jc.idents ?? []), targets: new Set(jc.targets ?? []) });
      asked.set(key, 'allow');
      rec.log('request', `#${seq} id=${safeId(id)} allow`);
      return allowId;
    }
    asked.set(key, 'deny');
    rec.log('request', `#${seq} id=${safeId(id)} ${verdict === 'cancelled' || stoppedFor ? 'cancelled' : 'deny'}`);
    if (verdict === 'cancelled' || stoppedFor) return null;
    decided.denied.push(`#${seq} ${desc}`);

    if (p.toolCall?.status === 'completed') {
      deniedDone.push(`#${seq} ${describeTool(jc)}`);
      rec.log('warn', `#${seq} id=${safeId(id)} a denied request reported its call completed`);
    }
    return denyId ?? null;
  }

  job.meta.access = access;
  job.meta.workdir = workdir;
  job.isStopped = () => Boolean(stoppedFor);
  job.progress = () => {
    const list = [...tools.values()].slice(-8).map((t) => `- ${describeTool(t)} [${t.status ?? 'pending'}]`);
    const said = text.trim() ? `Text so far (end): ${clip(text.slice(-400), 400)}` : '';
    const notes = job.notes.splice(0);
    return [...notes, list.length ? `Recent tool calls (${tools.size} total):\n${list.join('\n')}` : '', said].filter(Boolean).join('\n');
  };

  const prompts = new Set();
  const sendPrompt = (body) => {
    const pr = acp.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: body }] }).then(
      (r) => {
        stopReason = r.stopReason ?? stopReason;
        for (const [k, v] of Object.entries(r.usage ?? {})) if (Number.isFinite(v)) tokens[k] = (tokens[k] ?? 0) + v;
      },
      (err) => {
        if (!cancelled && !timedOut) throw err;
      },
    );
    prompts.add(pr);
    pr.catch(() => {}).finally(() => prompts.delete(pr));
    return pr;
  };

  const onAbort = () => stop('cancel');
  signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => stop('timeout'), timeoutMin * 60_000);

  const started = Date.now();
  let failure = '';
  let agyVer = '';
  let gateNote = '';
  let verNote = '';
  try {
    if (signal.aborted) throw new Error('cancelled before start');
    const init = await acp.call('initialize', { protocolVersion: 1, clientCapabilities: {} });

    agyVer = clip(String(init?.agentInfo?.version ?? ''), 40);
    rec.update({ agyVersion: agyVer }, true);

    const gatedList = [...gate.versions.keys()].join(', ') || 'none';
    const candidate = Boolean(agyVer) && /^\S+$/.test(agyVer) && process.env.AGY_BRIDGE_GATE_CANDIDATE === agyVer;
    if (agyVer && !gate.checked.has(agyVer)) verNote = `[ai-bridge] NOTE: New agy version ${escapeNonAscii(agyVer)}: read its changelog for permission, sandbox, ACP or tool changes before relying on it.`;
    if (candidate) gateNote = `[ai-bridge] NOTE: gate-candidate run: agy ${escapeNonAscii(agyVer)} with any model at ${access}; AGY_BRIDGE_GATE_CANDIDATE lets it run.`;
    else if (access !== 'read' && (access === 'full' ? !gate.versions.has(agyVer) : !/^\S+$/.test(agyVer))) {

      const what = `agy ${escapeNonAscii(agyVer || '(no version reported)')} has not passed the bridge's live gate (gated: ${gatedList})`;
      throw new Error(`${what}, so access "${access}" is refused; "read" and "edit" (with a gated model, on an agy that reports its version) still run. Test that model yourself (README "A new model") and add the version to config/agy-gated-versions.json.`);
    }
    const sess = args.conversation_id
      ? await acp.call('session/resume', { sessionId: args.conversation_id, cwd: workdir, mcpServers: [] })
      : await acp.call('session/new', { cwd: workdir, mcpServers: [] });
    sessionId = sess.sessionId || args.conversation_id;
    rec.update({ conversationId: sessionId }, true);
    let config = sess.configOptions;
    model = sess.models?.currentModelId ?? '';
    if (args.model) {
      const ids = [...new Set([...(sess.models?.availableModels ?? []).map((m) => m.modelId), ...validOptions(config, 'model')])];
      if (!ids.includes(args.model)) throw new Error(`Unknown model "${args.model}". Valid ids: ${ids.join(', ')}`);
      config = (await acp.call('session/set_config_option', { sessionId, configId: 'model', value: args.model })).configOptions ?? config;
      model = args.model;
    }
    if (args.effort) {
      const levels = validOptions(config, 'thought_level');
      if (!GATED_LEVELS.includes(args.effort)) throw new Error(`effort must be low, medium or high (got ${JSON.stringify(String(args.effort)).slice(0, 40)}).`);
      if (levels.length && !levels.includes(args.effort)) throw new Error(`effort "${args.effort}" is not offered for this model (${levels.join(', ')}).`);
      config = (await acp.call('session/set_config_option', { sessionId, configId: 'thought_level', value: args.effort }))?.configOptions ?? config;
    }

    const families = access === 'full' ? gate.versions.get(agyVer) ?? [] : gate.editModels;
    const current = (id) => (config ?? []).find((o) => o?.id === id)?.currentValue;
    const [shownModel, level] = [current('model'), current('thought_level')];
    const fits = modelGated(families, model) && (shownModel === undefined || modelGated(families, shownModel)) && (level === undefined || GATED_LEVELS.includes(level));
    if (access !== 'read' && !candidate && !fits) {
      const seen = `${escapeNonAscii(model || '(none reported)')}${shownModel !== undefined && !modelGated([shownModel], model) ? ` (agy reports ${escapeNonAscii(String(shownModel))})` : ''}${level !== undefined ? `, thinking level ${escapeNonAscii(String(level))}` : ''}`;
      throw new Error(`model ${seen} has not passed the bridge's live gate${access === 'full' ? ` on agy ${escapeNonAscii(agyVer)}` : ''} (gated models: ${families.join(', ') || 'none'}; thinking level low, medium or high), so access "${access}" is refused; "read" still runs. Pass a gated model, or gate this one (README "A new model") and add it to config/agy-gated-versions.json.`);
    }
    graceMs = gate.graceMs(access, model);

    if (modeCh === undefined && typeof sess.modes?.currentModeId === 'string') modeCh = sess.modes.currentModeId;
    if (cfgCh === undefined && sess.configOptions !== undefined) cfgCh = cfgModeOf(sess.configOptions);
    rec.log('mode', `${args.conversation_id ? 'session/resume' : 'session/new'} reports mode ${modeCh === undefined ? '(not reported)' : showMode(modeCh)} (modes channel), ${cfgCh === undefined ? '(not reported)' : showMode(cfgCh)} (config channel)`);
    const named = modeCh;
    const seen = modeReports;
    let setErr = '';
    try {
      const sm = acp.call('session/set_mode', { sessionId, modeId: MODE[access] });
      sm.catch(() => {});
      await Promise.race([sm, new Promise((_, no) => setTimeout(() => no(new Error(`no reply within ${MODE_REPORT_MS / 1000} s`)), MODE_REPORT_MS).unref())]);
    } catch (e) {
      setErr = clip(e?.message ?? e, 200);
    }

    const settled = () => modeReports > seen && modeCh === MODE[access] && (cfgCh === undefined || cfgCh === MODE[access]);
    const until = Date.now() + MODE_REPORT_MS;
    if (!setErr && named !== undefined && named !== MODE[access]) while (!settled() && Date.now() < until) await new Promise((res) => ((modeWaiter = res), setTimeout(res, until - Date.now()).unref()));
    modeWaiter = null;
    const bad = setErr
      ? `set_mode failed: ${escapeNonAscii(setErr)}`
      : modeCh === undefined
        ? 'agy never reported its mode'
        : modeCh !== MODE[access]
          ? `the modes channel says ${showMode(modeCh)}${modeReports === seen ? `, with no report within ${MODE_REPORT_MS / 1000} s of set_mode` : ''}`
          : cfgCh !== undefined && cfgCh !== MODE[access]
            ? `the config channel says ${showMode(cfgCh)}, the modes channel ${showMode(modeCh)}`
            : stoppedFor
              ? 'the job was stopped by policy'
              : '';
    if (bad) {
      rec.log('mode', `read-back failed: ${bad}`);
      throw new Error(`agy did not confirm mode ${MODE[access]} (${bad}); refusing the job before the first prompt`);
    }
    rec.log('mode', `read-back: agy confirmed mode ${MODE[access]}`);
    modeConfirmed = true;
    sendPrompt(prompt);

    job.steer = (body, by = 'claude') => {
      rec.log('steer', by === 'control' ? `through the control file: ${body}` : `by ${by}: ${body}`);
      void sendPrompt(`[${by === 'control' ? 'Steering message' : 'Steering from Claude'}, sent while you were working]\n${body}`);
    };
    while (prompts.size) await Promise.all([...prompts]);

    for (const [key, g] of graceTimers) {
      if (asked.has(key) || tools.get(key)?.status === 'failed') continue;
      trigger = { key, was: wasOf(tools.get(key)) };
      policyStop(`agy ${g.v} without a permission request (the turn ended before it asked)`, { kind: 'turn-end', call: key });
      break;
    }
  } catch (err) {
    if (!cancelled && !timedOut) failure = err?.message || String(err);
  } finally {
    clearTimeout(timer);
    for (const g of graceTimers.values()) clearTimeout(g.timer);
    signal.removeEventListener('abort', onAbort);
    job.steer = null;
    for (const e of [...held]) settleHeld(e, 'cancelled');
    await acp.close(cancelled || timedOut ? CANCEL_GRACE_MS : 2000);
    if (acp.jobMayBeOpen) rec.log('r5', 'helper still running 3 s after close: job may still be open');
  }
  const secs = Math.round((Date.now() - started) / 1000);
  const agentsChanged = (await agentConfigHash(workdir, topDir)) !== agentsBefore;
  const claudeAfter = claudeBefore && (await claudeScan(workdir, topDir));
  const claudeChanged = Boolean(claudeBefore) && claudeAfter.config !== claudeBefore.config;
  const instrChanged = claudeBefore ? changedInstructions(claudeBefore, claudeAfter, workdir) : [];

  const newLinks = claudeBefore ? changedLinks(claudeBefore, claudeAfter) : [];
  if (stoppedFor) markStopped(sessionId, job.id, stoppedFor);
  else if (agentsChanged) markStopped(sessionId, job.id, "agy's config (.agents, _agents, .agent, _agent or .gemini) changed during the job");
  else if (claudeChanged) markStopped(sessionId, job.id, "Claude Code's config (.claude or .mcp.json) changed during the job");
  else if (newLinks.length) markStopped(sessionId, job.id, 'a link was created or changed in the workdir during the job');

  let isError = false;
  let body = text.trim();
  if (failure || cancelled || timedOut) {
    isError = true;
    const why = stoppedFor
      ? `stopped by policy: ${stoppedFor}. This conversation cannot be resumed; ask again without that`
      : timedOut
        ? `timed out after ${timeoutMin} min`
        : cancelled
          ? 'cancelled'
          : failure;
    body = `[ai-bridge] Antigravity run ended without a result (${why}).` + (body ? `\n\nPartial response:\n${body}` : '');
    if (acp.stderr.trim() && failure) body += `\n\nagy stderr:\n${tail(acp.stderr)}`;
    if (/auth|sign.?in|log.?in/i.test(failure + acp.stderr)) {
      body += '\n\n[ai-bridge] Looks like agy is not signed in. The user must run `agy` once in a terminal and sign in.';
    }
  } else if (!body) {

    body = decided.denied.length
      ? '(Antigravity stopped without an answer after a denied request. To go on, call ask_antigravity again with conversation_id and say what to do instead.)'
      : '(Antigravity returned an empty response.)';
  }

  const footer = [
    `[ai-bridge] Antigravity · access ${access} · ${escapeNonAscii(model || 'default model')} · stop ${escapeNonAscii(stopReason || 'none')} · ${secs} s` +
      (sessionId && !stoppedFor && !agentsChanged && !claudeChanged && !newLinks.length ? ` · conversation_id ${escapeNonAscii(sessionId)} (pass as conversation_id to continue)` : '') +
      ` · workdir ${escapeNonAscii(workdir)}`,
  ];

  if (stoppedFor) footer.push(`[ai-bridge] The policy stop below is for ${stopCall == null ? 'no single call' : `call #${stopCall}`}.`, `[ai-bridge] STOPPED BY POLICY: ${stoppedFor}.`);
  if (readStopCall) {
    footer.push(
      `[ai-bridge] This read job was stopped at the announcement of call ${readStopCall}: read allows no commands and no writes outside the results folder. ` +
        (text.trim() ? 'The partial response above is what Antigravity wrote before the stop.' : 'Antigravity wrote no text before the stop.'),
    );
  }
  if (deniedDone.length) footer.push(`[ai-bridge] WARNING: a denied request reported its call completed (${deniedDone.slice(0, 8).join('; ')}); check git status and the files it names.`);
  if (gateNote) footer.push(gateNote);
  if (verNote) footer.push(verNote);
  if (job.codeNote) footer.push(job.codeNote);
  if (acp.jobMode === 'try' && !acp.jobLine.startsWith('job object: ok')) {
    footer.push(`[ai-bridge] WARNING: this read job ran without a job object (R5: ${acp.jobLine.replace(/^job object: /, '')}): processes Antigravity started may still be running.`);
  }
  if (acp.jobMayBeOpen) {
    footer.push('[ai-bridge] WARNING: the job object was still open 3 s after the job ended (R5): processes Antigravity started may still be running.');
  }
  if (agentsChanged) {
    footer.push(
      "[ai-bridge] WARNING: agy's config folders (.agents, _agents, .agent, _agent or .gemini) changed during this job. agy starts MCP servers and runs hooks from there as the user: review them. " +
        'This conversation cannot be resumed, and new jobs in this folder are refused while such a file is there.',
    );
  }
  if (claudeChanged) {
    footer.push(
      "[ai-bridge] WARNING: Claude Code's config (a .claude folder or .mcp.json) changed during this job. Claude Code runs hooks from .claude/settings*.json " +
        'and starts servers from .mcp.json as the user at the next session in that folder: review them before opening one there. This conversation cannot be resumed.',
    );
  }
  if (newLinks.length) {
    footer.push(
      `[ai-bridge] STOPPED: a link (junction or symlink) was created or changed in the workdir during this job: ${newLinks.slice(0, 20).map((p) => escapeNonAscii(p)).join('; ')}. ` +
        'A write the bridge allowed may have landed where the link points (outside the workdir, or in a config folder): check it and the files it reaches. This conversation cannot be resumed. Install packages (pnpm, workspaces) before a job, not in one.',
    );
  }
  if (rec.logError) footer.push(`[ai-bridge] WARNING: the job log could not be written (${escapeNonAscii(clip(rec.logError, 80))}); it is incomplete.`);
  if (instrChanged.length) footer.push(`[ai-bridge] WARNING: instruction file changed: read it before your next step: ${instrChanged.slice(0, 20).join('; ')}`);
  if (tools.size) {
    const list = [...tools.values()].slice(0, 25).map((t) => `${describeTool(t)} [${t.status ?? '?'}]`);
    footer.push(`[ai-bridge] Antigravity tool calls (${tools.size}): ${list.join('; ')}${tools.size > 25 ? '; ...' : ''}`);
    const saved = new Set();
    for (const [key, t] of tools) {
      if (t.kind !== 'edit' || t.status !== 'completed' || !RESULTS_DIR) continue;

      for (const l of toolPaths(judged(t, t, key))) if (inside(l, RESULTS_DIR, workdir)) saved.add(path.resolve(workdir, plainPath(l).path));
    }
    if (saved.size) footer.push(`[ai-bridge] Antigravity wrote to the results folder: ${[...saved].join(' ; ')}`);

    const bg = isError ? [] : [...tools.values()].filter((t) => t.kind === 'execute' && t.status === 'in_progress');
    if (bg.length) footer.push(`[ai-bridge] WARNING: commands still running when Antigravity ended its turn were stopped with it: ${bg.slice(0, 8).map(describeTool).join('; ')}. Ask for foreground runs or one longer command.`);
  }
  if (others.size) footer.push(`[ai-bridge] agy's own tools used (no permission request, logged): ${[...others].map(([n, c]) => `${n} x${c}`).join(', ')}`);
  if (decided.allowed.length || decided.denied.length || decided.held) {
    const viaControl = decided.by.control ? ` (${decided.by.control} decided through the control file)` : '';
    footer.push(
      `[ai-bridge] Permission requests: ${decided.allowed.length} allowed, ${decided.denied.length} denied, ${decided.held} held for Claude${viaControl}.` +
        (decided.denied.length ? ` Denied: ${decided.denied.slice(0, 8).join('; ')}` : '') +
        (access === 'read' && decided.denied.length ? ' (read access refuses file changes and commands; use access "edit" or "full" in a git repo).' : ''),
    );
  }
  const after = access === 'read' ? null : await gitSnapshot(workdir);
  const changed = changedFiles(before, after);
  if (changed) footer.push(`[ai-bridge] Changed files (git status): ${changed.length ? changed.slice(0, 40).join('; ') + (changed.length > 40 ? '; ...' : '') : 'none'}`);
  const unseen = access === 'read' ? [] : unseenAllowed(workdir, allowedWrites, after, topDir);
  if (unseen.length) footer.push(`[ai-bridge] Allowed edits git status does not show: ${unseen.slice(0, 40).join('; ')}${unseen.length > 40 ? '; ...' : ''}`);
  if (metaBefore && (gitMetaHash(gitDir, topDir) !== metaBefore || changed?.some((c) => /(^|[\\/ ])\.gitattributes$/.test(c)))) {
    footer.push('[ai-bridge] WARNING: .git/config, config.worktree, hooks or .gitattributes changed during this job. Review them before running any git command in this repo (hooks, fsmonitor and filters run as the user).');
  }

  if (text.length > loggedText) rec.log('text', text.slice(loggedText));
  job.summary = {
    model,
    secs,
    stopReason,
    stoppedFor,
    stopKind,
    stopCall,
    tokens,
    conversationId: sessionId,
    tools: tools.size,
    others: Object.fromEntries(others),
    allowed: decided.allowed.length,
    denied: decided.denied.length,
    held: decided.held,
    decidedBy: decided.by,
    changedFiles: changed,
    promptChars: args.prompt.length,
    resultChars: body.length,
  };
  return { text: truncate(body, MAX_CHARS) + '\n\n---\n' + footer.map((l, i) => (i ? escapeNonAscii(l) : l)).join('\n'), isError };
}

const MODEL_NOTES = [
  'Gemini 4 Neon: strong all-round model; research, reviews, hard code. Default for new Antigravity conversations.',
  'Gemini 4 Hydrogen: fast and cheap; bulk reading, simple extraction.',
  'Gemini 4 Argon: earlier flagship; still fine for long reviews and reading.',
  'Gemini 3.8 Flash: previous generation, listed by Google as leaving soon; cheap lookups. For edits use Hydrogen (mechanical) or Neon (harder), not Flash.',
  'Claude Sonnet / Opus 5.5: code edits and code review; separate quota.',
  'All of them count against the Google AI plan, Claude models included. The suffix (-low/-medium/-high) is the thinking level.',
];

const PURPOSES = ['research', 'bulk-read', 'media', 'review', 'ideas', 'edit'];
const FEEDBACK = ['used', 'partly', 'unused'];

function finishRecord(job, res) {
  const s = job.summary ?? {};
  const d = job.record.data;
  job.record.finish(
    {
      status: job.status,
      endedAt: job.endedAt,
      model: s.model || d.model,
      changedFiles: s.changedFiles ?? null,
      stopReason: s.stopReason ?? '',
      stoppedFor: s.stoppedFor ?? '',
      stopKind: s.stopKind ?? '',
      stopCall: s.stopCall ?? null,
      tokens: s.tokens ?? {},
    },
    res?.text,
  );
  job.record.log('end', `${job.status} after ${jobs.elapsed(job)} s`);
  appendUsage({
    type: 'job',
    job: job.id,
    client: d.clientName,
    session: d.sessionId,
    workdir: d.workdir,
    access: d.access,
    model: s.model || d.model || 'default',
    purpose: d.purpose,
    agy: job.agyVersion || undefined,
    title: clip(String(d.brief).split('\n')[0], 120),
    secs: jobs.elapsed(job),
    status: job.status,
    stoppedFor: s.stoppedFor || undefined,
    stopKind: s.stopKind || undefined,
    stopCall: s.stopCall ?? undefined,
    tools: s.tools ?? 0,
    allowed: s.allowed ?? 0,
    denied: s.denied ?? 0,
    held: s.held ?? 0,
    decidedBy: s.decidedBy ?? {},
    changed: s.changedFiles?.length ?? null,
    promptChars: s.promptChars ?? d.brief.length,
    resultChars: s.resultChars ?? 0,
    tokens: s.tokens ?? {},
    others: s.others && Object.keys(s.others).length ? s.others : undefined,
  });
  try {
    fs.rmSync(controlFile(job.id), { force: true });
  } catch {}
  prune();
}

function clientSessionId(meta) {
  for (const [k, v] of Object.entries(meta ?? {})) if (/session|conversation/i.test(k) && (typeof v === 'string' || typeof v === 'number')) return clip(String(v), 120);
  return '';
}

const liveLocks = new Map();

function applyControl(job) {
  const m = takeControl(job.id);
  if (!m) return;
  const rec = job.record;
  if (m.error) return rec.log('control-ignored', m.error);
  if (m.controlToken !== job.controlToken) return rec.log('control-ignored', `${m.action}: wrong controlToken`);

  job.nonces ??= new Set();
  if (m.nonce) {
    if (job.nonces.has(m.nonce)) return rec.log('control-ignored', `${m.action}: nonce ${m.nonce} already applied`);
    job.nonces.add(m.nonce);
  } else if (job.lastControl?.digest === m.digest && Date.now() - job.lastControl.t < CONTROL_REPEAT_MS) {
    job.lastControl.t = Date.now();
    return rec.log('control-ignored', `${m.action}: the same file again within ${CONTROL_REPEAT_MS / 1000} s (send a nonce to repeat on purpose)`);
  }
  job.lastControl = { digest: m.digest, t: Date.now() };
  if (job.status !== 'running' || job.isStopped?.()) return rec.log('control-ignored', `${m.action}: job is ${job.isStopped?.() ? 'stopped by policy' : job.status}`);
  if (m.action === 'allow' || m.action === 'deny') {
    if (!job.pending || job.pending.id !== m.requestId) return rec.log('control-ignored', `${m.action} ${m.requestId}: not the request held now`);
    return job.pending.decide(m.action, 'control');
  }
  if (m.action === 'steer') {
    if (!job.steer) return rec.log('control-ignored', 'steer: no live session yet');
    return job.steer(m.text, 'control');
  }
  rec.log('control', 'cancel through the control file');
  job.notes?.push('[ai-bridge] Cancel requested through the control file.');
  jobs.cancel(job.id);
}

let agyVersionP;

function agyVersion() {
  agyVersionP ??= new Promise((resolve) => {
    try {
      execFile(resolveExe('AGY_PATH', 'agy'), [...agyPrefixArgs(), '--version'], { windowsHide: true, timeout: 15_000, env: buildChildEnv({ origin: 'claude' }) }, (err, stdout) =>
        resolve(err ? '' : String(stdout).trim().split('\n')[0].slice(0, 40)),
      );
    } catch {
      resolve('');
    }
  });
  return agyVersionP;
}

function listJobs() {
  const all = [...jobs.jobs.values()];
  if (!all.length) return '[ai-bridge] No Antigravity jobs since this MCP server started.';
  return all
    .map(
      (j) =>
        `${j.id} · ${j.status} · access ${j.meta.access ?? '?'} · ${j.meta.model || 'default model'} · ${jobs.elapsed(j)} s · ${j.meta.workdir ?? ''}` +
        (j.pending ? `\n    waiting for decision: ${j.pending.text.split('\n')[0]}` : ''),
    )
    .join('\n');
}

const pollHooks = {
  list: listJobs,
  steer: (job, body) => {
    if (typeof body !== 'string' || !body.trim()) return 'steer must be non-empty text.';
    if (!job.steer) return 'this job has no live Antigravity session to steer yet; try again in a moment.';
    job.steer(body);
    return '';
  },
  decision: (job, d) => {
    if (d !== 'allow' && d !== 'deny') return 'decision must be "allow" or "deny".';
    const p = job.pending;
    if (!p) return `job ${job.id} has no request waiting for a decision.`;
    p.decide(d);
    return '';
  },
};

function getTools() {
  if (!bridgeEnabled()) return [];
  const dflt = defaultWorkdir();
  return [
    {
      name: 'ask_antigravity',
      annotations: { title: 'Ask Antigravity', openWorldHint: true },
      description:
        "Delegate a task to Google Antigravity (Gemini or Claude models on the user's Google AI plan, no Claude usage), running as a separate agent on this PC. " +
        'Use it by default for self-contained, checkable chunks that can run in parallel: current-web research, bulk reading, media (PDF, audio, video), second opinions and alternative ideas, ' +
        'and, with access "edit" or "full", a self-contained change in a git repo (one write job per repo at a time). Pass background: true to keep working while it runs. ' +
        'Not for quick work (each job starts cold, 20-40 s) or anything that needs this conversation: Antigravity cannot see it, so put everything it needs in prompt. ' +
        'Web-search tasks belong at access "read". ' +
        'access "read" (default): reads only; file changes and commands are refused' +
        (RESULTS_DIR ? `, except output files under ${RESULTS_DIR}` : '') +
        '. "edit": creates and edits files in workdir (never .git, .agents, _agents, .agent, _agent, .gemini, .claude or .mcp.json); every shell command is held for your decision, and so is anything outside workdir, so use "full" for command-heavy work. ' +
        '"full": edits and unsandboxed shell commands, no questions asked (a best-effort check of the command text refuses ones that start claude, agy or gemini). edit and full need a git work tree and are offered to Claude Code only. ' +
        `If it is still working after ~${SYNC_WAIT_S} s, or as soon as it asks for a decision, you get a job_id: use antigravity_job to wait, steer, decide or cancel. ` +
        'Never send passwords, API keys, or private personal data. ' +
        ROOTS_TEXT +
        EDIT_TEXT,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: dflt ? ['prompt'] : ['prompt', 'workdir'],
        properties: {
          prompt: {
            type: 'string',
            minLength: 1,
            description: 'Complete, self-contained task. Refer to files by path relative to workdir.',
          },
          workdir: {
            type: 'string',
            description:
              'Absolute Windows path of the folder Antigravity works in. Sandbox paths such as /sessions/... do not exist on this PC. ' +
              ROOTS_TEXT +
              (dflt ? ` Default: ${dflt}.` : ''),
          },
          access: { type: 'string', enum: ACCESS, description: 'read (default), edit or full. See the tool description.' },
          model: {
            type: 'string',
            description: 'Optional model id, e.g. gemini-4-neon-high, gemini-4-hydrogen-medium, claude-sonnet-5-5-medium. antigravity_models lists them. Omit for the default (agy\'s own, which Google changes), but pass a model on purpose. edit runs only with a model that passed the bridge live gate once (any agy version); full also needs the installed agy version gated (config/agy-gated-versions.json); other models are refused there.',
          },
          effort: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Optional thinking level (overrides the model id suffix).' },
          conversation_id: { type: 'string', description: 'Continue an earlier Antigravity session (id from a previous result footer).' },
          timeout_minutes: { type: 'integer', minimum: 1, maximum: 120, description: `Hard limit for the whole run. Default ${DEFAULT_TIMEOUT_MIN}.` },
          background: { type: 'boolean', description: 'Return the job_id at once instead of waiting; keep working and collect it with antigravity_job.' },
          purpose: { type: 'string', enum: PURPOSES, description: 'What the job is for (usage log only).' },
        },
      },
      handler: async (args, { signal, clientName, meta }) => {
        if (typeof args.prompt !== 'string' || !args.prompt.trim()) return { text: '[ai-bridge] prompt is required.', isError: true };
        const access = args.access ?? 'read';
        if (!ACCESS.includes(access)) return { text: `[ai-bridge] access must be one of ${ACCESS.join(', ')}.`, isError: true };

        let workdir;
        try {
          resolveExe('AGY_PATH', 'agy');
          checkFlagValues(args, ['model', 'effort', 'conversation_id']);
          workdir = jobWorkdir(args.workdir || defaultWorkdir(), access);
        } catch (err) {
          return { text: `[ai-bridge] ${err.message}`, isError: true };
        }
        if (access !== 'read') {
          if (!WRITE_CLIENTS.includes(String(clientName ?? '').toLowerCase())) {
            return {
              text:
                `[ai-bridge] access "${access}" is only available to Claude Code; this client reported "${clientName || '(none)'}". ` +
                'Use access "read", or from a Claude Code session use the agy-bridge-code tools for edit/full. (Allowed clients come from AGY_BRIDGE_WRITE_CLIENTS.)',
              isError: true,
            };
          }
          if ((await git(workdir, ['rev-parse', '--is-inside-work-tree']))?.trim() !== 'true') {
            return { text: `[ai-bridge] access "${access}" needs workdir inside a git work tree (so every change shows in git status); ${workdir} is not.`, isError: true };
          }
        }
        const code = codeCheck();
        if (access !== 'read' && !code.ok && !code.candidate) {
          return { text: `[ai-bridge] access "${access}" is refused: ${NOT_REVIEWED} (loaded code ${CODE_HASH.slice(0, 12)}, see config/reviewed-code.json). "read" still runs.`, isError: true };
        }
        const codeNote = code.ok
          ? ''
          : code.candidate
            ? `[ai-bridge] NOTE: code-candidate run: ${NOT_REVIEWED} (loaded code ${CODE_HASH.slice(0, 12)}); AGY_BRIDGE_CODE_CANDIDATE lets it run at ${access}.`
            : `[ai-bridge] NOTE: ${NOT_REVIEWED} (loaded code ${CODE_HASH.slice(0, 12)}). Read access ran; edit and full are refused.`;
        if (args.purpose !== undefined && !PURPOSES.includes(args.purpose)) return { text: `[ai-bridge] purpose must be one of ${PURPOSES.join(', ')}.`, isError: true };
        const topOut = (await git(workdir, ['rev-parse', '--show-toplevel']))?.trim() || '';
        if (access === 'edit') {
          const why = await plainRepoCheck(workdir);
          if (why) return { text: `[ai-bridge] Refused: access "edit" needs a plain git repo at the edit folder's root: ${escapeNonAscii(why)}.`, isError: true };
        }
        const planted = agentConfigFiles(workdir, topOut);
        if (planted.length) {
          return {
            text:
              `[ai-bridge] Refused: agy config folder or link in the workdir or up to the git top (${planted.join(' ; ')}). agy loads .agents, _agents, .agent and _agent folders (through a junction or symlink too) on the first prompt of a new or resumed session and can start MCP servers or run hooks from them as the user. ` +
              'Remove that folder or link (after reviewing it) or use another workdir.',
            isError: true,
          };
        }
        if (args.conversation_id) {
          const st = stoppedConversation(args.conversation_id);
          if (st) return { text: `[ai-bridge] conversation ${args.conversation_id} was stopped by policy (${st.reason}; job ${st.jobId}) and cannot be resumed. Start a new job without that.`, isError: true };
          if (!findAgyData(args.conversation_id)) {
            return {
              text:
                `[ai-bridge] conversation ${escapeNonAscii(args.conversation_id)} is not in the bridge's own agy store (${agyDataDir()}). Each job runs on a conversation store of its own; ` +
                "conversations from before that, or from Antigravity itself, live in agy's global store and cannot be resumed through the bridge. Start a new job.",
              isError: true,
            };
          }
        }
        const gitTopOut = access === 'read' ? '' : topOut;

        const gitTop = access === 'edit' ? realPath(editRootOf(workdir)) : gitTopOut ? realPath(gitTopOut) : null;

        if (gitTopOut && !gitTop) return { text: `[ai-bridge] Refused: cannot resolve the real path of the git top (${gitTopOut}), so the one-write-job-per-repo lock cannot be taken.`, isError: true };
        const agyVer = await agyVersion();
        const id = jobs.newId();
        if (gitTop) {

          const lock = await acquireLock(gitTop, id);
          if (!lock.ok) {
            const h = lock.holder;

            const who = h.jobId === undefined ? 'holder unknown' : `${escapeNonAscii(String(h.jobId))}, pid ${escapeNonAscii(JSON.stringify(h.pid) ?? 'unknown')}`;
            return {
              text: `[ai-bridge] Refused: another write job (${who}; lock error ${escapeNonAscii(String(h.error))}) holds this repo (${gitTopOut}). One edit/full job per git repo at a time: wait for it to end, or cancel it.`,
              isError: true,
            };
          }
        }

        const dataDir = args.conversation_id ? findAgyData(args.conversation_id) : path.join(agyDataDir(), id);
        if (!dataDir) {
          if (gitTop) releaseLock(gitTop, id);
          return { text: `[ai-bridge] conversation ${escapeNonAscii(args.conversation_id)} is no longer in the bridge's agy store (${agyDataDir()}). Start a new job.`, isError: true };
        }
        const { job, error } = jobs.start(({ signal: s, job: j }) => runJob(args, { signal: s, job: j }), { model: args.model, access, workdir }, id);
        if (error) {
          if (gitTop) releaseLock(gitTop, id);
          return { text: `[ai-bridge] ${error}`, isError: true };
        }
        job.controlToken = randomHex();
        job.agyVersion = agyVer;
        job.codeNote = codeNote;

        job.record = new JobRecord({
          controlToken: job.controlToken,
          id: job.id,
          access,
          model: args.model ?? '',
          purpose: args.purpose ?? '',
          workdir,
          gitTop,
          dataDir,
          brief: args.prompt,
          sessionId: process.env.CLAUDE_CODE_SESSION_ID ?? '',
          clientSessionId: clientSessionId(meta),
          clientName: clientName ?? '',
          serverPid: process.pid,
          startedAt: job.startedAt,
        });
        job.record.log('start', `access ${access}, model ${args.model || 'default'}, purpose ${args.purpose || '-'}, workdir ${workdir}`);
        job.record.log('client', `${clientName || '(none)'}, server pid ${process.pid}, _meta keys: ${Object.keys(meta ?? {}).join(', ') || '(none)'}`);
        const poll = setInterval(() => applyControl(job), 1000);
        poll.unref?.();
        if (gitTop) liveLocks.set(id, gitTop);
        job.promise.then((res) => {
          clearInterval(poll);
          try {
            finishRecord(job, res);
          } finally {
            if (gitTop) releaseLock(gitTop, id), liveLocks.delete(id);
          }
        });
        if (args.background === true) {
          return {
            text:
              `[ai-bridge] Started in the background (job_id: ${job.id}). Keep working; collect the result with antigravity_job {"job_id": "${job.id}"} ` +
              '(each call waits up to 55 s, wait_seconds 0 just checks). It may hold a request for your decision; antigravity_job shows it.',
            isError: false,
          };
        }
        const finished = await jobs.waitFor(job, SYNC_WAIT_S * 1000, signal);
        if (signal.aborted && !finished) jobs.cancel(job.id);
        return jobReply(jobs, job, finished, 'antigravity_job');
      },
    },
    {
      name: 'antigravity_job',
      annotations: { title: 'Antigravity job: wait, steer, decide, cancel' },
      description:
        'Manage Antigravity jobs started by ask_antigravity. Without job_id: list jobs. With job_id: wait for the result (shows progress and any request waiting for your decision), ' +
        'or also pass decision "allow"/"deny" for the held request, steer (a message queued for Antigravity: agy takes it after it finishes its current turn, it does not interrupt; to change course at once, cancel and ask again with conversation_id), or cancel.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          job_id: { type: 'string', description: 'Omit to list jobs.' },
          wait_seconds: waitSecondsSchema,
          decision: { type: 'string', enum: ['allow', 'deny'], description: 'Answer the request the job is holding.' },
          steer: { type: 'string', description: 'Extra instruction for the running job.' },
          cancel: { type: 'boolean', description: 'Stop the job.' },
          feedback: { type: 'string', enum: FEEDBACK, description: 'When you collect a result: was it used, partly used, or unused? Goes to the usage log.' },
          note: { type: 'string', description: 'Optional short reason with feedback.' },
        },
      },
      handler: async (args, { signal }) => {
        if (args.feedback === undefined) return pollHandler(jobs, 'antigravity_job', args, signal, pollHooks);
        const id = typeof args.job_id === 'string' ? args.job_id.trim() : '';
        if (!id || !FEEDBACK.includes(args.feedback)) return { text: `[ai-bridge] feedback needs job_id and one of ${FEEDBACK.join(', ')}.`, isError: true };
        appendUsage({ type: 'feedback', job: id, feedback: args.feedback, note: typeof args.note === 'string' ? clip(args.note, 300) : undefined });
        return { text: `[ai-bridge] Feedback "${args.feedback}" recorded for ${id}.`, isError: false };
      },
    },
    {
      name: 'antigravity_models',
      annotations: { title: 'Antigravity models', readOnlyHint: true },
      description: 'List the model ids ask_antigravity accepts (from `agy models`), with a line on what each family suits.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      handler: async () => {
        let exe, prefix;
        try {
          exe = resolveExe('AGY_PATH', 'agy');
          prefix = agyPrefixArgs();
        } catch (err) {
          return { text: `[ai-bridge] ${err.message}`, isError: true };
        }
        const out = await new Promise((resolve) =>
          execFile(exe, [...prefix, 'models'], { windowsHide: true, timeout: 60_000, env: buildChildEnv({ origin: 'claude' }) }, (err, stdout, stderr) =>
            resolve(err ? { err: `${err.message}\n${tail(stderr)}` } : { stdout }),
          ),
        );
        if (out.err) return { text: `[ai-bridge] agy models failed: ${out.err}`, isError: true };
        return { text: `${out.stdout.trim()}\n\n${MODEL_NOTES.join('\n')}`, isError: false };
      },
    },
  ];
}

function getInstructions() {
  if (!bridgeEnabled()) {
    return `agy-bridge is disabled in this session (AI_BRIDGE_DEPTH=${currentDepth()}): this session was started by another agent through the ai-bridge, so it must not start more agents.`;
  }
  return (
    'agy-bridge hands a task to Google Antigravity (Gemini or Claude models on the user\'s Google plan, so no Claude usage) on this PC with ask_antigravity. ' +
    'Default: when part of your task is self-contained (a brief plus paths is enough), its result can be checked, and it touches no files you are editing, ' +
    'start it with background: true and a purpose, keep working, and collect it with antigravity_job (give feedback when you do). ' +
    'Good chunks: current-web research, bulk reading, media (PDF, audio, video), a second opinion or alternative ideas, ' +
    'and (Claude Code, access "edit"/"full", git repos only) a self-contained change with a test. One write job per git repo at a time, and do not edit files you handed over until the job ends. ' +
    'Tasks that use web search run at access "read", never "full". ' +
    'Do the work yourself when it is quick (under ~5 tool calls) or needs this conversation: Antigravity does not see it. ' +
    ROOTS_TEXT +
    EDIT_TEXT
  );
}

try {
  prune();
} catch {}

startServer({
  name: NAME,
  version: VERSION,
  getInstructions,
  getTools,
  onShutdown: () => {
    jobs.cancelAll();
    killAll();
    for (const [id, top] of liveLocks) releaseLock(top, id);
  },
});
