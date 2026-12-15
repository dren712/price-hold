import { createHash } from 'node:crypto';
import { loadConfig } from './config.mjs';
import { createLiveGate } from './gate.mjs';
import { fetchJson } from './tools/http.mjs';

const PROGRAM_ID = '57XxNGyn31FxS5s7C2WXPGJp1jchtBQKvuFM2PpPB1Sk';
const DISCRIMINATOR = createHash('sha256').update('account:Policy').digest().subarray(0, 8);

export async function readOnChainPolicy({ account, rpcUrl = 'https://api.devnet.solana.com', timeoutMs }) {
  const unavailable = () => new Error('Configured on-chain policy is unavailable or invalid');
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(account)) throw unavailable();
  const { ok, json } = await fetchJson(rpcUrl, {
    method: 'POST', timeoutMs,
    body: { jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [account, { encoding: 'base64', commitment: 'confirmed' }] },
  });
  const value = json?.result?.value;
  if (!ok || value?.owner !== PROGRAM_ID || value.executable !== false ||
    value.data?.[1] !== 'base64' || typeof value.data[0] !== 'string') throw unavailable();
  const data = Buffer.from(value.data[0], 'base64');
  if (data.length !== 63 || !data.subarray(0, 8).equals(DISCRIMINATOR)) throw unavailable();
  const maxStalenessSec = data.readUInt32LE(40);
  const maxDivergenceBps = data.readUInt16LE(44);
  const maxNotionalCents = data.readBigUInt64LE(46);
  if (!maxStalenessSec || maxDivergenceBps > 10_000 || !maxNotionalCents || maxNotionalCents > BigInt(Number.MAX_SAFE_INTEGER)) throw unavailable();
  return { maxStalenessSec, maxDivergenceBps, maxNotionalCents };
}

export function createOnChainGate({ env = process.env, providers } = {}) {
  const account = env.PRICE_HOLD_POLICY;
  if (!account) return null;
  const { requestTimeoutMs } = loadConfig({}, env);
  let current;
  let pending;
  return () => {
    pending ??= readOnChainPolicy({ account, rpcUrl: env.PRICE_HOLD_POLICY_RPC_URL, timeoutMs: requestTimeoutMs })
      .then(({ maxStalenessSec, maxDivergenceBps, maxNotionalCents }) => {
        const key = `${maxStalenessSec}:${maxDivergenceBps}:${maxNotionalCents}`;
        if (current?.key !== key) {
          const { gate } = createLiveGate({ env, providers, overrides: {
            maxMarkAgeSec: maxStalenessSec, maxQuoteAgeSec: maxStalenessSec,
            agreementPct: maxDivergenceBps / 100, maxNotionalUsd: Number(maxNotionalCents) / 100,
            serveTtlSec: 0,
          } });
          gate.policy = { address: account, maxStalenessSec, maxDivergenceBps, maxNotionalUsd: Number(maxNotionalCents) / 100 };
          current = { key, gate };
        }
        return current.gate;
      })
      .finally(() => { pending = null; });
    return pending;
  };
}
