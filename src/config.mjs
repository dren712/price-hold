// All thresholds live here. Rules read them; nothing else may change a decision.
const num = (env, name, fallback) => {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
};

export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

export function loadConfig(overrides = {}, env = process.env) {
  return {
    maxMarkAgeSec: num(env, 'PH_MAX_MARK_AGE_SEC', 300),
    maxQuoteAgeSec: num(env, 'PH_MAX_QUOTE_AGE_SEC', 60),
    maxSlotLag: num(env, 'PH_MAX_SLOT_LAG', 150),
    agreementPct: num(env, 'PH_AGREEMENT_PCT', 2.5),
    recoveryPasses: num(env, 'PH_RECOVERY_PASSES', 2),
    maxAttempts: num(env, 'PH_MAX_ATTEMPTS', 3),
    backoffMs: [500, 2000],
    maxToolCalls: num(env, 'PH_MAX_TOOL_CALLS', 12),
    probeUsd: 100,
    smallProbeUsd: 10,
    requestTimeoutMs: num(env, 'PH_REQUEST_TIMEOUT_MS', 8000),
    identityTtlSec: num(env, 'PH_IDENTITY_TTL_SEC', 86400),
    serveTtlSec: num(env, 'PH_SERVE_TTL_SEC', 30),
    markCacheSec: num(env, 'PH_MARK_CACHE_SEC', 30),
    ...overrides,
  };
}
