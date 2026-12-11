-- v4: Employee track record (bank + leave bonus) + trip/QC expenses
-- Safe / idempotent. Run in Supabase → SQL Editor.

-- ── Bank details (1:1) ─────────────────────────────────────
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

-- ── Leave-based period bonus rules (custom settings) ───────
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

-- Seed a default yearly rule for current calendar year (skip if any rule exists)
INSERT INTO leave_bonus_rules (code, label, period_type, period_start, period_end, max_leave_days, bonus_amount, count_statuses)
SELECT
  'YEARLY_' || EXTRACT(YEAR FROM CURRENT_DATE)::TEXT,
  'Yearly leave bonus ' || EXTRACT(YEAR FROM CURRENT_DATE)::TEXT,
  'yearly',
  MAKE_DATE(EXTRACT(YEAR FROM CURRENT_DATE)::INT, 1, 1),
  MAKE_DATE(EXTRACT(YEAR FROM CURRENT_DATE)::INT, 12, 31),
  25,
  5000,
  ARRAY['L']::TEXT[]
WHERE NOT EXISTS (SELECT 1 FROM leave_bonus_rules LIMIT 1);

-- ── Trip / QC / loading expenses ───────────────────────────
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
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_leave_bonus_rules_active ON leave_bonus_rules(is_active);
CREATE INDEX IF NOT EXISTS idx_emp_period_bonuses_emp ON employee_period_bonuses(employee_id);
CREATE INDEX IF NOT EXISTS idx_expense_trips_emp ON expense_trips(employee_id);
CREATE INDEX IF NOT EXISTS idx_expense_trips_dates ON expense_trips(start_date, end_date);
CREATE INDEX IF NOT EXISTS idx_expense_funds_trip ON expense_funds(trip_id);
CREATE INDEX IF NOT EXISTS idx_expense_lines_trip ON expense_lines(trip_id);
CREATE INDEX IF NOT EXISTS idx_expense_lines_date ON expense_lines(spend_date);

ALTER TABLE employee_bank_details ENABLE ROW LEVEL SECURITY;
ALTER TABLE leave_bonus_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_period_bonuses ENABLE ROW LEVEL SECURITY;
ALTER TABLE expense_trips ENABLE ROW LEVEL SECURITY;
ALTER TABLE expense_funds ENABLE ROW LEVEL SECURITY;
ALTER TABLE expense_lines ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "auth_employee_bank" ON employee_bank_details;
CREATE POLICY "auth_employee_bank" ON employee_bank_details
  FOR ALL TO authenticated USING (TRUE) WITH CHECK (TRUE);

DROP POLICY IF EXISTS "auth_leave_bonus_rules" ON leave_bonus_rules;
CREATE POLICY "auth_leave_bonus_rules" ON leave_bonus_rules
  FOR ALL TO authenticated USING (TRUE) WITH CHECK (TRUE);

DROP POLICY IF EXISTS "auth_emp_period_bonuses" ON employee_period_bonuses;
CREATE POLICY "auth_emp_period_bonuses" ON employee_period_bonuses
  FOR ALL TO authenticated USING (TRUE) WITH CHECK (TRUE);

DROP POLICY IF EXISTS "auth_expense_trips" ON expense_trips;
CREATE POLICY "auth_expense_trips" ON expense_trips
  FOR ALL TO authenticated USING (TRUE) WITH CHECK (TRUE);

DROP POLICY IF EXISTS "auth_expense_funds" ON expense_funds;
CREATE POLICY "auth_expense_funds" ON expense_funds
  FOR ALL TO authenticated USING (TRUE) WITH CHECK (TRUE);

DROP POLICY IF EXISTS "auth_expense_lines" ON expense_lines;
CREATE POLICY "auth_expense_lines" ON expense_lines
  FOR ALL TO authenticated USING (TRUE) WITH CHECK (TRUE);
