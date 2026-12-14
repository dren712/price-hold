// Deterministic policy. Pure functions only: same inputs, same decision.
// Nothing outside this file can admit or release a price.

const pct = (a, b) => (a / b - 1) * 100;
const ageSec = (now, t) => (now - t) / 1000;
const fmtPct = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;

export const RULES = {
  R1: 'Request names a Solana mint',
  R2: 'CoinGecko lists this mint under the expected ticker',
  R3: 'CoinGecko mark is available and fresh',
  R4: 'On-chain quote is available and at the chain tip',
  R5: 'CoinGecko mark and on-chain quote agree',
};
export const CAUSE_LABEL = {
  R1: 'malformed request', R2: 'identity not confirmed', R3: 'mark unavailable or stale',
  R4: 'no fresh on-chain quote', R5: 'sources conflict',
};

export function validateRequest(q) {
  if (!q || typeof q !== 'object') return 'request is missing';
  if (typeof q.mint !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(q.mint)) return 'mint is not a Solana address';
  if (q.symbol !== undefined && q.symbol !== null && (typeof q.symbol !== 'string' || !/^[\w.$-]{1,20}$/.test(q.symbol))) return 'ticker is not valid';
  return null;
}

// A ratio that is a clean power of ten points at a decimals or unit mix-up.
export function scaleDiagnosis(markPrice, refPrice, tolerancePct) {
  const ratio = markPrice / refPrice;
  const k = Math.round(Math.log10(ratio));
  if (k === 0) return null;
  const residual = Math.abs(pct(ratio, 10 ** k));
  if (residual > tolerancePct) return null;
  return { power: k, residualPct: residual };
}

/**
 * Evaluate one price request against the evidence the agent gathered.
 * Each rule reports pass: true | false | null (null = could not be evaluated).
 * verdict is PASS only when every rule passed.
 */
