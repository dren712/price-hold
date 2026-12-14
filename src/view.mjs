// Read-only projection of ledger + sandbox for the UI and the CLI.
import { templateExplanation } from './explain.mjs';

export function buildView({ ledger, sandbox, tokens, rawMarks = {} }) {
  let shown = 0; let unguarded = 0; let heldCount = 0;
  const rows = tokens.map((t) => {
    const served = ledger.served(t.mint);
    const balance = sandbox ? sandbox.balances[t.mint] ?? 0 : t.balance;
    const displayPrice = served.status === 'ADMITTED' ? served.priceUsd : served.lastAdmitted?.priceUsd ?? null;
    const value = displayPrice === null ? null : displayPrice * balance;
    const raw = rawMarks[t.mint] ?? null;
    if (value !== null) shown += value;
    if (raw !== null) unguarded += raw * balance;
    if (served.status === 'HELD') heldCount++;
    return { symbol: t.symbol, name: t.name, mint: t.mint, balance, served, displayPrice, value, rawMarkUsd: raw, rawValue: raw === null ? null : raw * balance };
  });
  const events = ledger.state.events.map((e) => ({ ...e, explanation: templateExplanation(e) })).reverse();
  return { rows, totals: { shown, unguarded, heldCount }, events, intents: sandbox ? sandbox.intents : [] };
}
