import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction } from '@solana/web3.js';

export const PROGRAM_ID = new PublicKey('57XxNGyn31FxS5s7C2WXPGJp1jchtBQKvuFM2PpPB1Sk');
export const POPCAT = new PublicKey('7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr');
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';

export { Keypair, SystemProgram };

export function isLoopback(rpcUrl) {
  const url = new URL(rpcUrl);
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

export async function operatorConnection(rpcUrl) {
  const connection = new Connection(rpcUrl, 'confirmed');
  const genesis = await connection.getGenesisHash();
  if (genesis !== DEVNET_GENESIS && (!isLoopback(rpcUrl) || genesis === MAINNET_GENESIS)) {
    throw new Error('Only a local validator or Solana devnet may receive operator transactions');
  }
  return connection;
}

export function loadPayer(path) {
  if (!path) throw new Error('Set ANCHOR_WALLET to a wallet file outside the repository');
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path.replace(/^~\//, `${process.env.HOME}/`), 'utf8'))));
}

export function discriminator(namespace, name) {
  return createHash('sha256').update(`${namespace}:${name}`).digest().subarray(0, 8);
}

const policySeed = Buffer.from('policy');
const decisionSeed = Buffer.from('decision');
export const policyPda = (owner) => PublicKey.findProgramAddressSync([policySeed, owner.toBuffer()], PROGRAM_ID)[0];
export function decisionPda(policy, index) {
  const data = Buffer.alloc(8);
  data.writeBigUInt64LE(index);
  return PublicKey.findProgramAddressSync([decisionSeed, policy.toBuffer(), data], PROGRAM_ID)[0];
}

const account = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
const system = account(SystemProgram.programId);
const ix = (name, keys, args) => new TransactionInstruction({
  programId: PROGRAM_ID, keys, data: Buffer.concat([discriminator('global', name), args]),
});

function encodeLimits({ maxStalenessSec, maxDivergenceBps, maxNotionalCents }) {
  const args = Buffer.alloc(14);
  args.writeUInt32LE(maxStalenessSec, 0);
  args.writeUInt16LE(maxDivergenceBps, 4);
  args.writeBigUInt64LE(maxNotionalCents, 6);
  return args;
}

export function initPolicy(owner, policy, limits) {
  return ix('init_policy', [account(owner, true, true), account(policy, true), system], encodeLimits(limits));
}

export function updatePolicy(owner, policy, limits) {
  return ix('update_policy', [account(owner, false, true), account(policy, true)], encodeLimits(limits));
}

export function recordDecision(owner, policy, mint, decision, allowed, ruleId, pricesHash) {
  return ix('record_decision', [
    account(owner, true, true), account(policy, true), account(mint), account(decision, true), system,
  ], Buffer.concat([Buffer.from([Number(allowed), ruleId]), pricesHash]));
}

export const send = (connection, payer, ...instructions) =>
  sendAndConfirmTransaction(connection, new Transaction().add(...instructions), [payer]);

export async function readPolicyCount(connection, policy) {
  const info = await connection.getAccountInfo(policy);
  if (!info || !info.owner.equals(PROGRAM_ID) || !info.data.subarray(0, 8).equals(discriminator('account', 'Policy'))) {
    throw new Error('Policy account is missing or invalid');
  }
  return info.data.readBigUInt64LE(54);
}
