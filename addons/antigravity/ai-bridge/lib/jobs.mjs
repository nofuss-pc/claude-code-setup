import { randomBytes } from 'node:crypto';

export class JobManager {
  constructor({ prefix, maxConcurrent = 2, keep = 25 }) {
    this.prefix = prefix;
    this.maxConcurrent = maxConcurrent;
    this.keep = keep;
    this.jobs = new Map();
  }

  running() {
    return [...this.jobs.values()].filter((j) => j.status === 'running');
  }

  newId() {
    return `${this.prefix}-${randomBytes(4).toString('hex')}`;
  }

  start(run, meta = {}, id = this.newId()) {
    if (this.running().length >= this.maxConcurrent) {
      const ids = this.running().map((j) => j.id).join(', ');
      return { error: `${this.maxConcurrent} jobs are already running (${ids}). Wait for one to finish, or cancel one.` };
    }
    const controller = new AbortController();
    const job = { id, status: 'running', startedAt: Date.now(), endedAt: null, result: null, controller, meta, pending: null, waiters: new Set() };
    job.promise = Promise.resolve()
      .then(() => run({ signal: controller.signal, job }))
      .then(
        (res) => res,
        (err) => ({ text: `[ai-bridge] ${err?.message || String(err)}`, isError: true }),
      )
      .then((res) => {
        job.result = res;
        job.status = controller.signal.aborted ? 'cancelled' : res.isError ? 'failed' : 'done';
        job.endedAt = Date.now();
        job.pending = null;
        this.prune();
        return res;
      });
    this.jobs.set(id, job);
    return { job };
  }

  get(id) {
    return this.jobs.get(id);
  }

  cancel(id) {
    const job = this.jobs.get(id);
    if (job && job.status === 'running') job.controller.abort();
    return job;
  }

  cancelAll() {
    for (const j of this.running()) j.controller.abort();
  }

  setPending(job, pending) {
    job.pending = pending;
    if (pending) for (const w of job.waiters) w();
  }

  async waitFor(job, ms, signal) {
    if (job.status !== 'running') return true;
    if (job.pending) return false;
    let timer;
    let onAbort;
    let wake;
    const timeout = new Promise((r) => {
      timer = setTimeout(() => r(false), ms);
      wake = () => r(false);
      job.waiters.add(wake);
    });
    const aborted = new Promise((r) => {
      if (!signal) return;
      onAbort = () => r(false);
      if (signal.aborted) r(false);
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    const done = await Promise.race([job.promise.then(() => true), timeout, aborted]);
    clearTimeout(timer);
    job.waiters.delete(wake);
    if (onAbort) signal.removeEventListener('abort', onAbort);
    return done;
  }

  prune() {
    const finished = [...this.jobs.values()]
      .filter((j) => j.status !== 'running')
      .sort((a, b) => a.endedAt - b.endedAt);
    while (finished.length > this.keep) this.jobs.delete(finished.shift().id);
  }

  elapsed(job) {
    return Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / 1000);
  }
}

export function jobReply(manager, job, finished, pollTool) {
  if (finished && job.result) {
    const tag = job.status === 'cancelled' ? '[ai-bridge] Job was cancelled.\n' : '';
    return { text: tag + job.result.text, isError: job.result.isError || job.status === 'cancelled' };
  }
  let text =
    `[ai-bridge] Still running after ${manager.elapsed(job)} s (job_id: ${job.id}). ` +
    `Call ${pollTool} with {"job_id": "${job.id}"} to wait for the result; each call waits up to 55 s. ` +
    `Pass "cancel": true to stop it.`;
  const progress = job.progress?.();
  if (progress) text += `

Progress so far:
${progress}`;
  if (job.pending) {
    text +=
      `

[ai-bridge] WAITING FOR YOUR DECISION: ${job.pending.text}
` +
      `Answer with ${pollTool} {"job_id": "${job.id}", "decision": "allow"} or "deny". ` +
      (job.pending.deadline ? `With no decision it is denied in ${Math.max(0, Math.round((job.pending.deadline - Date.now()) / 1000))} s.` : '');
  }
  return { text, isError: false };
}

export async function pollHandler(manager, pollTool, args, signal, hooks = {}) {
  const id = typeof args.job_id === 'string' ? args.job_id.trim() : '';
  if (!id && hooks.list) return { text: hooks.list(), isError: false };
  const job = manager.get(id);
  if (!job) {
    const known = [...manager.jobs.keys()].join(', ') || 'none';
    return { text: `[ai-bridge] Unknown job_id "${id}". Known jobs: ${known}. Jobs are lost if the MCP server restarts.`, isError: true };
  }
  if (args.cancel === true) {
    manager.cancel(id);
    await manager.waitFor(job, 10_000, signal);
    return { text: `[ai-bridge] Cancel requested for ${id}; status is now: ${job.status}.`, isError: false };
  }
  for (const key of ['decision', 'steer']) {
    if (args[key] === undefined || !hooks[key]) continue;
    const err = job.status === 'running' ? hooks[key](job, args[key]) : `job ${id} is ${job.status}; nothing to ${key}.`;
    if (err) return { text: `[ai-bridge] ${err}`, isError: true };
  }
  const waitS = Number.isFinite(args.wait_seconds) ? Math.min(55, Math.max(0, args.wait_seconds)) : 30;
  const finished = await manager.waitFor(job, waitS * 1000, signal);
  return jobReply(manager, job, finished, pollTool);
}

export const waitSecondsSchema = {
  type: 'integer',
  minimum: 0,
  maximum: 55,
  description: 'How long to wait for the job before returning (0-55 s). Default 30.',
};
