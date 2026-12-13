#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { codeHash, reviewedCheck } from '../lib/codehash.mjs';
import { startServer } from '../lib/mcp-stdio.mjs';
import { JobManager, jobReply, pollHandler, waitSecondsSchema } from '../lib/jobs.mjs';
import {
  bridgeEnabled,
  buildChildEnv,
  checkFlagValues,
  checkWorkdir,
  clampInt,
  currentDepth,
  jsonArrayEnv,
  killAll,
  parseRoots,
  resolveExe,
  runProcess,
  tail,
  truncate,
} from '../lib/proc.mjs';

const NAME = 'claude-bridge';
const VERSION = '4.13.1';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const EMPTY_MCP = path.join(HERE, 'empty-mcp.json');

const BRIDGE_DIR = path.dirname(HERE);
const CODE_HASH = codeHash(BRIDGE_DIR);

const ROOTS = parseRoots('CLAUDE_BRIDGE_ROOTS');
const SYNC_WAIT_S = clampInt(process.env.CLAUDE_BRIDGE_SYNC_WAIT_SECONDS, 0, 3600, 45);
const DEFAULT_TIMEOUT_MIN = clampInt(process.env.CLAUDE_BRIDGE_TIMEOUT_MINUTES, 1, 120, 20);
const MAX_CHARS = clampInt(process.env.CLAUDE_BRIDGE_MAX_CHARS, 2000, 500_000, 120_000);
const USE_PREAMBLE = process.env.AI_BRIDGE_PREAMBLE !== '0';

const DISALLOWED = 'mcp__*,Bash,PowerShell,Monitor,SendMessage,RemoteTrigger,CronCreate,PushNotification';

const jobs = new JobManager({ prefix: 'claude', maxConcurrent: clampInt(process.env.CLAUDE_BRIDGE_MAX_CONCURRENT, 1, 8, 2) });

const PREAMBLE =
  `[ai-bridge sub-agent task from Antigravity, depth ${currentDepth() + 1}]\n` +
  'You were called non-interactively by another AI agent (Google Antigravity) through a local bridge on this PC. ' +
  'You have no shell and no MCP tools in this session. Do the task below and reply with your result as plain text.\n\n--- TASK ---\n';

const ROOTS_TEXT = ROOTS.length
  ? `Allowed folders (workdir must be inside one): ${ROOTS.join(' ; ')}.`
  : 'No allowed folders are set (CLAUDE_BRIDGE_ROOTS), so every job is refused until you set them.';

function parseResult(stdout) {
  const whole = stdout.trim();
  const candidates = [whole, ...whole.split(/\r?\n/).reverse()];
  for (const c of candidates) {
    try {
      const v = JSON.parse(c);
      if (v && typeof v === 'object' && (v.type === 'result' || 'result' in v || 'is_error' in v)) return v;
    } catch {

    }
  }
  return null;
}

