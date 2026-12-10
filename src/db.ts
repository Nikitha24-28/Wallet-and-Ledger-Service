import pg, { Pool, PoolClient } from 'pg';

// Connection string defaults to Docker Compose PostgreSQL on port 5432;
// override via DATABASE_URL for tests or custom environments.
export const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://wallet:wallet@localhost:5432/wallet';

export const pool: Pool = new pg.Pool({
  connectionString: DATABASE_URL,
  max: 20,
});

/**
 * Execute `fn` inside a single PostgreSQL transaction.
 * Commits on success, rolls back on any thrown error, and always releases the client.
 */
export async function withTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors so the original error surfaces
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Close the shared connection pool (used during graceful shutdown and test teardown).
 */
export async function closeDb(): Promise<void> {
  await pool.end();
}
