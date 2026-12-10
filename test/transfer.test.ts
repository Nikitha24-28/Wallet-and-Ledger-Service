import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb } from '../src/db.js';
import { LedgerError, getAccount, transfer } from '../src/ledger.js';
import { makeAccounts, resetDb, totalUserMoney } from './helpers.js';

beforeEach(async () => {
  await resetDb();
});

afterAll(async () => {
  await closeDb();
});

describe('Step 1: transfer baseline', () => {
  it('completes a happy-path transfer and updates both balances', async () => {
    const [alice, bob] = await makeAccounts(2, 10_000); // Rs 100 each

    const result = await transfer('happy-1', alice.id, bob.id, 2_500);
    expect(result.replayed).toBe(false);
    expect(result.transferId).toBeTruthy();

    const updatedAlice = await getAccount(alice.id);
    const updatedBob = await getAccount(bob.id);
    expect(updatedAlice.balance).toBe(7_500);
    expect(updatedBob.balance).toBe(12_500);
    expect(await totalUserMoney()).toBe(20_000);
  });

  it('rejects insufficient funds', async () => {
    const [alice, bob] = await makeAccounts(2, 500);

    await expect(transfer('insuff-1', alice.id, bob.id, 1_000)).rejects.toThrow(LedgerError);
    await expect(transfer('insuff-2', alice.id, bob.id, 1_000)).rejects.toMatchObject({
      code: 'INSUFFICIENT_FUNDS',
    });

    expect((await getAccount(alice.id)).balance).toBe(500);
    expect((await getAccount(bob.id)).balance).toBe(500);
  });

  it('100 concurrent transfers preserve total money', async () => {
    const [alice, bob] = await makeAccounts(2, 10_000); // Rs 100 each -> total 20,000 paise

    // Fire 100 concurrent transfers of 100 paise from Alice to Bob
    await Promise.all(
      Array.from({ length: 100 }, (_, i) => transfer(`race-${i}`, alice.id, bob.id, 100)),
    );

    const finalAlice = await getAccount(alice.id);
    const finalBob = await getAccount(bob.id);
    expect(finalAlice.balance).toBe(0);
    expect(finalBob.balance).toBe(20_000);
    expect(await totalUserMoney()).toBe(20_000);
  });

  it('replays identical idempotency key and rejects reused key with different details', async () => {
    const [alice, bob, charlie] = await makeAccounts(3, 1_000);

    // Spend Alice's entire balance
    const first = await transfer('idem-key-1', alice.id, bob.id, 1_000);
    expect(first.replayed).toBe(false);

    // Replay succeeds even though Alice now has 0 balance
    const replay = await transfer('idem-key-1', alice.id, bob.id, 1_000);
    expect(replay).toEqual({ replayed: true, transferId: first.transferId });
    expect((await getAccount(alice.id)).balance).toBe(0);
    expect((await getAccount(bob.id)).balance).toBe(2_000);

    // Reusing key with different amount or recipient throws KEY_REUSED_WITH_DIFFERENT_DETAILS
    await expect(transfer('idem-key-1', alice.id, bob.id, 500)).rejects.toMatchObject({
      code: 'KEY_REUSED_WITH_DIFFERENT_DETAILS',
    });
    await expect(transfer('idem-key-1', alice.id, charlie.id, 1_000)).rejects.toMatchObject({
      code: 'KEY_REUSED_WITH_DIFFERENT_DETAILS',
    });
  });
});
