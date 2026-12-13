import { withTx } from './db.js';

export type LedgerErrorCode =
  | 'INVALID_AMOUNT'
  | 'INVALID_TTL'
  | 'SAME_ACCOUNT'
  | 'ACCOUNT_NOT_FOUND'
  | 'HOLD_NOT_FOUND'
  | 'KEY_REUSED_WITH_DIFFERENT_DETAILS'
  | 'HOLD_EXPIRED'
  | `HOLD_NOT_${string}`
  | 'INSUFFICIENT_FUNDS';

export class LedgerError extends Error {
  readonly code: LedgerErrorCode;

  constructor(code: LedgerErrorCode, message: string) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
  }
}

export interface Account {
  id: number;
  ownerName: string;
  isSystem: boolean;
  balance: number;
  held: number;
  available: number;
  createdAt: Date;
}

export interface TransferResult {
  replayed: boolean;
  transferId: string;
}

function mapAccount(row: Record<string, unknown>): Account {
  const balance = Number(row.balance);
  const held = Number(row.held ?? 0);
  return {
    id: Number(row.id),
    ownerName: String(row.owner_name),
    isSystem: Boolean(row.is_system),
    balance,
    held,
    available: balance - held,
    createdAt: new Date(String(row.created_at)),
  };
}

/**
 * Create a new user wallet account with 0 balance.
 */
export async function createAccount(ownerName: string): Promise<Account> {
  return withTx(async (client) => {
    const res = await client.query(
      `INSERT INTO accounts (owner_name) VALUES ($1)
       RETURNING id, owner_name, is_system, balance, held, created_at`,
      [ownerName],
    );
    return mapAccount(res.rows[0]);
  });
}

/**
 * Fetch an account by id, or throw ACCOUNT_NOT_FOUND.
 */
export async function getAccount(id: number): Promise<Account> {
  return withTx(async (client) => {
    const res = await client.query(
      `SELECT id, owner_name, is_system, balance, held, created_at
       FROM accounts WHERE id = $1`,
      [id],
    );
    if (res.rowCount === 0) {
      throw new LedgerError('ACCOUNT_NOT_FOUND', `Account ${id} not found`);
    }
    return mapAccount(res.rows[0]);
  });
}

export interface TransferRecord {
  id: string;
  idempotencyKey: string;
  from: number;
  to: number;
  amount: number;
  status: string;
  createdAt: Date;
}

/**
 * List all accounts ordered by id (read-only).
 */
export async function listAccounts(): Promise<Account[]> {
  return withTx(async (client) => {
    const res = await client.query(
      `SELECT id, owner_name, is_system, balance, held, created_at
       FROM accounts
       ORDER BY id`,
    );
    return res.rows.map(mapAccount);
  });
}

/**
 * List the most recent transfers up to `limit` (read-only).
 */
export async function listTransfers(limit = 20): Promise<TransferRecord[]> {
  return withTx(async (client) => {
    const res = await client.query(
      `SELECT id, idempotency_key, from_account, to_account, amount, status, created_at
       FROM transfers
       ORDER BY created_at DESC, id DESC
       LIMIT $1`,
      [limit],
    );
    return res.rows.map((row) => ({
      id: String(row.id),
      idempotencyKey: String(row.idempotency_key),
      from: Number(row.from_account),
      to: Number(row.to_account),
      amount: Number(row.amount),
      status: String(row.status),
      createdAt: new Date(String(row.created_at)),
    }));
  });
}

/**
 * Transfer `amount` paise from `fromAccountId` to `toAccountId` inside one transaction.
 * Order: lock accounts (lowest id first) -> check idempotency -> check balance -> mutate & record.
 */
export async function transfer(
  idempotencyKey: string,
  fromAccountId: number,
  toAccountId: number,
  amount: number,
): Promise<TransferResult> {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new LedgerError('INVALID_AMOUNT', 'Amount must be a positive integer (paise)');
  }
  if (fromAccountId === toAccountId) {
    throw new LedgerError('SAME_ACCOUNT', 'Cannot transfer to the same account');
  }

  try {
    return await withTx(async (client) => {
      // 1. Lock both accounts in deterministic ascending id order to prevent deadlocks.
      // FOR NO KEY UPDATE serializes balance/held updates without blocking FK FOR KEY SHARE checks.
      const accRes = await client.query(
        `SELECT id, balance, held, is_system
         FROM accounts
         WHERE id = ANY($1::bigint[])
         ORDER BY id
         FOR NO KEY UPDATE`,
        [[fromAccountId, toAccountId]],
      );

      const byId = new Map<number, { id: number; balance: number; held: number; isSystem: boolean }>();
      for (const row of accRes.rows) {
        byId.set(Number(row.id), {
          id: Number(row.id),
          balance: Number(row.balance),
          held: Number(row.held),
          isSystem: Boolean(row.is_system),
        });
      }

      const fromAcc = byId.get(fromAccountId);
      const toAcc = byId.get(toAccountId);
      if (!fromAcc || !toAcc) {
        throw new LedgerError('ACCOUNT_NOT_FOUND', 'Source or destination account not found');
      }

      // 2. Check idempotency after locking (before balance check so retries still replay)
      const existingRes = await client.query(
        `SELECT id, from_account, to_account, amount
         FROM transfers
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
            'Idempotency key already used with different transfer details',
          );
        }
        return { replayed: true, transferId: String(existing.id) };
      }

      // 3. Check available funds (balance - held) after acquiring row locks
      if (!fromAcc.isSystem && fromAcc.balance - fromAcc.held < amount) {
        throw new LedgerError('INSUFFICIENT_FUNDS', 'Insufficient funds');
      }

      // 4. Apply atomic balance updates under the lock
      await client.query(`UPDATE accounts SET balance = balance - $1 WHERE id = $2`, [
        amount,
        fromAccountId,
      ]);
      await client.query(`UPDATE accounts SET balance = balance + $1 WHERE id = $2`, [
        amount,
        toAccountId,
      ]);

      const txRes = await client.query(
        `INSERT INTO transfers (idempotency_key, from_account, to_account, amount)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [idempotencyKey, fromAccountId, toAccountId, amount],
      );
      const transferId = String(txRes.rows[0].id);

      // Double-entry ledger: one DEBIT on sender, one CREDIT on receiver
      await client.query(
        `INSERT INTO ledger_entries (transfer_id, account_id, direction, amount)
         VALUES ($1, $2, 'DEBIT', $3), ($1, $4, 'CREDIT', $3)`,
        [transferId, fromAccountId, amount, toAccountId],
      );

      // Transactional outbox: record event atomically in the same DB transaction
      await client.query(
        `INSERT INTO outbox_events (event_type, payload)
         VALUES ('TRANSFER_COMPLETED', $1::jsonb)`,
        [JSON.stringify({ transferId, from: fromAccountId, to: toAccountId, amount })],
      );

      return { replayed: false, transferId };
    });
  } catch (err) {
    // Second safety net: UNIQUE constraint on transfers.idempotency_key (SQLSTATE 23505)
    // fires if two concurrent requests with the same key locked disjoint account pairs.
    const pgErr = err as { code?: string };
    if (pgErr?.code === '23505') {
      const existing = await withTx(async (client) => {
        const res = await client.query(
          `SELECT id, from_account, to_account, amount
           FROM transfers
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
            'Idempotency key already used with different transfer details',
          );
        }
        return { replayed: true, transferId: String(existing.id) };
      }
    }
    throw err;
  }
}
