import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb } from '../src/db.js';
import { reconcile } from '../src/reconcile.js';
import { createApp } from '../src/server.js';
import { makeAccounts, resetDb } from './helpers.js';

let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  const app = createApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address() as { port: number };
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

beforeEach(async () => {
  await resetDb();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeDb();
});

describe('HTTP API', () => {
  it('creates accounts, fetches account, executes transfer, and reconciles cleanly', async () => {
    const createRes = await fetch(`${baseUrl}/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ownerName: 'Alice' }),
    });
    expect(createRes.status).toBe(201);
    const alice = (await createRes.json()) as { id: number; ownerName: string; balance: number };
    expect(alice.ownerName).toBe('Alice');
    expect(alice.balance).toBe(0);

    const [funded] = await makeAccounts(1, 5_000);

    const txRes = await fetch(`${baseUrl}/transfers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'api-tx-1',
      },
      body: JSON.stringify({ from: funded.id, to: alice.id, amount: 1_200 }),
    });
    expect(txRes.status).toBe(201);
    const txBody = (await txRes.json()) as { replayed: boolean; transferId: string };
    expect(txBody.replayed).toBe(false);

    // Replay with same Idempotency-Key returns 200 and replayed: true
    const replayRes = await fetch(`${baseUrl}/transfers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'api-tx-1',
      },
      body: JSON.stringify({ from: funded.id, to: alice.id, amount: 1_200 }),
    });
    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toEqual({ replayed: true, transferId: txBody.transferId });

    const getRes = await fetch(`${baseUrl}/accounts/${alice.id}`);
    expect(getRes.status).toBe(200);
    expect(((await getRes.json()) as { balance: number }).balance).toBe(1_200);

    const recRes = await fetch(`${baseUrl}/reconcile`);
    expect(recRes.status).toBe(200);
    expect(await recRes.json()).toEqual({ ok: true });
    expect(await reconcile()).toEqual([]);
  });

  it('returns exact HTTP error codes for invalid inputs and domain violations', async () => {
    const [alice, bob] = await makeAccounts(2, 1_000);

    // INVALID_AMOUNT -> 400 (zero, negative, float, string)
    for (const badAmount of [0, -100, 12.5, '100', null]) {
      const res = await fetch(`${baseUrl}/transfers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `bad-${String(badAmount)}` },
        body: JSON.stringify({ from: alice.id, to: bob.id, amount: badAmount }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('INVALID_AMOUNT');
    }

    // SAME_ACCOUNT -> 400
    const sameRes = await fetch(`${baseUrl}/transfers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'same-acc' },
      body: JSON.stringify({ from: alice.id, to: alice.id, amount: 100 }),
    });
    expect(sameRes.status).toBe(400);
    expect(((await sameRes.json()) as { error: string }).error).toBe('SAME_ACCOUNT');

    // ACCOUNT_NOT_FOUND -> 404 (GET and POST)
    const missingGet = await fetch(`${baseUrl}/accounts/999999`);
    expect(missingGet.status).toBe(404);
    expect(((await missingGet.json()) as { error: string }).error).toBe('ACCOUNT_NOT_FOUND');

    const missingTx = await fetch(`${baseUrl}/transfers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'missing-acc' },
      body: JSON.stringify({ from: alice.id, to: 999999, amount: 100 }),
    });
    expect(missingTx.status).toBe(404);
    expect(((await missingTx.json()) as { error: string }).error).toBe('ACCOUNT_NOT_FOUND');

    // INSUFFICIENT_FUNDS -> 422
    const insuffRes = await fetch(`${baseUrl}/transfers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'insuff-api' },
      body: JSON.stringify({ from: alice.id, to: bob.id, amount: 5_000 }),
    });
    expect(insuffRes.status).toBe(422);
    expect(((await insuffRes.json()) as { error: string }).error).toBe('INSUFFICIENT_FUNDS');

    // KEY_REUSED_WITH_DIFFERENT_DETAILS -> 409
    const firstOk = await fetch(`${baseUrl}/transfers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'conflict-key' },
      body: JSON.stringify({ from: alice.id, to: bob.id, amount: 200 }),
    });
    expect(firstOk.status).toBe(201);

    const conflictRes = await fetch(`${baseUrl}/transfers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'conflict-key' },
      body: JSON.stringify({ from: alice.id, to: bob.id, amount: 300 }),
    });
    expect(conflictRes.status).toBe(409);
    expect(((await conflictRes.json()) as { error: string }).error).toBe(
      'KEY_REUSED_WITH_DIFFERENT_DETAILS',
    );

    expect(await reconcile()).toEqual([]);
  });
});
