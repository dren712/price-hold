// The replay script. Every step uses its own archived round of real responses
// (fixtures/recorded.json). `inject` is the only thing that is not real, applies to
// POPCAT only, and is labelled wherever it appears.
export const STEPS = [
  { key: 'clean', title: 'Clean', inject: null,
    blurb: 'Recorded responses, unaltered. CoinGecko and the on-chain quote agree.' },
  { key: 'corrupt', title: 'Corrupt', inject: { kind: 'mark-scale', factor: 0.001 },
    blurb: 'Injected fault: the POPCAT mark arrives divided by 1,000, as a decimals bug in an integration would deliver it.',
    intent: { id: 'intent-1', usd: 250 } },
  { key: 'conflict', title: 'Conflicting', inject: { kind: 'jupiter-scale', factor: 1.09 },
    blurb: 'Injected fault: the on-chain quote returns 9% more POPCAT than recorded, so the two sources disagree. The mark is real.' },
  { key: 'unavailable', title: 'Unavailable', inject: { kind: 'coingecko-429' },
    blurb: 'Injected fault: CoinGecko answers HTTP 429 to every attempt for POPCAT.' },
  { key: 'stale', title: 'Stale', inject: { kind: 'mark-stale', ageSec: 1260 },
    blurb: 'Injected fault: the POPCAT mark carries a last_updated_at 21 minutes old. The price itself is the recorded one.' },
  { key: 'recovering', title: 'Recovering', inject: null,
    blurb: 'Recorded responses, unaltered. Every rule passes, but one pass does not release a held price.' },
  { key: 'recovered', title: 'Recovered', inject: null,
    blurb: 'Recorded responses, unaltered. Second pass on a newer slot: the price is released and the waiting action runs.' },
];
// The first screen opens on this step so a visitor sees a verdict before clicking.
export const OPENING_STEP = 2;
