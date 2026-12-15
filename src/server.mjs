import { statSync } from 'node:fs';
import { relative } from 'node:path';
import { readRunLog } from './runner.mjs';
// HTTP surface. Binds to localhost by default. Keys stay in this process; no
// response ever includes them.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Replay } from './replay.mjs';
import { createLiveGate, ATTRIBUTION } from './gate.mjs';
import { buildView } from './view.mjs';
import { validateRequest } from './policy.mjs';
import { llmConfigured, llmNote } from './explain.mjs';
import { TOKENS } from '../fixtures/tokens.mjs';
import { STEPS, OPENING_STEP } from '../fixtures/scenario.mjs';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const root = fileURLToPath(new URL('..', import.meta.url));

// Minimal .env loader: KEY=value lines, no overrides of real environment.
export function loadDotEnv(file = join(root, '.env')) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2' };

export async function createHandler({ env = process.env, providers, hostedReplay = false, dataFile = join(root, 'data', 'live-ledger.json'), agentLogs = [join(root, 'data', 'agent-run.jsonl'), join(root, 'evidence', 'agent-run-live.jsonl'), join(root, 'evidence', 'agent-run-live-INTERRUPTED-17min.jsonl')] } = {}) {
  const { cfg, providers: live, gate } = createLiveGate({ env, ledgerFile: dataFile, providers });
  const requestGate = () => hostedReplay ? createLiveGate({ env, providers: live }).gate : gate;
  const replay = new Replay({ cfg });
  await replay.goto(OPENING_STEP);
  let queue = Promise.resolve(); // replay mutations run one at a time
  const serial = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };

  const info = () => ({
    cfg: { maxMarkAgeSec: cfg.maxMarkAgeSec, maxQuoteAgeSec: cfg.maxQuoteAgeSec, maxSlotLag: cfg.maxSlotLag, agreementPct: cfg.agreementPct, recoveryPasses: cfg.recoveryPasses, maxAttempts: cfg.maxAttempts, serveTtlSec: cfg.serveTtlSec },
    coingeckoKey: live.coingeckoKey ?? 'none', llm: llmConfigured(env),
  });
  const replayView = (scene = replay) => ({ mode: 'replay', ...info(), ...(hostedReplay ? { llm: false } : {}), step: scene.step, steps: STEPS.map(({ key, title, blurb, inject }) => ({ key, title, blurb, injected: Boolean(inject) })),
    recordedAt: scene.recording.rounds[0].startedAt, ...buildView({ ledger: scene.ledger, sandbox: scene.sandbox, tokens: TOKENS, rawMarks: scene.rawMarks }) });
  const validateStep = (step) => {
    if (!Number.isInteger(step) || step < 0 || step > STEPS.length) throw httpError(400, `step must be an integer from 0 to ${STEPS.length}`);
    return step;
  };
  const loadScene = async (step) => {
    const scene = new Replay({ cfg });
    await scene.goto(validateStep(step));
    return scene;
  };
  const liveView = (gate) => {
    const known = new Map(TOKENS.map((t) => [t.mint, t]));
    for (const e of gate.ledger.state.events) if (!known.has(e.request.mint)) known.set(e.request.mint, { symbol: e.request.symbol ?? e.evidence.identity?.symbol ?? 'Unlisted', name: e.evidence.identity?.name ?? 'Unlisted mint', mint: e.request.mint, balance: 0 });
    return { mode: 'live', ...info(), ...(hostedReplay ? { llm: false, isolated: true } : {}), ...buildView({ ledger: gate.ledger, sandbox: null, tokens: [...known.values()], rawMarks: gate.rawMarks }) };
  };

  const routes = {
    'GET /api/health': () => ({ ok: true }),
    'GET /api/replay': () => replayView(),
    'POST /api/replay/next': async (body) => hostedReplay
      ? replayView(await loadScene(Math.min(STEPS.length, validateStep(body.step) + 1)))
      : serial(async () => { await replay.next(); return replayView(); }),
    'POST /api/replay/reset': async () => hostedReplay
      ? replayView(await loadScene(0))
      : serial(async () => { replay.reset(); return replayView(); }),
    'POST /api/replay/goto': (body) => serial(async () => {
      if (hostedReplay) return replayView(await loadScene(body.step));
      await replay.goto(validateStep(body.step)); return replayView();
    }),
    'POST /api/replay/resubmit': (body) => serial(async () => {
      const scene = hostedReplay ? await loadScene(body.step) : replay;
      return { resubmit: scene.resubmitLast(), ...replayView(scene) };
    }),
    'GET /api/agent-run': () => {
      const file = agentLogs.filter((f) => existsSync(f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
      if (!file) return { mode: 'agent', ...info(), run: null };
      const log = readRunLog(readFileSync(file, 'utf8'));
      return { mode: 'agent', ...info(), run: { file: relative(root, file), start: log.start, end: log.end, summary: log.summary, pauses: log.pauses, badLines: log.badLines, attempts: log.attempts } };
    },
    'GET /api/live': () => liveView(requestGate()),
    'POST /api/live/check': async (body) => {
      const bad = validateRequest({ mint: body.mint, symbol: body.symbol || undefined });
      if (bad) throw httpError(400, bad);
      const gate = requestGate();
      const r = await gate.check({ mint: body.mint, symbol: body.symbol || undefined, requestId: body.requestId });
      return { decision: r.event.seq, duplicate: Boolean(r.duplicate), ...liveView(gate) };
    },
    'POST /api/live/clear': () => { const gate = requestGate(); gate.ledger.reset(); gate.rawMarks = {}; return liveView(gate); },
    'POST /api/note': async (body) => {
      if (!llmConfigured(env)) throw httpError(409, 'No LLM_API_KEY is set. The product runs without one.');
      const ledger = body.mode === 'live' ? gate.ledger : replay.ledger;
      const event = ledger.state.events[body.seq - 1];
      if (!event) throw httpError(404, 'no such decision');
      const note = await llmNote(event, { env });
      ledger.attachNote(event.seq, note);
      return { note };
    },
    'POST /api/v1/check': async (body) => {
      const r = await requestGate().checkPrice({ mint: body.mint, ticker: body.ticker ?? body.symbol });
      if (r.error) throw httpError(400, r.error);
      return r;
    },
    'POST /api/v1/size': async (body) => {
      if (hostedReplay) throw httpError(503, 'Sizing needs a persistent live ledger. Use the local MCP server for agent actions.');
      const r = await gate.sizeAction({ mint: body.mint, usd: body.usd, ticker: body.ticker ?? body.symbol });
      if (r.error) throw httpError(400, r.error);
      if (r.refused) throw httpError(409, `refused: price is held (${r.reason})`, r);
      return r;
    },
  };

  return async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
    try {
      if (hostedReplay && url.pathname === '/api/mcp') {
        const { buildMcpServer, createOnChainGate } = await import('./mcp.mjs');
        const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
        const server = buildMcpServer({ hosted: true, getGate: createOnChainGate({ env, providers: live }) ?? requestGate });
        await server.connect(transport);
        try {
          const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
          return await transport.handleRequest(req, res, body);
        } finally { await server.close(); }
      }
      if (hostedReplay && url.pathname === '/api/note') {
        return send(503, { error: 'Notes require persistent decision history.' });
      }
      const priceMatch = req.method === 'GET' && url.pathname.match(/^\/api\/v1\/price\/([^/]+)$/);
      if (priceMatch) {
        const q = { mint: priceMatch[1], symbol: url.searchParams.get('symbol') || undefined };
        const bad = validateRequest(q);
        if (bad) return send(400, { error: bad });
        return send(200, { ...(await requestGate().price(q)), attribution: ATTRIBUTION });
      }
      const handler = routes[`${req.method} ${url.pathname}`];
      if (handler) {
        let body = {};
        if (req.method === 'POST') {
          let raw = '';
          for await (const chunk of req) { raw += chunk; if (raw.length > 10000) throw httpError(413, 'body too large'); }
          if (raw) { try { body = JSON.parse(raw); } catch { throw httpError(400, 'body must be JSON'); } }
          if (!body || typeof body !== 'object') throw httpError(400, 'body must be a JSON object');
        }
        return send(200, await handler(body));
      }
      if (url.pathname.startsWith('/api/')) return send(404, { error: 'not found' });
      if (req.method !== 'GET') return send(405, { error: 'method not allowed' });
      const rel = normalize(url.pathname === '/' ? '/index.html' : url.pathname).replace(/^(\.\.[/\\])+/, '');
      const file = join(root, 'public', rel);
      if (!file.startsWith(join(root, 'public'))) return send(403, { error: 'forbidden' });
      const data = await readFile(file).catch(() => null);
      if (!data) return send(404, { error: 'not found' });
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(data);
    } catch (err) {
      if (err.status) return send(err.status, { error: err.message, ...(err.extra ?? {}) });
      console.error(err);
      send(500, { error: 'internal error' });
    }
  };
}

export async function createApp(options) {
  return createServer(await createHandler(options));
}

function httpError(status, message, extra) { const e = new Error(message); e.status = status; e.extra = extra; return e; }

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  loadDotEnv();
  const port = Number(process.env.PORT || 4317);
  const host = process.env.HOST || '127.0.0.1';
  const server = await createApp();
  server.listen(port, host, () => console.log(`Price Hold on http://${host}:${port}  (replay loaded; live mode calls CoinGecko, Jupiter and Solana RPC on demand)`));
}
