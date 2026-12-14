# Price Hold — AI Agents
A price gate for Solana agents: admits a CoinGecko mark only if the mint identity matches, mark <= 300 s old, and a Jupiter
quote agrees within 2.5%; otherwise HOLDS it, refuses sized actions (HTTP 409, no number), auto-releases after repeated passes.
Has replay (7 steps, injected faults labelled), live mode, HTTP API, MCP server (`check_price`, `size_action`), scheduled agent.
- Commands: `npm install`, `npm test` (48 pass), `npm run test:ui` (15 pass, needs Chrome/CHROME_PATH), `npm run verify`,
  `npm start` -> http://127.0.0.1:4317, `npm run agent -- --minutes 36` (writes `data/agent-run.jsonl`), `npm run mcp`.
- Research: `../../reports/price-hold-competition-report.md`, `ai-agents-demand-report.md` (crowded category; our angle = identity hold
  + held price blocks downstream action + automatic release).

## P1 Complete a >= 30-minute live agent run; save the log under `evidence/` labelled live; make the "Agent run" tab show it on fresh clone.
## P2 Retake screenshots 11–18 (three-tab header; finished run). Run `npm run verify` from a fresh copy.
## P3 Try the MCP server in Claude Desktop or Cursor; document. With the key set, test the CoinGecko onchain identity path live.
## P4 README refresh; video (<= 3 min) showing a hold blocking an agent action and auto-release.
