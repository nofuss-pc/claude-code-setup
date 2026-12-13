import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JobChild } from './jobobject.mjs';

export const isWin = process.platform === 'win32';

export const BRIDGE_HOME = process.env.AI_BRIDGE_HOME
  ? path.resolve(process.env.AI_BRIDGE_HOME)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function currentDepth() {
  const n = Number.parseInt(process.env.AI_BRIDGE_DEPTH ?? '0', 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function maxDepth() {
  const n = Number.parseInt(process.env.AI_BRIDGE_MAX_DEPTH ?? '1', 10);
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

export function bridgeEnabled() {
  return currentDepth() < maxDepth();
}

export function resolveExe(envVar, baseName) {
  const fallback = path.join(os.homedir(), '.local', 'bin', isWin ? `${baseName}.exe` : baseName);
  const p = (process.env[envVar] || fallback).trim().replace(/^"(.*)"$/, '$1');
  if (!path.isAbsolute(p)) throw new Error(`${envVar} must be an absolute path (got "${p}").`);
  if (/\.(cmd|bat|ps1|sh)$/i.test(p)) {
    throw new Error(
      `${envVar} points at a script wrapper (${p}). Point it at the real executable (.exe). ` +
        'Wrappers run through a shell that re-parses prompts.',
    );
  }
  if (!fs.existsSync(p)) throw new Error(`${baseName} not found at ${p}. Install it or set ${envVar} in the MCP server env.`);
  return p;
}

export function jsonArrayEnv(name) {
  const raw = process.env[name];
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v;
  } catch {

  }
  throw new Error(`${name} must be a JSON array of strings, e.g. ["--sandbox"]`);
}

export function checkFlagValues(args, keys) {
  for (const k of keys) {
    if (args[k] !== undefined && /^\s*-/.test(String(args[k]))) throw new Error(`${k} must not start with "-" (got "${args[k]}").`);
  }
}

const API_KEY_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'];

const SESSION_EXACT = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_WORKER_EPOCH',
  'CLAUDE_PID',
  'SESSION_INGRESS_URL',
  'CLAUDE_SESSION_INGRESS_TOKEN_FILE',
]);
const SESSION_PREFIXES = ['CLAUDE_CODE_MESSAGING_', 'CLAUDE_CODE_REMOTE', 'CLAUDE_CODE_SESSION_'];

export function isSessionBindingVar(name) {
  const n = name.toUpperCase();
  return SESSION_EXACT.has(n) || SESSION_PREFIXES.some((p) => n.startsWith(p));
}

const AGY_ALLOW = new Set(
  [
    'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATH', 'PATHEXT', 'PSModulePath', 'OS', 'PROCESSOR_ARCHITECTURE',
    'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION', 'NUMBER_OF_PROCESSORS', 'COMPUTERNAME', 'USERNAME',
    'USERDOMAIN', 'USERDOMAIN_ROAMINGPROFILE', 'LOGONSERVER', 'SESSIONNAME',
    'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'ALLUSERSPROFILE', 'ProgramData',
    'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'CommonProgramFiles(x86)',
    'CommonProgramW6432', 'PUBLIC', 'DriverData', 'TEMP', 'TMP',
    'LANG', 'LC_ALL', 'TZ',
    'JAVA_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'GRADLE_USER_HOME',
  ].map((s) => s.toUpperCase()),
);

const AGY_OWN = ['AGY_BRIDGE_GEMINI_DIR'];

const SECRET_SHAPE = /KEY|TOKEN|SECRET|PASS|PWD|CRED/i;

export const ENV_PASS_VAR = 'AGY_BRIDGE_ENV_PASS';

export function parseEnvPass(raw = '') {
  const exact = new Set();
  const prefixes = [];
  const ignored = [];
  for (const t of String(raw ?? '').split(';').map((s) => s.trim())) {
    if (!t) continue;
    if (/^[A-Za-z_][A-Za-z0-9_()]*$/.test(t)) exact.add(t.toUpperCase());
    else if (/^[A-Za-z_][A-Za-z0-9_]{2,}\*$/.test(t)) prefixes.push(t.slice(0, -1).toUpperCase());
    else ignored.push(t);
  }
  return { exact, prefixes, ignored };
}

