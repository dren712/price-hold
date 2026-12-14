// The agent's only freedom: which check to run next, or to stop. Pure function.
// It gathers evidence; it never decides whether a price is admitted (policy.mjs does).
import { validateRequest } from './policy.mjs';

const settled = (slot, cfg) => slot && (slot.result.ok || !slot.result.retryable || slot.attempts >= cfg.maxAttempts);

function call(tool, slot, cfg, why, args = {}) {
  if (!slot) return { type: 'call', tool, args, attempt: 1, why };
  return { type: 'call', tool, args, attempt: slot.attempts + 1,
    waitMs: cfg.backoffMs[Math.min(slot.attempts - 1, cfg.backoffMs.length - 1)],
    why: `Attempt ${slot.attempts} failed (${slot.result.error}). Retry ${slot.attempts + 1} of ${cfg.maxAttempts} after a pause.` };
}
const stop = (why) => ({ type: 'stop', why });

/** ctx.slots: { identity, coingecko, decimals, jupiter, jupiterSmall, slot }, each { result, attempts } */
export function nextAction(ctx, cfg) {
  const { request, now, slots, calls } = ctx;
  if (validateRequest(request)) return stop('The request does not name a valid mint, so there is nothing to look up.');
  if (calls >= cfg.maxToolCalls) return stop(`The call budget of ${cfg.maxToolCalls} is used up.`);

  if (!settled(slots.identity, cfg)) return call('identity', slots.identity, cfg, 'Ask CoinGecko whether it lists this exact mint, before trusting any price attached to it.');
  const id = slots.identity.result;
  if (!id.ok) return stop(id.notListed
    ? 'CoinGecko lists no coin for this mint. A price for an unidentified mint cannot be admitted, so no further calls are spent.'
    : id.rateLimited ? 'CoinGecko rate-limited every identity attempt. The price is held for that stated reason.' : 'CoinGecko did not confirm the mint within the retry limit.');
  if (request.symbol && id.symbol !== request.symbol.toUpperCase()) return stop(`CoinGecko lists this mint as ${id.symbol}, not ${request.symbol.toUpperCase()}. No price can fix a wrong identity.`);

  if (ctx.onchainEnabled) {
    if (!settled(slots.onchain, cfg)) return call('onchain', slots.onchain, cfg, 'A key is set, so ask CoinGecko’s on-chain data for the token at this address as a second identity source.');
    const oc = slots.onchain.result;
    if (!oc.ok) return stop('CoinGecko’s on-chain data did not confirm this address, so identity is not confirmed.');
    if (oc.symbol !== id.symbol || (oc.coinId && oc.coinId !== id.coinId)) return stop('CoinGecko’s coin record and its on-chain record disagree about this address. No price can fix that.');
  }

  if (!settled(slots.coingecko, cfg)) return call('coingecko', slots.coingecko, cfg, 'Get the CoinGecko mark and its last_updated_at for this mint.');
  const mark = slots.coingecko.result;
  if (!mark.ok) return stop(mark.rateLimited ? 'CoinGecko rate-limited every attempt. There is no mark to admit, and the hold says so.' : 'CoinGecko gave no mark within the retry limit. There is nothing to admit.');
  if ((now - mark.observedAt) / 1000 > cfg.maxMarkAgeSec) return stop('The mark is older than the freshness limit. An on-chain quote cannot make an old mark current, so no further calls are spent.');

  if (!settled(slots.decimals, cfg)) return call('decimals', slots.decimals, cfg, 'Read the mint’s decimals from Solana, so the on-chain quote is scaled from the chain and not from a token list.');
  if (!slots.decimals.result.ok) return stop('Solana RPC did not return the mint’s decimals, so an on-chain quote cannot be scaled.');

  if (!settled(slots.jupiter, cfg)) return call('jupiter', slots.jupiter, cfg, `Ask Jupiter how much of the token $${cfg.probeUsd} of USDC buys right now. This is the independent on-chain observation.`, { probeUsd: cfg.probeUsd });
  if (!slots.jupiter.result.ok) return stop('Jupiter gave no usable quote within the retry limit.');

  const gap = Math.abs(mark.priceUsd / slots.jupiter.result.priceUsd - 1) * 100;
  if (gap > cfg.agreementPct && !settled(slots.jupiterSmall, cfg)) {
    return call('jupiterSmall', slots.jupiterSmall, cfg, `The mark is ${gap.toFixed(2)}% from the $${cfg.probeUsd} quote. Repeat at $${cfg.smallProbeUsd} to tell trade-size impact from a real disagreement.`, { probeUsd: cfg.smallProbeUsd });
  }

  if (!settled(slots.slot, cfg)) return call('slot', slots.slot, cfg, 'Read the current Solana slot to confirm the quote was computed at the chain tip.');
  return stop('Evidence is complete. The policy decides.');
}
