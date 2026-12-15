#!/usr/bin/env node
// MCP server over stdio. Two tools, both answered by the same LiveGate the HTTP API uses.
// stdout belongs to the protocol: nothing else may be printed there.
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createLiveGate } from './gate.mjs';
import { createOnChainGate } from './onchain-policy.mjs';
import { HERO } from '../fixtures/tokens.mjs';

export { createOnChainGate };

const MINT = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, 'must be a Solana mint address (base58)');
const reply = (obj, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }], structuredContent: obj, isError });

export function buildMcpServer({ gate, hosted = false, getGate = () => gate }) {
  const server = new McpServer({ name: 'price-hold', version: '0.2.0' });
  const withGate = (handler) => async (args) => {
    let active;
    try { active = await getGate(); }
    catch { return reply({ error: 'Configured on-chain policy is unavailable or invalid; no price decision was issued.' }, true); }
    return handler(args, active);
  };

  if (hosted) {
    server.registerTool('demo_size_action', {
      title: 'Test live action sizing and recovery',
      description: 'Read-only $250 POPCAT demo. Checks an intentionally incorrect ticker, then the correct ticker against live providers. A private ledger exists only for this call. No transaction is signed or sent.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    }, withGate(async (_, gate) => {
      const { mint, symbol: ticker } = HERO;
      const check = async (expectedTicker) => {
        const decision = await gate.checkPrice({ mint, ticker: expectedTicker });
        return { expectedTicker, slot: decision.evidence.jupiter_quote?.slot ?? null, ...await gate.sizeAction({ mint, usd: 250, ticker: expectedTicker }, { reuseCheckedPrice: true }) };
      };
      const attempts = [await check('BONK')];
      if (attempts[0].refused) {
        for (let i = 0; i < 4; i++) {
          const result = await check(ticker);
          attempts.push(result);
          if (!result.refused || result.rule) break;
          await new Promise((resolve) => setTimeout(resolve, 800));
        }
      }
      return reply({ mode: 'live', simulated: true, attempts, ...(gate.policy ? { policy: gate.policy } : {}) });
    }));
    return server;
  }

  server.registerTool('check_price', {
    title: 'Check a Solana token price',
    description: 'Checks the CoinGecko price of a Solana token against an independent on-chain Jupiter quote. Returns status "admitted" with price_usd, or status "held" with the reason, the rule that failed and the evidence. A held price has price_usd null and must not be used. Read-only.',
    inputSchema: { mint: MINT.describe('Solana mint address of the token'), ticker: z.string().regex(/^[\w.$-]{1,20}$/).optional().describe('Ticker you expect this mint to be, e.g. POPCAT. A mismatch is a hold.') },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, withGate(async ({ mint, ticker }, gate) => {
    const r = await gate.checkPrice({ mint, ticker });
    return reply(r, Boolean(r.error));
  }));

  server.registerTool('size_action', {
    title: 'Size an action in tokens',
    description: 'Converts a USD amount into a token amount, using only an admitted price. If the price is held it returns refused: true with the reason and no price or amount; do not size the action from any other number. Read-only: it signs and sends nothing.',
    inputSchema: { mint: MINT.describe('Solana mint address of the token'), usd: z.number().positive().finite().describe('USD value of the action'), ticker: z.string().regex(/^[\w.$-]{1,20}$/).optional().describe('Ticker you expect this mint to be') },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, withGate(async ({ mint, usd, ticker }, gate) => {
    const r = await gate.sizeAction({ mint, usd, ticker });
    return reply(r, Boolean(r.error));
  }));

  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { loadDotEnv } = await import('./server.mjs');
  loadDotEnv();
  const root = fileURLToPath(new URL('..', import.meta.url));
  const getGate = createOnChainGate();
  const server = getGate ? buildMcpServer({ getGate }) : buildMcpServer({
    gate: createLiveGate({ ledgerFile: process.env.PH_MCP_LEDGER || join(root, 'data', 'mcp-ledger.json') }).gate,
  });
  await server.connect(new StdioServerTransport());
  console.error('price-hold MCP server ready on stdio');
}
