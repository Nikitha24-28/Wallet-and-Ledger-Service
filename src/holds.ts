/**
 * LOCK ORDER:
 * (1) Lock the hold row first (SELECT ... FOR UPDATE),
 * (2) Then lock accounts in ascending `id` order.
 * `transfer()` locks only accounts. `authorize()` locks only the sender, then inserts a brand-new hold.
 * Never lock an account and then wait for an existing hold row.
 */
import type { PoolClient } from 'pg';
import { withTx } from './db.js';
import { LedgerError } from './ledger.js';

export { withTx };

export type HoldStatus = 'AUTHORIZED' | 'CAPTURED' | 'VOIDED' | 'EXPIRED';

export interface AuthorizeResult {
  replayed: boolean;
  holdId: string;
}

export interface CaptureResult {
  replayed: boolean;
  transferId: string;
}

export interface VoidResult {
  replayed: boolean;
  holdId: string;
}

export interface LockedHold {
  id: string;
  fromAccount: number;
  toAccount: number;
  amount: number;
  status: HoldStatus;
  transferId: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(holdId: string): void {
  if (!UUID_RE.test(holdId)) {
    throw new LedgerError('HOLD_NOT_FOUND', `Hold ${holdId} not found`);
  }
}

/**
 * Reserve `amount` paise from `fromAccountId` toward `toAccountId` for `ttlSeconds`.
 * Only updates `accounts.held` (does NOT write ledger_entries until capture).
 */
export async function authorize(
  idempotencyKey: string,
  fromAccountId: number,
  toAccountId: number,
  amount: number,
  ttlSeconds = 600,
): Promise<AuthorizeResult> {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new LedgerError('INVALID_AMOUNT', 'Amount must be a positive integer (paise)');
  }
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new LedgerError('INVALID_TTL', 'ttlSeconds must be a positive integer');
  }
  if (fromAccountId === toAccountId) {
    throw new LedgerError('SAME_ACCOUNT', 'Cannot authorize hold to the same account');
  }

  try {
    return await withTx(async (client) => {
      // 1. Lock sender account only (FOR NO KEY UPDATE avoids blocking FK FOR KEY SHARE on to_account)
      const senderRes = await client.query(
        `SELECT id, balance, held, is_system
         FROM accounts
         WHERE id = $1
         FOR NO KEY UPDATE`,
        [fromAccountId],
      );
      if (senderRes.rowCount === 0) {
        throw new LedgerError('ACCOUNT_NOT_FOUND', `Source account ${fromAccountId} not found`);
      }

      const sender = senderRes.rows[0];
      const balance = Number(sender.balance);
      const held = Number(sender.held);
      const isSystem = Boolean(sender.is_system);

      // 2. Idempotency lookup on holds.idempotency_key
      const existingRes = await client.query(
        `SELECT id, from_account, to_account, amount
         FROM holds
         WHERE idempotency_key = $1`,
        [idempotencyKey],
      );
      if (existingRes.rowCount && existingRes.rowCount > 0) {
        const existing = existingRes.rows[0];
        const sameDetails =
          Number(existing.from_account) === fromAccountId &&
          Number(existing.to_account) === toAccountId &&
          Number(existing.amount) === amount;
        if (!sameDetails) {
          throw new LedgerError(
            'KEY_REUSED_WITH_DIFFERENT_DETAILS',
            'Idempotency key already used with different hold details',
          );
        }
        return { replayed: true, holdId: String(existing.id) };
      }

      // 3. Check available = balance - held
      if (!isSystem && balance - held < amount) {
        throw new LedgerError('INSUFFICIENT_FUNDS', 'Insufficient available funds');
      }

      // 4. Insert brand-new hold using DB clock now() for expiry
      const holdRes = await client.query(
        `INSERT INTO holds (idempotency_key, from_account, to_account, amount, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))
         RETURNING id`,
        [idempotencyKey, fromAccountId, toAccountId, amount, ttlSeconds],
      );
      const holdId = String(holdRes.rows[0].id);

      // 5. Increase sender's held amount
      await client.query(`UPDATE accounts SET held = held + $1 WHERE id = $2`, [
        amount,
        fromAccountId,
      ]);

      // 6. Transactional outbox event
      await client.query(
        `INSERT INTO outbox_events (event_type, payload)
         VALUES ('HOLD_AUTHORIZED', $1::jsonb)`,
        [JSON.stringify({ holdId, from: fromAccountId, to: toAccountId, amount })],
      );

      return { replayed: false, holdId };
    });
  } catch (err) {
    const pgErr = err as { code?: string };
    // FK violation on to_account (from_account was already verified above)
    if (pgErr?.code === '23503') {
      throw new LedgerError('ACCOUNT_NOT_FOUND', `Destination account ${toAccountId} not found`);
    }
    // Second safety net: concurrent authorize with same key on different senders
    if (pgErr?.code === '23505') {
      const existing = await withTx(async (client) => {
        const res = await client.query(
          `SELECT id, from_account, to_account, amount
           FROM holds
           WHERE idempotency_key = $1`,
          [idempotencyKey],
        );
        return res.rows[0] ?? null;
      });
      if (existing) {
        const sameDetails =
          Number(existing.from_account) === fromAccountId &&
          Number(existing.to_account) === toAccountId &&
          Number(existing.amount) === amount;
        if (!sameDetails) {
          throw new LedgerError(
            'KEY_REUSED_WITH_DIFFERENT_DETAILS',
            'Idempotency key already used with different hold details',
          );
        }
        return { replayed: true, holdId: String(existing.id) };
      }
    }
    throw err;
  }
}