export function evaluate(request, evidence, now, cfg) {
  const rules = [];
  const add = (id, pass, detail) => rules.push({ id, name: RULES[id], pass, detail });
  const done = (diagnosis = null) => {
    for (const id of Object.keys(RULES)) if (!rules.some((r) => r.id === id)) add(id, null, 'not evaluated: an earlier rule already holds the price');
    const cause = rules.find((r) => r.pass === false) ?? rules.find((r) => r.pass === null) ?? null;
    // A hold caused by rate limiting says so, in the reason itself.
    const src = cause?.id === 'R2' ? [evidence.identity, evidence.onchain] : cause?.id === 'R3' ? [evidence.coingecko] : [];
    const causeLabel = !cause ? null : src.some((e) => e && !e.ok && e.rateLimited) ? 'CoinGecko rate-limited' : CAUSE_LABEL[cause.id];
    return { verdict: cause ? 'FAIL' : 'PASS', rules, cause: cause?.id ?? null, causeLabel, diagnosis };
  };

  const invalid = validateRequest(request);
  add('R1', !invalid, invalid ?? 'valid base58 address');
  if (invalid) return done();

  const id = evidence.identity;
  let idOk = false;
  if (!id) add('R2', null, 'not checked');
  else if (!id.ok) add('R2', false, id.notListed || id.rateLimited ? id.error : `lookup failed: ${id.error}`);
  else if (request.symbol && id.symbol !== request.symbol.toUpperCase()) add('R2', false, `CoinGecko lists this mint as ${id.symbol}, not ${request.symbol.toUpperCase()}`);
  else {
    const oc = evidence.onchain; // present only when a CoinGecko key enables the second identity source
    const listed = `listed as ${id.name} (${id.symbol}), coin id ${id.coinId}`;
    if (!oc) { idOk = true; add('R2', true, listed); }
    else if (!oc.ok) add('R2', false, `${listed}; on-chain record not confirmed: ${oc.error}`);
    else if (oc.symbol !== id.symbol) add('R2', false, `coin record says ${id.symbol}, on-chain record says ${oc.symbol}`);
    else if (oc.coinId && oc.coinId !== id.coinId) add('R2', false, `coin record is ${id.coinId}, on-chain record points to ${oc.coinId}`);
    else { idOk = true; add('R2', true, `${listed}; on-chain record agrees`); }
  }
  if (!idOk) return done();

  const mark = evidence.coingecko;
  let markOk = false;
  if (!mark) add('R3', null, 'not checked');
  else if (!mark.ok) add('R3', false, mark.rateLimited ? mark.error : `unavailable: ${mark.error}`);
  else {
    const a = ageSec(now, mark.observedAt);
    markOk = a <= cfg.maxMarkAgeSec;
    add('R3', markOk, `last_updated_at is ${Math.round(a)} s old; limit ${cfg.maxMarkAgeSec} s`);
  }

  const jup = evidence.jupiterSmall?.ok ? evidence.jupiterSmall : evidence.jupiter;
  const tip = evidence.slot;
  let jupOk = false;
  if (!jup) add('R4', null, 'not checked');
  else if (!jup.ok) add('R4', false, `unavailable: ${jup.error}`);
  else {
    const a = ageSec(now, jup.observedAt);
    const lag = tip?.ok && jup.slot != null ? tip.slot - jup.slot : null;
    jupOk = a <= cfg.maxQuoteAgeSec && lag !== null && Math.abs(lag) <= cfg.maxSlotLag;
    add('R4', jupOk, lag === null
      ? `fetched ${Math.round(a)} s ago; the chain tip could not be read`
      : `fetched ${Math.round(a)} s ago at slot ${jup.slot}, ${lag} slots from the tip; limits ${cfg.maxQuoteAgeSec} s and ${cfg.maxSlotLag} slots`);
  }

  if (!(markOk && jupOk)) { add('R5', null, 'needs a fresh mark and a fresh on-chain quote'); return done(); }
  const d = pct(mark.priceUsd, jup.priceUsd);
  const agree = Math.abs(d) <= cfg.agreementPct;
  add('R5', agree, `mark is ${fmtPct(d)} against a $${jup.probeUsd} Jupiter buy; limit ±${cfg.agreementPct}%`);
  return done(agree ? null : scaleDiagnosis(mark.priceUsd, jup.priceUsd, cfg.agreementPct));
}

/**
 * State transition for one mint. Pure. A held price needs `recoveryPasses`
 * consecutive passes, each on a newer on-chain slot, before it is released.
 */
export function transition(prior, result, evidence, at, cfg) {
  const base = prior ?? { status: 'NONE', lastGood: null, streak: 0, lastPassSlot: null, heldSince: null };
  if (result.verdict !== 'PASS') {
    return { ...base, status: 'HELD', streak: 0, heldSince: base.status === 'HELD' ? base.heldSince : at, change: base.status === 'HELD' ? 'still held' : 'held' };
  }
  const slot = (evidence.jupiterSmall?.ok ? evidence.jupiterSmall : evidence.jupiter).slot;
  const good = { priceUsd: evidence.coingecko.priceUsd, markUpdatedAt: evidence.coingecko.observedAt, admittedAt: at };
  if (base.status !== 'HELD') return { ...base, status: 'ADMITTED', streak: 0, heldSince: null, lastGood: good, lastPassSlot: slot, change: 'admitted' };
  if (base.lastPassSlot !== null && base.streak > 0 && slot <= base.lastPassSlot) return { ...base, change: `recovering ${base.streak}/${cfg.recoveryPasses} (same slot, not counted)` };
  const streak = base.streak + 1;
  if (streak >= cfg.recoveryPasses) return { ...base, status: 'ADMITTED', streak: 0, heldSince: null, lastGood: good, lastPassSlot: slot, change: 'released' };
  return { ...base, streak, lastPassSlot: slot, change: `recovering ${streak}/${cfg.recoveryPasses}` };
}
