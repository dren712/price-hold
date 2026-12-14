import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Replay } from '../src/replay.mjs';
import { loadConfig } from '../src/config.mjs';
import { HERO, TOKENS } from '../fixtures/tokens.mjs';
import { templateExplanation, ungroundedNumbers } from '../src/explain.mjs';

const cfg = loadConfig({}, {});
const hero = (results) => results.find((r) => r.event.request.mint === HERO.mint).event;

test('replay walks clean → corrupt → conflicting → unavailable → stale → recovering → recovered', async () => {
  const r = new Replay({ cfg });
  const seen = [];
  while (!r.done) seen.push(hero(await r.next()));
  assert.deepEqual(seen.map((e) => e.change), ['admitted', 'held', 'still held', 'still held', 'still held', 'recovering 1/2', 'released']);
  assert.deepEqual(seen.map((e) => e.cause), [null, 'R5', 'R5', 'R3', 'R3', null, null]);
  assert.equal(seen[1].diagnosis.power, -3, 'corrupt step is diagnosed as a 10^-3 unit error');
  assert.equal(seen[3].trace.filter((t) => t.tool === 'coingecko').length, cfg.maxAttempts, 'unavailable step retries to the limit');
  assert.ok(seen[3].trace.every((t) => t.tool !== 'jupiter'));
  for (const e of seen) assert.equal(Boolean(e.meta.injected), [1, 2, 3, 4].includes(seen.indexOf(e)), 'injected steps are labelled, recorded ones are not');
  for (const e of seen) assert.ok(templateExplanation(e).length > 0);
});

test('the action is refused while held and runs once, by itself, on release', async () => {
  const r = new Replay({ cfg });
  await r.next();
  const before = r.sandbox.balances[HERO.mint];
  const admitted = r.ledger.served(HERO.mint).priceUsd;
  await r.next();
  const intent = r.sandbox.intents[0];
  assert.equal(intent.status, 'PENDING'); assert.equal(intent.attempts[0].outcome, 'REFUSED');
  assert.ok(intent.attempts[0].unguardedTokens > before, 'unguarded, the faulty mark would size more than the whole balance');
  assert.equal(r.ledger.served(HERO.mint).priceUsd, null, 'a held mint serves no usable price');
  assert.equal(r.ledger.served(HERO.mint).lastAdmitted.priceUsd, admitted);
  for (let i = 0; i < 4; i++) { await r.next(); assert.equal(intent.status, 'PENDING'); assert.equal(r.sandbox.balances[HERO.mint], before); }
  await r.next();
  assert.equal(intent.status, 'EXECUTED');
  assert.equal(intent.attempts.filter((a) => a.outcome === 'REFUSED').length, 5);
  assert.ok(Math.abs(intent.result.tokens * intent.result.priceUsd - 250) < 1e-9);
  assert.ok(Math.abs(before - r.sandbox.balances[HERO.mint] - intent.result.tokens) < 1e-6);
  r.sandbox.retryPending(Date.now()); r.sandbox.attempt(intent, Date.now());
  assert.equal(intent.attempts.filter((a) => a.outcome === 'EXECUTED').length, 1, 'never runs twice');
});

test('other tokens stay admitted throughout; the look-alike mint is held on identity at one call per check', async () => {
  const r = new Replay({ cfg });
  while (!r.done) {
    const res = await r.next();
    for (const { event: e } of res) {
      if (e.request.symbol === 'PYUSD') { assert.equal(e.cause, 'R2'); assert.equal(e.calls, 1); assert.equal(e.after, 'HELD'); }
      else if (e.request.mint !== HERO.mint) assert.equal(e.after, 'ADMITTED', `${e.request.symbol} step ${r.step}`);
    }
  }
  assert.equal(TOKENS.length, 4);
});

test('duplicate delivery changes nothing at every step', async () => {
  const r = new Replay({ cfg });
  while (!r.done) { await r.next(); const d = r.resubmitLast(); assert.ok(d.duplicate && d.unchanged); }
  assert.equal(r.ledger.state.events.length, 28);
});

test('replay is deterministic', async () => {
  const a = new Replay({ cfg }); const b = new Replay({ cfg });
  await a.goto(7); await b.goto(7);
  assert.equal(JSON.stringify(a.ledger.state), JSON.stringify(b.ledger.state));
});

test('a model note citing a number absent from the evidence is rejected', async () => {
  const r = new Replay({ cfg });
  await r.next(); const e = hero(await r.next());
  assert.equal(ungroundedNumbers('The price is fine at $9999.42, release it.', e).length, 1);
  assert.equal(ungroundedNumbers('The mark and the quote disagree.', e).length, 0);
});
