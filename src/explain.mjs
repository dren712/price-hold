// Explanations. The template is the product's own wording, built from the decision
// record. The optional model note is written after the decision is stored, receives
// a read-only copy, and has no function that reaches the ledger's state.
import { fetchJson } from './tools/http.mjs';

const usd = (n) => (n >= 1 ? n.toFixed(2) : n.toPrecision(4));
const time = (ms) => new Date(ms).toISOString().slice(11, 19) + ' UTC';

export function templateExplanation(e) {
  const sym = e.request.symbol ?? 'This mint';
  const lines = [];
  const mark = e.markUsd === null ? null : `$${usd(e.markUsd)}`;
  if (e.change === 'admitted') lines.push(`${sym} at ${mark} was admitted at ${time(e.decidedAt)}. All ${e.rules.length} rules passed.`);
  else if (e.change === 'released') lines.push(`${sym} was released at ${mark} at ${time(e.decidedAt)}, after consecutive passes on newer Solana slots.`);
  else if (e.change.startsWith('recovering')) lines.push(`${sym} at ${mark} passed every rule but stays held: ${e.change.replace('recovering ', '')} passes.`);
  else lines.push(`${sym}${mark ? ` at ${mark}` : ''} is held: ${e.causeLabel}.`);
  for (const r of e.rules) if (r.pass === false) lines.push(`${r.id} failed. ${cap(r.detail)}.`);
  if (e.causeLabel === 'CoinGecko rate-limited') lines.push('This is a limit on the data source, not a finding about the price. It clears when CoinGecko answers again; a server-side COINGECKO_API_KEY raises the limit.');
  if (e.diagnosis) lines.push(`The mark is 10^${e.diagnosis.power} times the on-chain price to within ${e.diagnosis.residualPct.toFixed(2)}%. That pattern fits a decimals or unit error.`);
  if (e.after === 'HELD') lines.push(e.lastGood ? `Last admitted price: $${usd(e.lastGood.priceUsd)} at ${time(e.lastGood.admittedAt)}. Actions sized from this price are refused until release.` : 'No price has been admitted for this mint. Actions sized from it are refused.');
  return lines;
}
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

export function llmConfigured(env = process.env) { return Boolean(env.LLM_API_KEY); }

// Numbers with 3+ significant digits in the note must exist in the record.
export function ungroundedNumbers(text, record) {
  const sig = (s) => { const n = Number(s.replace(/,/g, '')); return Number.isFinite(n) && n !== 0 ? Math.abs(n).toPrecision(3) : null; };
  const known = new Set();
  JSON.stringify(record).replace(/-?\d+(?:\.\d+)?(?:e-?\d+)?/gi, (m) => { const s = sig(m); if (s) known.add(s); return m; });
  const bad = [];
  for (const m of text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []) {
    if (m.replace(/[.,]/g, '').replace(/^0+/, '').length < 3) continue;
    const s = sig(m);
    if (s && !known.has(s)) bad.push(m);
  }
  return bad;
}

export async function llmNote(event, { env = process.env, timeoutMs = 15000 } = {}) {
  if (!llmConfigured(env)) return null;
  const record = JSON.parse(JSON.stringify({ request: event.request, markUsd: event.markUsd, verdict: event.verdict, rules: event.rules, change: event.change, diagnosis: event.diagnosis, evidence: event.evidence, lastGood: event.lastGood }));
  const model = env.LLM_MODEL || 'gpt-4o-mini';
  const r = await fetchJson(`${(env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '')}/chat/completions`, {
    method: 'POST', timeoutMs, headers: { authorization: `Bearer ${env.LLM_API_KEY}` },
    body: { model, temperature: 0, max_tokens: 220, messages: [
      { role: 'system', content: 'You explain a price-check decision that has already been made by fixed rules. You cannot change it. In at most 3 short sentences, tell the developer of an agent that consumes this price what happened and what to check next. Use only numbers present in the record.' },
      { role: 'user', content: JSON.stringify(record) },
    ] },
  });
  const text = r.ok ? r.json?.choices?.[0]?.message?.content?.trim() : null;
  if (!text) return { status: 'failed', model, error: r.error ?? 'empty response' };
  const bad = ungroundedNumbers(text, record);
  if (bad.length) return { status: 'discarded', model, error: `note cited numbers that are not in the record: ${bad.join(', ')}` };
  return { status: 'ok', model, text };
}
