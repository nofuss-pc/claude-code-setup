import fs from 'node:fs';
import path from 'node:path';

const isWin = process.platform === 'win32';
export const ACCESS = ['read', 'edit', 'full'];

export function clip(s, n) {
  const v = String(s).replace(/\s+/g, ' ').trim();
  return v.length > n ? v.slice(0, n - 3) + '...' : v;
}

export const escapeNonAscii = (s) => String(s).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
const hasNonAscii = (s) => /[^\x00-\x7f]/.test(s);

export const locationPaths = (tc) => (Array.isArray(tc?.locations) ? tc.locations : []).map((l) => l?.path).filter((p) => typeof p === 'string' && p);

export const commandLines = (tc) => [
  ...new Set(
    [tc.args, tc.rawInput]
      .flatMap((o) => valuesOf(o, 'commandline'))
      .filter((v) => v != null)
      .map(String)
      .concat(Array.isArray(tc.commands) ? tc.commands.map(String) : [])
      .filter(Boolean),
  ),
];

export function describeTool(tc) {
  const cmds = commandLines(tc);
  const where = locationPaths(tc);
  let s = `${tc.kind ?? 'other'} "${clip(tc.title ?? tc.name ?? 'tool', 80)}"`;
  if (cmds.length) s += cmds.map((c, i) => ` ${i ? 'other command' : 'command'}=${JSON.stringify(clip(c, 160))}`).join('');
  else if (where.length) s += ` path=${where.slice(0, 3).join(', ')}`;

  const id = identityParts(tc);
  if (mcpCall(tc) || id.server.length || id.tool.length || id.args.length) {
    const show = (vs, n) => (vs.length ? vs.map((v) => JSON.stringify(clip(typeof v === 'string' ? v : JSON.stringify(v), n))).join(' | ') : '?');
    s += ` server=${show(id.server, 80)} tool=${show(id.tool, 80)} arguments=${id.args.length ? id.args.map((v) => clip(typeof v === 'string' ? v : JSON.stringify(v) ?? '', 300)).join(' | ') : '(none)'}`;
  }
  if (id.dup.length) s += ` (duplicate keys: ${id.dup.join(', ')})`;
  if (id.multi.length) s += ` (two different values reported for: ${id.multi.join(', ')})`;
  if (id.bypass) s += ' (outside the sandbox)';
  if (toolPaths(tc).some(hasNonAscii)) s += ' (path contains non-ASCII characters)';
  return escapeNonAscii(s);
}

export const toolInput = (tc) => ({ ...(tc.args && typeof tc.args === 'object' ? tc.args : {}), ...(tc.rawInput && typeof tc.rawInput === 'object' ? tc.rawInput : {}) });

const foldKey = (k) => k.toLowerCase().replaceAll('ſ', 's');
const valuesOf = (o, key) => (o && typeof o === 'object' ? Object.keys(o).filter((x) => foldKey(x) === key).map((k) => o[k]) : []);

export const DRIVER_FIELDS = ['ownPaths', 'commands', 'kinds', 'names', 'actions', 'idents', 'targets', 'servers', 'tools', 'mcpArgs', 'dups', 'multi', 'bypass', 'movePaths'];

const IDENTITY_KEYS = ['servername', 'toolname', 'arguments'];
const DUP_KEYS = IDENTITY_KEYS.concat('action', 'commandline', 'bypasssandbox');
const distinct = (vs) => [...new Map(vs.filter((v) => v != null).map((v) => [JSON.stringify(v), v])).values()];

export function identityParts(tc) {
  const objs = [tc?.args, tc?.rawInput].filter((o) => o && typeof o === 'object');
  const kept = (k) => (Array.isArray(tc?.[k]) ? tc[k] : []);
  const all = (key, more = []) => distinct(objs.flatMap((o) => valuesOf(o, key)).concat(more));
  const dup = [...new Set(objs.flatMap((o) => DUP_KEYS.filter((k) => valuesOf(o, k).length > 1)).concat(kept('dups').map(String)))];
  const server = all('servername', kept('servers'));
  const tool = all('toolname', kept('tools'));

  const multi = [...new Set(DUP_KEYS.filter((k) => ({ servername: server, toolname: tool })[k]?.length > 1 || all(k).length > 1).concat(kept('multi').map(String)))];
  const bypass = tc?.bypass === true || objs.some((o) => valuesOf(o, 'bypasssandbox').includes(true));
  return { server, tool, args: all('arguments', kept('mcpArgs')), bypass, dup, multi };
}

