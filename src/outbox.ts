import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDb, withTx } from './db.js';

export interface OutboxEvent {
  id: number;
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: Date;
}

export type PublishFn = (event: OutboxEvent) => Promise<void> | void;

const defaultPublish: PublishFn = (event) => {
  console.log('[outbox] published', JSON.stringify(event));
};

/**
 * Poll unpublished outbox events with `FOR UPDATE SKIP LOCKED`, publish each,
 * and mark `published_at = NOW()` in the same transaction (at-least-once delivery).
 */
export async function processOutboxBatch(
  publish: PublishFn = defaultPublish,
  batchSize = 50,
): Promise<number> {
  return withTx(async (client) => {
    const res = await client.query(
      `SELECT id, event_type, payload, created_at
       FROM outbox_events
       WHERE published_at IS NULL
       ORDER BY id
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );

    if (!res.rowCount || res.rowCount === 0) {
      return 0;
    }

    const publishedIds: number[] = [];
    for (const row of res.rows) {
      const event: OutboxEvent = {
        id: Number(row.id),
        eventType: String(row.event_type),
        payload: row.payload as Record<string, unknown>,
        createdAt: new Date(String(row.created_at)),
      };
      await publish(event);
      publishedIds.push(event.id);
    }

    await client.query(
      `UPDATE outbox_events SET published_at = NOW() WHERE id = ANY($1::bigint[])`,
      [publishedIds],
    );

    return publishedIds.length;
  });
}

/**
 * Run the outbox worker loop every `intervalMs` (default 1000ms).
 * Returns a stop function for graceful shutdown.
 */
export function startOutboxWorker(intervalMs = 1000): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const tick = async () => {
    if (stopped) return;
    try {
      await processOutboxBatch();
    } catch (err) {
      console.error('[outbox] worker error:', err);
    }
    if (!stopped) {
      timer = setTimeout(tick, intervalMs);
    }
  };

  // Run first poll immediately, then schedule every intervalMs
  void tick();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

export interface OutboxSummary {
  pendingCount: number;
  publishedCount: number;
  events: Array<OutboxEvent & { publishedAt: Date | null }>;
}

/**
 * Return pending vs published outbox counts and recent events (read-only).
 */
export async function getOutboxStatus(limit = 20): Promise<OutboxSummary> {
  return withTx(async (client) => {
    const countsRes = await client.query(
      `SELECT
         COUNT(*) FILTER (WHERE published_at IS NULL) AS pending_count,
         COUNT(*) FILTER (WHERE published_at IS NOT NULL) AS published_count
       FROM outbox_events`,
    );
    const eventsRes = await client.query(
      `SELECT id, event_type, payload, published_at, created_at
       FROM outbox_events
       ORDER BY id DESC
       LIMIT $1`,
      [limit],
    );
    return {
      pendingCount: Number(countsRes.rows[0].pending_count),
      publishedCount: Number(countsRes.rows[0].published_count),
      events: eventsRes.rows.map((row) => ({
        id: Number(row.id),
        eventType: String(row.event_type),
        payload: row.payload as Record<string, unknown>,
        publishedAt: row.published_at ? new Date(String(row.published_at)) : null,
        createdAt: new Date(String(row.created_at)),
      })),
    };
  });
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const stop = startOutboxWorker(1000);
  console.log('[outbox] worker started (polling every 1000ms)');

  const shutdown = async () => {
    stop();
    await closeDb();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
