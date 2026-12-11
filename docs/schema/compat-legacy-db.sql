-- Safe upgrades for EXISTING DDW Supabase DB (idempotent).
-- Run once in Supabase → SQL Editor → Run.
-- Enables Organization (warehouses + team) without wiping data.

-- ── Profile columns (optional polish) ──────────────────────
ALTER TABLE user_profiles
  ADD COLUMN IF NOT EXISTS display_name TEXT,
  ADD COLUMN IF NOT EXISTS email TEXT,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS is_super_admin BOOLEAN NOT NULL DEFAULT FALSE;

-- ── Warehouses ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS warehouses (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  address     TEXT,
  is_active   BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

INSERT INTO warehouses (code, name, address)
SELECT 'HQ', 'Head Office', 'Main location'
WHERE NOT EXISTS (SELECT 1 FROM warehouses LIMIT 1);

-- ── Warehouse memberships ──────────────────────────────────
CREATE TABLE IF NOT EXISTS warehouse_members (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  warehouse_id  UUID NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  user_id       UUID NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  role          TEXT NOT NULL DEFAULT 'admin'
                CHECK (role IN ('owner', 'admin', 'manager', 'viewer')),
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (warehouse_id, user_id)
);

-- ── Employees → warehouse (optional link) ──────────────────
ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS warehouse_id UUID REFERENCES warehouses(id);

-- Soft-archive (long leave / exited / archived) — keeps attendance & salary history
ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS archive_reason TEXT
    CHECK (archive_reason IS NULL OR archive_reason IN ('long_leave', 'exited', 'archived')),
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_employees_archive_reason ON employees(archive_reason)
  WHERE archive_reason IS NOT NULL;

-- ── login_pin: legacy was varchar(4) plaintext; app stores bcrypt hash ──
ALTER TABLE employees
  ALTER COLUMN login_pin TYPE TEXT;

UPDATE employees e
SET warehouse_id = (SELECT id FROM warehouses ORDER BY created_at ASC LIMIT 1)
WHERE e.warehouse_id IS NULL;

-- ── Salary columns ─────────────────────────────────────────
ALTER TABLE monthly_salary
  ADD COLUMN IF NOT EXISTS extra_work_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS gross_earning NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS other_deductions NUMERIC(12,2) NOT NULL DEFAULT 0;

ALTER TABLE attendance_settings
  ADD COLUMN IF NOT EXISTS multiplier NUMERIC NOT NULL DEFAULT 1;

-- ── Indexes ────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_employees_warehouse ON employees(warehouse_id);
CREATE INDEX IF NOT EXISTS idx_warehouse_members_user ON warehouse_members(user_id);
CREATE INDEX IF NOT EXISTS idx_warehouse_members_wh ON warehouse_members(warehouse_id);

-- ── RLS (service role bypasses; keep policies for direct access) ──
ALTER TABLE warehouses ENABLE ROW LEVEL SECURITY;
ALTER TABLE warehouse_members ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "auth_warehouses" ON warehouses;
CREATE POLICY "auth_warehouses" ON warehouses
  FOR ALL TO authenticated USING (TRUE) WITH CHECK (TRUE);

DROP POLICY IF EXISTS "auth_warehouse_members" ON warehouse_members;
CREATE POLICY "auth_warehouse_members" ON warehouse_members
  FOR ALL TO authenticated USING (TRUE) WITH CHECK (TRUE);

-- ── v4: bank + leave bonus + expenses (also in migrations/v4-track-record-expenses.sql) ──
CREATE TABLE IF NOT EXISTS employee_bank_details (
  employee_id    UUID PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
  account_name   TEXT,
  bank_name      TEXT,
  account_number TEXT,
  ifsc           TEXT,
  upi_id         TEXT,
  notes          TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS leave_bonus_rules (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code            TEXT NOT NULL UNIQUE,
  label           TEXT NOT NULL,
  period_type     TEXT NOT NULL CHECK (period_type IN ('quarterly', 'half_yearly', 'yearly', 'custom')),
  period_start    DATE NOT NULL,
  period_end      DATE NOT NULL,
  max_leave_days  NUMERIC(6,2) NOT NULL DEFAULT 25,
  bonus_amount    NUMERIC(12,2) NOT NULL DEFAULT 0,
  count_statuses  TEXT[] NOT NULL DEFAULT ARRAY['L']::TEXT[],
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS employee_period_bonuses (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id     UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  rule_id         UUID NOT NULL REFERENCES leave_bonus_rules(id) ON DELETE CASCADE,
  leave_days      NUMERIC(6,2) NOT NULL DEFAULT 0,
  eligible        BOOLEAN NOT NULL DEFAULT FALSE,
  bonus_amount    NUMERIC(12,2) NOT NULL DEFAULT 0,
  notes           TEXT,
  finalized_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (employee_id, rule_id)
);

CREATE TABLE IF NOT EXISTS expense_trips (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id      UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  category         TEXT NOT NULL DEFAULT 'trip'
                   CHECK (category IN ('trip', 'qc', 'loading', 'other')),
  title            TEXT NOT NULL,
  location         TEXT,
  start_date       DATE NOT NULL DEFAULT CURRENT_DATE,
  end_date         DATE,
  status           TEXT NOT NULL DEFAULT 'open'
                   CHECK (status IN ('open', 'settled', 'cancelled')),
  notes            TEXT,
  created_by_name  TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS expense_funds (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id          UUID NOT NULL REFERENCES expense_trips(id) ON DELETE CASCADE,
  amount           NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  given_date       DATE NOT NULL DEFAULT CURRENT_DATE,
  given_by         TEXT NOT NULL,
  notes            TEXT,
  payment_method   TEXT NOT NULL DEFAULT 'cash'
                   CHECK (payment_method IN ('cash', 'upi', 'online')),
  proof_url        TEXT,
  proof_name       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS expense_lines (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id          UUID NOT NULL REFERENCES expense_trips(id) ON DELETE CASCADE,
  spend_date       DATE NOT NULL DEFAULT CURRENT_DATE,
  amount           NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  category         TEXT NOT NULL DEFAULT 'misc'
                   CHECK (category IN ('travel', 'food', 'lodging', 'material', 'labour', 'misc')),
  description      TEXT NOT NULL,
  receipt_ref      TEXT,
  payment_method   TEXT
                   CHECK (payment_method IS NULL OR payment_method IN ('cash', 'upi', 'online', 'other')),
  proof_url        TEXT,
  proof_name       TEXT,
  spend_location   TEXT,
  notes            TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Upgrade existing DBs (idempotent)
ALTER TABLE expense_funds ADD COLUMN IF NOT EXISTS payment_method TEXT;
ALTER TABLE expense_funds ADD COLUMN IF NOT EXISTS proof_url TEXT;
ALTER TABLE expense_funds ADD COLUMN IF NOT EXISTS proof_name TEXT;
UPDATE expense_funds SET payment_method = 'cash' WHERE payment_method IS NULL;
ALTER TABLE expense_lines ADD COLUMN IF NOT EXISTS payment_method TEXT;
ALTER TABLE expense_lines ADD COLUMN IF NOT EXISTS proof_url TEXT;
ALTER TABLE expense_lines ADD COLUMN IF NOT EXISTS proof_name TEXT;
ALTER TABLE expense_lines ADD COLUMN IF NOT EXISTS spend_location TEXT;
ALTER TABLE expense_lines ADD COLUMN IF NOT EXISTS notes TEXT;

CREATE INDEX IF NOT EXISTS idx_expense_trips_emp ON expense_trips(employee_id);
CREATE INDEX IF NOT EXISTS idx_expense_funds_trip ON expense_funds(trip_id);
CREATE INDEX IF NOT EXISTS idx_expense_lines_trip ON expense_lines(trip_id);
