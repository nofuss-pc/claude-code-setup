import { spawn } from 'node:child_process';
import { isWin, killTree, track } from './proc.mjs';
import { JobChild } from './jobobject.mjs';
const LINE_SEPS = new RegExp('[' + String.fromCharCode(0x2028, 0x2029) + ']', 'g');

export class AcpClient extends JobChild {

  constructor({ exe, args, cwd, env, onUpdate, onPermission, jobObject = 'required', maxStderr = 64_000, killWaitMs = Number(process.env.AI_BRIDGE_KILL_WAIT_MS) || 10_000, exitDrainMs = 5000 }) {
    super('agy', jobObject);
    this.onUpdate = onUpdate;
    this.onPermission = onPermission;
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
    this.killWaitMs = killWaitMs;
    if (this.jobMode !== 'off') this.startHelper();
    this.child = spawn(exe, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: !isWin,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    track(this.child);
    this.exited = new Promise((resolve) => {
      this.child.on('error', (err) => {
        this.failAll(err);
        resolve({ code: null, error: err });
      });
      const done = (code, signal) => {
        this.failAll(new Error(`agy acp exited (code ${code}${signal ? `, ${signal}` : ''})`));
        resolve({ code, signal });
      };
      this.child.on('close', done);

      this.child.on('exit', (code, signal) => setTimeout(() => done(code, signal), exitDrainMs).unref());
    });
    this.agyExited = false;
    this.child.on('exit', () => (this.agyExited = true));
    this.child.on('error', () => (this.agyExited = true));

    this.ready = this.jobMode === 'off' ? Promise.resolve() : this.joinJob();

    this.jobStatus = this.ready.then(
      () => this.jobLine,
      () => this.jobLine,
    );
    this.child.stdin.on('error', () => {});
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (d) => {
      this.stderr += d;
      if (this.stderr.length > maxStderr) this.stderr = this.stderr.slice(-maxStderr);
    });
    let buf = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) this.receive(line);
      }
    });
  }

  failAll(err) {
    for (const { reject } of this.pending.values()) reject(err);
    this.pending.clear();
  }

  send(msg) {
    if (this.child.exitCode !== null || this.child.stdin.destroyed) return;

    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }).replace(LINE_SEPS, (c) => `\\u${c.charCodeAt(0).toString(16)}`) + '\n');
  }

  call(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });

      this.ready.then(() => this.send({ id, method, params }), (e) => this.failAll(e));
    });
  }

  notify(method, params) {
    this.ready.then(() => this.send({ method, params }), () => {});
  }

  receive(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof msg.method !== 'string') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(Object.assign(new Error(`${p.method}: ${msg.error.message ?? 'error'}`), { code: msg.error.code }));
      else p.resolve(msg.result ?? {});
      return;
    }
    const isRequest = msg.id !== undefined && msg.id !== null;
    if (msg.method === 'session/update') {
      try {
        this.onUpdate?.(msg.params?.update ?? {});
      } catch {

      }
      return;
    }
    if (!isRequest) return;
    if (msg.method === 'session/request_permission' && this.onPermission) {

      new Promise((resolve) => resolve(this.onPermission(msg.params ?? {})))
        .then(
          (optionId) =>
            this.send({ id: msg.id, result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } }),
          () => this.send({ id: msg.id, result: { outcome: { outcome: 'cancelled' } } }),
        );
      return;
    }

    this.send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }

  async close(graceMs = 2000) {
    try {
      this.child.stdin.end();
    } catch {

    }
    const t = setTimeout(() => killTree(this.child), graceMs);

    let giveUp;
    const gaveUp = new Promise((r) => (giveUp = setTimeout(() => r(true), graceMs + this.killWaitMs)));
    const timedOut = await Promise.race([this.exited.then(() => false), gaveUp]);
    clearTimeout(t);
    clearTimeout(giveUp);
    if (timedOut) {
      try {
        this.child.kill('SIGKILL');
      } catch {}
      this.stderr += `
[ai-bridge] agy did not exit within ${Math.round((graceMs + this.killWaitMs) / 1000)} s of close; gave up waiting.`;
    }

    if (!(await this.endHelper())) {
      this.jobMayBeOpen = true;
      this.stderr += '\n[ai-bridge] R5: the job helper was still running 3 s after close: the job (and what agy started) may still be open.';
    }
  }

  workerExited() {
    return this.agyExited;
  }

  kill() {
    killTree(this.child);
    return this.endHelper();
  }
}
