import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCheck } from '../src/agent.mjs';
import { loadConfig } from '../src/config.mjs';
import { USDC_MINT } from '../src/config.mjs';

const cfg = loadConfig({}, {});
const MINT = '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr';
const T0 = 1_800_000_000_000;

function fake(over = {}) {
  const count = {};
  const hit = (k) => { count[k] = (count[k] ?? 0) + 1; return count[k]; };
  const ok = (json) => ({ ok: true, status: 200, json, fetchedAt: T0, url: 'test://' });
  const base = {
    coingeckoIdentity: async () => ok({ id: 'popcat', symbol: 'popcat', name: 'Popcat', platforms: { solana: MINT } }),
    coingeckoMark: async () => ok({ [MINT]: { usd: 0.025, last_updated_at: T0 / 1000 - 10 } }),
    mintSupply: async () => ok({ result: { value: { decimals: 9 } } }),
    currentSlot: async () => ok({ result: 5001 }),
    jupiterQuote: async (_m, usd) => ok({ inAmount: String(usd * 1e6), outAmount: String(Math.round((usd / 0.025) * 1e9)), priceImpactPct: '0.0001', contextSlot: 5000, routePlan: [] }),
  };
  const p = {};
  for (const k of Object.keys(base)) p[k] = async (...a) => (over[k] ?? base[k])(...a, hit(k));
  return { p, count };
}
const check = (p, waits = []) => runCheck({ request: { id: 'r', mint: MINT, symbol: 'POPCAT' }, providers: p, cfg, clock: () => T0, sleep: async (ms) => waits.push(ms) });

test('clean path: five calls, PASS', async () => {
  const { p } = fake();
  const c = await check(p);
  assert.equal(c.result.verdict, 'PASS'); assert.equal(c.calls, 5);
  assert.deepEqual(c.trace.map((t) => t.tool ?? 'stop'), ['identity', 'coingecko', 'decimals', 'jupiter', 'slot', 'stop']);
});
test('retryable failure is retried at most maxAttempts times with backoff, then held', async () => {
  const waits = [];
  const { p, count } = fake({ coingeckoMark: async () => ({ ok: false, status: 429, error: 'HTTP 429', retryable: true, fetchedAt: T0 }) });
  const c = await check(p, waits);
  assert.equal(count.coingeckoMark, 3); assert.deepEqual(waits, [500, 2000]);
  assert.equal(c.result.cause, 'R3'); assert.equal(count.jupiterQuote, undefined, 'no quote is fetched for a mark that never arrived');
});
test('a transient failure recovers inside the retry limit', async () => {
  const { p, count } = fake({ currentSlot: async (n) => (n < 2 ? { ok: false, status: 0, error: 'timeout', retryable: true, fetchedAt: T0 } : { ok: true, status: 200, json: { result: 5001 }, fetchedAt: T0 }) });
  const c = await check(p);
  assert.equal(count.currentSlot, 2); assert.equal(c.result.verdict, 'PASS');
});
test('unlisted mint: one call, no retry, no price lookup', async () => {
  const { p, count } = fake({ coingeckoIdentity: async () => ({ ok: false, status: 404, error: 'HTTP 404', retryable: false, json: { error: 'coin not found' }, fetchedAt: T0 }) });
  const c = await check(p);
  assert.equal(c.calls, 1); assert.equal(c.result.cause, 'R2'); assert.equal(count.coingeckoMark, undefined);
});
test('identity record naming a different mint is refused', async () => {
  const { p } = fake({ coingeckoIdentity: async () => ({ ok: true, status: 200, json: { id: 'x', symbol: 'popcat', name: 'X', platforms: { solana: USDC_MINT } }, fetchedAt: T0 }) });
  assert.equal((await check(p)).result.cause, 'R2');
});
test('disagreement triggers one smaller probe, then holds', async () => {
  const { p, count } = fake({ coingeckoMark: async () => ({ ok: true, status: 200, json: { [MINT]: { usd: 0.03, last_updated_at: T0 / 1000 - 10 } }, fetchedAt: T0 }) });
  const c = await check(p);
  assert.equal(count.jupiterQuote, 2); assert.equal(c.result.cause, 'R5');
});
test('stale mark stops before spending on-chain calls', async () => {
  const { p, count } = fake({ coingeckoMark: async () => ({ ok: true, status: 200, json: { [MINT]: { usd: 0.025, last_updated_at: T0 / 1000 - 900 } }, fetchedAt: T0 }) });
  const c = await check(p);
  assert.equal(c.result.cause, 'R3'); assert.equal(count.jupiterQuote, undefined);
});
test('malformed provider bodies are held, not thrown', async () => {
  for (const over of [
    { coingeckoMark: async () => ({ ok: true, status: 200, json: { [MINT]: { usd: 'abc' } }, fetchedAt: T0 }) },
    { coingeckoMark: async () => ({ ok: true, status: 200, json: { [MINT]: { usd: 0.025 } }, fetchedAt: T0 }) },
    { coingeckoMark: async () => ({ ok: true, status: 200, json: { [MINT]: { usd: -1, last_updated_at: 1 } }, fetchedAt: T0 }) },
    { jupiterQuote: async () => ({ ok: true, status: 200, json: { inAmount: '5', outAmount: '100' }, fetchedAt: T0 }) },
    { jupiterQuote: async () => ({ ok: true, status: 200, json: null, fetchedAt: T0 }) },
    { mintSupply: async () => ({ ok: true, status: 200, json: { error: { message: 'not a mint' } }, fetchedAt: T0 }) },
    { currentSlot: async () => ({ ok: true, status: 200, json: {}, fetchedAt: T0 }) },
  ]) assert.equal((await check(fake(over).p)).result.verdict, 'FAIL');
});
test('the call budget is a hard stop', async () => {
  const tight = { ...cfg, maxToolCalls: 2 };
  const { p } = fake();
  const c = await runCheck({ request: { id: 'r', mint: MINT }, providers: p, cfg: tight, clock: () => T0, sleep: async () => {} });
  assert.equal(c.calls, 2); assert.equal(c.result.verdict, 'FAIL');
});