async function runClaude(args, { signal }) {
  const exe = resolveExe('CLAUDE_PATH', 'claude');
  const workdir = checkWorkdir(args.workdir, { roots: ROOTS, label: 'Claude' });
  const timeoutMin = clampInt(args.timeout_minutes, 1, 120, DEFAULT_TIMEOUT_MIN);
  const allowEdits = args.allow_edits === true;

  const argv = [
    ...jsonArrayEnv('CLAUDE_PATH_PREFIX_ARGS'),
    '-p',
    'Carry out the task given in the input that follows.',
    '--output-format',
    'json',
    '--strict-mcp-config',
    '--mcp-config',
    EMPTY_MCP,
    '--setting-sources',
    'user',
    '--permission-mode',
    allowEdits ? 'acceptEdits' : 'dontAsk',
  ];
  if (args.model) argv.push('--model', String(args.model));
  if (args.session_id) argv.push('--resume', String(args.session_id));
  argv.push(...jsonArrayEnv('CLAUDE_BRIDGE_EXTRA_ARGS'));
  argv.push('--disallowedTools', DISALLOWED);

  const started = Date.now();
  const res = await runProcess({
    exe,
    args: argv,
    cwd: workdir,
    env: buildChildEnv({ origin: 'antigravity' }),
    stdin: (USE_PREAMBLE ? PREAMBLE : '') + args.prompt,
    timeoutMs: timeoutMin * 60_000,
    signal,

    jobObject: allowEdits ? 'required' : 'try',
    workerName: 'claude',
  });
  const secs = Math.round((Date.now() - started) / 1000);
  if (res.jobRefused) {
    return { text: `[ai-bridge] R5: could not put claude in a job object (${res.jobLine.replace(/^job object: (FAILED )?/, '').replace(/^\((.*)\)$/s, '$1')}); job refused. Read-only runs (allow_edits false) still run without one.`, isError: true };
  }
  const out = parseResult(res.stdout);

  let isError = false;
  let body;
  if (!out) {
    isError = true;
    const why = res.aborted ? 'cancelled' : res.timedOut ? `timed out after ${timeoutMin} min` : `exit code ${res.code}`;
    body = `[ai-bridge] Claude ended without a JSON result (${why}).`;
    if (res.stdout.trim()) body += `\n\nclaude stdout:\n${tail(res.stdout)}`;
    if (res.stderr.trim()) body += `\n\nclaude stderr:\n${tail(res.stderr)}`;
  } else {
    isError = Boolean(out.is_error) || (out.subtype && out.subtype !== 'success');
    body = typeof out.result === 'string' && out.result.trim() ? out.result.trim() : '(Claude returned an empty result.)';
    if (isError) {
      body = `[ai-bridge] Claude reported an error (${out.subtype || 'is_error'}):\n${body}`;
      if (/log.?in|auth|credential/i.test(body)) {
        body += '\n\n[ai-bridge] If this is a login problem, the user must run `claude` once in a terminal and sign in.';
      }
    }
  }

  const footer = [
    `[ai-bridge] Claude · ${out?.subtype ?? 'no result'} · ${secs} s` +
      (out?.session_id ? ` · session_id ${out.session_id} (pass as session_id to continue)` : '') +
      ` · mode ${allowEdits ? 'may edit files (acceptEdits)' : 'read-only (dontAsk)'} · workdir ${workdir}`,
  ];
  if (res.jobLine && !res.jobLine.startsWith('job object: ok')) {
    footer.push(`[ai-bridge] WARNING: this read-only run went without a job object (R5: ${res.jobLine.replace(/^job object: /, '')}): processes Claude started may still be running.`);
  }
  if (res.jobMayBeOpen) footer.push('[ai-bridge] WARNING: the job object was still open 3 s after the run ended (R5): processes Claude started may still be running.');
  const denials = Array.isArray(out?.permission_denials) ? out.permission_denials : [];
  if (denials.length) {
    const names = [...new Set(denials.map((d) => d.tool_name || d.toolName || 'tool'))].join(', ');
    footer.push(
      `[ai-bridge] Claude was denied: ${names}.` +
        (allowEdits ? '' : ' This run was read-only; call again with allow_edits: true if edits are wanted.'),
    );
  }
  return { text: truncate(body, MAX_CHARS) + '\n\n---\n' + footer.join('\n'), isError };
}

