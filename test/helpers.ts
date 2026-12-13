import { pool } from '../src/db.js';
import { createAccount, transfer, type Account } from '../src/ledger.js';

/**
 * Truncate all tables, reset sequences, and re-seed the system Bank account (id = 1).
 */
export async function resetDb(): Promise<void> {
  await pool.query(
    'TRUNCATE TABLE outbox_events, ledger_entries, holds, transfers, accounts RESTART IDENTITY CASCADE',
  );
  await pool.query(
    `INSERT INTO accounts (owner_name, is_system, balance) VALUES ('Bank', TRUE, 0)`,
  );
}

/**
 * Create `n` user accounts, each funded with `paise` from the system Bank account.
 */
export async function makeAccounts(n: number, paise: number): Promise<Account[]> {
  const bankRes = await pool.query(`SELECT id FROM accounts WHERE is_system = TRUE LIMIT 1`);
  const bankId = Number(bankRes.rows[0].id);

  const accounts: Account[] = [];
  for (let i = 0; i < n; i++) {
    const acc = await createAccount(`User-${i + 1}`);
    if (paise > 0) {
      await transfer(`seed-${acc.id}-${Date.now()}-${i}`, bankId, acc.id, paise);
      acc.balance = paise;
      acc.available = paise;
    }
    accounts.push(acc);
  }
  return accounts;
}

/**
 * Sum of balances across all non-system user accounts.
 */
export async function totalUserMoney(): Promise<number> {
  const res = await pool.query(
    `SELECT COALESCE(SUM(balance), 0) AS total FROM accounts WHERE is_system = FALSE`,
  );
  return Number(res.rows[0].total);
}

/**
 * Pick a random element from a non-empty array.
 */
export function pickRandom<T>(items: T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}
