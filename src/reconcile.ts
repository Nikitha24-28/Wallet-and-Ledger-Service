import { withTx } from './db.js';

/**
 * Verify all double-entry ledger invariants inside a consistent read-only snapshot.
 * Returns a list of human-readable problems (empty array = healthy).
 */
export async function reconcile(): Promise<string[]> {
  return withTx(async (client) => {
    // Use REPEATABLE READ READ ONLY so all three checks read the exact same snapshot
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');

    const problems: string[] = [];

    // (a) Global invariant: sum of DEBITs must equal sum of CREDITs
    const totalsRes = await client.query(
      `SELECT
         COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount ELSE 0 END), 0) AS total_debits,
         COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount ELSE 0 END), 0) AS total_credits
       FROM ledger_entries`,
    );
    const totalDebits = Number(totalsRes.rows[0].total_debits);
    const totalCredits = Number(totalsRes.rows[0].total_credits);
    if (totalDebits !== totalCredits) {
      problems.push(
        `Global ledger imbalance: debits (${totalDebits}) !== credits (${totalCredits})`,
      );
    }

    // (b) Per-account invariant: cached balance must equal SUM(credits) - SUM(debits)
    const mismatchRes = await client.query(
      `SELECT
         a.id,
         a.owner_name,
         a.balance,
         COALESCE(
           SUM(CASE WHEN le.direction = 'CREDIT' THEN le.amount ELSE -le.amount END),
           0
         ) AS ledger_balance
       FROM accounts a
       LEFT JOIN ledger_entries le ON le.account_id = a.id
       GROUP BY a.id, a.owner_name, a.balance
       HAVING a.balance <> COALESCE(
         SUM(CASE WHEN le.direction = 'CREDIT' THEN le.amount ELSE -le.amount END),
         0
       )
       ORDER BY a.id`,
    );
    for (const row of mismatchRes.rows) {
      problems.push(
        `Account ${Number(row.id)} (${String(row.owner_name)}) balance mismatch: cached=${Number(row.balance)}, ledger=${Number(row.ledger_balance)}`,
      );
    }

    // (c) Non-system accounts must never have a negative balance
    const negativeRes = await client.query(
      `SELECT id, owner_name, balance
       FROM accounts
       WHERE is_system = FALSE AND balance < 0
       ORDER BY id`,
    );
    for (const row of negativeRes.rows) {
      problems.push(
        `Account ${Number(row.id)} (${String(row.owner_name)}) has negative balance: ${Number(row.balance)}`,
      );
    }

    return problems;
  });
}
