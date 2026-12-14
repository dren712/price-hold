// npm run agent -- [--minutes 35] [--interval 120] [--usd 20] [--out data/agent-run.jsonl]
// Runs the scheduled agent against live CoinGecko, Jupiter and Solana mainnet (read-only).
// The log is append-only: one JSON object per line, never rewritten.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLiveGate } from '../src/gate.mjs';
import { Sandbox } from '../src/sandbox.mjs';
import { AgentRun } from '../src/runner.mjs';
import { loadDotEnv } from '../src/server.mjs';
import { TOKENS } from '../fixtures/tokens.mjs';

const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const root = fileURLToPath(new URL('..', import.meta.url));
loadDotEnv();
const minutes = Number(arg('minutes', 35));
const out = resolve(root, arg('out', 'data/agent-run.jsonl'));
mkdirSync(dirname(out), { recursive: true });
const write = (line) => appendFileSync(out, JSON.stringify(line) + '\n');

const { gate } = createLiveGate({});
const sandbox = new Sandbox({ ledger: gate.ledger, balances: Object.fromEntries(TOKENS.map((t) => [t.mint, t.balance])) });
const run = new AgentRun({ gate, sandbox, watchlist: TOKENS, write, mode: 'live', opts: { intervalSec: Number(arg('interval', 120)), usd: Number(arg('usd', 20)) } });
console.log(`Agent run started. Live, read-only, sandbox actions. ${minutes} min, log: ${out}`);

// The run lasts `minutes` of working time. If the machine is suspended, the wall clock jumps;
// that jump is recorded as paused time and does not count towards the run.
let activeMs = 0; let pausedMs = 0; let lastTick = Date.now();
let stopping = false;
const stop = () => { if (stopping) return; stopping = true; clearInterval(timer); run.finish({ active_sec: Math.round(activeMs / 1000), paused_sec: Math.round(pausedMs / 1000) }); console.log(`Agent run finished: ${JSON.stringify(run.counts)}`); process.exit(0); };
const timer = setInterval(async () => {
  const now = Date.now(); const step = now - lastTick; lastTick = now;
  if (step > 30_000) { pausedMs += step; write({ type: 'pause', at: new Date(now).toISOString(), paused_sec: Math.round(step / 1000), note: 'The machine was suspended. The agent resumed on its own.' }); }
  else activeMs += step;
  if (activeMs >= minutes * 60_000) return stop();
  try { await run.tick(); } catch (err) { write({ type: 'error', at: new Date().toISOString(), error: String(err?.message ?? err) }); }
}, 2000);
process.on('SIGINT', stop); process.on('SIGTERM', stop);
