// A simulated wallet and the actions an agent wants to take with it. Balances are
// numbers in memory. This file imports nothing that can sign, send or reach a network.
// An action sized in USD can only run on an ADMITTED price; the check is here, not in the UI.

export class Sandbox {
  constructor({ ledger, balances }) {
    this.ledger = ledger;
    this.initial = { ...balances };
    this.balances = { ...balances };
    this.intents = [];
  }

  reset() { this.balances = { ...this.initial }; this.intents = []; }

  /** Register "send $usd worth of mint". It is attempted now and again after every later check. */
  createIntent({ id, mint, symbol, usd, at }) {
    const existing = this.intents.find((i) => i.id === id);
    if (existing) return existing;
    const intent = { id, mint, symbol, usd, createdAt: at, status: 'PENDING', attempts: [], result: null };
    this.intents.push(intent);
    this.attempt(intent, at);
    return intent;
  }

  retryPending(at) { for (const i of this.intents) if (i.status === 'PENDING') this.attempt(i, at); }

  attempt(intent, at) {
    if (intent.status !== 'PENDING') return intent; // an executed action never runs twice
    const served = this.ledger.served(intent.mint);
    if (!served.usable) {
      const unguarded = served.heldMarkUsd ? intent.usd / served.heldMarkUsd : null;
      intent.attempts.push({ at, outcome: 'REFUSED', decision: served.decision ?? null, reason: served.cause ?? served.note,
        unguardedTokens: unguarded, unguardedMarkUsd: served.heldMarkUsd ?? null, balance: this.balances[intent.mint] ?? 0 });
      return intent;
    }
    const tokens = intent.usd / served.priceUsd;
    const balance = this.balances[intent.mint] ?? 0;
    if (tokens > balance) {
      intent.attempts.push({ at, outcome: 'REFUSED', decision: served.decision, reason: 'simulated balance is too small', balance });
      return intent;
    }
    this.balances[intent.mint] = balance - tokens;
    intent.status = 'EXECUTED';
    intent.result = { at, tokens, priceUsd: served.priceUsd, decision: served.decision };
    intent.attempts.push({ at, outcome: 'EXECUTED', decision: served.decision, tokens, priceUsd: served.priceUsd });
    return intent;
  }
}
