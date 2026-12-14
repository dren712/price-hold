// Turn raw provider payloads into typed observations. Shared by live and replay.
const fail = (raw, error, extra = {}) => ({ ok: false, error, status: raw?.status ?? 0, retryable: raw?.retryable ?? false, url: raw?.url, fetchedAt: raw?.fetchedAt, injected: raw?.injected ?? undefined, ...extra });
const RATE_LIMITED = 'CoinGecko rate-limited (HTTP 429)';
const limited = (raw) => fail(raw, RATE_LIMITED, { retryable: true, rateLimited: true });
const posNum = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
const base = (raw) => ({ fetchedAt: raw.fetchedAt, url: raw.url, injected: raw.injected ?? undefined, cached: raw.cached ?? undefined });

// Does CoinGecko list this exact mint as a coin's Solana contract?
export function parseIdentity(raw, mint) {
  if (!raw) return fail(raw, 'no response');
  if (raw.status === 404) return fail(raw, 'CoinGecko lists no coin for this mint', { retryable: false, notListed: true });
  if (raw.status === 429) return limited(raw);
  if (!raw.ok) return fail(raw, raw.error ?? 'no response');
  const j = raw.json;
  if (!j?.id || j.platforms?.solana !== mint) return fail(raw, 'CoinGecko record does not name this mint as its Solana contract', { retryable: false, notListed: true });
  return { ok: true, source: 'CoinGecko', coinId: j.id, symbol: String(j.symbol ?? '').toUpperCase(), name: j.name, observedAt: raw.fetchedAt, ...base(raw) };
}

// Second identity source (needs a CoinGecko key): the on-chain token record for this address.
export function parseOnchainToken(raw, mint) {
  if (!raw) return fail(raw, 'no response');
  if (raw.status === 404) return fail(raw, 'CoinGecko on-chain data has no token at this address', { retryable: false, notListed: true });
  if (raw.status === 429) return limited(raw);
  if (raw.status === 401 || raw.status === 403) return fail(raw, `CoinGecko on-chain endpoint refused the key (HTTP ${raw.status})`, { retryable: false });
  if (!raw.ok) return fail(raw, raw.error ?? 'no response');
  const a = raw.json?.data?.attributes;
  if (!a || a.address !== mint) return fail(raw, 'CoinGecko on-chain record does not name this address', { retryable: false, notListed: true });
  return { ok: true, source: 'CoinGecko on-chain', symbol: String(a.symbol ?? '').toUpperCase(), name: a.name ?? null,
    coinId: a.coingecko_coin_id ?? null, decimals: Number.isInteger(a.decimals) ? a.decimals : null, observedAt: raw.fetchedAt, ...base(raw) };
}

export function parseCoingecko(raw, mint) {
  if (raw?.status === 429) return limited(raw);
  if (!raw?.ok) return fail(raw, raw?.error ?? 'no response');
  const row = raw.json?.[mint];
  const price = posNum(row?.usd);
  if (price === null) return fail(raw, 'CoinGecko has no USD price for this mint', { retryable: false });
  const updated = Number(row.last_updated_at);
  if (!Number.isFinite(updated)) return fail(raw, 'CoinGecko gave no last_updated_at', { retryable: false });
  return { ok: true, source: 'CoinGecko', priceUsd: price, observedAt: updated * 1000, ...base(raw) };
}

export function parseSupply(raw) {
  if (!raw?.ok) return fail(raw, raw?.error ?? 'no response');
  if (raw.json?.error) return fail(raw, `RPC error: ${raw.json.error.message}`, { retryable: false });
  const dec = raw.json?.result?.value?.decimals;
  if (!Number.isInteger(dec) || dec < 0 || dec > 18) return fail(raw, 'RPC returned no decimals', { retryable: false });
  return { ok: true, source: 'Solana RPC', decimals: dec, slot: raw.json.result.context?.slot ?? null, observedAt: raw.fetchedAt, ...base(raw) };
}

export function parseSlot(raw) {
  if (!raw?.ok) return fail(raw, raw?.error ?? 'no response');
  const slot = raw.json?.result;
  if (!Number.isInteger(slot)) return fail(raw, 'RPC returned no slot', { retryable: false });
  return { ok: true, source: 'Solana RPC', slot, observedAt: raw.fetchedAt, ...base(raw) };
}

// Implied USD price per token when `probeUsd` USDC buys the token. Treats 1 USDC as $1.
export function parseJupiterQuote(raw, { decimals, probeUsd }) {
  if (!raw?.ok) {
    const refused = raw?.status === 400 && raw?.json?.error;
    return fail(raw, refused ? `Jupiter: ${raw.json.error}` : raw?.error ?? 'no response', { retryable: refused ? false : raw?.retryable ?? false });
  }
  const out = posNum(raw.json?.outAmount);
  if (out === null || String(raw.json?.inAmount) !== String(Math.round(probeUsd * 1e6))) return fail(raw, 'Jupiter quote did not match the requested amount', { retryable: false });
  return {
    ok: true, source: 'Jupiter quote', priceUsd: probeUsd / (out / 10 ** decimals), probeUsd,
    inAmount: String(raw.json.inAmount), outAmount: String(raw.json.outAmount),
    priceImpactPct: Number(raw.json.priceImpactPct) * 100,
    route: (raw.json.routePlan ?? []).map((h) => h.swapInfo?.label).filter(Boolean),
    slot: Number.isInteger(raw.json.contextSlot) ? raw.json.contextSlot : null,
    observedAt: raw.fetchedAt, ...base(raw),
  };
}
