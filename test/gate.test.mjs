import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLiveGate } from '../src/gate.mjs';
import { runCheck } from '../src/agent.mjs';
import { loadConfig } from '../src/config.mjs';
import { liveProviders } from '../src/tools/live.mjs';
import { templateExplanation } from '../src/explain.mjs';
import { Sandbox } from '../src/sandbox.mjs';
import { AgentRun, readRunLog } from '../src/runner.mjs';
import { fakeProviders, MINT, LOOKALIKE } from './helpers.mjs';

const fastCfg = { backoffMs: [1, 1] };
function gateWith(f, env = {}) {
  const g = createLiveGate({ env, providers: f.providers });
  Object.assign(g.gate.cfg, fastCfg);
  return g.gate;
}

test('marks are cached for 30 s per mint: a second check spends no CoinGecko call', async () => {
  let now = 1_800_000_000_000;
  const f = fakeProviders({ clock: () => now });
  const g = createLiveGate({ env: {}, providers: f.providers });
  const gate = new (g.gate.constructor)({ cfg: g.cfg, ledger: g.gate.ledger, providers: f.providers, clock: () => now });
  await gate.check({ mint: MINT });
  now += 10_000;
  const second = await gate.check({ mint: MINT });
  assert.equal(f.count.mark, 1); assert.equal(f.count.identity, 1);
  assert.equal(second.event.evidence.coingecko.cached, true, 'the cached mark is labelled');
  assert.equal(second.event.trace.find((t) => t.tool === 'coingecko').cached, true);
  now += 21_000;
  await gate.check({ mint: MINT });
  assert.equal(f.count.mark, 2, 'after 30 s the mark is fetched again');
  assert.deepEqual(gate.stats, { markFetches: 2, markCacheHits: 1, markCoalesced: 0 });
});

test('a cached mark cannot outlive the freshness rule: age is still measured from last_updated_at', async () => {
  let now = 1_800_000_000_000;
  const f = fakeProviders({ clock: () => now });
  const g = createLiveGate({ env: { PH_MARK_CACHE_SEC: '100000' }, providers: f.providers });
  const gate = new (g.gate.constructor)({ cfg: g.cfg, ledger: g.gate.ledger, providers: f.providers, clock: () => now });
  assert.equal((await gate.check({ mint: MINT })).event.after, 'ADMITTED');
  now += 400_000;
  const r = await gate.check({ mint: MINT });
  assert.equal(r.event.cause, 'R3'); assert.equal(r.event.after, 'HELD');
});

test('concurrent requests are coalesced: 8 callers, one check, one CoinGecko call', async () => {
  const f = fakeProviders(); f.state.markDelayMs = 30;
  const gate = gateWith(f);
  const results = await Promise.all(Array.from({ length: 8 }, () => gate.sizeAction({ mint: MINT, usd: 10 })));
  assert.equal(f.count.mark, 1); assert.equal(f.count.quote, 1);
  assert.equal(gate.ledger.state.events.length, 1);
  assert.ok(results.every((r) => r.refused === false));
});

test('a failed mark fetch is never cached', async () => {
  const f = fakeProviders(); f.state.mark429 = 3;
  const gate = gateWith(f);
  assert.equal((await gate.check({ mint: MINT })).event.after, 'HELD');
  assert.equal((await gate.check({ mint: MINT })).event.verdict, 'PASS');
  assert.equal(f.count.mark, 4);
});

test('429 gives an explicit reason everywhere: rule detail, reason, explanation, tool reply', async () => {
  const f = fakeProviders(); f.state.mark429 = 99;
  const gate = gateWith(f);
  const { event: e } = await gate.check({ mint: MINT, symbol: 'POPCAT' });
  assert.equal(e.after, 'HELD'); assert.equal(e.cause, 'R3');
  assert.equal(e.causeLabel, 'CoinGecko rate-limited');
  assert.match(e.rules.find((r) => r.id === 'R3').detail, /rate-limited \(HTTP 429\)/);
  assert.equal(e.trace.filter((t) => t.tool === 'coingecko').length, 3, 'bounded retries');
  assert.match(e.trace.at(-1).why, /rate-limited/);
  assert.match(templateExplanation(e).join(' '), /held: CoinGecko rate-limited/);
  const sized = await gate.sizeAction({ mint: MINT, usd: 10 });
  assert.equal(sized.refused, true); assert.equal(sized.reason, 'CoinGecko rate-limited');
  assert.equal((await gate.checkPrice({ mint: MINT })).reason, 'CoinGecko rate-limited');
  assert.equal(gate.ledger.served(MINT).cause, 'CoinGecko rate-limited');
});

