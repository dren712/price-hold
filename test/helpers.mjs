// Fake providers for tests: same shapes as src/tools/live.mjs, no network.
export const MINT = '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr';
export const LOOKALIKE = '8tVephAi6Y3w4QbN2aXhBGWNo5c5sZNaHFBYrQ7W8RAw';

export function fakeProviders({ clock = () => Date.now(), onchain = null } = {}) {
  const state = { markUsd: 0.025, quoteUsd: 0.025, slot: 7000, mark429: 0, markDelayMs: 0, onchain };
  const count = {};
  const hit = (k) => { count[k] = (count[k] ?? 0) + 1; };
  const ok = (json) => ({ ok: true, status: 200, json, fetchedAt: clock(), url: 'test://' });
  const providers = {
    coingeckoIdentity: async (m) => { hit('identity'); return m === MINT ? ok({ id: 'popcat', symbol: 'popcat', name: 'Popcat', platforms: { solana: MINT } }) : { ok: false, status: 404, error: 'HTTP 404', retryable: false, json: { error: 'coin not found' }, fetchedAt: clock() }; },
    coingeckoMark: async () => {
      hit('mark');
      if (state.markDelayMs) await new Promise((r) => setTimeout(r, state.markDelayMs));
      if (state.mark429 > 0) { state.mark429--; return { ok: false, status: 429, error: 'HTTP 429', retryable: true, json: null, fetchedAt: clock() }; }
      return ok({ [MINT]: { usd: state.markUsd, last_updated_at: Math.floor(clock() / 1000) - 5 } });
    },
    mintSupply: async () => { hit('supply'); return ok({ result: { value: { decimals: 9 } } }); },
    currentSlot: async () => { hit('slot'); return ok({ result: state.slot }); },
    jupiterQuote: async (_m, usd) => { hit('quote'); return ok({ inAmount: String(usd * 1e6), outAmount: String(Math.round((usd / state.quoteUsd) * 1e9)), priceImpactPct: '0', contextSlot: state.slot++, routePlan: [] }); },
  };
  if (onchain) providers.coingeckoOnchainToken = async (m) => { hit('onchain'); return typeof state.onchain === 'function' ? state.onchain(m, clock) : state.onchain; };
  return { providers, state, count };
}
