import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWin, killTree, track } from './proc.mjs';

const HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'jobhelper.ps1');
const SYSTEM_ROOT = process.env.SystemRoot || 'C:\\Windows';
const POWERSHELL = path.join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const JOB_READY_MS = 30_000;

export class JobChild {
  constructor(workerName, jobObject = 'required') {
    this.workerName = workerName;
    this.jobMode = !isWin ? 'off' : jobObject === 'try' ? 'try' : 'required';
    this.jobLine = 'job object: none (not Windows)';
    this.jobMayBeOpen = false;
  }

  workerExited() {
    return this.childExited === true;
  }

  startHelper() {
    this.jobLine = 'job object: not started';
    this.helperLines = [];
    this.helperWait = null;
    this.helperGone = false;
    this.helperErr = '';
    try {
      this.helper = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HELPER], {
        cwd: path.dirname(HELPER),

        env: { ...process.env, PSModulePath: path.join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') },
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      this.helper = null;
      this.helperErr = e?.message ?? String(e);
      return;
    }
    track(this.helper);
    this.helper.stdin.on('error', () => {});
    let closed;
    this.helperClosed = new Promise((r) => (closed = r));
    this.helper.on('error', (e) => {
      this.helperErr ||= e?.message ?? String(e);
      this.helperLine(null);
      closed();
    });

    this.helper.on('close', (code) => {
      this.helperErr ||= `helper exited (code ${code})`;
      this.helperLine(null);
      closed();
    });
    this.helper.stderr.setEncoding('utf8');
    this.helper.stderr.on('data', (d) => (this.helperErr = (this.helperErr + d).slice(-400)));
    let buf = '';
    this.helper.stdout.setEncoding('utf8');
    this.helper.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        this.helperLine(buf.slice(0, nl).trim());
        buf = buf.slice(nl + 1);
      }
    });
  }

  helperLine(line) {
    if (line === null) this.helperGone = true;
    if (this.helperWait) {
      const w = this.helperWait;
      this.helperWait = null;
      w(line);
    } else if (line !== null) this.helperLines.push(line);
  }

  helperRead() {
    if (this.helperLines.length) return Promise.resolve(this.helperLines.shift());
    if (this.helperGone || !this.helper) return Promise.resolve(null);
    return new Promise((r) => (this.helperWait = r));
  }

  async helperAsk(line) {
    await this.ready.catch(() => {});
    if (!this.helper || this.helperGone) return null;
    this.helper.stdin.write(line + '\n');
    return this.helperRead();
  }

  async joinJob() {
    const t0 = Date.now();
    const gone = () => 'err helper ' + (this.helperErr.trim().replace(/\s+/g, ' ') || 'gave no answer');
    let timer;
    let waitingFor = '"ready" from the helper';
    const timeout = new Promise((r) => (timer = setTimeout(() => r(`err timeout: no ${waitingFor} within ${JOB_READY_MS / 1000} s`), JOB_READY_MS)));
    const steps = (async () => {
      const ready = await this.helperRead();
      if (!/^ready \d+$/.test(ready ?? '')) return ready ?? gone();

      if (this.workerExited() || !this.child.pid) return `err ${this.workerName} exited before the assign`;
      waitingFor = `"ok" after ${this.workerName}'s pid was sent (ready after ${Date.now() - t0} ms)`;
      this.helper.stdin.write(this.child.pid + '\n');
      return (await this.helperRead()) ?? gone();
    })();
    let got = await Promise.race([steps, timeout]);
    clearTimeout(timer);

    if (got === `ok ${this.child.pid}` && this.workerExited()) got = `err ${this.workerName} exited during the assign`;
    if (got === `ok ${this.child.pid}`) {
      this.jobLine = `job object: ok ${Date.now() - t0} ms (helper pid ${this.helper.pid})`;
      return;
    }
    const why = String(got).replace(/^err /, '').slice(0, 300);
    this.jobLine = `job object: FAILED (${why})`;
    this.endHelper();
    if (this.jobMode === 'try') {
      this.stderr += `\n[ai-bridge] R5: ${this.workerName} runs without a job object (${why}).`;
      return;
    }
    killTree(this.child);
    const err = new Error(`[ai-bridge] R5: could not put ${this.workerName} in a job object (${why}); job refused`);
    this.stderr += '\n' + err.message;
    this.failAll?.(err);
    throw err;
  }

  endHelper() {
    const h = this.helper;
    if (!h) return Promise.resolve(true);
    if (h.exitCode === null) {
      try {
        h.stdin.end();
      } catch {}
      setTimeout(() => h.exitCode === null && h.kill(), 2000).unref();
    }
    return Promise.race([this.helperClosed.then(() => true), new Promise((r) => setTimeout(() => r(false), 3000).unref())]);
  }
}
