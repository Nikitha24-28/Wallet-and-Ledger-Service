import express, { NextFunction, Request, Response } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDb } from './db.js';
import { authorize, captureHold, voidHold } from './holds.js';
import {
  LedgerError,
  LedgerErrorCode,
  createAccount,
  getAccount,
  listAccounts,
  listTransfers,
  transfer,
} from './ledger.js';
import { getOutboxStatus } from './outbox.js';
import { reconcile } from './reconcile.js';

const ERROR_STATUS: Record<string, number> = {
  INVALID_AMOUNT: 400,
  INVALID_TTL: 400,
  SAME_ACCOUNT: 400,
  ACCOUNT_NOT_FOUND: 404,
  HOLD_NOT_FOUND: 404,
  KEY_REUSED_WITH_DIFFERENT_DETAILS: 409,
  HOLD_EXPIRED: 409,
  INSUFFICIENT_FUNDS: 422,
};

function getErrorStatus(code: LedgerErrorCode): number {
  if (code in ERROR_STATUS) return ERROR_STATUS[code];
  if (code.startsWith('HOLD_NOT_')) return 409;
  return 500;
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    return null;
  }
  return value;
}

function parseLimit(raw: unknown, fallback = 20, max = 100): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

/**
 * Create and configure the Express HTTP application.
 */
export function createApp() {
  const app = express();
  app.use(express.json());
  app.use(express.static(PUBLIC_DIR));

  app.get('/accounts', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      res.json(await listAccounts());
    } catch (err) {
      next(err);
    }
  });

  app.post('/accounts', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ownerName = req.body?.ownerName;
      if (typeof ownerName !== 'string' || ownerName.trim().length === 0) {
        res.status(400).json({ error: 'INVALID_OWNER_NAME', message: 'ownerName is required' });
        return;
      }
      const account = await createAccount(ownerName.trim());
      res.status(201).json(account);
    } catch (err) {
      next(err);
    }
  });

  app.get('/accounts/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id <= 0) {
        res.status(400).json({ error: 'INVALID_ACCOUNT_ID', message: 'id must be a positive integer' });
        return;
      }
      const account = await getAccount(id);
      res.json(account);
    } catch (err) {
      next(err);
    }
  });

  app.post('/transfers', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const idempotencyKey = req.header('Idempotency-Key');
      if (!idempotencyKey || idempotencyKey.trim().length === 0) {
        res
          .status(400)
          .json({ error: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required' });
        return;
      }

      const amount = parsePositiveInt(req.body?.amount);
      if (amount === null) {
        res
          .status(400)
          .json({ error: 'INVALID_AMOUNT', message: 'amount must be a positive integer (paise)' });
        return;
      }

      const from = parsePositiveInt(req.body?.from);
      const to = parsePositiveInt(req.body?.to);
      if (from === null || to === null) {
        res
          .status(400)
          .json({ error: 'INVALID_ACCOUNT_ID', message: 'from and to must be positive integers' });
        return;
      }

      const result = await transfer(idempotencyKey.trim(), from, to, amount);
      res.status(result.replayed ? 200 : 201).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/transfers', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const limit = parseLimit(req.query.limit);
      res.json(await listTransfers(limit));
    } catch (err) {
      next(err);
    }
  });

  app.get('/outbox', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const limit = parseLimit(req.query.limit);
      res.json(await getOutboxStatus(limit));
    } catch (err) {
      next(err);
    }
  });

  app.post('/holds', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const idempotencyKey = req.header('Idempotency-Key');
      if (!idempotencyKey || idempotencyKey.trim().length === 0) {
        res
          .status(400)
          .json({ error: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required' });
        return;
      }

      const amount = parsePositiveInt(req.body?.amount);
      if (amount === null) {
        res
          .status(400)
          .json({ error: 'INVALID_AMOUNT', message: 'amount must be a positive integer (paise)' });
        return;
      }

      const from = parsePositiveInt(req.body?.from);
      const to = parsePositiveInt(req.body?.to);
      if (from === null || to === null) {
        res
          .status(400)
          .json({ error: 'INVALID_ACCOUNT_ID', message: 'from and to must be positive integers' });
        return;
      }

      const rawTtl = req.body?.ttlSeconds;
      const ttlSeconds = rawTtl === undefined ? 600 : parsePositiveInt(rawTtl);
      if (ttlSeconds === null) {
        res
          .status(400)
          .json({ error: 'INVALID_TTL', message: 'ttlSeconds must be a positive integer' });
        return;
      }

      const result = await authorize(idempotencyKey.trim(), from, to, amount, ttlSeconds);
      res.status(result.replayed ? 200 : 201).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/holds/:id/capture', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await captureHold(String(req.params.id));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/holds/:id/void', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await voidHold(String(req.params.id));
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/reconcile', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const problems = await reconcile();
      if (problems.length === 0) {
        res.json({ ok: true });
        return;
      }
      res.status(500).json({ ok: false, problems });
    } catch (err) {
      next(err);
    }
  });

  // Centralized error handler mapping domain errors to HTTP status codes
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof LedgerError) {
      res.status(getErrorStatus(err.code)).json({ error: err.code, message: err.message });
      return;
    }
    console.error('[server] unhandled error:', err);
    res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Internal server error' });
  });

  return app;
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const port = Number(process.env.PORT ?? 3000);
  const app = createApp();
  const server = app.listen(port, () => {
    console.log(`[server] listening on http://localhost:${port}`);
  });

  const shutdown = async () => {
    server.close(async () => {
      await closeDb();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
