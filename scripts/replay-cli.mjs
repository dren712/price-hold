// Prints the replay as text. `--check` exits non-zero unless every state appears as scripted.
import { loadConfig } from '../src/config.mjs';
import { Replay } from '../src/replay.mjs';
import { templateExplanation } from '../src/explain.mjs';
import { HERO } from '../fixtures/tokens.mjs';

const t = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
const replay = new Replay({ cfg: loadConfig() });
const seen = [];
console.log('Price Hold replay. Recorded responses; injected faults are labelled. Simulated wallet only.\n');
while (!replay.done) {
  const def = replay.steps[replay.step];
  const results = await replay.next();
  console.log(`── Step ${replay.step}: ${def.title} ${def.inject ? '[INJECTED FAULT]' : '[recorded, unaltered]'}\n   ${def.blurb}`);
  for (const { event: e } of results) {
    console.log(`   ${e.request.symbol.padEnd(7)} ${e.after.padEnd(8)} ${e.change.padEnd(16)} calls=${e.calls} decided ${t(e.decidedAt)}`);
    if (e.request.mint !== HERO.mint && replay.step > 1) continue;
    for (const s of e.trace) console.log(`      ${String(s.seq).padStart(2)}. ${t(s.at).slice(11)} ${s.type === 'stop' ? 'STOP' : `${s.tool}#${s.attempt}${s.injected ? ' [injected]' : ''}${s.cached ? ' [cached]' : ''} → ${s.ok ? 'ok' : 'FAIL'} ${s.summary}`}\n          ${s.why}`);
    for (const r of e.rules) console.log(`      ${r.id} ${r.pass === true ? 'pass' : r.pass === false ? 'FAIL' : 'n/a '} ${r.detail}`);
    for (const line of templateExplanation(e)) console.log(`      > ${line}`);
  }
  for (const i of replay.sandbox.intents) { const a = i.attempts.at(-1); console.log(`   action "${i.id}: send $${i.usd} of ${i.symbol}" → ${a.outcome}${a.outcome === 'EXECUTED' ? ` ${a.tokens.toFixed(2)} tokens at $${a.priceUsd}` : ` (${a.reason})${a.unguardedTokens ? `; unguarded it would have sent ${Math.round(a.unguardedTokens).toLocaleString('en-US')} tokens, balance ${a.balance.toLocaleString('en-US')}` : ''}`}`); }
  const d = replay.resubmitLast();
  console.log(`   duplicate delivery of ${d.requestId}: ${d.duplicate && d.unchanged ? 'ignored, state unchanged' : 'CHANGED STATE'}\n`);
  seen.push(results.find((r) => r.event.request.mint === HERO.mint).event.change);
}
if (process.argv.includes('--check')) {
  const want = ['admitted', 'held', 'still held', 'still held', 'still held', 'recovering 1/2', 'released'];
  const ok = JSON.stringify(seen) === JSON.stringify(want) && replay.sandbox.intents[0].status === 'EXECUTED';
  console.log(ok ? 'replay check: PASS' : `replay check: FAIL ${JSON.stringify(seen)}`);
  process.exit(ok ? 0 : 1);
}
