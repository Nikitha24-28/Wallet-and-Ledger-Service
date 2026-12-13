# wallet-ledger (v2 — Holds)

A double-entry wallet and ledger backend built with **Node.js 20+**, **TypeScript (ESM / tsx)**, **Express**, **PostgreSQL 16**, and **raw SQL via `pg`** (no ORM), supporting both instant transfers and two-phase holds (`authorize`, `capture`, `void`, `expire`).

All monetary values are stored as **`BIGINT` integer paise** (1 INR = 100 paise) and every state transition executes inside a single ACID database transaction via `withTx(fn)`.

---

## Architecture

```mermaid
flowchart LR
  Client["HTTP Client / Dashboard"] -->|POST /accounts, /transfers, /holds<br/>GET /accounts, /transfers, /outbox, /reconcile| API["Express API (src/server.ts)"]
  API -->|withTx| Ledger["Ledger Core (src/ledger.ts)"]
  API -->|withTx| Holds["Holds Core (src/holds.ts)"]
  API -->|REPEATABLE READ| Reconcile["Reconciler (src/reconcile.ts)"]
  Ledger -->|FOR NO KEY UPDATE ORDER BY id| PG[("PostgreSQL 16")]
  Holds -->|1. Hold FOR UPDATE<br/>2. Accounts ORDER BY id| PG
  Outbox["Outbox Worker (src/outbox.ts)<br/>1s poll"] -->|FOR UPDATE SKIP LOCKED| PG
  Expiry["Expiry Worker (src/expiry.ts)<br/>5s poll"] -->|1 hold / tx SKIP LOCKED| PG
```

### Hold State Machine

```mermaid
stateDiagram-v2
  [*] --> AUTHORIZED : authorize() [held += amount]
  AUTHORIZED --> CAPTURED : captureHold() [balance -= amount, held -= amount, receiver += amount, ledger DEBIT+CREDIT]
  AUTHORIZED --> VOIDED : voidHold() [held -= amount]
  AUTHORIZED --> EXPIRED : expireOne() / db now() [held -= amount]
  CAPTURED --> [*]
  VOIDED --> [*]
  EXPIRED --> [*]
```

### Key Files
- `schema.sql` — Tables (`accounts` with `held`, `transfers`, `ledger_entries`, `holds`, `outbox_events`), constraints, `holds_due_idx`, and system `Bank` account seed.
- `src/db.ts` — `pg.Pool` connection setup and `withTx(fn)` transaction helper (`BEGIN`/`COMMIT`/`ROLLBACK` + guaranteed `client.release()`).
- `src/ledger.ts` — Account CRUD/listing and `transfer()` checking `available = balance - held` with `FOR NO KEY UPDATE ORDER BY id`.
- `src/holds.ts` — `authorize`, `captureHold`, `releaseHold`, `voidHold` enforcing lock order (hold row first, then accounts by ascending `id`) and DB clock (`now()`) expiry.
- `src/outbox.ts` — Polling worker (`1s`) using `FOR UPDATE SKIP LOCKED` for at-least-once event publishing.
- `src/expiry.ts` — Polling worker (`5s`) expiring one due hold per transaction (`LIMIT 1 FOR UPDATE SKIP LOCKED`).
- `src/reconcile.ts` — Snapshot-consistent invariant checker (`DEBIT == CREDIT`, balance parity, non-negativity, `held == SUM(AUTHORIZED)`, `CAPTURED` transfer link, no stale holds > 1 min).
- `src/server.ts` — Express HTTP server, read-only dashboard static serving (`public/index.html`), and error-to-HTTP mapping.
- `bench/transfers.k6.js` — k6 100-VU load benchmark for instant transfers and authorize+capture flows.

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

### 3. Run API Server & Background Workers
```bash
# Terminal 1: HTTP API + read-only dashboard at http://localhost:3000/
npm run dev

# Terminal 2: Outbox publisher worker (polls every 1s)
npm run outbox

# Terminal 3: Hold expiry worker (polls every 5s)
npm run expiry
```

### 4. Run Tests
```bash
npm test
```

---

## HTTP API