test('429 on the identity lookup is also reported as rate-limited, not as "not listed"', async () => {
  const f = fakeProviders();
  f.providers.coingeckoIdentity = async () => ({ ok: false, status: 429, error: 'HTTP 429', retryable: true, fetchedAt: Date.now() });
  const gate = gateWith(f);
  const { event: e } = await gate.check({ mint: MINT });
  assert.equal(e.cause, 'R2'); assert.equal(e.causeLabel, 'CoinGecko rate-limited');
  assert.equal(gate.identityCache.size, 0, 'a rate-limited identity answer is not cached');
});

// ---- keyed on-chain identity source (mocked: no key was available to test it live)
const onchainOk = (over = {}) => (m, clock) => ({ ok: true, status: 200, fetchedAt: clock(), url: 'test://onchain',
  json: { data: { attributes: { address: m, name: 'Popcat', symbol: 'POPCAT', decimals: 9, coingecko_coin_id: 'popcat', ...over } } } });

test('on-chain identity: not called without a key; called and required with one', async () => {
  const f = fakeProviders();
  const gate = gateWith(f);
  const e0 = (await gate.check({ mint: MINT })).event;
  assert.equal(e0.evidence.onchain, undefined); assert.ok(!e0.trace.some((t) => t.tool === 'onchain'));
  const k = fakeProviders({ onchain: onchainOk() });
  const e1 = (await gateWith(k).check({ mint: MINT, symbol: 'POPCAT' })).event;
  assert.equal(e1.after, 'ADMITTED'); assert.equal(k.count.onchain, 1);
  assert.match(e1.rules[1].detail, /on-chain record agrees/);
  assert.deepEqual(e1.trace.map((t) => t.tool ?? 'stop').slice(0, 3), ['identity', 'onchain', 'coingecko']);
});

test('on-chain identity: disagreement, absence, refusal and rate limit each hold on R2 with a stated reason', async () => {
  const cases = [
    [onchainOk({ symbol: 'PEPE' }), /on-chain record says PEPE/, 'identity not confirmed'],
    [onchainOk({ coingecko_coin_id: 'other-coin' }), /points to other-coin/, 'identity not confirmed'],
    [(m, c) => ({ ok: true, status: 200, fetchedAt: c(), json: { data: { attributes: { address: LOOKALIKE, symbol: 'POPCAT' } } } }), /does not name this address/, 'identity not confirmed'],
    [(m, c) => ({ ok: false, status: 404, error: 'HTTP 404', retryable: false, fetchedAt: c() }), /no token at this address/, 'identity not confirmed'],
    [(m, c) => ({ ok: false, status: 401, error: 'HTTP 401', retryable: false, fetchedAt: c() }), /refused the key \(HTTP 401\)/, 'identity not confirmed'],
    [(m, c) => ({ ok: false, status: 429, error: 'HTTP 429', retryable: true, fetchedAt: c() }), /rate-limited/, 'CoinGecko rate-limited'],
    [(m, c) => ({ ok: true, status: 200, fetchedAt: c(), json: { data: null } }), /does not name this address/, 'identity not confirmed'],
  ];
  for (const [mock, detail, label] of cases) {
    const k = fakeProviders({ onchain: mock });
    const e = (await gateWith(k).check({ mint: MINT })).event;
    assert.equal(e.after, 'HELD'); assert.equal(e.cause, 'R2'); assert.equal(e.causeLabel, label);
    assert.match(e.rules[1].detail, detail);
    assert.equal(k.count.mark, undefined, 'no price is fetched for an unconfirmed identity');
  }
  const ok = fakeProviders({ onchain: onchainOk({ coingecko_coin_id: null }) });
  assert.equal((await gateWith(ok).check({ mint: MINT })).event.after, 'ADMITTED', 'a record with no coin id still confirms address and ticker');
});