function putName(env, k, v) {
  for (const x of Object.keys(env)) if (x.toUpperCase() === k.toUpperCase()) delete env[x];
  env[k] = v;
}

function childEnv({ origin, strip = [], src = process.env }) {
  const keepKeys = src.AI_BRIDGE_KEEP_API_KEYS === '1';
  const remove = new Set([...(keepKeys ? [] : API_KEY_VARS), ...strip].map((s) => s.toUpperCase()));
  const allow = origin === 'claude';
  const knob = parseEnvPass(allow ? src[ENV_PASS_VAR] : '');
  const passes = (u) =>
    AGY_ALLOW.has(u) || knob.exact.has(u) || (keepKeys && API_KEY_VARS.includes(u)) ||
    (!SECRET_SHAPE.test(u) && (u.startsWith('AI_BRIDGE_') || knob.prefixes.some((p) => u.startsWith(p))));
  const env = {};
  const held = [];
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined || remove.has(k.toUpperCase()) || isSessionBindingVar(k)) continue;
    if (allow && !passes(k.toUpperCase())) {
      if (!AGY_OWN.includes(k.toUpperCase())) held.push(k);
      continue;
    }
    putName(env, k, v);
  }
  if (allow) {
    for (const n of AGY_OWN) {
      const k = Object.keys(src).find((x) => x.toUpperCase() === n && src[x] !== undefined);
      if (k && !remove.has(n)) putName(env, n, src[k]);
    }
  }
  putName(env, 'AI_BRIDGE_DEPTH', String(currentDepth() + 1));
  putName(env, 'AI_BRIDGE_ORIGIN', origin);
  return { env, held, knob };
}

export function buildChildEnv(opts) {
  return childEnv(opts).env;
}

export function childEnvNote(opts) {
  if (opts.origin !== 'claude') return '';
  const { held, knob } = childEnv(opts);
  const names = [...held].sort((a, b) => a.localeCompare(b));
  const entries = [...knob.exact, ...knob.prefixes.map((p) => `${p}*`)];
  return (
    `held back ${names.length} name(s)${names.length ? `: ${names.slice(0, 500).join(', ')}${names.length > 500 ? `, +${names.length - 500} more` : ''}` : ''}` +
    `; ${ENV_PASS_VAR}: ${entries.length ? entries.join(';') : 'not set'}` +
    (knob.ignored.length ? `; ignored knob entries: ${knob.ignored.map((t) => JSON.stringify(t.slice(0, 40))).join(', ')}` : '')
  ).replace(/[\r\n]+/g, ' ');
}

function canon(p) {
  let r = path.resolve(p);
  try {
    r = fs.realpathSync.native(r);
  } catch {

  }
  r = r.replace(/[\\/]+$/, '');

  return isWin ? r.replace(/[A-Z]+/g, (x) => x.toLowerCase()) : r;
}

export function isInside(child, parent) {
  const c = canon(child);
  const p = canon(parent);
  if (c === p) return true;
  const sep = isWin ? '\\' : '/';
  return c.startsWith(p.endsWith(sep) ? p : p + sep);
}

export const samePath = (a, b) => canon(a) === canon(b);