export function callIdentity(tc) {
  const p = identityParts(tc);
  const target = p.server.length || p.tool.length ? JSON.stringify([p.server, p.tool]) : '';
  const full = target || p.args.length || p.bypass ? JSON.stringify([p.server, p.tool, p.args, p.bypass]) : '';
  return { target, full };
}

export const mcpCall = (tc) => toolNames(tc).includes('call_mcp_tool') || /^mcp tool\b/i.test(String(tc.title ?? '').trim());

const nestedArgs = (o) =>
  valuesOf(o, 'arguments').flatMap((v) => {
    if (typeof v === 'string') {
      try {
        v = JSON.parse(v);
      } catch {
        return [];
      }
    }
    return v && typeof v === 'object' && !Array.isArray(v) ? [v] : [];
  });

export const PATH_FORM_DENY = 'use a plain path inside the work folder';
const DEVICE = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$|clock\$)$/i;

export function plainPath(raw) {
  const no = (why) => ({ ok: false, path: '', why });
  let s = String(raw ?? '');
  if (!s) return no('empty path');
  if (s.includes('%')) return no('percent sign');
  if (/^file:/i.test(s)) return no('file: URI');
  if (/[\x00-\x1f\x7f]/.test(s)) return no('NUL or control character');
  if (!isWin) return { ok: true, path: s, why: '' };
  s = s.replaceAll('/', '\\');
  if (/^\\[A-Za-z]:\\/.test(s)) s = s.slice(1);
  let rest = s;
  const drive = /^[A-Za-z]:(.*)$/s.exec(s);
  if (drive) {
    if (!drive[1].startsWith('\\')) return no('drive-relative path');
    rest = drive[1];
  } else if (s.startsWith('\\')) return no(s.startsWith('\\\\') ? 'UNC or device path' : 'rooted path without a drive');
  for (const c of rest.split('\\')) {
    if (!c || c === '.' || c === '..') continue;
    if (c.includes(':')) return no('a colon after the drive (stream)');
    if (/[<>"|?*]/.test(c)) return no('wildcard character');
    if (/[. ]$/.test(c)) return no('trailing dot or space');
    if (DEVICE.test(c.replace(/\..*$/s, '').trimEnd())) return no('reserved device name');
  }
  return { ok: true, path: s, why: '' };
}

const PATH_ARG = /(path|file|dir|directory|destination|source|target)s?$/i;

const replaceText = (o, k, tc) => {
  if (foldKey(k) !== 'target') return false;
  const top = [tc.args, tc.rawInput];
  if (!top.includes(o)) return false;
  const p = distinct(top.flatMap((x) => valuesOf(x, 'path')));
  return valuesOf(o, 'replacement').length > 0 && p.length === 1 && typeof p[0] === 'string' && !toolActions(tc).length;
};

export function toolPaths(tc, nested = true) {

  const top = [tc.args, tc.rawInput];
  const fromArgs = top.flatMap((o) => [o, ...(nested ? nestedArgs(o) : [])]).flatMap((o) =>
    Object.entries(o && typeof o === 'object' ? o : {})
      .filter(([k]) => PATH_ARG.test(foldKey(k)) && !replaceText(o, k, tc))
      .flatMap(([, v]) => (Array.isArray(v) ? v : [v]))
      .filter((v) => typeof v === 'string'),
  );
  return [...new Set([...locationPaths(tc), ...fromArgs])];
}

export function badPathForm(tc, base) {
  for (const p of toolPaths(tc)) {
    const q = plainPath(p);
    if (!q.ok) return `${q.why}: ${escapeNonAscii(JSON.stringify(p))}`;
    if (!realPath(q.path, base)) return `does not resolve: ${escapeNonAscii(JSON.stringify(p))}`;
  }
  return '';
}

export const noWritePath = (tc) => Boolean(writeKind(tc)) && !(Array.isArray(tc.ownPaths) ? tc.ownPaths : toolPaths(tc, false)).length;

export function realPath(p, base = process.cwd()) {
  const out = realPathCase(p, base);
  return isWin ? asciiLower(out) : out;
}

export function realPathCase(p, base = process.cwd(), hops = 0) {
  let head = path.resolve(base, String(p ?? ''));
  const rest = [];

  const present = (q) => {
    try {
      return Boolean(fs.lstatSync(q));
    } catch (e) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return false;
      throw e;
    }
  };
  try {
    while (!present(head)) {
      const up = path.dirname(head);
      if (up === head) return '';
      rest.unshift(path.basename(head));
      head = up;
    }
  } catch {
    return '';
  }
  try {
    head = fs.realpathSync.native(head);
  } catch {

    if (hops >= 16) return '';
    try {
      if (!fs.lstatSync(head).isSymbolicLink()) return '';

      const q = plainPath(fs.readlinkSync(head).replace(/^\\\\\?\\(?=[A-Za-z]:)/, ''));

      if (!q.ok || q.path.split(/[\\/]/).includes('..')) return '';
      const target = q.path;
      const parent = realPathCase(path.dirname(head), base, hops + 1);
      return parent ? realPathCase(path.join(path.resolve(parent, target), ...rest), base, hops + 1) : '';
    } catch {
      return '';
    }
  }
  return path.join(head, ...rest).replace(/[\\/]+$/, '') || head;
}

export const asciiLower = (s) => s.replace(/[A-Z]+/g, (x) => x.toLowerCase());
const folds = (s) => [...new Set([asciiLower(s), s.toLowerCase(), s.toUpperCase().toLowerCase()])];

export function canonical(p, base) {
  const q = plainPath(p);
  return q.ok ? realPath(q.path, base) : '';
}

export function inside(p, dir, base) {
  if (!dir) return false;
  const q = plainPath(p);
  const a = q.ok ? realPathCase(q.path, base) : '';
  const b = realPathCase(dir);
  if (!a || !b) return false;
  return under(a, b);
}

export function throughLink(p, workdir, alias = '') {
  const q = plainPath(p);
  if (!q.ok || !workdir) return true;
  const lex = path.resolve(workdir, q.path);
  const wdReal = realPathCase(workdir);
  if (!wdReal) return true;

  const rel = [path.resolve(workdir), wdReal, ...(alias ? [path.resolve(alias)] : [])].map((w) => relUnder(lex, w)).find((r) => r !== null);
  if (rel === undefined) return true;

  try {
    fs.lstatSync(wdReal);
  } catch {
    return false;
  }
  let cur = wdReal;
  for (const c of rel ? rel.split(path.sep) : []) {
    const next = path.join(cur, c);
    let st;
    try {
      st = fs.lstatSync(next);
    } catch (e) {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') break;
      return true;
    }
    if (st.isSymbolicLink()) return true;
    cur = next;
  }

  try {
    return fs.realpathSync.native(cur) !== cur;
  } catch {
    return true;
  }
}

const lexical = (p, base) => {
  const q = plainPath(p);
  return q.ok ? path.resolve(base || process.cwd(), q.path) : p;
};

function relUnder(a, dir) {
  const d = dir.replace(/[\\/]+$/, '');
  if (asciiLower(a) === asciiLower(d)) return '';
  return asciiLower(a).startsWith(asciiLower(d) + path.sep) ? a.slice(d.length + 1) : null;
}

export function hardLinked(p, base) {

  const q = plainPath(p);
  const real = q.ok ? realPathCase(q.path, base) : '';
  if (!real) return 0;
  try {
    const st = fs.lstatSync(real);
    return st.isFile() && st.nlink > 1 ? st.nlink : 0;
  } catch {
    return 0;
  }
}

const under = (a, b) => a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);

