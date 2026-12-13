# Architecture & Design Decisions

- Store money as `BIGINT` integer paise (1 INR = 100 paise) and convert `pg` BIGINT strings via `Number()` to avoid floating-point rounding errors.
- Use Node 20+ with TypeScript ESM (`tsx`) and raw SQL via `pg` (no ORM) so transaction boundaries, row locks, and SQL queries stay explicit and easy to reason about.
- Wrap every multi-step write operation in a single database transaction via `withTx(fn)` (`BEGIN`/`COMMIT`/`ROLLBACK` + guaranteed `client.release()`).
- Model deposits as transfers from a single system `Bank` account (`is_system = true`) so every rupee in user wallets has an equal offsetting debit in double-entry `ledger_entries`.
- Enforce non-negative balances on user accounts in both application logic and PostgreSQL `CHECK (is_system OR balance >= 0)` constraint as a defense-in-depth backstop.
- Acquire pessimistic row locks via `SELECT ... WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE` so accounts are always locked in ascending `id` order, eliminating lost updates and deadlocks.
- Check `idempotency_key` after acquiring row locks and before checking balances so safe retries replay `{ replayed: true, transferId }` even if balance has dropped, backed by `UNIQUE (idempotency_key)` as a second safety net.
- Insert `TRANSFER_COMPLETED` into `outbox_events` in the same transfer transaction and poll with `FOR UPDATE SKIP LOCKED` every 1s for at-least-once delivery without dual-write gaps.
- Run `reconcile()` inside a `REPEATABLE READ READ ONLY` transaction so global debit/credit totals, per-account ledger sums, and non-negativity checks observe a consistent snapshot.
- Expose a thin Express HTTP layer (`src/server.ts`) validating positive integer paise amounts and mapping `LedgerError` codes directly to HTTP statuses (400/404/409/422), returning 200 on idempotent replays and 201 on new transfers.
- Store `held` as a `BIGINT` column on `accounts` with DB `CHECK (held >= 0)` and `CHECK (is_system OR balance - held >= 0)` constraints so `available = balance - held` is enforced at both app and DB levels.
- Update `transfer()` to lock `held` alongside `balance` and check `balance - held >= amount` so held funds can never be double-spent by instant transfers.
- Enforce strict lock ordering in `src/holds.ts`: always lock the `holds` row first (`FOR UPDATE`), then `accounts` in ascending `id` order; only `captureHold` writes `ledger_entries`, while `authorize`, `voidHold`, and expiry only adjust `accounts.held`.
- Compute hold expiry exclusively against PostgreSQL `now()` (both `expires_at = now() + make_interval(secs => $ttl)` and `expires_at <= now()`) to avoid clock skew between app servers and DB.
- Expire one due hold per transaction (`ORDER BY expires_at LIMIT 1 FOR UPDATE SKIP LOCKED`) in `src/expiry.ts` so holding multiple locks simultaneously never deadlocks or blocks concurrent transfers/captures.
- Extend `reconcile()` with hold invariants: `accounts.held == SUM(AUTHORIZED holds)`, every `CAPTURED` hold links to `transfer_id`, and no `AUTHORIZED` hold is stale past 1 minute.
- Expose `POST /holds`, `POST /holds/:id/capture`, `POST /holds/:id/void`, and include `held` + `available` on `GET /accounts/:id`, mapping `HOLD_EXPIRED` and `HOLD_NOT_*` to HTTP `409`.
- Lock `accounts` rows with `FOR NO KEY UPDATE` (instead of `FOR UPDATE`) so balance/held mutations stay strictly serialized while remaining compatible with PostgreSQL's FK `FOR KEY SHARE` check on `INSERT INTO holds (to_account)`.
