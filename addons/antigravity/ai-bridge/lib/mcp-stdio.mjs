const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const FALLBACK_PROTOCOL = '2025-06-18';
const PROGRESS_INTERVAL_MS = Math.max(200, Number.parseInt(process.env.AI_BRIDGE_PROGRESS_MS ?? '20000', 10) || 20_000);

export function makeLogger(name) {
  return (...parts) => {

    const err = process.stderr;
    if (err.destroyed || err.errored || err.writableEnded) return;
    const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
    try {
      err.write(`[${name}] ${line}\n`);
    } catch {}
  };
}

export function startServer({ name, version, getInstructions, getTools, onShutdown }) {
  const log = makeLogger(name);
  const inflight = new Map();
  let clientName = '';
  let shuttingDown = false;

  const send = (msg) => {
    try {

      process.stdout.write(JSON.stringify(msg).replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`) + '\n');
    } catch (err) {
      log('write failed:', err.message);
    }
  };
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  async function callTool(id, params) {
    const tool = getTools().find((t) => t.name === params?.name);
    if (!tool) return fail(id, -32602, `Unknown tool: ${params?.name}`);

    const controller = new AbortController();
    inflight.set(id, controller);

    const progressToken = params?._meta?.progressToken;
    let ticks = 0;
    const started = Date.now();
    const ticker =
      progressToken !== undefined
        ? setInterval(() => {
            ticks += 1;
            send({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: {
                progressToken,
                progress: ticks,
                message: `still working (${Math.round((Date.now() - started) / 1000)}s)`,
              },
            });
          }, PROGRESS_INTERVAL_MS)
        : null;

    try {
      const out = await tool.handler(params?.arguments ?? {}, { signal: controller.signal, log, clientName, meta: params?._meta });
      const text = typeof out === 'string' ? out : out?.text ?? '';
      const isError = typeof out === 'object' && out !== null ? Boolean(out.isError) : false;
      reply(id, { content: [{ type: 'text', text }], isError });
    } catch (err) {
      log(`tool ${tool.name} threw:`, err?.stack || String(err));
      reply(id, { content: [{ type: 'text', text: `[ai-bridge] ${err?.message || String(err)}` }], isError: true });
    } finally {
      if (ticker) clearInterval(ticker);
      inflight.delete(id);
    }
  }

  async function handle(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return fail(null, -32600, 'Invalid Request (batches are not supported)');
    }
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;
    if (typeof method !== 'string') return;

    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : FALLBACK_PROTOCOL;
        clientName = typeof params?.clientInfo?.name === 'string' ? params.clientInfo.name : '';
        log(`initialize: client=${params?.clientInfo?.name ?? '?'} requested=${requested} using=${protocolVersion}`);
        return reply(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name, version },
          instructions: getInstructions(),
        });
      }
      case 'notifications/initialized':
        return;
      case 'ping':
        return isRequest ? reply(id, {}) : undefined;
      case 'tools/list':
        return reply(id, {
          tools: getTools().map(({ name: n, description, inputSchema, annotations }) => ({
            name: n,
            description,
            inputSchema,
            ...(annotations ? { annotations } : {}),
          })),
        });
      case 'tools/call':
        return callTool(id, params);
      case 'notifications/cancelled': {
        const controller = inflight.get(params?.requestId);
        if (controller) {
          log(`client cancelled request ${params?.requestId}`);
          controller.abort();
        }
        return;
      }
      default:
        if (isRequest) fail(id, -32601, `Method not found: ${method}`);
    }
  }

  async function shutdown(reason) {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`shutting down (${reason})`);
    for (const c of inflight.values()) c.abort();
    try {
      await onShutdown?.();
    } catch (err) {
      log('shutdown hook failed:', err.message);
    }
    setTimeout(() => process.exit(0), 250).unref();
  }

  let buf = '';
  process.stdin.setEncoding('utf8');
  const onLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return fail(null, -32700, 'Parse error');
    }
    handle(msg).catch((err) => log('handler error:', err?.stack || String(err)));
  };
  process.stdin.on('data', (chunk) => {

    for (let i; (i = chunk.indexOf(String.fromCharCode(10))) >= 0; ) {
      const line = buf + chunk.slice(0, i);
      buf = '';
      chunk = chunk.slice(i + 1);
      onLine(line);
    }
    buf += chunk;
  });
  process.stdin.on('end', () => {
    if (buf.trim()) onLine(buf);
    shutdown('stdin closed');
  });

  process.stdin.on('error', () => shutdown('stdin error'));
  for (const s of [process.stdout, process.stderr]) s.on('error', () => shutdown('output pipe closed'));
  const parent = process.ppid;
  setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch (e) {

      if (e?.code !== 'EPERM') shutdown('parent process gone');
    }
  }, 5000).unref();
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('uncaughtException', (err) => log('uncaught:', err?.stack || String(err)));
  process.on('unhandledRejection', (err) => log('unhandled rejection:', err?.stack || String(err)));

  log(`started (pid ${process.pid}, node ${process.version}, depth ${process.env.AI_BRIDGE_DEPTH ?? '0'})`);
}
