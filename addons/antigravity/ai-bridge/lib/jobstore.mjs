import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const RECORD_VERSION = 1;
export const JOB_ID = /^agy-[0-9a-f]{8}$/;
export const HEX32 = /^[0-9a-f]{32}$/;
export const CONTROL_MAX_BYTES = 8192;
export const CONTROL_ACTIONS = ['allow', 'deny', 'steer', 'cancel'];
const WRITE_EVERY_MS = 2000;
const HEARTBEAT_MS = 10_000;
const LOG_CAP = 1 << 20;
const BRIEF_CAP = 4096;
export const STALE_MS = 60_000;

export function stateDir() {
  return process.env.AI_BRIDGE_STATE_DIR ? path.resolve(process.env.AI_BRIDGE_STATE_DIR) : path.join(os.homedir(), '.ai-bridge');
}
export const jobsDir = () => path.join(stateDir(), 'jobs');
export const controlDir = () => path.join(stateDir(), 'control');
export const locksDir = () => path.join(stateDir(), 'locks');

export const agyDataDir = () => path.join(stateDir(), 'agy-data');

const CONVERSATION_ID = /^[A-Za-z0-9-]{1,64}$/;

export const STORE_NAME = /^agy-[0-9a-f]{8}$/;

export function findAgyData(id) {
  if (!CONVERSATION_ID.test(String(id ?? ''))) return '';
  let best = '';
  let bestT = -1;
  let names = [];
  try {
    names = fs.readdirSync(agyDataDir());
  } catch {}
  let root = '';
  try {
    root = fs.realpathSync.native(agyDataDir());
  } catch {
    return '';
  }
  for (const n of names) {
    if (!STORE_NAME.test(n)) continue;
    try {

      const store = path.join(agyDataDir(), n);
      const db = path.join(store, 'conversations', `${id}.db`);
      if (!samePath(fs.realpathSync.native(store), path.join(root, n)) || !samePath(fs.realpathSync.native(path.dirname(db)), path.join(root, n, 'conversations')) || !samePath(fs.realpathSync.native(db), path.join(root, n, 'conversations', `${id}.db`))) continue;
      const t = fs.statSync(db).mtimeMs;
      if (t > bestT) (best = store), (bestT = t);
    } catch {}
  }
  return best;
}
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
export const jobFile = (id, ext = '.json') => path.join(jobsDir(), id + ext);
export const controlFile = (id) => path.join(controlDir(), id + '.json');
export const randomHex = () => randomBytes(16).toString('hex');

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export class JobRecord {
  constructor(fields) {
    this.data = { v: RECORD_VERSION, pid: process.pid, status: 'running', pending: null, tools: 0, recentTools: [], textTail: '', ...fields };
    this.data.brief = String(fields.brief ?? '').slice(0, BRIEF_CAP);
    this.data.heartbeat = Date.now();
    this.lastBeat = 0;
    this.logBytes = 0;
    this.lastWrite = 0;
    this.dirty = true;
    try {
      fs.mkdirSync(jobsDir(), { recursive: true });
    } catch {}
    this.flush();
    this.timer = setInterval(() => this.tick(), 500);
    this.timer.unref?.();
  }

  get id() {
    return this.data.id;
  }

  update(patch, force = false) {
    Object.assign(this.data, patch);
    this.dirty = true;
    if (force || performance.now() - this.lastWrite >= WRITE_EVERY_MS) this.flush();
  }

  tick() {
    if (this.finished) {

      this.flush();
      if (!this.dirty) clearInterval(this.timer);
      return;
    }

    const now = performance.now();
    if ((this.dirty && now - this.lastWrite >= WRITE_EVERY_MS) || now - this.lastBeat >= HEARTBEAT_MS) this.flush();
  }

  flush() {
    this.data.heartbeat = Date.now();
    try {
      writeAtomic(jobFile(this.id), JSON.stringify(this.data, null, 1));
      this.dirty = false;

      this.lastBeat = this.lastWrite = performance.now();
    } catch {}
  }

  log(event, text = '') {
    if (this.logBytes >= LOG_CAP) return;

    const safe = String(text).replace(/\r\n/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    let line = `${new Date().toISOString()} ${event}${text ? ' ' + safe.replace(/\n/g, '\n    ') : ''}\n`;
    if (this.logBytes + Buffer.byteLength(line) >= LOG_CAP) line = `${new Date().toISOString()} log-capped (1 MB)\n`;
    this.logBytes += Buffer.byteLength(line);
    try {
      fs.appendFileSync(jobFile(this.id, '.log'), line);
    } catch (e) {

      this.logError ??= String(e?.code ?? e?.message ?? e);
    }
  }

  finish(patch, resultText) {
    try {
      fs.writeFileSync(jobFile(this.id, '.result.md'), resultText ?? '');
      patch.resultPath = jobFile(this.id, '.result.md');
    } catch {}
    this.finished = true;
    this.update({ ...patch, pending: null }, true);
    if (!this.dirty) clearInterval(this.timer);
  }
}

export function readJobs() {
  let names = [];
  try {
    names = fs.readdirSync(jobsDir()).filter((n) => JOB_ID.test(n.slice(0, -5)) && n.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(jobsDir(), n), 'utf8'));
      j.id = n.slice(0, -5);
      if (j.status === 'running' && (!pidAlive(j.pid) || Date.now() - (j.heartbeat ?? 0) > STALE_MS)) j.status = 'orphaned';
      out.push(j);
    } catch {}
  }
  return out.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
}

export function appendUsage(entry) {
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.appendFileSync(path.join(stateDir(), 'usage.jsonl'), JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n');
  } catch {}
}

