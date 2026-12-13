import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, pool } from '../src/db.js';
import { LedgerError, getAccount, transfer } from '../src/ledger.js';
import { reconcile } from '../src/reconcile.js';
import { makeAccounts, pickRandom, resetDb, totalUserMoney } from './helpers.js';

const TSX_CLI = path.resolve('node_modules/tsx/dist/cli.mjs');

function spawnTsx(scriptPath: string, extraEnv: Record<string, string> = {}): ChildProcess {
  return spawn(process.execPath, [TSX_CLI, scriptPath], {
    env: { ...process.env, ...extraEnv },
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
      // Server not listening yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for server at ${url}`);
}

async function waitForOutput(
  proc: ChildProcess,
  needle: string,
  timeoutMs = 10_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for "${needle}". Captured:\n${buffer}`));
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString();
      if (buffer.includes(needle)) {
        clearTimeout(timer);
        proc.stdout?.off('data', onData);
        resolve(buffer);
      }
    };
    proc.stdout?.on('data', onData);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Process exited early (${String(code)}) before "${needle}". Output:\n${buffer}`));
    });
  });
}

beforeEach(async () => {
  await resetDb();
});

afterAll(async () => {
  await closeDb();
});

describe('Reliability & Concurrency Suite', () => {
  it('1. Concurrency: 10 accounts x Rs100, 1000 random concurrent transfers; total unchanged, none negative', async () => {
    const accounts = await makeAccounts(10, 10_000); // Rs 100 each -> 100,000 paise total

    const results = await Promise.allSettled(
      Array.from({ length: 1000 }, (_, i) => {
        const from = pickRandom(accounts);
        let to = pickRandom(accounts);
        while (to.id === from.id) {
          to = pickRandom(accounts);
        }
        const amount = 1 + Math.floor(Math.random() * 500);
        return transfer(`conc-${i}`, from.id, to.id, amount);
      }),
    );

    // Every failure must be a clean domain INSUFFICIENT_FUNDS, never a DB/deadlock error
    for (const r of results) {
      if (r.status === 'rejected') {
        expect(r.reason).toBeInstanceOf(LedgerError);
        expect((r.reason as LedgerError).code).toBe('INSUFFICIENT_FUNDS');
      }
    }

    expect(await totalUserMoney()).toBe(100_000);
    for (const acc of accounts) {
      const fresh = await getAccount(acc.id);
      expect(fresh.balance).toBeGreaterThanOrEqual(0);
    }
    expect(await reconcile()).toEqual([]);
  });

  it('2. Retry storm: same key x100 concurrently -> 1 transfer row, sender debited once', async () => {
    const [alice, bob] = await makeAccounts(2, 10_000);

    const results = await Promise.all(
      Array.from({ length: 100 }, () => transfer('retry-storm-key', alice.id, bob.id, 1_500)),
    );

    const ids = new Set(results.map((r) => r.transferId));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => !r.replayed).length).toBe(1);
    expect(results.filter((r) => r.replayed).length).toBe(99);

    const rowCountRes = await pool.query(
      `SELECT COUNT(*) AS cnt FROM transfers WHERE idempotency_key = 'retry-storm-key'`,
    );
    expect(Number(rowCountRes.rows[0].cnt)).toBe(1);

    expect((await getAccount(alice.id)).balance).toBe(8_500);
    expect((await getAccount(bob.id)).balance).toBe(11_500);
    expect(await reconcile()).toEqual([]);
  });

  it('3. Deadlock: hundreds of concurrent A->B and B->A transfers; none fail with deadlock', async () => {
    const [a, b] = await makeAccounts(2, 100_000);

    const jobs: Promise<unknown>[] = [];
    for (let i = 0; i < 200; i++) {
      jobs.push(transfer(`ab-${i}`, a.id, b.id, 50));
      jobs.push(transfer(`ba-${i}`, b.id, a.id, 50));
    }

    // Promise.all rejects if ANY transfer fails (e.g. SQLSTATE 40P01 deadlock)
    await Promise.all(jobs);

    expect((await getAccount(a.id)).balance).toBe(100_000);
    expect((await getAccount(b.id)).balance).toBe(100_000);
    expect(await reconcile()).toEqual([]);
  });

  it('4. Crash: kill -9 server mid-transfer-loop, restart, /reconcile is clean', async () => {
    const accounts = await makeAccounts(4, 10_000);
    const port = 4099;
    const baseUrl = `http://127.0.0.1:${port}`;

    let serverProc = spawnTsx('src/server.ts', { PORT: String(port) });
    await waitForServer(baseUrl);

    // Fire continuous concurrent HTTP transfers until server is killed mid-run
    let keepRunning = true;
    let reqCounter = 0;
    const workers = Array.from({ length: 8 }, async () => {
      while (keepRunning) {
        const from = pickRandom(accounts);
        let to = pickRandom(accounts);
        while (to.id === from.id) to = pickRandom(accounts);
        const key = `crash-${++reqCounter}`;
        try {
          await fetch(`${baseUrl}/transfers`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
            body: JSON.stringify({ from: from.id, to: to.id, amount: 25 }),
          });
        } catch {
          // Expected once server is SIGKILLed mid-flight
        }
      }
    });

    // Let transfers run for 400ms, then SIGKILL (kill -9) the server mid-flight
    await new Promise((r) => setTimeout(r, 400));
    serverProc.kill('SIGKILL');
    await new Promise((r) => serverProc.once('exit', r));
    keepRunning = false;
    await Promise.all(workers);

    // Restart server and verify /reconcile reports healthy
    serverProc = spawnTsx('src/server.ts', { PORT: String(port) });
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

  it('5. Outbox: complete transfer, kill worker before publish, restart, event still delivered', async () => {
    const [alice, bob] = await makeAccounts(2, 5_000);

    // Start worker and kill it before the transfer's event can be published
    let worker = spawnTsx('src/outbox.ts');
    await waitForOutput(worker, '[outbox] worker started');
    worker.kill('SIGKILL');
    await new Promise((r) => worker.once('exit', r));

    // Complete transfer while worker is down
    const tx = await transfer('outbox-crash-1', alice.id, bob.id, 750);

    const beforeRes = await pool.query(
      `SELECT published_at FROM outbox_events WHERE payload->>'transferId' = $1`,
      [tx.transferId],
    );
    expect(beforeRes.rows[0].published_at).toBeNull();

    // Restart worker and verify the pending event is published and committed
    worker = spawnTsx('src/outbox.ts');
    try {
      await waitForOutput(worker, tx.transferId);
      // Wait for the worker transaction to commit published_at before killing it
      const deadline = Date.now() + 5_000;
      let publishedAt: unknown = null;
      while (Date.now() < deadline) {
        const check = await pool.query(
          `SELECT published_at FROM outbox_events WHERE payload->>'transferId' = $1`,
          [tx.transferId],
        );
        publishedAt = check.rows[0]?.published_at ?? null;
        if (publishedAt) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(publishedAt).not.toBeNull();
    } finally {
      worker.kill('SIGKILL');
      await new Promise((r) => worker.once('exit', r));
    }

    expect(await reconcile()).toEqual([]);
  });
});
