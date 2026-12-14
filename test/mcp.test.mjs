import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildMcpServer } from '../src/mcp.mjs';
import { createLiveGate } from '../src/gate.mjs';
import { fakeProviders, MINT, LOOKALIKE } from './helpers.mjs';

async function connect(opts) {
  const f = fakeProviders(opts);
  const { gate } = createLiveGate({ env: { PH_SERVE_TTL_SEC: '0', PH_MARK_CACHE_SEC: '0' }, providers: f.providers });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await buildMcpServer({ gate }).connect(a);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
  return { client, f, gate };
}

test('MCP lists exactly check_price and size_action, both read-only', async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['check_price', 'size_action']);
  for (const t of tools) assert.equal(t.annotations.readOnlyHint, true);
  assert.deepEqual(tools.find((t) => t.name === 'size_action').inputSchema.required.sort(), ['mint', 'usd']);
});

test('check_price: admitted with price and evidence; held with reason, rule and no usable price', async () => {
  const { client, f } = await connect();
  let r = (await client.callTool({ name: 'check_price', arguments: { mint: MINT, ticker: 'POPCAT' } })).structuredContent;
  assert.equal(r.status, 'admitted'); assert.equal(r.price_usd, 0.025); assert.equal(r.reason, null);
  assert.equal(r.evidence.coingecko_mark.usd, 0.025); assert.ok(r.evidence.jupiter_quote.slot > 0); assert.equal(r.rules.length, 5);
  assert.equal(r.attribution, 'Price data by CoinGecko');
  f.state.markUsd = 0.000025;
  r = (await client.callTool({ name: 'check_price', arguments: { mint: MINT, ticker: 'POPCAT' } })).structuredContent;
  assert.equal(r.status, 'held'); assert.equal(r.reason, 'sources conflict'); assert.equal(r.rule, 'R5');
  assert.equal(r.price_usd, null); assert.equal(r.held_mark_usd, 0.000025);
  r = (await client.callTool({ name: 'check_price', arguments: { mint: LOOKALIKE } })).structuredContent;
  assert.equal(r.status, 'held'); assert.equal(r.reason, 'identity not confirmed');
  r = (await client.callTool({ name: 'check_price', arguments: { mint: MINT, ticker: 'WIF' } })).structuredContent;
  assert.equal(r.rule, 'R2');
});

test('size_action: amount when admitted; refusal with no number when held; releases by itself', async () => {
  const { client, f } = await connect();
  const call = async (args) => { const r = await client.callTool({ name: 'size_action', arguments: args }); return { r: r.structuredContent, text: r.content[0].text }; };
  let x = await call({ mint: MINT, usd: 50 });
  assert.equal(x.r.refused, false); assert.ok(Math.abs(x.r.tokens - 2000) < 1e-6);
  f.state.markUsd = 0.000025;
  x = await call({ mint: MINT, usd: 50 });
  assert.equal(x.r.refused, true); assert.equal(x.r.reason, 'sources conflict');
  for (const k of ['tokens', 'price_usd', 'priceUsd', 'usd', 'held_mark_usd', 'heldMarkUsd', 'lastAdmitted']) assert.ok(!(k in x.r), `${k} must be absent from a refusal`);
  assert.ok(!/0\.025|0\.000025|2\.5e-5|2000/.test(x.text), 'no price or amount anywhere in the refusal text');
  f.state.markUsd = 0.025;
  x = await call({ mint: MINT, usd: 50 });
  assert.equal(x.r.refused, true, 'one pass does not release'); assert.match(x.r.reason, /passing, not yet released \(1 of 2 passes\)/);
  assert.equal((await call({ mint: MINT, usd: 50 })).r.refused, false, 'released on the second pass');
});

test('MCP rejects bad input before any provider call', async () => {
  const { client, f } = await connect();
  for (const args of [{ mint: '0xabc', usd: 5 }, { mint: MINT, usd: -1 }, { mint: MINT, usd: 'ten' }, { mint: MINT }]) {
    const r = await client.callTool({ name: 'size_action', arguments: args }).catch((e) => ({ isError: true, thrown: e }));
    assert.equal(r.isError, true);
  }
  assert.equal(Object.keys(f.count).length, 0);
});

test('the stdio server starts, speaks only protocol on stdout, and lists its tools', async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['src/mcp.mjs'], env: { ...process.env, PH_MCP_LEDGER: '/dev/null' }, stderr: 'pipe' });
  const client = new Client({ name: 'stdio-test', version: '0' });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 2);
  await client.close();
});
