import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createApp } from '../src/server.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fakeProviders } from './helpers.mjs';

const MINT = '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr';
const SECRET = 'CG-test-secret-value';
let markUsd = 0.025; let slot = 7000;
const ok = (json) => ({ ok: true, status: 200, json, fetchedAt: Date.now(), url: 'test://' });
const providers = {
  coingeckoKey: 'demo',
  coingeckoIdentity: async (m) => (m === MINT ? ok({ id: 'popcat', symbol: 'popcat', name: 'Popcat', platforms: { solana: MINT } }) : { ok: false, status: 404, error: 'HTTP 404', json: { error: 'coin not found' }, fetchedAt: Date.now() }),
  coingeckoMark: async () => ok({ [MINT]: { usd: markUsd, last_updated_at: Math.floor(Date.now() / 1000) - 5 } }),
  mintSupply: async () => ok({ result: { value: { decimals: 9 } } }),
  currentSlot: async () => ok({ result: slot }),
  jupiterQuote: async (_m, usd) => ok({ inAmount: String(usd * 1e6), outAmount: String(Math.round((usd / 0.025) * 1e9)), priceImpactPct: '0', contextSlot: slot++, routePlan: [] }),
};

async function boot() {
  const server = await createApp({ env: { COINGECKO_API_KEY: SECRET, PH_SERVE_TTL_SEC: '0', PH_MARK_CACHE_SEC: '0' }, providers, dataFile: null });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body) => { const r = await fetch(base + path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }); return { status: r.status, text: await r.text() }; };
  return { server, call };
}

test('first screen is a loaded example with a verdict; replay controls work', async () => {
  const { server, call } = await boot();
  try {
    let r = await call('/api/replay'); let v = JSON.parse(r.text);
    assert.equal(v.step, 2); assert.equal(v.events[0].request.symbol === undefined, false);
    assert.equal(v.rows[0].served.status, 'HELD'); assert.equal(v.intents[0].attempts.at(-1).outcome, 'REFUSED');
    for (let i = 0; i < 5; i++) v = JSON.parse((await call('/api/replay/next', {})).text);
    assert.equal(v.rows[0].served.status, 'ADMITTED'); assert.equal(v.intents[0].status, 'EXECUTED');
    v = JSON.parse((await call('/api/replay/next', {})).text); assert.equal(v.step, 7, 'next past the end is a no-op');
    assert.equal((await call('/api/replay/goto', { step: 99 })).status, 400);
    assert.equal((await call('/api/replay/goto', '{bad')).status, 400);
    assert.equal((await call('/api/nope')).status, 404);
    assert.equal((await call('/../package.json')).status, 404);
    assert.equal((await call('/')).status, 200);
  } finally { server.close(); }
});

test('hosted replay makes each browser step independent and refuses stateless live sizing', async () => {
  const { createServer } = await import('node:http');
  const { default: dispatch } = await import('../api/dispatch.mjs');
  const server = createServer(dispatch);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const call = (path, body) => fetch(`http://127.0.0.1:${server.address().port}/api/dispatch?__pathname=api/${path}`,
    body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });
  try {
    const next = async (step) => (await (await call('replay/next', { step })).json()).step;
    assert.equal(await next(6), 7);
    assert.equal(await next(2), 3);
    assert.equal((await (await call('replay')).json()).step, 2);
    const resent = await (await call('replay/resubmit', { step: 7 })).json();
    assert.equal(resent.resubmit.duplicate, true);
    assert.equal(resent.resubmit.unchanged, true);
    assert.equal((await (await call('live')).json()).isolated, true);
    assert.equal((await call('live/check', { mint: 'invalid' })).status, 400);
    assert.equal((await call('v1/size', { mint: MINT, usd: 50 })).status, 503);
  } finally { server.close(); }
});

