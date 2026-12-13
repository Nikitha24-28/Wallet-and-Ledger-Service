import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDb } from './db.js';
import { HoldStatus, releaseHold, withTx } from './holds.js';

/**
 * Expire at most ONE due AUTHORIZED hold in its own transaction.
 * One hold per transaction keeps hold+account lock duration short and avoids deadlocks.
 */
export async function expireOne(): Promise<boolean> {
  return withTx(async (client) => {
    const res = await client.query(
      `SELECT id, from_account, to_account, amount, status, transfer_id
       FROM holds
       WHERE status = 'AUTHORIZED' AND expires_at <= now()
       ORDER BY expires_at
       LIMIT 1
       FOR UPDATE SKIP LOCKED`,
    );

    if (!res.rowCount || res.rowCount === 0) {
      return false;
    }

    const row = res.rows[0];
    await releaseHold(
      client,
      {
        id: String(row.id),
        fromAccount: Number(row.from_account),
        toAccount: Number(row.to_account),
        amount: Number(row.amount),
        status: String(row.status) as HoldStatus,
        transferId: row.transfer_id ? String(row.transfer_id) : null,
      },
      'EXPIRED',
    );
    return true;
  });
}

/**
 * Drain all currently due holds, committing each one in its own transaction.
 */
export async function expireAllDue(): Promise<number> {
  let expired = 0;
  while (await expireOne()) {
    expired++;
  }
  return expired;
}

/**
 * Start a periodic expiry polling loop using setInterval.
 */
export function startExpiryWorker(intervalMs = 5000): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void expireAllDue()
      .catch((err) => {
        console.error('[expiry] worker error:', err);
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);

  return () => {
    clearInterval(timer);
  };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const stop = startExpiryWorker(5000);
  console.log('[expiry] worker started (polling every 5000ms)');

  const shutdown = async () => {
    stop();
    await closeDb();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
