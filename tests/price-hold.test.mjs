import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { test } from 'node:test';
import { readOnChainPolicy } from '../src/onchain-policy.mjs';
import {
  Keypair, POPCAT, PROGRAM_ID, SystemProgram, decisionPda, discriminator, initPolicy, isLoopback,
  loadPayer, operatorConnection, policyPda, readPolicyCount, recordDecision, send, updatePolicy,
} from '../migrations/operator.mjs';

const rpc = process.env.ANCHOR_PROVIDER_URL || 'http://127.0.0.1:8899';
const start = { maxStalenessSec: 60, maxDivergenceBps: 250, maxNotionalCents: 25_000n };
const updated = { maxStalenessSec: 30, maxDivergenceBps: 125, maxNotionalCents: 10_000n };

async function expectAnchorError(promise, error) {
  await assert.rejects(promise, (err) => {
    assert.match(err.logs?.join('\n') ?? err.message, new RegExp(error));
    return true;
  });
}

test('Anchor policy and append-only decision accounts on the local validator', async (t) => {
  assert.ok(isLoopback(rpc), 'integration tests must not write to a public RPC');
  const connection = await operatorConnection(rpc);
  const mintInfo = (await connection.getParsedAccountInfo(POPCAT)).value;
  assert.equal(mintInfo?.data.parsed.type, 'mint', 'clone the POPCAT mint from mainnet');
  assert.equal(mintInfo.data.parsed.info.decimals, 9);
  const payer = loadPayer(process.env.ANCHOR_WALLET || `${homedir()}/.private/price-hold/fork-payer.json`);
  const owner = Keypair.generate();
  const stranger = Keypair.generate();
  await send(connection, payer, ...[owner, stranger].map(({ publicKey }) =>
    SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: publicKey, lamports: 20_000_000 })));
  const policy = policyPda(owner.publicKey);
  const checkLimits = async (expected) => {
    const info = await connection.getAccountInfo(policy);
    assert.ok(info.owner.equals(PROGRAM_ID));
    assert.deepEqual(info.data.subarray(0, 8), discriminator('account', 'Policy'));
    assert.deepEqual(info.data.subarray(8, 40), owner.publicKey.toBuffer());
    assert.equal(info.data.readUInt32LE(40), expected.maxStalenessSec);
    assert.equal(info.data.readUInt16LE(44), expected.maxDivergenceBps);
    assert.equal(info.data.readBigUInt64LE(46), expected.maxNotionalCents);
    assert.deepEqual(await readOnChainPolicy({ account: policy.toBase58(), rpcUrl: rpc }), expected);
  };

  await t.test('rejects invalid limits without creating the policy', async () => {
    for (const limits of [
      { ...start, maxStalenessSec: 0 },
      { ...start, maxDivergenceBps: 10_001 },
      { ...start, maxNotionalCents: 0n },
      { ...start, maxNotionalCents: 9_007_199_254_740_992n },
    ]) {
      await expectAnchorError(send(connection, owner, initPolicy(owner.publicKey, policy, limits)), 'InvalidLimits');
      assert.equal(await connection.getAccountInfo(policy), null);
    }
  });

  await t.test('initializes an owner policy and updates its limits', async () => {
    await send(connection, owner, initPolicy(owner.publicKey, policy, start));
    await checkLimits(start);
    assert.equal(await readPolicyCount(connection, policy), 0n);
    await send(connection, owner, updatePolicy(owner.publicKey, policy, updated));
    await checkLimits(updated);
  });

  await t.test('rejects unauthorized policy changes and invalid updates', async () => {
    await expectAnchorError(send(connection, stranger, updatePolicy(stranger.publicKey, policy, start)), 'ConstraintHasOne');
    await expectAnchorError(send(connection, owner, updatePolicy(owner.publicKey, policy, { ...updated, maxStalenessSec: 0 })), 'InvalidLimits');
    await checkLimits(updated);
  });

  await t.test('rejects unauthorized records, non-mint accounts and inconsistent rule IDs', async () => {
    const decision = decisionPda(policy, 0n);
    const hash = Buffer.alloc(32);
    await expectAnchorError(send(connection, stranger, recordDecision(stranger.publicKey, policy, POPCAT, decision, true, 0, hash)), 'ConstraintHasOne');
    await expectAnchorError(send(connection, owner, recordDecision(owner.publicKey, policy, stranger.publicKey, decision, true, 0, hash)), 'AccountOwnedByWrongProgram');
    await expectAnchorError(send(connection, owner, recordDecision(owner.publicKey, policy, POPCAT, decision, true, 5, hash)), 'InvalidRule');
    assert.equal(await readPolicyCount(connection, policy), 0n);
    assert.equal(await connection.getAccountInfo(decision), null);
  });

  await t.test('appends allow and refuse decisions and emits matching events', async () => {
    const readDecision = async (index, allowed, rule) => {
      const decision = decisionPda(policy, index);
      const hash = createHash('sha256').update(`synthetic prices sample ${index}`).digest();
      const sig = await send(connection, owner, recordDecision(owner.publicKey, policy, POPCAT, decision, allowed, rule, hash));
      const tx = await connection.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      assert.equal(tx.meta.err, null);
      const data = (await connection.getAccountInfo(decision)).data;
      assert.deepEqual(data.subarray(0, 8), discriminator('account', 'Decision'));
      assert.deepEqual(data.subarray(8, 40), policy.toBuffer());
      assert.equal(data.readBigUInt64LE(40), index);
      assert.deepEqual(data.subarray(48, 80), POPCAT.toBuffer());
      assert.equal(data[80], Number(allowed));
      assert.equal(data[81], rule);
      assert.equal(data.readBigUInt64LE(82), BigInt(tx.slot));
      assert.deepEqual(data.subarray(90), hash);
      const event = tx.meta.logMessages.find((line) => line.startsWith('Program data: '));
      assert.equal(event, 'Program data: ' + Buffer.concat([
        discriminator('event', 'DecisionRecorded'), policy.toBuffer(), decision.toBuffer(), data.subarray(40),
      ]).toString('base64'));
      return data;
    };

    const first = await readDecision(0n, true, 0);
    await readDecision(1n, false, 5);
    assert.equal(await readPolicyCount(connection, policy), 2n);
    assert.deepEqual((await connection.getAccountInfo(decisionPda(policy, 0n))).data, first);
  });
});