export function prune({ maxAgeDays = 7, keep = 100 } = {}) {
  const cutoff = Date.now() - maxAgeDays * 86_400_000;
  let kept = 0;
  for (const j of readJobs()) {
    const live = j.status === 'running';
    if (live || (kept < keep && (j.endedAt ?? j.startedAt ?? 0) >= cutoff)) {
      kept += live ? 0 : 1;
      continue;
    }
    for (const f of [jobFile(j.id), jobFile(j.id, '.log'), jobFile(j.id, '.result.md'), controlFile(j.id)]) {
      try {
        fs.rmSync(f, { force: true });
      } catch {}
    }
  }

  const used = new Set(readJobs().map((j) => (j.dataDir ? path.basename(j.dataDir) : '')).filter(Boolean));
  let names = [];
  try {
    names = fs.readdirSync(agyDataDir());
  } catch {}
  for (const n of names) {
    const d = path.join(agyDataDir(), n);
    try {

      if (!STORE_NAME.test(n) || used.has(n) || Date.now() - fs.lstatSync(d).mtimeMs < 3_600_000) continue;
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  }
}

export function takeControl(id) {
  const f = controlFile(id);
  let raw;
  try {
    const st = fs.statSync(f);
    if (!st.isFile()) return { error: 'not a regular file' };
    if (st.size > CONTROL_MAX_BYTES) {
      fs.rmSync(f, { force: true });
      return { error: `over ${CONTROL_MAX_BYTES} bytes (${st.size})` };
    }
    raw = fs.readFileSync(f, 'utf8');
    fs.rmSync(f, { force: true });
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    return { error: `unreadable (${err.code ?? err.message})` };
  }

  if (fs.existsSync(f)) return { error: 'could not delete the control file; ignored' };
  const digest = createHash('sha1').update(raw).digest('hex');
  let m;
  try {
    m = JSON.parse(raw.replace(/^﻿/, ''));
  } catch {
    return { error: 'not JSON' };
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return { error: 'not a JSON object' };
  if (!CONTROL_ACTIONS.includes(m.action)) return { error: `unknown action ${JSON.stringify(String(m.action)).slice(0, 40)}` };
  if (typeof m.controlToken !== 'string' || !HEX32.test(m.controlToken)) return { error: 'missing or malformed controlToken' };
  if ((m.action === 'allow' || m.action === 'deny') && (typeof m.requestId !== 'string' || !HEX32.test(m.requestId))) return { error: 'missing or malformed requestId' };
  if (m.action === 'steer' && (typeof m.text !== 'string' || !m.text.trim())) return { error: 'steer without text' };
  if (m.nonce !== undefined && (typeof m.nonce !== 'string' || !HEX32.test(m.nonce))) return { error: 'malformed nonce' };
  return { action: m.action, requestId: m.requestId, controlToken: m.controlToken, text: m.action === 'steer' ? m.text : undefined, nonce: m.nonce, digest };
}

export const lockFile = (realTop) => path.join(locksDir(), createHash('sha1').update(realTop).digest('hex') + '.json');

export const lockPipe = (realTop) => `\\\\.\\pipe\\ai-bridge-write-${createHash('sha256').update(realTop).digest('hex')}`;
export const LOCK_LISTEN_MS = 5000;
const held = new Map();

function noteOf(f) {
  try {
    const o = JSON.parse(fs.readFileSync(f, 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? { jobId: o.jobId, pid: o.pid } : {};
  } catch {
    return {};
  }
}

export async function acquireLock(realTop, jobId, waitMs = LOCK_LISTEN_MS) {
  const f = lockFile(realTop);
  if (process.platform !== 'win32') return { ok: false, holder: { error: 'the write lock is a Windows named pipe; edit/full needs Windows', lockFile: f } };
  const server = net.createServer((c) => c.destroy());
  const error = await new Promise((done) => {
    let settled = false;
    const settle = (e) => {
      if (settled) return e === null && server.close();
      settled = true;
      clearTimeout(t);
      done(e);
    };
    const t = setTimeout(() => settle('ETIMEDOUT'), waitMs);
    server.once('error', (e) => settle(e.code ?? e.message));
    server.listen(lockPipe(realTop), () => settle(null));
  });
  if (error) {
    if (server.listening) server.close();
    return { ok: false, holder: { ...noteOf(f), error, lockFile: f } };
  }
  server.on('error', () => {});
  server.unref();
  held.set(realTop, { server, jobId });
  try {
    fs.mkdirSync(locksDir(), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ jobId, pid: process.pid, gitTop: realTop, t: Date.now() }));
  } catch {}
  return { ok: true };
}

export function releaseLock(realTop, jobId) {
  const h = held.get(realTop);
  if (!h || h.jobId !== jobId) return;
  held.delete(realTop);
  const note = noteOf(lockFile(realTop));
  try {
    if (note.jobId === jobId && note.pid === process.pid) fs.rmSync(lockFile(realTop), { force: true });
  } catch {}
  h.server.close();
}

const stoppedFile = () => path.join(stateDir(), 'stopped-conversations.jsonl');

export function markStopped(conversationId, jobId, reason) {
  if (!conversationId) return;
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.appendFileSync(stoppedFile(), JSON.stringify({ t: new Date().toISOString(), conversationId, jobId, reason }) + '\n');
  } catch {}
}

export function stoppedConversation(conversationId) {
  try {
    for (const l of fs.readFileSync(stoppedFile(), 'utf8').split('\n')) {
      if (!l.trim()) continue;
      try {
        const e = JSON.parse(l);
        if (e.conversationId === conversationId) return e;
      } catch {}
    }
  } catch {}
  return null;
}
