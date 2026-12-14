// Replays archived provider responses through the same agent, policy, ledger and
// sandbox code as live mode, on a virtual clock taken from the recorded timestamps.
import { readFileSync } from 'node:fs';
import { runCheck } from './agent.mjs';
import { Ledger } from './ledger.mjs';
import { Sandbox } from './sandbox.mjs';
import { TOKENS, HERO } from '../fixtures/tokens.mjs';
import { STEPS } from '../fixtures/scenario.mjs';

export const loadRecording = () => JSON.parse(readFileSync(new URL('../fixtures/recorded.json', import.meta.url), 'utf8'));
const clone = (x) => JSON.parse(JSON.stringify(x));

function virtualClock(start) {
  let t = start;
  return { now: () => t, touch: (x) => { if (x > t) t = x; }, advance: (ms) => { t += ms; } };
}

function replayProviders({ recording, rec, mint, inject, clock, firstRound }) {
  const seen = (raw) => { clock.touch(raw.fetchedAt); return raw; };
  return {
    mode: 'replay',
    // Identity was recorded once, before the rounds, and is served from that record (live mode caches it the same way).
    async coingeckoIdentity() { return { ...recording.identity[mint], cached: true }; },
    async coingeckoMark() {
      if (inject?.kind === 'coingecko-429') return { ok: false, status: 429, error: 'HTTP 429', retryable: true, json: null, url: rec.coingecko.url, fetchedAt: clock.now(), injected: true };
      const raw = clone(rec.coingecko);
      if (inject?.kind === 'mark-scale') { raw.json[mint].usd *= inject.factor; raw.injected = true; }
      if (inject?.kind === 'mark-stale') { raw.json[mint].last_updated_at -= inject.ageSec; raw.injected = true; }
      return seen(raw);
    },
    async mintSupply() { return seen(rec.supply); },
    async currentSlot() { return seen(rec.slot); },
    async jupiterQuote(_mint, usd) {
      const raw = clone(rec.quotes[usd] ?? { ok: false, status: 0, error: 'no recorded quote at this size', retryable: false, fetchedAt: clock.now() });
      if (inject?.kind === 'jupiter-scale' && raw.ok) { raw.json.outAmount = String(Math.round(Number(raw.json.outAmount) * inject.factor)); raw.injected = true; }
      return seen(raw);
    },
  };
}

export class Replay {
  constructor({ cfg, recording = loadRecording() }) {
    this.cfg = cfg;
    this.recording = recording;
    this.ledger = new Ledger({ cfg });
    this.sandbox = new Sandbox({ ledger: this.ledger, balances: Object.fromEntries(TOKENS.map((t) => [t.mint, t.balance])) });
    this.step = 0; // number of steps applied
    this.rawMarks = {};
  }

  get steps() { return STEPS; }
  get done() { return this.step >= STEPS.length; }
  reset() { this.ledger.reset(); this.sandbox.reset(); this.step = 0; this.rawMarks = {}; }

  async goto(n) {
    this.reset();
    for (let i = 0; i < Math.min(Math.max(n, 0), STEPS.length); i++) await this.next();
  }

  async next() {
    if (this.done) return [];
    const def = STEPS[this.step];
    const round = this.recording.rounds[this.step];
    const results = [];
    let endedAt = round.startedAt;
    for (const token of TOKENS) {
      const rec = round.tokens[token.mint] ?? null;
      const inject = token.mint === HERO.mint ? def.inject : null;
      const start = rec ? rec.coingecko.fetchedAt - 300 : round.startedAt;
      const clock = virtualClock(start);
      const providers = replayProviders({ recording: this.recording, rec, mint: token.mint, inject, clock, firstRound: this.step === 0 });
      const request = { id: `replay-${def.key}-${token.symbol}`, mint: token.mint, symbol: token.symbol, requestedAt: clock.now() };
      const check = await runCheck({ request, providers, cfg: this.cfg, clock: clock.now, sleep: async (ms) => clock.advance(ms) });
      results.push(this.ledger.apply(request, check, { mode: 'replay', step: def.key, injected: inject ? { ...inject, note: def.blurb } : null }));
      if (check.evidence.coingecko?.ok) this.rawMarks[token.mint] = check.evidence.coingecko.priceUsd;
      endedAt = Math.max(endedAt, check.decidedAt);
    }
    if (def.intent) this.sandbox.createIntent({ ...def.intent, mint: HERO.mint, symbol: HERO.symbol, at: endedAt });
    else this.sandbox.retryPending(endedAt);
    this.step++;
    return results;
  }

  /** Deliver the last POPCAT request again. Must change nothing and spend no calls. */
  resubmitLast() {
    if (this.step === 0) return null;
    const id = `replay-${STEPS[this.step - 1].key}-${HERO.symbol}`;
    const before = JSON.stringify(this.ledger.state);
    const r = this.ledger.apply({ id, mint: HERO.mint }, null);
    return { requestId: id, duplicate: Boolean(r.duplicate), unchanged: before === JSON.stringify(this.ledger.state), decision: r.event?.seq ?? null };
  }
}
