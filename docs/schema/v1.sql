-- ATD v1 clean schema — run in Supabase SQL editor
-- Extensions
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ── Warehouses ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS warehouses (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  address     TEXT,
  is_active   BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO warehouses (code, name)
SELECT 'HQ', 'Head Office'
WHERE NOT EXISTS (SELECT 1 FROM warehouses LIMIT 1);

-- ── Admin profiles (id = auth.users.id) ────────────────────
CREATE TABLE IF NOT EXISTS user_profiles (
  id              UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role            TEXT NOT NULL DEFAULT 'admin'
                  CHECK (role IN ('super_admin', 'admin', 'manager', 'viewer')),
  display_name    TEXT,
  email           TEXT,
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  is_super_admin  BOOLEAN NOT NULL DEFAULT FALSE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_preferences (
  user_id     UUID PRIMARY KEY REFERENCES user_profiles(id) ON DELETE CASCADE,
  theme       TEXT NOT NULL DEFAULT 'system'
              CHECK (theme IN ('light', 'dark', 'system')),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS warehouse_members (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  warehouse_id  UUID NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  user_id       UUID NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  role          TEXT NOT NULL DEFAULT 'admin'
                CHECK (role IN ('owner', 'admin', 'manager', 'viewer')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (warehouse_id, user_id)
);

-- ── Employees ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS employees (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  emp_code        TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  phone           TEXT,
  monthly_salary  NUMERIC(12,2) NOT NULL CHECK (monthly_salary >= 0),
  per_day_rate    NUMERIC(12,2) NOT NULL DEFAULT 0,
  login_pin       TEXT,  -- bcrypt hash (legacy column name)
  joining_date    DATE NOT NULL,
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  archive_reason  TEXT CHECK (archive_reason IS NULL OR archive_reason IN ('long_leave', 'exited', 'archived')),
  archived_at     TIMESTAMPTZ,
  warehouse_id    UUID REFERENCES warehouses(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_employees_warehouse ON employees(warehouse_id);
CREATE INDEX IF NOT EXISTS idx_employees_active ON employees(is_active);
CREATE INDEX IF NOT EXISTS idx_employees_archive_reason ON employees(archive_reason)
  WHERE archive_reason IS NOT NULL;

-- ── Attendance settings ────────────────────────────────────
CREATE TABLE IF NOT EXISTS attendance_settings (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code          TEXT NOT NULL UNIQUE,
  label         TEXT NOT NULL,
  color         TEXT NOT NULL DEFAULT '#6B7280',
  text_color    TEXT NOT NULL DEFAULT '#FFFFFF',
  calc_type     TEXT NOT NULL DEFAULT 'present'
                CHECK (calc_type IN (
                  'present', 'absent', 'half',
                  'ot_fixed', 'per_day_multiply', 'no_effect'
                )),
  fixed_amount  NUMERIC(12,2) NOT NULL DEFAULT 0,
  multiplier    NUMERIC(8,2) NOT NULL DEFAULT 1,
  sort_order    INT NOT NULL DEFAULT 99,
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  is_system     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO attendance_settings
  (code, label, color, text_color, calc_type, fixed_amount, multiplier, sort_order, is_system)
VALUES
  ('P',   'Present',        '#00A651','#FFFFFF','present',          0, 1,   1, TRUE),
  ('A',   'Absent',         '#EF4444','#FFFFFF','absent',           0, 1,   2, TRUE),
  ('H',   'Half Day',       '#F59E0B','#FFFFFF','half',             0, 0.5, 3, TRUE),
  ('L',   'Leave',          '#EC4899','#FFFFFF','absent',           0, 1,   4, TRUE),
  ('OT',  'Overtime',       '#F97316','#FFFFFF','ot_fixed',       300, 1,   5, TRUE),
  ('2OT', 'Double OT',      '#8B5CF6','#FFFFFF','ot_fixed',       600, 1,   6, FALSE),
  ('2P',  'Double Present', '#3B82F6','#FFFFFF','per_day_multiply', 0, 2,   8, FALSE),
  ('HD',  'Holiday',        '#9CA3AF','#111827','no_effect',        0, 1,   9, TRUE),
  ('WO',  'Week Off',       '#E5E7EB','#374151','no_effect',        0, 1,  10, TRUE)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS employee_type_overrides (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id          UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  type_code            TEXT NOT NULL REFERENCES attendance_settings(code) ON DELETE CASCADE,
  override_amount      NUMERIC(12,2),
  override_multiplier  NUMERIC(8,2),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (employee_id, type_code)
);

-- ── Attendance records ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS attendance_records (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id  UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  date         DATE NOT NULL,
  month        INT NOT NULL CHECK (month BETWEEN 1 AND 12),
  year         INT NOT NULL,
  status       TEXT NOT NULL,
  ot_hours     NUMERIC(6,2),
  notes        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (employee_id, date)
);

CREATE INDEX IF NOT EXISTS idx_attendance_emp_month
  ON attendance_records (employee_id, year, month);
CREATE INDEX IF NOT EXISTS idx_attendance_month
  ON attendance_records (year, month);

-- ── Advances ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS advance_payments (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id   UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  date          DATE NOT NULL DEFAULT CURRENT_DATE,
  amount        NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  description   TEXT,
  deduct_month  INT CHECK (deduct_month BETWEEN 1 AND 12),
  deduct_year   INT,
  is_deducted   BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_advances_deduct
  ON advance_payments (employee_id, deduct_year, deduct_month);

-- ── Monthly salary ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS monthly_salary (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id         UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  month               INT NOT NULL CHECK (month BETWEEN 1 AND 12),
  year                INT NOT NULL,
  total_working_days  INT NOT NULL DEFAULT 26,
  present_days        NUMERIC(6,2) NOT NULL DEFAULT 0,
  absent_days         NUMERIC(6,2) NOT NULL DEFAULT 0,
  half_days           NUMERIC(6,2) NOT NULL DEFAULT 0,
  extra_days          NUMERIC(6,2) NOT NULL DEFAULT 0,
  base_salary         NUMERIC(12,2) NOT NULL DEFAULT 0,
  per_day_rate        NUMERIC(12,2) NOT NULL DEFAULT 0,
  absent_deduction    NUMERIC(12,2) NOT NULL DEFAULT 0,
  halfday_deduction   NUMERIC(12,2) NOT NULL DEFAULT 0,
  ot_amount           NUMERIC(12,2) NOT NULL DEFAULT 0,
  extra_work_amount   NUMERIC(12,2) NOT NULL DEFAULT 0,
  advance_total       NUMERIC(12,2) NOT NULL DEFAULT 0,
  other_deductions    NUMERIC(12,2) NOT NULL DEFAULT 0,
  gross_earning       NUMERIC(12,2) NOT NULL DEFAULT 0,
  payable_amount      NUMERIC(12,2) NOT NULL DEFAULT 0,
  paid_amount         NUMERIC(12,2) NOT NULL DEFAULT 0,
  balance_amount      NUMERIC(12,2) NOT NULL DEFAULT 0,
  bonus_breakdown     JSONB NOT NULL DEFAULT '[]',
  is_finalized        BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (employee_id, month, year)
);

-- ── Requests ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS attendance_requests (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id       UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  request_type      TEXT NOT NULL
                    CHECK (request_type IN ('leave', 'half_day', 'ot_claim', 'correction')),
  date_from         DATE NOT NULL,
  date_to           DATE,
  requested_status  TEXT,
  ot_hours          NUMERIC(6,2),
  reason            TEXT,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'approved', 'rejected')),
  review_note       TEXT,
  reviewed_by       UUID REFERENCES user_profiles(id),
  reviewed_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_requests_status ON attendance_requests (status);

-- Backend uses service role; RLS enabled as safety net for direct access
ALTER TABLE warehouses ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE warehouse_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE employees ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE employee_type_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE advance_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE monthly_salary ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_requests ENABLE ROW LEVEL SECURITY;