function getTools() {
  if (!bridgeEnabled()) return [];
  return [
    {
      name: 'ask_claude',
      annotations: { title: 'Ask Claude Code', openWorldHint: true },
      description:
        "Delegate a task to Claude Code (the user's Claude subscription) running as a separate agent on this PC. " +
        'Good for: careful multi-file code edits, code review, and architecture critique. Claude cannot see this conversation, ' +
        'so put everything it needs in prompt. It has no shell and no MCP tools. Read-only by default; set allow_edits: true to let it ' +
        `change files inside workdir. If it is still working after ~${SYNC_WAIT_S} s you get a job_id: call claude_job to collect the result. ` +
        'Never send passwords, API keys, or private personal data. ' +
        ROOTS_TEXT,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['prompt', 'workdir'],
        properties: {
          prompt: { type: 'string', minLength: 1, description: 'Complete, self-contained task. Refer to files by path relative to workdir.' },
          workdir: { type: 'string', description: `Absolute path of the project folder Claude works in. ${ROOTS_TEXT}` },
          allow_edits: { type: 'boolean', description: 'Let Claude edit files in workdir (acceptEdits). Default false (read-only).' },
          model: { type: 'string', description: 'Optional Claude model alias or ID, e.g. opus or sonnet. Omit for the default.' },
          session_id: { type: 'string', description: 'Continue an earlier Claude session (id from a previous result footer).' },
          timeout_minutes: { type: 'integer', minimum: 1, maximum: 120, description: `Hard limit for the whole run. Default ${DEFAULT_TIMEOUT_MIN}.` },
        },
      },
      handler: async (args, { signal }) => {
        if (typeof args.prompt !== 'string' || !args.prompt.trim()) return { text: '[ai-bridge] prompt is required.', isError: true };
        try {
          resolveExe('CLAUDE_PATH', 'claude');
          checkFlagValues(args, ['model', 'session_id']);
          checkWorkdir(args.workdir, { roots: ROOTS, label: 'Claude' });
          if (!fs.existsSync(EMPTY_MCP)) throw new Error(`Missing ${EMPTY_MCP}; reinstall the bridge.`);
          const code = reviewedCheck(BRIDGE_DIR, CODE_HASH, 'CLAUDE_BRIDGE_CODE_CANDIDATE');
          if (args.allow_edits === true && !code.ok && !code.candidate) {
            throw new Error(
              `allow_edits is refused: this server's code is not the reviewed version (loaded code ${CODE_HASH.slice(0, 12)}, see config/reviewed-code.json): restart Antigravity, or the tree holds unreviewed code. Read-only runs still work.`,
            );
          }
        } catch (err) {
          return { text: `[ai-bridge] ${err.message}`, isError: true };
        }
        const { job, error } = jobs.start(({ signal: jobSignal }) => runClaude(args, { signal: jobSignal }));
        if (error) return { text: `[ai-bridge] ${error}`, isError: true };
        const finished = await jobs.waitFor(job, SYNC_WAIT_S * 1000, signal);
        if (signal.aborted && !finished) jobs.cancel(job.id);
        return jobReply(jobs, job, finished, 'claude_job');
      },
    },
    {
      name: 'claude_job',
      annotations: { title: 'Claude job status', readOnlyHint: true },
      description: 'Wait for (or cancel) a Claude job started by ask_claude. Returns the result when the job is done, otherwise a still-running notice.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['job_id'],
        properties: {
          job_id: { type: 'string' },
          wait_seconds: waitSecondsSchema,
          cancel: { type: 'boolean', description: 'Stop the job.' },
        },
      },
      handler: (args, { signal }) => pollHandler(jobs, 'claude_job', args, signal),
    },
  ];
}

function getInstructions() {
  if (!bridgeEnabled()) {
    return `claude-bridge is disabled in this session (AI_BRIDGE_DEPTH=${currentDepth()}): this session was started by another agent through the ai-bridge, so it must not start more agents.`;
  }
  return (
    'claude-bridge lets you hand a task to Claude Code on this PC with ask_claude: careful multi-file edits, code review, ' +
    'or architecture critique. Claude does not see this conversation and has no shell. Read-only unless allow_edits is true. ' +
    'Long runs return a job_id; poll it with claude_job. ' +
    ROOTS_TEXT
  );
}

startServer({
  name: NAME,
  version: VERSION,
  getInstructions,
  getTools,
  onShutdown: () => {
    jobs.cancelAll();
    killAll();
  },
});