export function nearInside(p, dir, base) {
  if (!dir) return false;
  const a = canonical(p, base);
  const b = realPath(dir);
  if (!a || !b) return false;
  return folds(a).some((x) => folds(b).some((y) => under(x, y)));
}

export const AGENT_CLI = /(^|[\s;&|(){},'"`/\\])(claude|agy|gemini)(\.exe|\.cmd|\.ps1|\.bat|\.com)?(?=$|[\s;&|(){},'"`<>])/i;

export const BANNED_TOOLS = ['schedule', 'invoke_subagent', 'swarm', 'run_workflow', 'send_message'];

const BANNED_ACTIONS = { manage_task: ['send_input'] };

const KNOWN_KINDS = new Set(['read', 'edit', 'delete', 'move', 'execute', 'search']);

const KIND_RANK = { execute: 5, move: 4, delete: 3, edit: 2, read: 0, search: 0 };
const rank = (k) => (k == null ? -1 : KIND_RANK[k] ?? 1);
export const stricterKind = (a, b) => (rank(b) > rank(a) ? b : a);

const titleName = (tc) => {
  const t = String(tc.title ?? '').trim().replace(/^run\s+/i, '');

  const word = KNOWN_KINDS.has(tc.kind) ? /^[A-Za-z_][\w-]*(?=\s|$)/ : /^[A-Za-z_][\w-]*/;
  return (word.exec(t)?.[0] ?? t).toLowerCase();
};

export function toolNames(tc) {
  const n = typeof tc?.name === 'string' ? tc.name.trim().toLowerCase() : '';
  return [...new Set([n, tc ? titleName(tc) : '', ...(Array.isArray(tc?.names) ? tc.names.map(String) : [])].filter(Boolean))];
}

export function toolActions(tc) {
  const own = [tc?.args, tc?.rawInput].flatMap((o) => valuesOf(o, 'action')).filter((v) => v != null).map((v) => String(v).trim().toLowerCase());
  return [...new Set([...own, ...(Array.isArray(tc?.actions) ? tc.actions.map(String) : [])].filter(Boolean))];
}

export function otherTool(tc) {
  if (KNOWN_KINDS.has(tc.kind)) return '';
  return (typeof tc.name === 'string' && tc.name.trim().toLowerCase()) || toolNames(tc)[0] || 'unknown';
}

export function bannedTool(tc) {
  const names = toolNames(tc);
  const hit = names.find((n) => BANNED_TOOLS.includes(n));
  if (hit) return hit;

  for (const a of toolActions(tc)) {
    const tool = names.find((n) => BANNED_ACTIONS[n]?.includes(a));
    if (tool) return `${tool} ${a}`;
  }
  return '';
}

export const HARMLESS_TOOLS = ['manage_task', 'manage_subagents', 'define_subagent', 'list_resources', 'ask_question'];
const ASKED_KINDS = ['read', 'search', 'edit', 'delete', 'move', 'execute'];

export function unknownTool(tc) {

  const kinds = Array.isArray(tc.kinds) && tc.kinds.length ? tc.kinds : [tc.kind];
  if (kinds.every((k) => ASKED_KINDS.includes(k))) return '';
  const names = toolNames(tc);
  if (!names.length) return 'unknown';
  return names.find((n) => !HARMLESS_TOOLS.includes(n)) ?? '';
}

const GIT_PARTS = new Set(['.git']);

export const AGENT_DIRS = ['.agents', '_agents', '.agent', '_agent'];
const AGENT_PARTS = new Set([...AGENT_DIRS, '.gemini']);
export const CLAUDE_PARTS = new Set(['.claude', '.mcp.json']);
const parts = (real) => real.split(/[\\/]+/).slice(1).flatMap(folds);

const ntfsFold = (c) => c.replace(/:.*$/s, '').replace(/[. ]+$/, '');

function lexParts(p, base) {
  const q = plainPath(p);
  if (!q.ok) return [];
  const lex = path.resolve(base ?? process.cwd(), q.path);
  const comps = lex.split(/[\\/]+/).filter(Boolean);
  const out = [];
  let dir = isWin ? comps.shift() + path.sep : path.sep;
  for (const c of comps) {
    const long = c.includes('~') ? longName(dir, c) : c;
    out.push(...folds(ntfsFold(long)), ...folds(ntfsFold(c)));
    dir = path.join(dir, long);
  }
  return out;
}

function longName(dir, short) {
  try {
    const id = fs.lstatSync(path.join(dir, short), { bigint: true }).ino;
    for (const n of fs.readdirSync(dir)) if (fs.lstatSync(path.join(dir, n), { bigint: true }).ino === id) return n;
  } catch {}
  return short;
}

export const protectedName = (name) => folds(ntfsFold(String(name))).some((x) => GIT_PARTS.has(x) || AGENT_PARTS.has(x) || CLAUDE_PARTS.has(x));

export function protectedKind(p, o = {}) {
  const real = canonical(p, o.workdir);
  if (!real) return 'path-form';
  const ps = [...parts(real), ...lexParts(p, o.workdir)];
  if (ps.some((c) => GIT_PARTS.has(c)) || [o.gitDir, o.gitCommonDir].some((d) => d && nearInside(p, d, o.workdir))) return 'git';
  if (ps.some((c) => AGENT_PARTS.has(c))) return 'agent-config';
  if (ps.some((c) => CLAUDE_PARTS.has(c))) return 'claude-config';
  return '';
}

export function policy(access, tc, o = {}) {
  const cmds = commandLines(tc);

  if ((ranCommand(tc) || cmds.length) && (cmds.length ? cmds : [String(tc.title ?? '')]).some((c) => AGENT_CLI.test(c))) return 'deny-agent';
  const paths = toolPaths(tc);
  if (badPathForm(tc, o.workdir) || noWritePath(tc)) return 'deny-path-form';

  const namesState = (c) => /\.ai-bridge/i.test(c) || folds(c).some((x) => folds(o.stateDir).some((y) => x.includes(y)));
  if (access !== 'full' && o.stateDir && (paths.some((p) => nearInside(p, o.stateDir, o.workdir)) || cmds.some(namesState))) return 'deny-state';

  if (!['read', 'search'].includes(tc.kind)) {
    const kinds = paths.map((p) => protectedKind(p, o));
    if (kinds.includes('git')) return 'deny-git';
    if (kinds.includes('agent-config')) return 'deny-agent-config';
    if (kinds.includes('claude-config')) return 'deny-claude-config';
  }

  const idp = identityParts(tc);
  if (idp.dup.length || idp.multi.length) return access === 'read' ? 'deny' : 'hold';

  if (access !== 'full' && writeKind(tc) && paths.some((p) => hardLinked(p, o.workdir))) return 'deny-hard-link';

  if (access === 'read' && tc.kind === 'edit' && !cmds.length && paths.length && paths.every((p) => inResults(p, o))) return 'allow';
  if (access === 'read') return 'deny';
  if (access === 'full') return 'allow';

  if (writeKind(tc) === 'move' && new Set(paths.map((p) => canonical(p, o.workdir))).size < 2) return 'hold';

  if (WRITE_KINDS.includes(tc.kind) && !cmds.length && o.workdir && paths.length && paths.every((p) => inside(p, o.workdir, o.workdir) && !throughLink(p, o.workdir, o.workdirAs))) return 'allow';
  if (tc.kind === 'execute' && !writeKind(tc) && !identityParts(tc).bypass && o.allowSandboxed !== false) return 'allow';
  return 'hold';
}

const WRITE_KINDS = ['edit', 'delete', 'move'];

export const ranCommand = (tc) => tc?.kind === 'execute' || (Array.isArray(tc?.kinds) && tc.kinds.includes('execute'));

export const writeKind = (tc) => {
  const ks = new Set([...(Array.isArray(tc?.kinds) ? tc.kinds : []), tc?.kind]);
  return ['move', 'delete', 'edit'].find((k) => ks.has(k)) ?? '';
};

export function protectedWriteViolation(access, tc, o) {

  if (['read', 'search'].includes(tc.kind)) return '';
  const bad = badPathForm(tc, o.workdir);
  if (bad) return `named a path the bridge does not accept (${bad})`;
  for (const p of toolPaths(tc)) {
    const s = escapeNonAscii(p);
    if (access !== 'full' && o.stateDir && nearInside(p, o.stateDir, o.workdir)) return `wrote into the bridge state folder (${s})`;
    const k = protectedKind(p, o);
    if (k === 'git') return `wrote inside a .git folder (${s})`;
    if (k === 'agent-config') return `wrote into agy's config (.agents, _agents, .agent, _agent or .gemini: ${s})`;
    if (k === 'claude-config') return `wrote into Claude Code's config (.claude or .mcp.json: ${s})`;
  }
  return '';
}

export function unaskedWriteViolation(access, tc, o) {
  const v = protectedWriteViolation(access, tc, o);
  const wk = writeKind(tc);
  if (v || !wk || access === 'full') return v;
  const paths = toolPaths(tc);

  const mp = Array.isArray(tc.movePaths) ? tc.movePaths : paths;
  if (access === 'edit' && wk === 'move' && new Set(mp.map((p) => canonical(p, o.workdir))).size < 2) return `moved naming fewer than two distinct paths (${mp.map(escapeNonAscii).join(', ')})`;
  for (const p of paths) {

    const names = hardLinked(p, o.workdir);
    if (names) return `wrote to a hard-linked file (${names} names: ${escapeNonAscii(p)})`;
    if (access === 'read' && wk === 'edit' && tc.kind === 'edit' && inResults(p, o)) continue;

    if (access === 'read') return `wrote at read access, outside the results folder (${escapeNonAscii(p)})`;
    if (!inside(p, o.workdir, o.workdir)) return `wrote outside the workdir (${escapeNonAscii(p)})`;
    if (throughLink(p, o.workdir, o.workdirAs)) return `wrote through a link (${escapeNonAscii(p)}, really ${escapeNonAscii(canonical(p, o.workdir) || '?')})`;
  }
  return '';
}

const inResults = (p, o) => Boolean(o.resultsDir) && inside(p, o.resultsDir, o.workdir) && !throughLink(lexical(p, o.workdir), o.resultsDir);

export function readEarlyStop(tc, o) {
  if (ranCommand(tc) || commandLines(tc).length) return `announced a command at read access (${describeTool(tc)})`;
  const wk = writeKind(tc);
  const out = wk ? toolPaths(tc).find((p) => !(wk === 'edit' && tc.kind === 'edit' && inResults(p, o))) : undefined;
  return out ? `announced a write at read access that is not an edit in the results folder (${escapeNonAscii(out)})` : '';
}

export function unaskedReadViolation(access, tc, o) {
  if (access === 'full' || !o.stateDir || !['read', 'search'].includes(tc.kind)) return '';
  const bad = badPathForm(tc, o.workdir);
  if (bad) return `read through a path the bridge does not accept (${bad})`;
  const p = toolPaths(tc).find((x) => nearInside(x, o.stateDir, o.workdir));
  return p ? `read the bridge state folder (${escapeNonAscii(p)})` : '';
}

export function agentConfigFiles(workdir, gitTop = '') {
  const dirs = [];
  let d = path.resolve(workdir);
  const top = gitTop ? path.resolve(gitTop).toLowerCase() : '';
  for (;;) {
    dirs.push(d);
    if (!top || d.toLowerCase() === top) break;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  const found = [];
  for (const dir of dirs) {
    for (const n of agentDirsIn(dir)) {
      try {
        const p = path.join(dir, n);

        if (fs.lstatSync(p).isSymbolicLink() || fs.readdirSync(p).length) found.push(p);
      } catch {}
    }
  }
  return found;
}

export function agentDirsIn(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => folds(ntfsFold(n)).some((x) => AGENT_DIRS.includes(x)));
  } catch {}
  return [...names, ...AGENT_DIRS.filter((a) => !names.some((n) => n.toLowerCase() === a))];
}

const PREAMBLE = {
  read: (resultsDir) =>
    `This is a read-only task: no shell commands and no file writes${resultsDir ? ' outside the results folder' : ''}; an attempt ends this job. ` +
    (resultsDir ? `If the task asks you to save output, write it with write_file under ${resultsDir} (subfolders are fine). ` : ''),
  edit: () => 'You may create and edit files inside the workdir, except .git, .agents, _agents, .agent, _agent, .gemini and .claude folders and .mcp.json files. Shell commands, and anything outside the workdir, need approval from Claude and may be refused. ',
  full: () => 'You may create and edit files and run shell commands as needed for the task. Keep changes inside the workdir unless the task says otherwise. ',
};

export function preamble(access, { depth = 1, resultsDir = '' } = {}) {
  return (
    `[ai-bridge sub-agent task from Claude, depth ${depth}, access ${access}]\n` +
    'You were called by another AI agent (Claude) through a local bridge on this PC. ' +
    'Do the task below and return your findings as plain text. ' +
    PREAMBLE[access](resultsDir) +
    'Do not try to contact Claude or start other agents. Rule: using schedule, invoke_subagent, swarm, run_workflow, send_message or manage_task send_input stops this job. ' +
    "If you see a better approach, a risk, or something the brief missed, add a short 'Ideas' section at the end.\n\n"
  );
}
