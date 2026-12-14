// Live adapters. Each returns the raw provider payload; parsing is in parse.mjs so
// recorded payloads and live payloads go through exactly the same code.
import { fetchJson } from './http.mjs';
import { USDC_MINT } from '../config.mjs';

const CG_PUBLIC = 'https://api.coingecko.com/api/v3';
const CG_PRO = 'https://pro-api.coingecko.com/api/v3';
const JUP = 'https://lite-api.jup.ag';

// CoinGecko's contract record is large; keep only the fields the rules read.
export const trimIdentity = (j) => (j && typeof j === 'object' && j.id
  ? { id: j.id, symbol: j.symbol, name: j.name, platforms: { solana: j.platforms?.solana ?? null } }
  : j);

export function liveProviders({ env = process.env, timeoutMs = 8000, now = () => Date.now() } = {}) {
  const key = env.COINGECKO_API_KEY || '';
  const pro = (env.COINGECKO_API_PLAN || 'pro').toLowerCase() === 'pro';
  const cgBase = key && pro ? CG_PRO : CG_PUBLIC;
  const cgHeaders = key ? { [pro ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key']: key } : {};
  const rpcUrl = env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
  const stamp = (url, r) => ({ ...r, url, fetchedAt: now() });
  const rpc = async (method, params) => {
    const r = await fetchJson(rpcUrl, { method: 'POST', body: { jsonrpc: '2.0', id: 1, method, params }, timeoutMs });
    // The RPC URL can carry a provider key, so only its origin is ever recorded.
    return stamp(`${new URL(rpcUrl).origin} ${method}`, r);
  };
  return {
    mode: 'live',
    coingeckoKey: key ? (pro ? 'pro' : 'demo') : 'none',
    async coingeckoIdentity(mint) {
      const url = `${cgBase}/coins/solana/contract/${mint}`;
      const r = await fetchJson(url, { headers: cgHeaders, timeoutMs });
      return stamp(url, { ...r, json: trimIdentity(r.json) });
    },
    async coingeckoMark(mint) {
      const url = `${cgBase}/simple/token_price/solana?contract_addresses=${mint}&vs_currencies=usd&include_last_updated_at=true`;
      return stamp(url, await fetchJson(url, { headers: cgHeaders, timeoutMs }));
    },
    // Only present when a key is set: the on-chain endpoints answer 401 without one.
    ...(key ? { async coingeckoOnchainToken(mint) {
      const url = `${cgBase}/onchain/networks/solana/tokens/${mint}`;
      const r = await fetchJson(url, { headers: cgHeaders, timeoutMs });
      const a = r.json?.data?.attributes;
      return stamp(url, { ...r, json: a ? { data: { attributes: { address: a.address, name: a.name, symbol: a.symbol, decimals: a.decimals, coingecko_coin_id: a.coingecko_coin_id } } } : r.json });
    } } : {}),
    mintSupply: (mint) => rpc('getTokenSupply', [mint]),
    currentSlot: () => rpc('getSlot', [{ commitment: 'confirmed' }]),
    // What `usd` USDC buys of the token. Sized in USDC so it never depends on the mark under test.
    async jupiterQuote(mint, usd) {
      const url = `${JUP}/swap/v1/quote?inputMint=${USDC_MINT}&outputMint=${mint}&amount=${Math.round(usd * 1e6)}&slippageBps=50&restrictIntermediateTokens=true`;
      return stamp(url, await fetchJson(url, { timeoutMs }));
    },
  };
}
