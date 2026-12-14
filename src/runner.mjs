// The scheduled agent: works through a watchlist on its own. Each cycle it wants to
// take a sandbox action per token, asks the gate, and either runs the action or
// backs off and tries again. No language model. Every attempt is one JSONL line.
import { describeDecision } from './gate.mjs';

export const DEFAULT_RUN = { intervalSec: 120, usd: 20, retryBackoffSec: [30, 60, 120], maxAttempts: 4 };

export class AgentRun {
  /** write(line: object) appends one record; it must not throw away or rewrite earlier ones. */
  constructor({ gate, sandbox, watchlist, write, mode, opts = {}, clock = () => Date.now() }) {
    this.gate = gate; this.sandbox = sandbox; this.watchlist = watchlist; this.write = write; this.mode = mode; this.clock = clock;
    this.opts = { ...DEFAULT_RUN, ...opts };
    this.open = new Map(); // mint -> { intent, attempts, nextAt }
    this.nextIntentAt = new Map();
    this.n = 0; this.busy = false;
    this.counts = { attempts: 0, executed: 0, refused: 0, abandoned: 0, intents: 0, holdReasons: {} };
    const t0 = clock();
    // Stagger the watchlist across the interval so calls are spread out.
    watchlist.forEach((t, i) => this.nextIntentAt.set(t.mint, t0 + Math.round((i * this.opts.intervalSec * 1000) / watchlist.length)));
    this.startedAt = t0;
    this.write({ type: 'run_start', mode, at: iso(t0), schedule: this.opts, thresholds: pick(gate.cfg), coingecko_key: gate.providers.coingeckoOnchainToken ? 'set' : 'none',
      watchlist: watchlist.map((t) => ({ ticker: t.symbol, mint: t.mint, simulated_balance: sandbox.balances[t.mint] ?? 0 })),
      note: 'Sandbox actions only. Balances are simulated numbers; nothing is signed or sent.' });
  }

  /** Do everything that is due now. Safe to call on any timer; overlapping calls are ignored. */
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const t of this.watchlist) {
        const now = this.clock();
        let job = this.open.get(t.mint);
        if (!job && now >= this.nextIntentAt.get(t.mint)) {
          const intent = { id: `act-${String(++this.n).padStart(4, '0')}`, mint: t.mint, symbol: t.symbol, usd: this.opts.usd, createdAt: now, status: 'PENDING', attempts: [], result: null };
          this.sandbox.intents.push(intent);
          this.counts.intents++;
          this.nextIntentAt.set(t.mint, now + this.opts.intervalSec * 1000);
          job = { intent, attempts: 0, nextAt: now };
          this.open.set(t.mint, job);
        }
        if (job && now >= job.nextAt) await this.#attempt(t, job);
      }
    } finally { this.busy = false; }
  }

  async #attempt(t, job) {
    const started = this.clock();
    const { event } = await this.gate.check({ mint: t.mint, symbol: t.symbol }); // a fresh check for every attempt
    const d = describeDecision(event, this.gate.ledger.served(t.mint));
    this.sandbox.attempt(job.intent, this.clock());
    const a = job.intent.attempts.at(-1);
    job.attempts++;
    this.counts.attempts++;
    const line = { type: 'attempt', mode: this.mode, at: iso(this.clock()), action: job.intent.id, attempt: job.attempts,
      input: { ticker: t.symbol, mint: t.mint, usd: job.intent.usd, intent: `send $${job.intent.usd} of ${t.symbol} (sandbox)` },
      verdict: d.status, change: d.change, reason: d.reason, rule: d.rule, outcome: a.outcome, duration_ms: this.clock() - started };
    if (a.outcome === 'EXECUTED') {
      Object.assign(line, { tokens: a.tokens, price_usd: a.priceUsd, simulated_balance_after: this.sandbox.balances[t.mint] });
      this.counts.executed++; this.open.delete(t.mint);
    } else {
      this.counts.refused++;
      const why = d.reason ?? a.reason;
      this.counts.holdReasons[why] = (this.counts.holdReasons[why] ?? 0) + 1;
      line.reason = why;
      if (job.attempts >= this.opts.maxAttempts) {
        job.intent.status = 'ABANDONED'; this.counts.abandoned++; this.open.delete(t.mint);
        Object.assign(line, { next: 'abandoned', note: `Gave up after ${job.attempts} attempts. A new action is planned at the next interval.` });
      } else {
        const wait = this.opts.retryBackoffSec[Math.min(job.attempts - 1, this.opts.retryBackoffSec.length - 1)];
        job.nextAt = this.clock() + wait * 1000;
        Object.assign(line, { next: 'retry', retry_in_sec: wait, retry_at: iso(job.nextAt) });
      }
    }
    Object.assign(line, { decision: d.decision, calls: d.calls, rules: d.rules, evidence: d.evidence, tool_calls: d.attempts });
    this.write(line);
  }

  finish(extra = {}) {
    const now = this.clock();
    this.write({ type: 'run_end', mode: this.mode, at: iso(now), duration_sec: Math.round((now - this.startedAt) / 1000), ...extra, ...this.counts,
      still_open: [...this.open.values()].map((j) => j.intent.id), mark_cache: this.gate.stats });
  }
}

const iso = (ms) => new Date(ms).toISOString();
const pick = (c) => ({ maxMarkAgeSec: c.maxMarkAgeSec, maxQuoteAgeSec: c.maxQuoteAgeSec, maxSlotLag: c.maxSlotLag, agreementPct: c.agreementPct, recoveryPasses: c.recoveryPasses, maxAttempts: c.maxAttempts, markCacheSec: c.markCacheSec });

/** Read a JSONL run log into { start, end, attempts, summary }. Bad lines are counted, not guessed at. */
export function readRunLog(text) {
  const out = { start: null, end: null, attempts: [], pauses: [], badLines: 0 };
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    let j; try { j = JSON.parse(raw); } catch { out.badLines++; continue; }
    if (j.type === 'run_start') { out.start = j; out.end = null; out.attempts = []; out.pauses = []; } // a file may hold several runs; show the latest
    else if (j.type === 'run_end') out.end = j;
    else if (j.type === 'attempt') out.attempts.push(j);
    else if (j.type === 'pause') out.pauses.push(j);
  }
  const a = out.attempts;
  const reasons = {};
  for (const x of a) if (x.outcome === 'REFUSED') reasons[x.reason] = (reasons[x.reason] ?? 0) + 1;
  // The longest silence in the log. A gap far above the schedule means the machine was paused, and is shown as such.
  const times = [out.start?.at, ...a.map((x) => x.at)].filter(Boolean).map(Date.parse);
  let longestGapSec = 0; let gapFrom = null;
  for (let i = 1; i < times.length; i++) if (times[i] - times[i - 1] > longestGapSec * 1000) { longestGapSec = Math.round((times[i] - times[i - 1]) / 1000); gapFrom = new Date(times[i - 1]).toISOString(); }
  out.summary = { longestGapSec, longestGapFrom: gapFrom, attempts: a.length, executed: a.filter((x) => x.outcome === 'EXECUTED').length, refused: a.filter((x) => x.outcome === 'REFUSED').length,
    abandoned: a.filter((x) => x.next === 'abandoned').length, retries: a.filter((x) => x.attempt > 1).length, reasons,
    releasedAfterHold: a.filter((x) => x.change === 'released').length,
    firstAt: a[0]?.at ?? out.start?.at ?? null, lastAt: out.end?.at ?? a.at(-1)?.at ?? null };
  return out;
}