export function parseRoots(envVar) {
  return (process.env[envVar] || '')
    .split(';')
    .map((s) => s.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
    .map((s) => path.resolve(s));
}

export function checkWorkdir(dir, { roots, label }) {
  if (typeof dir !== 'string' || !dir.trim()) throw new Error('workdir is required.');
  if (!roots.length) throw new Error(`no allowed folders are set for ${label}, so the job is refused: set AGY_BRIDGE_ROOTS (agy-bridge) or CLAUDE_BRIDGE_ROOTS (claude-bridge) to the folders it may work in.`);
  const raw = dir.trim().replace(/^"(.*)"$/, '$1');
  if (isWin && /^\/(?!\/)/.test(raw)) {
    throw new Error(
      `workdir "${raw}" is a Linux-style path. If you are running in a sandbox (for example Cowork), ` +
        `that path does not exist on this Windows PC. Use a Windows path${roots.length ? ' under: ' + roots.join(' ; ') : ''}.`,
    );
  }
  if (!path.isAbsolute(raw)) throw new Error(`workdir must be an absolute path (got "${raw}").`);
  const resolved = path.resolve(raw);
  let st;
  try {
    st = fs.statSync(resolved);
  } catch {
    throw new Error(`workdir does not exist: ${resolved}`);
  }
  if (!st.isDirectory()) throw new Error(`workdir is not a folder: ${resolved}`);

  const real = canon(resolved);
  if (path.parse(real).root.replace(/[\\/]+$/, '') === real || path.parse(resolved).root.replace(/[\\/]+$/, '') === resolved.replace(/[\\/]+$/, '')) {
    throw new Error(`Refusing to run ${label} at a drive root (${resolved}). Pick a project folder.`);
  }
  if (canon(resolved) === canon(os.homedir())) {
    throw new Error(`Refusing to run ${label} in the whole home folder (${resolved}). Pick a project folder.`);
  }
  if (isInside(resolved, BRIDGE_HOME)) {
    throw new Error(`Refusing to run ${label} inside the bridge's own folder (${BRIDGE_HOME}).`);
  }
  if (!roots.some((r) => isInside(resolved, r))) {
    throw new Error(`workdir ${resolved} is outside the allowed roots: ${roots.join(' ; ')}`);
  }
  return resolved;
}

export function killTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (isWin) {
    execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {

      }
    }
    setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {

      }
    }, 3000).unref();
  }
}

const live = new Set();
export function killAll() {
  for (const c of live) killTree(c);
}

export function track(child) {
  live.add(child);
  child.on('close', () => live.delete(child));
  child.on('error', () => live.delete(child));
}

export function runProcess({ exe, args, cwd, env, stdin, timeoutMs, signal, onStdoutLine, maxStderr = 64_000, jobObject = '', workerName = 'worker' }) {
  return new Promise((resolve, reject) => {
    const job = jobObject && isWin ? new JobChild(workerName, jobObject) : null;
    if (job) {
      job.stderr = '';
      job.startHelper();
    }
    let child;
    try {
      child = spawn(exe, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: !isWin,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      job?.endHelper();
      return reject(err);
    }
    live.add(child);
    if (job) {
      job.child = child;
      child.on('exit', () => (job.childExited = true));
      child.on('error', () => (job.childExited = true));
    }
    const joined = job ? job.joinJob().then(() => true, () => false) : Promise.resolve(true);

    let stdout = '';
    let stderr = '';
    let pending = '';
    let timedOut = false;
    let aborted = false;

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (onStdoutLine) {
        pending += chunk;
        let nl;
        while ((nl = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, nl).replace(/\r$/, '');
          pending = pending.slice(nl + 1);
          if (line.trim()) onStdoutLine(line);
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > maxStderr) stderr = stderr.slice(-maxStderr);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      killTree(child);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', (err) => {
      clearTimeout(timer);
      live.delete(child);
      job?.endHelper();
      reject(err);
    });
    child.on('close', async (code, sig) => {
      clearTimeout(timer);
      live.delete(child);
      signal?.removeEventListener?.('abort', onAbort);
      if (onStdoutLine && pending.trim()) onStdoutLine(pending.replace(/\r$/, ''));
      let jobMayBeOpen = false;
      if (job) {
        await joined;
        jobMayBeOpen = !(await job.endHelper());
      }
      const jobLine = job?.jobLine ?? '';
      resolve({ code, signal: sig, stdout, stderr, timedOut, aborted, jobLine, jobRefused: job?.jobMode === 'required' && !jobLine.startsWith('job object: ok'), jobMayBeOpen });
    });

    child.stdin.on('error', () => {});

    joined.then((ok) => {
      if (!ok) return;
      if (stdin !== undefined) child.stdin.write(stdin, 'utf8');
      child.stdin.end();
    });
  });
}

export function tail(s, n = 1500) {
  if (!s) return '';
  const t = s.trim();
  return t.length > n ? '…' + t.slice(-n) : t;
}

export function clampInt(v, min, max, dflt) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

export function truncate(text, maxChars) {
  if (!text || text.length <= maxChars) return text || '';
  return text.slice(0, maxChars) + `\n\n[ai-bridge] Output truncated at ${maxChars} characters (of ${text.length}).`;
}