test('with a key the adapter calls the pro host with the pro header, and the key appears in no URL', async () => {
  const seen = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { seen.push({ url: String(url), headers: init.headers }); return new Response(JSON.stringify({ data: { attributes: { address: MINT, name: 'Popcat', symbol: 'POPCAT', decimals: 9, coingecko_coin_id: 'popcat', extra: 'dropped' } } }), { status: 200 }); };
  try {
    const p = liveProviders({ env: { COINGECKO_API_KEY: 'CG-secret-123' } });
    const raw = await p.coingeckoOnchainToken(MINT);
    assert.equal(seen[0].url, `https://pro-api.coingecko.com/api/v3/onchain/networks/solana/tokens/${MINT}`);
    assert.equal(seen[0].headers['x-cg-pro-api-key'], 'CG-secret-123');
    assert.ok(!JSON.stringify(raw).includes('CG-secret-123'));
    assert.equal(raw.json.data.attributes.extra, undefined);
    assert.equal(liveProviders({ env: {} }).coingeckoOnchainToken, undefined, 'keyless: the on-chain source does not exist');
    const demo = liveProviders({ env: { COINGECKO_API_KEY: 'k', COINGECKO_API_PLAN: 'demo' } });
    await demo.coingeckoOnchainToken(MINT);
    assert.ok(seen[1].url.startsWith('https://api.coingecko.com/') && seen[1].headers['x-cg-demo-api-key'] === 'k');
  } finally { globalThis.fetch = real; }
});

// ---- scheduled agent
test('agent run: acts through the gate, retries a held action with backoff, gives up after the limit, logs every attempt', async () => {
  let now = 1_800_000_000_000;
  const f = fakeProviders({ clock: () => now });
  const g = createLiveGate({ env: { PH_MARK_CACHE_SEC: '0' }, providers: f.providers });
  const gate = new (g.gate.constructor)({ cfg: { ...g.cfg, backoffMs: [0, 0] }, ledger: g.gate.ledger, providers: f.providers, clock: () => now });
  gate.ledger.cfg = gate.cfg;
  const watch = [{ symbol: 'POPCAT', mint: MINT, balance: 42000 }, { symbol: 'PYUSD', mint: LOOKALIKE, balance: 500 }];
  const sandbox = new Sandbox({ ledger: gate.ledger, balances: { [MINT]: 42000, [LOOKALIKE]: 500 } });
  const lines = [];
  const run = new AgentRun({ gate, sandbox, watchlist: watch, write: (l) => lines.push(JSON.stringify(l)), mode: 'test', clock: () => now, opts: { intervalSec: 600, usd: 20 } });
  const advance = async (sec) => { for (let i = 0; i < sec; i += 5) { now += 5000; await run.tick(); } };

  await run.tick();
  await advance(300); // PYUSD starts at +300 s
  f.state.markUsd = 0.000025; // POPCAT goes bad before its second action
  await advance(330);
  f.state.markUsd = 0.025;
  await advance(400);
  run.finish();

  const log = readRunLog(lines.join('\n'));
  const pop = log.attempts.filter((a) => a.input.ticker === 'POPCAT');
  const pyAll = log.attempts.filter((a) => a.input.ticker === 'PYUSD');
  const py = pyAll.filter((a) => a.action === pyAll[0].action);
  assert.equal(pop[0].outcome, 'EXECUTED'); assert.ok(Math.abs(pop[0].tokens - 800) < 1e-6);
  const second = pop.filter((a) => a.action === pop[1].action);
  assert.deepEqual(second.map((a) => a.outcome), ['REFUSED', 'REFUSED', 'REFUSED', 'EXECUTED']);
  assert.equal(second[0].reason, 'sources conflict'); assert.equal(second[0].retry_in_sec, 30); assert.equal(second[1].retry_in_sec, 60);
  assert.match(second[2].reason, /passing, not yet released/); assert.equal(second[2].retry_in_sec, 120);
  assert.equal(second[3].change, 'released');
  assert.ok(Date.parse(second[1].at) - Date.parse(second[0].at) >= 30_000, 'backoff is honoured');
  assert.deepEqual(py.map((a) => a.next), ['retry', 'retry', 'retry', 'abandoned']);
  assert.deepEqual(py.slice(0, 3).map((a) => a.retry_in_sec), [30, 60, 120]);
  assert.ok(py.every((a) => a.outcome === 'REFUSED' && a.reason === 'identity not confirmed' && !('tokens' in a)));
  assert.equal(sandbox.balances[LOOKALIKE], 500, 'a refused action moves nothing');
  for (const a of log.attempts) { assert.ok(a.at && a.input.mint && a.verdict && a.rules.length === 5 && a.evidence); }
  assert.equal(log.start.type, 'run_start'); assert.equal(log.end.executed, log.summary.executed);
  assert.equal(log.summary.abandoned, 1); assert.equal(log.badLines, 0);
  assert.equal(readRunLog(lines.join('\n') + '\n{broken').badLines, 1);
});
