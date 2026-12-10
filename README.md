# wallet-ledger (v1)

A double-entry wallet and ledger backend built with **Node.js 20+**, **TypeScript (ESM / tsx)**, **Express**, **PostgreSQL 16**, and **raw SQL via `pg`** (no ORM).

All monetary values are stored as **`BIGINT` integer paise** (1 INR = 100 paise) and every state transition executes inside a single ACID database transaction via `withTx(fn)`.

---

## Architecture

```mermaid
flowchart LR
  Client["HTTP Client"] -->|POST /accounts, /transfers<br/>GET /accounts/:id, /reconcile| API["Express API (src/server.ts)"]
  API -->|withTx| Ledger["Ledger Core (src/ledger.ts)"]
  API -->|REPEATABLE READ| Reconcile["Reconciler (src/reconcile.ts)"]
  Ledger -->|1. ORDER BY id FOR UPDATE<br/>2. Idempotency check<br/>3. Debit/Credit + Ledger<br/>4. Outbox insert| PG[("PostgreSQL 16")]
  Outbox["Outbox Worker (src/outbox.ts)<br/>1s poll"] -->|FOR UPDATE SKIP LOCKED| PG
  Outbox -->|console.log publish| Broker["Event Log / Downstream"]
```

### Key Files
- `schema.sql` — Tables (`accounts`, `transfers`, `ledger_entries`, `outbox_events`), constraints, indexes, and system `Bank` account seed.
- `src/db.ts` — `pg.Pool` connection setup and `withTx(fn)` transaction helper (`BEGIN`/`COMMIT`/`ROLLBACK` + guaranteed `client.release()`).
- `src/ledger.ts` — Account creation/lookup and `transfer(key, from, to, amount)` with ordered row locking, idempotency, double-entry ledger writes, and outbox insertion.
- `src/outbox.ts` — Polling worker (`1s`) using `FOR UPDATE SKIP LOCKED` for at-least-once event publishing.
- `src/reconcile.ts` — Snapshot-consistent invariant checker (`DEBIT == CREDIT`, cached balance == ledger sum, no negative user balances).
- `src/server.ts` — Express HTTP server and domain error-to-HTTP mapping.

---

## Running Locally

### 1. Start PostgreSQL 16
```bash
docker compose up -d
```
Wait for PostgreSQL to initialize `schema.sql` on port `5432` (`user=wallet`, `password=wallet`, `db=wallet`).
*(Override `DATABASE_URL` if connecting to a different Postgres instance, e.g. `postgresql://wallet:wallet@localhost:5433/wallet`.)*

### 2. Install Dependencies
```bash
npm install
```

### 3. Run API Server & Outbox Worker
```bash
# Terminal 1: HTTP API (default port 3000)
npm run dev

# Terminal 2: Outbox publisher worker (polls every 1s)
npm run outbox
```

### 4. Run Tests
```bash
npm test
```

---

## HTTP API

| Method | Endpoint | Body / Headers | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/accounts` | `{ "ownerName": "Alice" }` | Create a user wallet (`0` paise) |
| `GET` | `/accounts/:id` | — | Fetch account details and balance |
| `POST` | `/transfers` | Header `Idempotency-Key`, body `{ "from": 1, "to": 2, "amount": 500 }` | Atomic transfer (`amount` in positive integer paise) |
| `GET` | `/reconcile` | — | Returns `{ "ok": true }` or `500 { "ok": false, "problems": [...] }` |

### Error Codes
- `400` — `INVALID_AMOUNT`, `SAME_ACCOUNT`, `INVALID_OWNER_NAME`, `MISSING_IDEMPOTENCY_KEY`, `INVALID_ACCOUNT_ID`
- `404` — `ACCOUNT_NOT_FOUND`
- `409` — `KEY_REUSED_WITH_DIFFERENT_DETAILS`
- `422` — `INSUFFICIENT_FUNDS`

---

## Problems Solved (and Step-by-Step Evidence)

1. **Lost Updates Under Concurrency ("Before" vs "After")**
   - *Before (Step 1 naive read-modify-write)*: Firing 100 concurrent `100`-paise transfers from Alice (`10,000` paise) to Bob without row locks failed immediately:
     ```text
     FAIL  test/transfer.test.ts > Step 1: transfer baseline > 100 concurrent transfers preserve total money
     AssertionError: expected 7800 to be +0 // Object.is equality
     - Expected: 0
     + Received: 7800
     ```
     78 updates were silently overwritten by concurrent transactions reading stale balances.
   - *After (Step 2)*: Acquiring exclusive row locks via `SELECT ... WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE` serializes conflicting account updates while preserving concurrency across disjoint account pairs.

2. **Deadlocks on Bidirectional Transfers (`A -> B` and `B -> A`)**
   - Always locking accounts in ascending `id` order (`ORDER BY id`) guarantees a global lock acquisition order, eliminating circular waits (`40P01` deadlocks) even under hundreds of simultaneous opposing transfers.

3. **Duplicate Retries & Key Reuse Conflicts**
   - Idempotency keys are checked *after* acquiring row locks and *before* checking balances so safe retries replay `{ replayed: true, transferId }` even if the sender's balance later dropped. A `UNIQUE (idempotency_key)` constraint + SQLSTATE `23505` handler provides a second safety net if two requests with the same key lock disjoint account pairs. Reusing a key with different `(from, to, amount)` returns `409 KEY_REUSED_WITH_DIFFERENT_DETAILS`.

4. **Dual-Write Reliability (Transactional Outbox)**
   - `TRANSFER_COMPLETED` events are written to `outbox_events` inside the same database transaction as the transfer and ledger entries. The worker (`src/outbox.ts`) uses `FOR UPDATE SKIP LOCKED` and survives process crashes without losing events (at-least-once delivery).

5. **Crash & Accounting Invariant Verification**
   - Every transfer updates cached `accounts.balance` and appends balanced `DEBIT`/`CREDIT` rows in `ledger_entries` atomically. `reconcile()` verifies global balance conservation, per-account ledger parity, and non-negativity inside a `REPEATABLE READ READ ONLY` snapshot — staying clean even after `SIGKILL` crashes mid-load.
