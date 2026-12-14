// The price ledger: the only place price state changes. It takes the policy
// result and applies policy.transition. Applying the same request id twice is a
// no-op. It holds no keys and has no code path to any wallet.
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { transition, CAUSE_LABEL } from './policy.mjs';

const empty = () => ({ mints: {}, events: [], processed: {} });

export class Ledger {
  constructor({ cfg, file = null }) {
    this.cfg = cfg;
    this.file = file;
    this.state = empty();
    if (file && existsSync(file)) {
      try { this.state = { ...empty(), ...JSON.parse(readFileSync(file, 'utf8')) }; } catch { /* unreadable file: start empty rather than guess */ }
    }
  }

  reset() { this.state = empty(); this.#save(); }
  seen(requestId) { const seq = this.state.processed[requestId]; return seq === undefined ? null : this.state.events[seq - 1]; }

  /** check = output of agent.runCheck. Returns { event, duplicate }. */
  apply(request, check, meta = {}) {
    if (!request.id) throw new Error('request.id is required');
    const dup = this.seen(request.id);
    if (dup) return { duplicate: true, event: dup };

    const prior = this.state.mints[request.mint] ?? null;
    const { change, ...next } = transition(prior, check.result, check.evidence, check.decidedAt, this.cfg);
    const event = {
      seq: this.state.events.length + 1,
      request, meta,
      startedAt: check.startedAt, decidedAt: check.decidedAt, calls: check.calls,
      trace: check.trace, evidence: check.evidence,
      markUsd: check.evidence.coingecko?.ok ? check.evidence.coingecko.priceUsd : null,
      verdict: check.result.verdict, rules: check.result.rules, cause: check.result.cause,
      causeLabel: check.result.cause ? check.result.causeLabel ?? CAUSE_LABEL[check.result.cause] : null,
      diagnosis: check.result.diagnosis,
      before: prior?.status ?? 'NONE', after: next.status, change, streak: next.streak, lastGood: next.lastGood,
    };
    this.state.mints[request.mint] = next;
    this.state.events.push(event);
    this.state.processed[request.id] = event.seq;
    this.#save();
    return { event };
  }

  attachNote(seq, note) {
    const e = this.state.events[seq - 1];
    if (e) { e.aiNote = note; this.#save(); }
  }

  lastEvent(mint) { return this.state.events.findLast((e) => e.request.mint === mint) ?? null; }

  /** What a downstream agent, wallet or app is allowed to use for this mint. */
  served(mint) {
    const s = this.state.mints[mint];
    if (!s) return { mint, status: 'UNKNOWN', priceUsd: null, usable: false, note: 'No check has run for this mint.' };
    const last = this.lastEvent(mint);
    if (s.status === 'ADMITTED') return { mint, status: 'ADMITTED', usable: true, priceUsd: s.lastGood.priceUsd, markUpdatedAt: s.lastGood.markUpdatedAt, admittedAt: s.lastGood.admittedAt, decision: last.seq };
    return {
      mint, status: 'HELD', usable: false, priceUsd: null,
      heldMarkUsd: last.markUsd, cause: last.causeLabel ?? `passing, not yet released (${s.streak} of ${this.cfg.recoveryPasses} passes)`, causeRule: last.cause, heldSince: s.heldSince,
      recovery: { passes: s.streak, needed: this.cfg.recoveryPasses },
      lastAdmitted: s.lastGood, decision: last.seq,
      note: s.lastGood ? 'Held. The last admitted price is given for display only; do not size actions from it.' : 'Held. No price has ever been admitted for this mint.',
    };
  }

  #save() {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state));
    renameSync(tmp, this.file);
  }
}
