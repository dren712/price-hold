// Live gate: runs the agent against real endpoints and records the decision.
// The HTTP API, the MCP server and the scheduled agent run all go through this class.
import { randomUUID } from 'node:crypto';
import { runCheck } from './agent.mjs';
import { Ledger } from './ledger.mjs';
import { loadConfig } from './config.mjs';
import { liveProviders } from './tools/live.mjs';
import { validateRequest } from './policy.mjs';

export const ATTRIBUTION = 'Price data by CoinGecko';
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

export class LiveGate {
  constructor({ cfg, ledger, providers, clock = () => Date.now() }) {
    this.cfg = cfg; this.ledger = ledger; this.clock = clock;
    this.inFlight = new Map();
    this.identityCache = new Map();
    this.markCache = new Map();
    this.markFlight = new Map();
    this.rawMarks = {};
    this.stats = { markFetches: 0, markCacheHits: 0, markCoalesced: 0 };
    this.providers = {
      ...providers,
      // Identity rarely changes; cache answers (including "not listed") to spare the rate limit.
      coingeckoIdentity: async (mint) => {
        const hit = this.identityCache.get(mint);
        if (hit && (clock() - hit.fetchedAt) / 1000 < cfg.identityTtlSec) return { ...hit, cached: true };
        const raw = await providers.coingeckoIdentity(mint);
        if (raw.ok || raw.status === 404) this.identityCache.set(mint, raw);
        return raw;
      },
      // A good mark is reused for markCacheSec; callers arriving during a fetch share it.
      // Rule R3 still measures age from last_updated_at, so a cached mark cannot look fresher than it is.
      coingeckoMark: async (mint) => {
        const hit = this.markCache.get(mint);
        if (hit && (clock() - hit.fetchedAt) / 1000 < cfg.markCacheSec) { this.stats.markCacheHits++; return { ...hit, cached: true }; }
        if (this.markFlight.has(mint)) { this.stats.markCoalesced++; return this.markFlight.get(mint); }
        this.stats.markFetches++;
        const p = providers.coingeckoMark(mint)
          .then((raw) => { if (raw.ok) this.markCache.set(mint, raw); return raw; })
          .finally(() => this.markFlight.delete(mint));
        this.markFlight.set(mint, p);
        return p;
      },
    };
  }

  /** One check per mint at a time; a second caller waits for the same result. */
  check({ mint, symbol, requestId }) {
    const id = requestId ?? `live-${randomUUID()}`;
    const dup = this.ledger.seen(id);
    if (dup) return Promise.resolve({ duplicate: true, event: dup });
    if (this.inFlight.has(mint)) return this.inFlight.get(mint);
    const request = { id, mint, symbol: symbol || undefined, requestedAt: this.clock() };
    const run = runCheck({ request, providers: this.providers, cfg: this.cfg, clock: this.clock })
      .then((check) => { if (check.evidence.coingecko?.ok) this.rawMarks[mint] = check.evidence.coingecko.priceUsd; return this.ledger.apply(request, check, { mode: 'live', injected: null }); })
      .finally(() => this.inFlight.delete(mint));
    this.inFlight.set(mint, run);
    return run;
  }

  /** The consumer call: a recent decision is reused, otherwise a fresh check runs. */
  async price({ mint, symbol }) {
    const last = this.ledger.lastEvent(mint);
    if (!last || (this.clock() - last.decidedAt) / 1000 >= this.cfg.serveTtlSec) await this.check({ mint, symbol });
    return this.ledger.served(mint);
  }

  /** check_price: run a check now and report the verdict with its reason and evidence. */
  async checkPrice({ mint, ticker }) {
    const bad = validateRequest({ mint, symbol: ticker || undefined });
    if (bad) return { error: bad };
    const { event } = await this.check({ mint, symbol: ticker || undefined });
    return describeDecision(event, this.ledger.served(mint));
  }