test('hosted MCP demo refuses the ticker mismatch, waits for recovery, and sizes only after release', async () => {
  const fake = fakeProviders();
  const server = await createApp({ hostedReplay: true, providers: fake.providers, dataFile: null });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const client = new Client({ name: 'hosted-test', version: '0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/api/mcp`)));
    assert.deepEqual((await client.listTools()).tools.map(({ name }) => name), ['demo_size_action']);
    const result = (await client.callTool({ name: 'demo_size_action' })).structuredContent;
    assert.equal(result.mode, 'live');
    assert.equal(result.simulated, true);
    const [wrong, first, second] = result.attempts;
    assert.equal(wrong.rule, 'R2');
    assert.equal(wrong.refused, true);
    assert.equal(first.refused, true);
    assert.match(first.reason, /passing, not yet released/);
    assert.equal('tokens' in first || 'tokens' in wrong, false);
    assert.equal(second.refused, false);
    assert.equal(second.tokens, 10000);
    assert.ok(second.slot > first.slot);
    fake.state.markUsd = 0.000025;
    const again = (await client.callTool({ name: 'demo_size_action' })).structuredContent;
    assert.ok(again.attempts.every((a) => a.refused));
  } finally {
    await client.close();
    server.close();
  }
});

test('live gate: size is served when admitted, refused with 409 when held, and recovers; no key leaks', async () => {
  const { server, call } = await boot();
  try {
    let r = await call('/api/v1/size', { mint: MINT, usd: 50 });
    assert.equal(r.status, 200); assert.ok(Math.abs(JSON.parse(r.text).tokens - 2000) < 1e-6);
    markUsd = 0.000025;
    r = await call('/api/v1/size', { mint: MINT, usd: 50 });
    assert.equal(r.status, 409); assert.ok(!/priceUsd|price_usd|tokens|0\.000025|2\.5e-5/.test(r.text), 'a refusal carries no price and no amount');
    r = await call(`/api/v1/price/${MINT}`); assert.equal(JSON.parse(r.text).status, 'HELD');
    markUsd = 0.025;
    r = await call('/api/v1/size', { mint: MINT, usd: 50 }); assert.equal(r.status, 409, 'one pass does not release');
    r = await call('/api/v1/size', { mint: MINT, usd: 50 }); assert.equal(r.status, 200, 'second pass on a newer slot releases');
    r = await call('/api/v1/size', { mint: '8tVephAi6Y3w4QbN2aXhBGWNo5c5sZNaHFBYrQ7W8RAw', usd: 50 }); assert.equal(r.status, 409);
    assert.equal((await call('/api/v1/size', { mint: 'x', usd: 50 })).status, 400);
    assert.equal((await call('/api/v1/size', { mint: MINT, usd: -1 })).status, 400);
    const first = JSON.parse((await call('/api/live/check', { mint: MINT, requestId: 'same-1' })).text);
    const again = JSON.parse((await call('/api/live/check', { mint: MINT, requestId: 'same-1' })).text);
    assert.equal(again.duplicate, true); assert.equal(again.events.length, first.events.length);
    assert.equal((await call('/api/note', { mode: 'live', seq: 1 })).status, 409, 'no LLM key: the note endpoint refuses, nothing else changes');
    for (const p of ['/api/live', '/api/replay', '/', '/app.js']) assert.ok(!(await call(p)).text.includes(SECRET));
  } finally { server.close(); }
});

test('nothing in the source can sign or send, and the client holds no rule or key', () => {
  const files = [...readdirSync('src').filter((f) => f.endsWith('.mjs')).map((f) => `src/${f}`), ...readdirSync('src/tools').map((f) => `src/tools/${f}`), 'public/app.js'];
  for (const f of files) {
    const s = readFileSync(f, 'utf8');
    assert.ok(!/@solana\/web3|Keypair|secretKey|sendTransaction|signTransaction|\/swap\/v1\/swap\b|privateKey/.test(s), f);
  }
  assert.ok(!/COINGECKO_API_KEY|x-cg-|agreementPct\s*[<>]/.test(readFileSync('public/app.js', 'utf8')));
});

test('agent run API: no log gives an empty state; a log is summarised with its own mode label', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'ph-'));
  const file = join(dir, 'run.jsonl');
  const start = async (logs) => { const app = await createApp({ env: {}, providers: {}, dataFile: null, agentLogs: logs }); await new Promise((r) => app.listen(0, '127.0.0.1', r)); return app; };
  let app = await start([file]);
  let j = await (await fetch(`http://127.0.0.1:${app.address().port}/api/agent-run`)).json();
  assert.equal(j.run, null); app.close();
  writeFileSync(file, [
    { type: 'run_start', mode: 'live', at: '2026-01-01T00:00:00.000Z', schedule: {}, watchlist: [] },
    { type: 'attempt', at: '2026-01-01T00:00:01.000Z', attempt: 1, outcome: 'REFUSED', reason: 'CoinGecko rate-limited', next: 'retry', input: { ticker: 'X' } },
    { type: 'attempt', at: '2026-01-01T00:00:31.000Z', attempt: 2, outcome: 'EXECUTED', change: 'released', input: { ticker: 'X' } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\nnot json\n');
  app = await start([join(dir, 'missing.jsonl'), file]);
  j = await (await fetch(`http://127.0.0.1:${app.address().port}/api/agent-run`)).json();
  app.close();
  assert.equal(j.run.start.mode, 'live'); assert.equal(j.run.end, null, 'an unfinished run is reported as unfinished');
  assert.deepEqual([j.run.summary.attempts, j.run.summary.executed, j.run.summary.refused, j.run.summary.retries, j.run.summary.releasedAfterHold, j.run.badLines], [2, 1, 1, 1, 1, 1]);
  assert.deepEqual(j.run.summary.reasons, { 'CoinGecko rate-limited': 1 });
});

test('the page keeps keyboard and reduced-motion guarantees in its source', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (f) => readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8');
  const css = read('styles.css'); const html = read('index.html'); const js = read('app.js');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*animation: none !important;[^}]*transition: none !important/);
  assert.match(css, /:focus-visible\s*\{[^}]*outline: 3px/);
  assert.ok(!/outline:\s*(none|0)\b/.test(css), 'no rule removes the focus outline');
  assert.ok(!/scroll-behavior:\s*smooth/.test(css) && !/behavior:\s*['"]smooth/.test(js));
  for (const src of [html, js]) { assert.ok(!/tabindex="[1-9]/.test(src), 'no positive tabindex'); assert.ok(!/onclick=|role="button"/.test(src), 'only native controls'); }
  assert.match(html, /class="skip" href="#main"/);
});
