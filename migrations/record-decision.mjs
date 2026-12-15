import { createHash } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { POPCAT, decisionPda, initPolicy, loadPayer, operatorConnection, policyPda, readPolicyCount, recordDecision, send } from './operator.mjs';

const rpc = process.env.ANCHOR_PROVIDER_URL || 'http://127.0.0.1:8899';
const connection = await operatorConnection(rpc);
const owner = loadPayer(process.env.ANCHOR_WALLET);
const mint = process.env.PRICE_HOLD_DEMO_MINT ? new PublicKey(process.env.PRICE_HOLD_DEMO_MINT) : POPCAT;
const policy = policyPda(owner.publicKey);
const init = await connection.getAccountInfo(policy) ? null : await send(connection, owner, initPolicy(owner.publicKey, policy, {
  maxStalenessSec: 60, maxDivergenceBps: 250, maxNotionalCents: 25_000n,
}));

// This is sample evidence, not a live price observation.
const evidence = { source: 'synthetic', mint: mint.toBase58(), markUsd: '0.025', quoteUsd: '0.03' };
const hash = createHash('sha256').update(JSON.stringify(evidence)).digest();
const index = await readPolicyCount(connection, policy);
const decision = decisionPda(policy, index);
const record = await send(connection, owner, recordDecision(owner.publicKey, policy, mint, decision, false, 5, hash));
const tx = await connection.getTransaction(record, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
if (!tx || tx.meta?.err) throw new Error('Could not read back confirmed decision transaction');
console.log(JSON.stringify({
  policy, decision, mint, init, record, slot: tx.slot, evidence, pricesHash: hash.toString('hex'),
  event: tx.meta.logMessages.find((line) => line.startsWith('Program data: ')),
}, null, 2));