/**
 * Capture an authorized, non-expired hold into a settled double-entry transfer.
 */
export async function captureHold(holdId: string): Promise<CaptureResult> {
  assertUuid(holdId);

  return withTx(async (client) => {
    // 1. Lock the hold row first and evaluate expiry against DB clock now()
    const holdRes = await client.query(
      `SELECT id, from_account, to_account, amount, status, transfer_id,
              (expires_at <= now()) AS past_expiry
       FROM holds
       WHERE id = $1
       FOR UPDATE`,
      [holdId],
    );
    if (holdRes.rowCount === 0) {
      throw new LedgerError('HOLD_NOT_FOUND', `Hold ${holdId} not found`);
    }

    const row = holdRes.rows[0];
    const status = String(row.status) as HoldStatus;
    if (status === 'CAPTURED') {
      return { replayed: true, transferId: String(row.transfer_id) };
    }
    if (status !== 'AUTHORIZED') {
      throw new LedgerError(`HOLD_NOT_CAPTURABLE_${status}`, `Hold is ${status}`);
    }
    if (Boolean(row.past_expiry)) {
      throw new LedgerError('HOLD_EXPIRED', `Hold ${holdId} has expired`);
    }

    const fromAccountId = Number(row.from_account);
    const toAccountId = Number(row.to_account);
    const amount = Number(row.amount);

    // 2. Lock both accounts in ascending id order (FOR NO KEY UPDATE preserves FK compatibility)
    await client.query(
      `SELECT id FROM accounts WHERE id = ANY($1::bigint[]) ORDER BY id FOR NO KEY UPDATE`,
      [[fromAccountId, toAccountId]],
    );

    // 3. Create transfer record with deterministic capture idempotency key
    const txRes = await client.query(
      `INSERT INTO transfers (idempotency_key, from_account, to_account, amount)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [`capture-${holdId}`, fromAccountId, toAccountId, amount],
    );
    const transferId = String(txRes.rows[0].id);

    // 4. Move funds: sender loses balance and held; receiver gains balance
    await client.query(
      `UPDATE accounts SET balance = balance - $1, held = held - $1 WHERE id = $2`,
      [amount, fromAccountId],
    );
    await client.query(`UPDATE accounts SET balance = balance + $1 WHERE id = $2`, [
      amount,
      toAccountId,
    ]);

    // 5. Double-entry ledger rows (only CAPTURE writes ledger_entries)
    await client.query(
      `INSERT INTO ledger_entries (transfer_id, account_id, direction, amount)
       VALUES ($1, $2, 'DEBIT', $3), ($1, $4, 'CREDIT', $3)`,
      [transferId, fromAccountId, amount, toAccountId],
    );

    // 6. Mark hold captured and link transfer_id
    await client.query(
      `UPDATE holds
       SET status = 'CAPTURED', transfer_id = $2, updated_at = now()
       WHERE id = $1`,
      [holdId, transferId],
    );

    // 7. Outbox event
    await client.query(
      `INSERT INTO outbox_events (event_type, payload)
       VALUES ('HOLD_CAPTURED', $1::jsonb)`,
      [JSON.stringify({ holdId, transferId, from: fromAccountId, to: toAccountId, amount })],
    );

    return { replayed: false, transferId };
  });
}

/**
 * Release an already-locked AUTHORIZED hold as VOIDED or EXPIRED.
 * Caller MUST have already locked the hold row (`FOR UPDATE`).
 */
export async function releaseHold(
  client: PoolClient,
  hold: LockedHold,
  newStatus: 'VOIDED' | 'EXPIRED',
): Promise<void> {
  // Lock sender account after the hold row (follows lock order 1 -> 2)
  await client.query(`SELECT id FROM accounts WHERE id = $1 FOR NO KEY UPDATE`, [hold.fromAccount]);

  await client.query(`UPDATE accounts SET held = held - $1 WHERE id = $2`, [
    hold.amount,
    hold.fromAccount,
  ]);

  await client.query(
    `UPDATE holds SET status = $2, updated_at = now() WHERE id = $1`,
    [hold.id, newStatus],
  );

  await client.query(
    `INSERT INTO outbox_events (event_type, payload)
     VALUES ($1, $2::jsonb)`,
    [
      `HOLD_${newStatus}`,
      JSON.stringify({
        holdId: hold.id,
        from: hold.fromAccount,
        to: hold.toAccount,
        amount: hold.amount,
      }),
    ],
  );
}

/**
 * Void an authorized hold, releasing the sender's held balance without moving money.
 */
export async function voidHold(holdId: string): Promise<VoidResult> {
  assertUuid(holdId);

  return withTx(async (client) => {
    const holdRes = await client.query(
      `SELECT id, from_account, to_account, amount, status, transfer_id
       FROM holds
       WHERE id = $1
       FOR UPDATE`,
      [holdId],
    );
    if (holdRes.rowCount === 0) {
      throw new LedgerError('HOLD_NOT_FOUND', `Hold ${holdId} not found`);
    }

    const row = holdRes.rows[0];
    const status = String(row.status) as HoldStatus;
    if (status === 'VOIDED') {
      return { replayed: true, holdId };
    }
    if (status !== 'AUTHORIZED') {
      throw new LedgerError(`HOLD_NOT_VOIDABLE_${status}`, `Hold is ${status}`);
    }

    await releaseHold(
      client,
      {
        id: String(row.id),
        fromAccount: Number(row.from_account),
        toAccount: Number(row.to_account),
        amount: Number(row.amount),
        status,
        transferId: row.transfer_id ? String(row.transfer_id) : null,
      },
      'VOIDED',
    );

    return { replayed: false, holdId };
  });
}
