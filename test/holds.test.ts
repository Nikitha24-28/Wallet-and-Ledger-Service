import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, pool } from '../src/db.js';
import { expireAllDue, startExpiryWorker } from '../src/expiry.js';
import { authorize, captureHold, voidHold } from '../src/holds.js';
import { LedgerError, getAccount, transfer } from '../src/ledger.js';
import { reconcile } from '../src/reconcile.js';
import { createApp } from '../src/server.js';
import { makeAccounts, pickRandom, resetDb, totalUserMoney } from './helpers.js';

const TSX_CLI = path.resolve('node_modules/tsx/dist/cli.mjs');

function spawnServer(port: number) {
  return spawn(process.execPath, [TSX_CLI, 'src/server.ts'], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function waitForServer(url: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/reconcile`);
      if (res.ok) return;
    } catch {
      // Server not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for server at ${url}`);
}

beforeEach(async () => {
  await resetDb();
});

afterAll(async () => {
  await closeDb();
});

describe('Holds Suite', () => {
  it('6. Held money not spendable twice', async () => {
    const [alice, bob, charlie] = await makeAccounts(3, 10_000); // Rs 100 each

    const h1 = await authorize('hold-6-1', alice.id, bob.id, 6_000);
    expect(h1.replayed).toBe(false);

    let aliceState = await getAccount(alice.id);
    expect(aliceState.balance).toBe(10_000);
    expect(aliceState.held).toBe(6_000);
    expect(aliceState.available).toBe(4_000);

    // Second authorize for Rs 60 must fail (only Rs 40 available)
    await expect(authorize('hold-6-2', alice.id, charlie.id, 6_000)).rejects.toMatchObject({
      code: 'INSUFFICIENT_FUNDS',
    });

    // Instant transfer for Rs 50 must fail (only Rs 40 available)
    await expect(transfer('tx-6-1', alice.id, charlie.id, 5_000)).rejects.toMatchObject({
      code: 'INSUFFICIENT_FUNDS',
    });

    // Instant transfer for Rs 40 succeeds
    await transfer('tx-6-2', alice.id, charlie.id, 4_000);
    aliceState = await getAccount(alice.id);
    expect(aliceState.balance).toBe(6_000);
    expect(aliceState.held).toBe(6_000);
    expect(aliceState.available).toBe(0);
    expect(aliceState.balance - aliceState.held).toBeGreaterThanOrEqual(0);

    expect(await reconcile()).toEqual([]);
  });

  it('7. Capture x50 concurrently on one hold: 1 transfer, sender debited once, same transferId', async () => {
    const [alice, bob] = await makeAccounts(2, 10_000);
    const { holdId } = await authorize('hold-7-1', alice.id, bob.id, 3_500);

    const results = await Promise.all(Array.from({ length: 50 }, () => captureHold(holdId)));
    const transferIds = new Set(results.map((r) => r.transferId));
    expect(transferIds.size).toBe(1);
    expect(results.filter((r) => !r.replayed).length).toBe(1);
    expect(results.filter((r) => r.replayed).length).toBe(49);

    const txCountRes = await pool.query(
      `SELECT COUNT(*) AS cnt FROM transfers WHERE idempotency_key = $1`,
      [`capture-${holdId}`],
    );
    expect(Number(txCountRes.rows[0].cnt)).toBe(1);

    const finalAlice = await getAccount(alice.id);
    const finalBob = await getAccount(bob.id);
    expect(finalAlice.balance).toBe(6_500);
    expect(finalAlice.held).toBe(0);
    expect(finalBob.balance).toBe(13_500);

    expect(await reconcile()).toEqual([]);
  });

  it('8. Capture vs void race: 200 holds end in CAPTURED or VOIDED, held = 0', async () => {
    const accounts = await makeAccounts(4, 100_000);

    // Create 200 holds sequentially
    const holdIds: string[] = [];
    for (let i = 0; i < 200; i++) {
      const from = accounts[i % accounts.length];
      const to = accounts[(i + 1) % accounts.length];
      const { holdId } = await authorize(`race-hold-${i}`, from.id, to.id, 100);
      holdIds.push(holdId);
    }

    // Fire captureHold + voidHold simultaneously on every hold
    const outcomes = await Promise.allSettled(
      holdIds.flatMap((id) => [captureHold(id), voidHold(id)]),
    );

    // Every rejected call must be a clean HOLD_NOT_* conflict (never deadlock or DB error)
    for (const o of outcomes) {
      if (o.status === 'rejected') {
        expect(o.reason).toBeInstanceOf(LedgerError);
        expect((o.reason as LedgerError).code).toMatch(/^HOLD_NOT_/);
      }
    }

    const holdsRes = await pool.query(`SELECT id, status, transfer_id FROM holds`);
    expect(holdsRes.rowCount).toBe(200);
    for (const row of holdsRes.rows) {
      expect(['CAPTURED', 'VOIDED']).toContain(row.status);
      if (row.status === 'CAPTURED') {
        expect(row.transfer_id).not.toBeNull();
      } else {
        expect(row.transfer_id).toBeNull();
      }
    }

    for (const acc of accounts) {
      expect((await getAccount(acc.id)).held).toBe(0);
    }
    expect(await totalUserMoney()).toBe(400_000);
    expect(await reconcile()).toEqual([]);
  });

  it('9. Expiry: ttl=2s, wait 3s -> HOLD_EXPIRED, expireAllDue() restores held/available, capture -> HOLD_NOT_CAPTURABLE_EXPIRED', async () => {
    const [alice, bob] = await makeAccounts(2, 10_000);
    const { holdId } = await authorize('hold-exp-9', alice.id, bob.id, 4_000, 2);

    expect((await getAccount(alice.id)).held).toBe(4_000);
    expect((await getAccount(alice.id)).available).toBe(6_000);

    // Wait 3s so DB now() > expires_at
    await new Promise((r) => setTimeout(r, 3_000));

    // Capture fails with HOLD_EXPIRED even before expiry worker runs
    await expect(captureHold(holdId)).rejects.toMatchObject({ code: 'HOLD_EXPIRED' });

    const expiredCount = await expireAllDue();
    expect(expiredCount).toBe(1);

    const holdRow = await pool.query(`SELECT status, transfer_id FROM holds WHERE id = $1`, [
      holdId,
    ]);
    expect(holdRow.rows[0].status).toBe('EXPIRED');
    expect(holdRow.rows[0].transfer_id).toBeNull();

    const restored = await getAccount(alice.id);
    expect(restored.balance).toBe(10_000);
    expect(restored.held).toBe(0);
    expect(restored.available).toBe(10_000);

    // Subsequent capture after expiry worker ran fails with HOLD_NOT_CAPTURABLE_EXPIRED
    await expect(captureHold(holdId)).rejects.toMatchObject({
      code: 'HOLD_NOT_CAPTURABLE_EXPIRED',
    });

    expect(await reconcile()).toEqual([]);
  });

  it('10. Everything at once: 1500 concurrent transfers/authorizes/captures/voids with expiry worker', async () => {
    const accounts = await makeAccounts(10, 10_000); // Rs 100 each -> 100,000 paise
    const holdIds: string[] = [];
    // Seed 20 initial holds so captureHold/voidHold also run immediately under concurrency
    for (let i = 0; i < 20; i++) {
      const from = accounts[i % accounts.length];
      const to = accounts[(i + 1) % accounts.length];
      const h = await authorize(`chaos-seed-${i}`, from.id, to.id, 100, 2);
      holdIds.push(h.holdId);
    }

    const stopExpiry = startExpiryWorker(200);
    let results: PromiseSettledResult<unknown>[] = [];
    try {
      results = await Promise.allSettled(
        Array.from({ length: 1500 }, async (_, i) => {
          // Stagger lightly across waves so newly authorized holds get captured/voided too
          if (i >= 300) {
            await new Promise((r) => setTimeout(r, Math.floor(i / 300) * 150));
          }
          const r = Math.random();
          if (r < 0.35) {
            const from = pickRandom(accounts);
            let to = pickRandom(accounts);
            while (to.id === from.id) to = pickRandom(accounts);
            return transfer(`chaos-tx-${i}`, from.id, to.id, 1 + Math.floor(Math.random() * 400));
          }
          if (r < 0.7) {
            const from = pickRandom(accounts);
            let to = pickRandom(accounts);
            while (to.id === from.id) to = pickRandom(accounts);
            const ttl = 1 + Math.floor(Math.random() * 3);
            const res = await authorize(
              `chaos-hold-${i}`,
              from.id,
              to.id,
              1 + Math.floor(Math.random() * 400),
              ttl,
            );
            holdIds.push(res.holdId);
            return res;
          }
          const targetId = pickRandom(holdIds);
          return r < 0.85 ? captureHold(targetId) : voidHold(targetId);
        }),
      );
    } finally {
      stopExpiry();
      await new Promise((r) => setTimeout(r, 250));
    }

    // All rejections must be clean LedgerError domain rejections (never DB deadlocks/constraints)
    for (const res of results) {
      if (res.status === 'rejected') {
        expect(res.reason).toBeInstanceOf(LedgerError);
      }
    }

    await expireAllDue();
    expect(await totalUserMoney()).toBe(100_000);
    for (const acc of accounts) {
      const fresh = await getAccount(acc.id);
      expect(fresh.balance).toBeGreaterThanOrEqual(0);
      expect(fresh.available).toBeGreaterThanOrEqual(0);
    }
    expect(await reconcile()).toEqual([]);
  });

  it('11. Crash test: kill -9 server while holds/captures/voids are in flight, restart, /reconcile is clean', async () => {
    const accounts = await makeAccounts(4, 10_000);
    const port = 4098;
    const baseUrl = `http://127.0.0.1:${port}`;

    let serverProc = spawnServer(port);
    await waitForServer(baseUrl);

    const holdIds: string[] = [];
    let keepRunning = true;
    let seq = 0;

    const workers = Array.from({ length: 6 }, async () => {
      while (keepRunning) {
        try {
          const op = Math.random();
          if (holdIds.length === 0 || op < 0.5) {
            const from = pickRandom(accounts);
            let to = pickRandom(accounts);
            while (to.id === from.id) to = pickRandom(accounts);
            const res = await fetch(`${baseUrl}/holds`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `ch-${++seq}` },
              body: JSON.stringify({ from: from.id, to: to.id, amount: 50, ttlSeconds: 30 }),
            });
            if (res.ok) {
              const body = (await res.json()) as { holdId?: string };
              if (body.holdId) holdIds.push(body.holdId);
            }
          } else {
            const id = pickRandom(holdIds);
            const action = op < 0.75 ? 'capture' : 'void';
            await fetch(`${baseUrl}/holds/${id}/${action}`, { method: 'POST' });
          }
        } catch {
          // Expected when server is SIGKILLed mid-flight
        }
      }
    });

    await new Promise((r) => setTimeout(r, 450));
    serverProc.kill('SIGKILL');
    await new Promise((r) => serverProc.once('exit', r));
    keepRunning = false;
    await Promise.all(workers);

    serverProc = spawnServer(port);
    try {
      await waitForServer(baseUrl);
      const recRes = await fetch(`${baseUrl}/reconcile`);
      expect(recRes.status).toBe(200);
      expect(await recRes.json()).toEqual({ ok: true });
    } finally {
      serverProc.kill('SIGKILL');
      await new Promise((r) => serverProc.once('exit', r));
    }

    expect(await totalUserMoney()).toBe(40_000);
    expect(await reconcile()).toEqual([]);
  });

  it('HTTP /holds endpoints return balance, held, available and expected error codes', async () => {
    const [alice, bob] = await makeAccounts(2, 5_000);
    const app = createApp();
    let srv!: http.Server;
    let baseUrl = '';
    await new Promise<void>((resolve) => {
      srv = app.listen(0, () => {
        baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
        resolve();
      });
    });

    try {
      const hRes = await fetch(`${baseUrl}/holds`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'api-hold-1' },
        body: JSON.stringify({ from: alice.id, to: bob.id, amount: 2_000, ttlSeconds: 60 }),
      });
      expect(hRes.status).toBe(201);
      const { holdId } = (await hRes.json()) as { holdId: string };

      // Replay returns 200
      const replayRes = await fetch(`${baseUrl}/holds`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'api-hold-1' },
        body: JSON.stringify({ from: alice.id, to: bob.id, amount: 2_000 }),
      });
      expect(replayRes.status).toBe(200);

      // GET /accounts/:id returns balance, held, available
      const accRes = await fetch(`${baseUrl}/accounts/${alice.id}`);
      expect(accRes.status).toBe(200);
      expect(await accRes.json()).toMatchObject({ balance: 5_000, held: 2_000, available: 3_000 });

      // Void then capture -> 409 HOLD_NOT_CAPTURABLE_VOIDED
      const voidRes = await fetch(`${baseUrl}/holds/${holdId}/void`, { method: 'POST' });
      expect(voidRes.status).toBe(200);
      const capAfterVoid = await fetch(`${baseUrl}/holds/${holdId}/capture`, { method: 'POST' });
      expect(capAfterVoid.status).toBe(409);

      // Missing hold -> 404 HOLD_NOT_FOUND
      const missingRes = await fetch(`${baseUrl}/holds/00000000-0000-0000-0000-000000000000/capture`, {
        method: 'POST',
      });
      expect(missingRes.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    expect(await reconcile()).toEqual([]);
  });
});