| Method | Endpoint | Body / Headers | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/` | — | Read-only dashboard (`public/index.html`, polls every 2s) |
| `POST` | `/accounts` | `{ "ownerName": "Alice" }` | Create a user wallet (`0` paise) |
| `GET` | `/accounts` | — | List all accounts |
| `GET` | `/accounts/:id` | — | Fetch account `balance`, `held`, and `available` |
| `POST` | `/transfers` | Header `Idempotency-Key`, body `{ "from": 1, "to": 2, "amount": 500 }` | Atomic instant transfer |
| `GET` | `/transfers?limit=20` | — | List recent transfers |
| `POST` | `/holds` | Header `Idempotency-Key`, body `{ "from": 2, "to": 3, "amount": 500, "ttlSeconds": 600 }` | Authorize (reserve) funds |
| `POST` | `/holds/:id/capture` | — | Settle hold into transfer + double-entry ledger |
| `POST` | `/holds/:id/void` | — | Release held funds back to `available` |
| `GET` | `/outbox?limit=20` | — | Outbox pending/published counts & recent events |
| `GET` | `/reconcile` | — | Returns `{ "ok": true }` or `500 { "ok": false, "problems": [...] }` |

### Error Codes
- `400` — `INVALID_AMOUNT`, `INVALID_TTL`, `SAME_ACCOUNT`, `INVALID_OWNER_NAME`, `MISSING_IDEMPOTENCY_KEY`, `INVALID_ACCOUNT_ID`
- `404` — `ACCOUNT_NOT_FOUND`, `HOLD_NOT_FOUND`
- `409` — `KEY_REUSED_WITH_DIFFERENT_DETAILS`, `HOLD_EXPIRED`, `HOLD_NOT_CAPTURABLE_<STATUS>`, `HOLD_NOT_VOIDABLE_<STATUS>`
- `422` — `INSUFFICIENT_FUNDS`

---

## Test Suite (`npm test`)

1. **Concurrency (`reliability.test.ts`):** 10 accounts x ₹100, 1,000 random concurrent transfers; total unchanged, none negative.
2. **Retry storm (`reliability.test.ts`):** Same key x100 concurrently -> 1 transfer row, sender debited once.
3. **Deadlock (`reliability.test.ts`):** Hundreds of concurrent `A->B` and `B->A` transfers; zero deadlocks.
4. **Crash (`reliability.test.ts`):** `SIGKILL` server mid-transfer-loop, restart, `/reconcile` clean.
5. **Outbox (`reliability.test.ts`):** Complete transfer, kill worker before publish, restart, event delivered.
6. **Held money not spendable twice (`holds.test.ts`):** Authorize ₹60 of ₹100 -> second ₹60 authorize & ₹50 transfer fail `INSUFFICIENT_FUNDS`; ₹40 transfer succeeds.
7. **Concurrent capture (`holds.test.ts`):** 50 concurrent `captureHold` calls on one hold -> 1 transfer, sender debited once, identical `transferId`.
8. **Capture vs void race (`holds.test.ts`):** 200 holds each racing `captureHold` + `voidHold` -> every hold ends in `CAPTURED` or `VOIDED`, `held = 0`.
9. **Expiry (`holds.test.ts`):** `ttl=2s`, wait `3s` -> capture fails `HOLD_EXPIRED`; `expireAllDue()` restores `held` & `available`; later capture fails `HOLD_NOT_CAPTURABLE_EXPIRED`.
10. **Everything at once (`holds.test.ts`):** 10 accounts x ₹100, 1,500 concurrent transfers/authorizes/captures/voids with expiry worker running -> total unchanged, none negative, reconcile clean.
11. **Crash under holds (`holds.test.ts`):** `SIGKILL` server mid-loop while holds, captures, and voids are in flight; restart and `/reconcile` clean.

---

## Benchmark (`bench/transfers.k6.js`)

Measured locally with **k6 v2.4.0** (`100` VUs, `60s` per scenario, `10` funded accounts `2..11`, Windows PostgreSQL 18):

| Scenario | Iterations | Throughput | p95 Latency | p99 Latency | Unexpected Error Rate | 422 Rejections |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `instant_transfers` (`POST /transfers`) | 50,610 | 843.50 tx/s | 182.12 ms | 227.79 ms | 0.000% | 0 |
| `authorize_then_capture` (`POST /holds` -> `capture`) | 31,521 cycles | 525.35 cycles/s (1,050.70 req/s) | 283.00 ms | 342.00 ms | 0.000% | 0 |
| **Combined run (122.4s)** | **82,131** (113,673 HTTP reqs) | **928.88 req/s** | **172.12 ms** | **208.14 ms** | **0.000%** | **0** |

`GET /reconcile` returned `{ "ok": true }` immediately after the benchmark completed.

Run it yourself against a running server (`npm run dev`):
```bash
k6 run bench/transfers.k6.js
```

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
   - Every transfer updates cached `accounts.balance` and appends balanced `DEBIT`/`CREDIT` rows in `ledger_entries` atomically. `reconcile()` verifies global balance conservation, per-account ledger parity, non-negativity, `accounts.held == SUM(AUTHORIZED holds)`, `CAPTURED` transfer linkage, and absence of stale holds inside a `REPEATABLE READ READ ONLY` snapshot — staying clean even after `SIGKILL` crashes mid-load.

6. **Two-Phase Holds Without FK Deadlocks**
   - `authorize()` checks `available = balance - held` and locks only the sender row, while `captureHold()` / `voidHold()` / `expireOne()` always lock the `holds` row first before locking `accounts` in ascending `id` order. Using `FOR NO KEY UPDATE` on `accounts` prevents PostgreSQL's implicit `FOR KEY SHARE` FK check on `INSERT INTO holds (to_account)` from deadlocking against concurrent `transfer()` calls.