  /** size_action: how many tokens is `usd` worth? Answers only from an admitted price. */
  async sizeAction({ mint, usd, ticker }, { reuseCheckedPrice = false } = {}) {
    const bad = validateRequest({ mint, symbol: ticker || undefined });
    if (bad) return { error: bad };
    if (typeof usd !== 'number' || !Number.isFinite(usd) || !(usd > 0)) return { error: 'usd must be a positive number' };
    if (this.cfg.maxNotionalUsd !== undefined && usd > this.cfg.maxNotionalUsd) {
      return { refused: true, mint, status: 'held', reason: 'action exceeds the on-chain policy notional limit', rule: 'R6',
        advice: 'Do not size this action. Use a smaller notional.' };
    }
    const served = reuseCheckedPrice ? this.ledger.served(mint) : await this.price({ mint, symbol: ticker || undefined });
    if (!served.usable) {
      // A refusal carries the reason and nothing an agent could size from: no price, no amount.
      return { refused: true, mint, status: 'held', reason: served.cause, rule: served.causeRule, held_since: iso(served.heldSince),
        recovery: `${served.recovery.passes} of ${served.recovery.needed} passes`, decision: served.decision,
        advice: 'Do not size this action. Call again later; the price is released automatically once checks pass.' };
    }
    return { refused: false, mint, status: 'admitted', usd, tokens: usd / served.priceUsd, price_usd: served.priceUsd,
      mark_updated_at: iso(served.markUpdatedAt), admitted_at: iso(served.admittedAt), decision: served.decision, attribution: ATTRIBUTION };
  }
}

/** Compact, stable description of one decision. Used by MCP, the HTTP API and the agent log. */
export function describeDecision(e, served) {
  const ev = e.evidence;
  const q = ev.jupiterSmall?.ok ? ev.jupiterSmall : ev.jupiter;
  const held = e.after === 'HELD';
  return {
    mint: e.request.mint, ticker: e.request.symbol ?? ev.identity?.symbol ?? null,
    status: held ? 'held' : 'admitted', change: e.change,
    reason: held ? (e.verdict === 'PASS' ? `passing, not yet released (${e.streak} of ${served?.recovery?.needed ?? '?'} passes)` : e.causeLabel) : null,
    rule: held ? e.cause : null,
    price_usd: held ? null : served?.priceUsd ?? e.markUsd,
    held_mark_usd: held ? e.markUsd : null,
    decided_at: iso(e.decidedAt), decision: e.seq, calls: e.calls,
    rules: e.rules.map((r) => ({ id: r.id, name: r.name, result: r.pass === true ? 'pass' : r.pass === false ? 'fail' : 'not run', detail: r.detail })),
    evidence: {
      identity: ev.identity ? (ev.identity.ok ? { source: 'CoinGecko /coins/solana/contract', coin_id: ev.identity.coinId, symbol: ev.identity.symbol, name: ev.identity.name, cached: Boolean(ev.identity.cached) } : { source: 'CoinGecko /coins/solana/contract', error: ev.identity.error }) : null,
      onchain_identity: ev.onchain ? (ev.onchain.ok ? { source: 'CoinGecko /onchain/networks/solana/tokens', coin_id: ev.onchain.coinId, symbol: ev.onchain.symbol } : { source: 'CoinGecko /onchain/networks/solana/tokens', error: ev.onchain.error }) : null,
      coingecko_mark: ev.coingecko ? (ev.coingecko.ok ? { usd: ev.coingecko.priceUsd, last_updated_at: iso(ev.coingecko.observedAt), fetched_at: iso(ev.coingecko.fetchedAt), cached: Boolean(ev.coingecko.cached) } : { error: ev.coingecko.error }) : null,
      jupiter_quote: q ? (q.ok ? { usd_per_token: q.priceUsd, probe_usd: q.probeUsd, price_impact_pct: q.priceImpactPct, slot: q.slot, route: q.route, fetched_at: iso(q.fetchedAt) } : { error: q.error }) : null,
      solana_tip_slot: ev.slot?.ok ? ev.slot.slot : null,
      mint_decimals: ev.decimals?.ok ? ev.decimals.decimals : null,
    },
    attempts: e.trace.filter((t) => t.type === 'call').map((t) => ({ tool: t.tool, attempt: t.attempt, ok: t.ok, at: iso(t.at), result: t.summary })),
    attribution: ATTRIBUTION,
  };
}

/** Build the live gate from the environment. Keys stay in this process. */
export function createLiveGate({ env = process.env, ledgerFile = null, providers, overrides = {} } = {}) {
  const cfg = loadConfig(overrides, env);
  const live = providers ?? liveProviders({ env, timeoutMs: cfg.requestTimeoutMs });
  return { cfg, providers: live, gate: new LiveGate({ cfg, ledger: new Ledger({ cfg, file: ledgerFile }), providers: live }) };
}
