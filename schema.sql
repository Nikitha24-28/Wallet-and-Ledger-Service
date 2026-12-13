-- Wallet & Double-Entry Ledger Schema (PostgreSQL 16)
-- All monetary amounts are stored as BIGINT integer paise (1 INR = 100 paise).

CREATE TABLE IF NOT EXISTS accounts (
  id BIGSERIAL PRIMARY KEY,
  owner_name TEXT NOT NULL,
  is_system BOOLEAN NOT NULL DEFAULT FALSE,
  balance BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Only system accounts (like Bank) may have a negative balance
  CONSTRAINT accounts_non_negative_balance CHECK (is_system OR balance >= 0)
);

CREATE TABLE IF NOT EXISTS transfers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key TEXT UNIQUE NOT NULL,
  from_account BIGINT NOT NULL REFERENCES accounts(id),
  to_account BIGINT NOT NULL REFERENCES accounts(id),
  amount BIGINT NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL DEFAULT 'COMPLETED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT transfers_distinct_accounts CHECK (from_account <> to_account)
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id BIGSERIAL PRIMARY KEY,
  transfer_id UUID NOT NULL REFERENCES transfers(id),
  account_id BIGINT NOT NULL REFERENCES accounts(id),
  direction TEXT NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
  amount BIGINT NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ledger_entries_account_id ON ledger_entries(account_id);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_transfer_id ON ledger_entries(transfer_id);

CREATE TABLE IF NOT EXISTS outbox_events (
  id BIGSERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  published_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outbox_unpublished ON outbox_events(id) WHERE published_at IS NULL;

-- Seed the single system "Bank" account (id = 1) used to fund deposits
INSERT INTO accounts (owner_name, is_system, balance)
SELECT 'Bank', TRUE, 0
WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE is_system = TRUE);

-- v2: Holds (authorize, capture, void, expire)
ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS held BIGINT NOT NULL DEFAULT 0,
  ADD CONSTRAINT accounts_non_negative_held CHECK (held >= 0),
  ADD CONSTRAINT accounts_non_negative_available CHECK (is_system OR balance - held >= 0);

CREATE TABLE IF NOT EXISTS holds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key TEXT UNIQUE NOT NULL,
  from_account BIGINT NOT NULL REFERENCES accounts(id),
  to_account BIGINT NOT NULL REFERENCES accounts(id),
  amount BIGINT NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL DEFAULT 'AUTHORIZED' CHECK (status IN ('AUTHORIZED', 'CAPTURED', 'VOIDED', 'EXPIRED')),
  expires_at TIMESTAMPTZ NOT NULL,
  transfer_id UUID NULL REFERENCES transfers(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT holds_distinct_accounts CHECK (from_account <> to_account)
);

CREATE INDEX IF NOT EXISTS holds_due_idx ON holds(expires_at) WHERE status = 'AUTHORIZED';
