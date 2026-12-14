import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, transition, validateRequest, scaleDiagnosis } from '../src/policy.mjs';
import { loadConfig } from '../src/config.mjs';

const cfg = loadConfig({}, {});
const MINT = '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr';
const NOW = 1_800_000_000_000;
const good = (o = {}) => ({
  identity: { ok: true, coinId: 'popcat', symbol: 'POPCAT', name: 'Popcat' },
  coingecko: { ok: true, priceUsd: 0.0250, observedAt: NOW - 20_000 },
  jupiter: { ok: true, priceUsd: 0.0251, probeUsd: 100, slot: 1000, observedAt: NOW - 1000 },
  slot: { ok: true, slot: 1002 },
  ...o,
});
const run = (ev, req = { mint: MINT, symbol: 'POPCAT' }) => evaluate(req, ev, NOW, cfg);

test('all five rules pass on agreeing, fresh evidence', () => {
  const r = run(good());
  assert.equal(r.verdict, 'PASS');
  assert.deepEqual(r.rules.map((x) => x.pass), [true, true, true, true, true]);
});
test('R1: malformed mint is refused', () => {
  assert.ok(validateRequest({ mint: 'not-a-mint' }));
  assert.equal(run(good(), { mint: '0xabc' }).cause, 'R1');
});
test('R2: a mint CoinGecko does not list is held even with a Jupiter price', () => {
  const r = run(good({ identity: { ok: false, notListed: true, error: 'CoinGecko lists no coin for this mint' } }));
  assert.equal(r.verdict, 'FAIL'); assert.equal(r.cause, 'R2');
});
test('R2: ticker mismatch is held', () => {
  assert.equal(run(good(), { mint: MINT, symbol: 'PYUSD' }).cause, 'R2');
});
test('R3: mark older than the limit is held, using last_updated_at', () => {
  const r = run(good({ coingecko: { ok: true, priceUsd: 0.025, observedAt: NOW - 301_000 } }));
  assert.equal(r.cause, 'R3');
  assert.equal(run(good({ coingecko: { ok: true, priceUsd: 0.025, observedAt: NOW - 300_000 } })).verdict, 'PASS');
});
test('R3: unavailable mark is held', () => {
  assert.equal(run(good({ coingecko: { ok: false, error: 'HTTP 429' } })).cause, 'R3');
});
test('R4: missing quote, old quote, slot lag and unreadable tip are all held', () => {
  assert.equal(run(good({ jupiter: { ok: false, error: 'timeout' } })).cause, 'R4');
  assert.equal(run(good({ jupiter: { ...good().jupiter, observedAt: NOW - 61_000 } })).cause, 'R4');
  assert.equal(run(good({ slot: { ok: true, slot: 1151 } })).cause, 'R4');
  assert.equal(run(good({ slot: { ok: false, error: 'x' } })).cause, 'R4');
  const noQuote = good(); delete noQuote.jupiter;
  assert.equal(run(noQuote).verdict, 'FAIL');
});
test('R5: disagreement beyond the limit is held; boundary is inclusive', () => {
  assert.equal(run(good({ jupiter: { ...good().jupiter, priceUsd: 0.0250 / 1.0251 } })).cause, 'R5');
  assert.equal(run(good({ jupiter: { ...good().jupiter, priceUsd: 0.0250 / 1.0249 } })).verdict, 'PASS');
});
test('R5: a power-of-ten gap is diagnosed as a unit error', () => {
  const r = run(good({ coingecko: { ok: true, priceUsd: 0.0000251, observedAt: NOW - 1000 } }));
  assert.equal(r.cause, 'R5'); assert.equal(r.diagnosis.power, -3);
  assert.equal(scaleDiagnosis(1.3, 1, 2.5), null);
});
test('the smaller probe is preferred when present', () => {
  const r = run(good({ jupiter: { ...good().jupiter, priceUsd: 0.027 }, jupiterSmall: { ok: true, priceUsd: 0.0251, probeUsd: 10, slot: 1000, observedAt: NOW - 500 } }));
  assert.equal(r.verdict, 'PASS');
});
test('missing evidence can never pass', () => {
  assert.equal(run({}).verdict, 'FAIL');
  assert.equal(run({ identity: good().identity }).verdict, 'FAIL');
});

const PASS = { verdict: 'PASS' }; const FAIL = { verdict: 'FAIL' };
const ev = (slot) => good({ jupiter: { ...good().jupiter, slot } });
test('transition: admit, hold, recover over two newer slots, release', () => {
  let s = transition(null, PASS, ev(10), 1, cfg); assert.equal(s.status, 'ADMITTED');
  s = transition(s, FAIL, ev(11), 2, cfg); assert.equal(s.status, 'HELD'); assert.equal(s.heldSince, 2);
  assert.equal(s.lastGood.admittedAt, 1, 'last admitted price is kept');
  s = transition(s, PASS, ev(20), 3, cfg); assert.equal(s.status, 'HELD'); assert.equal(s.streak, 1);
  s = transition(s, PASS, ev(20), 4, cfg); assert.equal(s.status, 'HELD', 'same slot does not count');
  s = transition(s, FAIL, ev(21), 5, cfg); assert.equal(s.streak, 0, 'a failure resets the streak');
  s = transition(s, PASS, ev(30), 6, cfg); s = transition(s, PASS, ev(31), 7, cfg);
  assert.equal(s.status, 'ADMITTED'); assert.equal(s.change, 'released'); assert.equal(s.heldSince, null);
});
test('transition: a mint first seen failing is held with no admitted price', () => {
  const s = transition(null, FAIL, {}, 1, cfg);
  assert.equal(s.status, 'HELD'); assert.equal(s.lastGood, null);
});
