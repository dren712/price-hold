// The sandbox wallet. Balances are invented; mints are real Solana mainnet mints.
// `symbol` is what the agent believes the mint is; the gate checks that claim.
export const TOKENS = [
  { symbol: 'POPCAT', name: 'Popcat', mint: '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr', balance: 42000 },
  { symbol: 'JUP', name: 'Jupiter', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', balance: 3500 },
  { symbol: 'BONK', name: 'Bonk', mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', balance: 250000000 },
  // A real mainnet mint that names itself "PayPal USD" / PYUSD but is not the listed PYUSD contract.
  { symbol: 'PYUSD', name: 'PayPal USD (look-alike mint)', mint: '8tVephAi6Y3w4QbN2aXhBGWNo5c5sZNaHFBYrQ7W8RAw', balance: 500 },
];
export const HERO = TOKENS[0];
