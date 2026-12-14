// Archives real provider responses for the replay. Jupiter route plans are kept;
// CoinGecko contract records are trimmed to the fields the rules read.
// Usage: npm run record -- [rounds] [gapSec]
import { writeFileSync } from 'node:fs';
import { liveProviders } from '../src/tools/live.mjs';
import { TOKENS } from '../fixtures/tokens.mjs';

const rounds = Number(process.argv[2] ?? 7);
const gapSec = Number(process.argv[3] ?? 30);
const p = liveProviders();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { recordedBy: 'scripts/record.mjs', coingeckoKey: p.coingeckoKey, identity: {}, rounds: [] };

// The keyless CoinGecko tier rate-limits. Wait it out so each round holds a real answer.
async function patient(fn, accept = (r) => r.ok) {
  let r = await fn();
  for (let a = 0; !accept(r) && a < 10; a++) { console.log(`  CoinGecko ${r.error}, waiting 20 s`); await sleep(20000); r = await fn(); }
  if (!accept(r)) throw new Error('CoinGecko unavailable; recording aborted');
  await sleep(6000);
  return r;
}

for (const t of TOKENS) {
  out.identity[t.mint] = await patient(() => p.coingeckoIdentity(t.mint), (r) => r.ok || r.status === 404);
  console.log(`identity ${t.symbol}: ${out.identity[t.mint].status} ${out.identity[t.mint].json?.id ?? out.identity[t.mint].json?.error}`);
}

for (let i = 0; i < rounds; i++) {
  const round = { startedAt: Date.now(), tokens: {} };
  for (const t of TOKENS) {
    if (out.identity[t.mint].status === 404) continue; // the agent stops at identity; nothing else is ever called
    const rec = { coingecko: await patient(() => p.coingeckoMark(t.mint)), quotes: {} };
    rec.supply = await p.mintSupply(t.mint);
    for (const usd of [100, 10]) rec.quotes[usd] = await p.jupiterQuote(t.mint, usd);
    rec.slot = await p.currentSlot();
    round.tokens[t.mint] = rec;
    console.log(`round ${i + 1} ${t.symbol}: cg=${JSON.stringify(rec.coingecko.json?.[t.mint])} jup=${rec.quotes[100].json?.outAmount}`);
  }
  out.rounds.push(round);
  writeFileSync(new URL('../fixtures/recorded.json', import.meta.url), JSON.stringify(out, null, 1));
  if (i < rounds - 1) await sleep(gapSec * 1000);
}
console.log('saved fixtures/recorded.json');
