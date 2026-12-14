// Runs the plan → call → observe loop with bounded retries, then hands the
// evidence to the policy. The loop has no reference to the ledger.
import { nextAction } from './planner.mjs';
import { evaluate } from './policy.mjs';
import { parseIdentity, parseOnchainToken, parseCoingecko, parseSupply, parseSlot, parseJupiterQuote } from './tools/parse.mjs';

export async function runCheck({ request, providers, cfg, clock = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const slots = {};
  const trace = [];
  let calls = 0;
  const startedAt = clock();
  const onchainEnabled = typeof providers.coingeckoOnchainToken === 'function';

  for (let guard = 0; guard < 60; guard++) {
    const action = nextAction({ request, now: clock(), slots, calls, onchainEnabled }, cfg);
    if (action.type === 'stop') { trace.push({ seq: trace.length + 1, at: clock(), type: 'stop', why: action.why }); break; }
    if (action.waitMs) await sleep(action.waitMs);
    calls++;
    let result;
    if (action.tool === 'identity') result = parseIdentity(await providers.coingeckoIdentity(request.mint), request.mint);
    else if (action.tool === 'onchain') result = parseOnchainToken(await providers.coingeckoOnchainToken(request.mint), request.mint);
    else if (action.tool === 'coingecko') result = parseCoingecko(await providers.coingeckoMark(request.mint), request.mint);
    else if (action.tool === 'decimals') result = parseSupply(await providers.mintSupply(request.mint));
    else if (action.tool === 'slot') result = parseSlot(await providers.currentSlot());
    else result = parseJupiterQuote(await providers.jupiterQuote(request.mint, action.args.probeUsd), { decimals: slots.decimals.result.decimals, probeUsd: action.args.probeUsd });
    slots[action.tool] = { result, attempts: action.attempt };
    trace.push({ seq: trace.length + 1, at: clock(), type: 'call', tool: action.tool, attempt: action.attempt, waitedMs: action.waitMs ?? 0, why: action.why,
      ok: result.ok, summary: summarize(action.tool, result), url: result.url ?? null, injected: result.injected ?? false, cached: result.cached ?? false });
  }

  const evidence = Object.fromEntries(Object.entries(slots).map(([k, v]) => [k, v.result]));
  if (onchainEnabled && evidence.identity?.ok && !evidence.onchain) evidence.onchain = { ok: false, error: 'not checked', retryable: false };
  const decidedAt = clock();
  return { startedAt, decidedAt, calls, trace, evidence, result: evaluate(request, evidence, decidedAt, cfg) };
}

function summarize(tool, r) {
  if (!r.ok) return r.error;
  if (tool === 'identity') return `${r.name} (${r.symbol})`;
  if (tool === 'onchain') return `${r.name} (${r.symbol}), coin id ${r.coinId ?? 'none'}`;
  if (tool === 'coingecko') return `$${r.priceUsd}, updated ${new Date(r.observedAt).toISOString().slice(11, 19)} UTC`;
  if (tool === 'decimals') return `${r.decimals} decimals`;
  if (tool === 'slot') return `slot ${r.slot}`;
  return `$${r.priceUsd.toPrecision(6)} per token, impact ${r.priceImpactPct.toFixed(3)}%, slot ${r.slot}`;
}
