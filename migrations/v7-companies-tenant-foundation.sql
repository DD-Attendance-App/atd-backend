-- =============================================================================
-- v7: Multi-tenant foundation (CORRECTED — P1-C01..C11, C13, C15)
-- =============================================================================
-- DO NOT run on production without: verified backup, staging validation, approval.
-- Prerequisites (must already exist):
--   docs/schema/v1.sql (or equivalent), v4-track-record-expenses, v5-expense-payment-proofs,
--   v6-employee-archive (recommended).
--
-- REQUIRED before backfill (run in same session / as prior statements):
--
--   INSERT INTO atd_migration_control (
--     legacy_owner_user_id, legacy_company_name, legacy_company_slug,
--     ack_single_tenant, ack_role_mapping, verified_by
--   ) VALUES (
--     '<VERIFIED-OWNER-UUID>'::uuid,
--     'Head Office',
--     'tenant-legacy-hq',
--     TRUE,
--     TRUE,
--     'operator@example.com'
--   )
--   ON CONFLICT (id) DO UPDATE SET
--     legacy_owner_user_id = EXCLUDED.legacy_owner_user_id,
--     legacy_company_name = EXCLUDED.legacy_company_name,
--     legacy_company_slug = EXCLUDED.legacy_company_slug,
--     ack_single_tenant = EXCLUDED.ack_single_tenant,
--     ack_role_mapping = EXCLUDED.ack_role_mapping,
--     verified_by = EXCLUDED.verified_by,
--     verified_at = NOW();
--
-- Access model (P1-C03 Option B): Backend service-role only for tenant data.
-- Anon/authenticated have NO table privileges. RLS deny-by-default as defense-in-depth.
-- Frontend uses Supabase Auth only; all CRUD goes through atd-backend.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

BEGIN;

-- ── Schema version registry ────────────────────────────────
CREATE TABLE IF NOT EXISTS atd_schema_version (
  version       TEXT PRIMARY KEY,
  applied_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  notes         TEXT
);

CREATE TABLE IF NOT EXISTS atd_migration_control (
  id                    INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  legacy_owner_user_id  UUID NOT NULL,
  legacy_company_name   TEXT NOT NULL DEFAULT 'Head Office',
  legacy_company_slug   TEXT NOT NULL DEFAULT 'tenant-legacy-hq',
  ack_single_tenant     BOOLEAN NOT NULL DEFAULT FALSE,
  ack_role_mapping      BOOLEAN NOT NULL DEFAULT FALSE,
  verified_by           TEXT,
  verified_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS atd_migration_role_review (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL,
  profile_role    TEXT,
  warehouse_roles TEXT[],
  mapped_role     TEXT NOT NULL,
  reason          TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── Prerequisite schema checks ─────────────────────────────
DO $$
BEGIN
  IF to_regclass('public.warehouses') IS NULL
     OR to_regclass('public.user_profiles') IS NULL
     OR to_regclass('public.warehouse_members') IS NULL
     OR to_regclass('public.employees') IS NULL THEN
    RAISE EXCEPTION 'P1-C11: prerequisite tables missing (warehouses/user_profiles/warehouse_members/employees)';
  END IF;
END $$;

-- ═══════════════════════════════════════════════════════════
-- 1. Tenant catalog
-- ═══════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS companies (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            TEXT NOT NULL,
  slug            TEXT NOT NULL UNIQUE,
  timezone        TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  status          TEXT NOT NULL DEFAULT 'active'
                  CHECK (status IN ('active', 'suspended', 'trial')),
  owner_user_id   UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  plan_code       TEXT NOT NULL DEFAULT 'free',
  trial_ends_at   TIMESTAMPTZ,
  onboarding_step TEXT NOT NULL DEFAULT 'company'
                  CHECK (onboarding_step IN ('company', 'warehouse', 'timezone', 'done')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS company_members (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id       UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role          TEXT NOT NULL DEFAULT 'viewer'
                CHECK (role IN (
                  'owner', 'admin', 'hr_manager', 'manager', 'employee', 'viewer'
                )),
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_company_members_user ON company_members(user_id);
CREATE INDEX IF NOT EXISTS idx_company_members_company ON company_members(company_id);

CREATE TABLE IF NOT EXISTS company_invites (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  email           TEXT NOT NULL,
  role            TEXT NOT NULL DEFAULT 'viewer'
                  CHECK (role IN (
                    'owner', 'admin', 'hr_manager', 'manager', 'employee', 'viewer'
                  )),
  warehouse_id    UUID REFERENCES warehouses(id) ON DELETE SET NULL,
  token_hash      TEXT NOT NULL UNIQUE,
  invited_by      UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  expires_at      TIMESTAMPTZ NOT NULL,
  accepted_at     TIMESTAMPTZ,
  revoked_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    UUID REFERENCES companies(id) ON DELETE SET NULL,
  actor_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  action        TEXT NOT NULL,
  resource_type TEXT,
  resource_id   TEXT,
  metadata      JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip_address    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_company_created ON audit_logs(company_id, created_at DESC);

-- Plans catalog (P1-C15: limits are PROVISIONAL — enforcement disabled until approved)
CREATE TABLE IF NOT EXISTS plans (
  code              TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  max_employees     INT,
  max_warehouses    INT,
  max_admins        INT,
  features          JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active         BOOLEAN NOT NULL DEFAULT TRUE,
  limits_enforced   BOOLEAN NOT NULL DEFAULT FALSE,
  provisional       BOOLEAN NOT NULL DEFAULT TRUE
);

INSERT INTO plans (code, name, max_employees, max_warehouses, max_admins, features, limits_enforced, provisional)
VALUES
  ('free', 'Free (provisional limits — not enforced)', 25, 2, 3, '{"reports": true}'::jsonb, FALSE, TRUE),
  ('trial', 'Trial (provisional limits — not enforced)', 100, 5, 10, '{"reports": true, "expenses": true}'::jsonb, FALSE, TRUE),
  ('paid', 'Paid (provisional — not enforced)', NULL, NULL, NULL, '{"reports": true, "expenses": true, "api": true}'::jsonb, FALSE, TRUE)
ON CONFLICT (code) DO UPDATE SET
  provisional = TRUE,
  limits_enforced = FALSE,
  name = EXCLUDED.name;

CREATE TABLE IF NOT EXISTS company_entitlements (
  company_id        UUID PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  plan_code         TEXT NOT NULL REFERENCES plans(code),
  max_employees     INT,
  max_warehouses    INT,
  max_admins        INT,
  features_override JSONB NOT NULL DEFAULT '{}'::jsonb,
  status            TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'past_due', 'canceled', 'trialing')),
  limits_enforced   BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ═══════════════════════════════════════════════════════════
-- 2. company_id columns
-- ═══════════════════════════════════════════════════════════

ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE attendance_settings ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE leave_bonus_rules ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE expense_trips ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE advance_payments ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE monthly_salary ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE attendance_requests ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE employee_period_bonuses ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE employee_bank_details ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);

CREATE INDEX IF NOT EXISTS idx_warehouses_company ON warehouses(company_id);
CREATE INDEX IF NOT EXISTS idx_employees_company ON employees(company_id);
CREATE INDEX IF NOT EXISTS idx_attendance_settings_company ON attendance_settings(company_id);
CREATE INDEX IF NOT EXISTS idx_leave_bonus_rules_company ON leave_bonus_rules(company_id);
CREATE INDEX IF NOT EXISTS idx_expense_trips_company ON expense_trips(company_id);
CREATE INDEX IF NOT EXISTS idx_attendance_records_company ON attendance_records(company_id);
CREATE INDEX IF NOT EXISTS idx_advance_payments_company ON advance_payments(company_id);
CREATE INDEX IF NOT EXISTS idx_monthly_salary_company ON monthly_salary(company_id);
CREATE INDEX IF NOT EXISTS idx_attendance_requests_company ON attendance_requests(company_id);
CREATE INDEX IF NOT EXISTS idx_employee_period_bonuses_company ON employee_period_bonuses(company_id);
CREATE INDEX IF NOT EXISTS idx_employee_bank_details_company ON employee_bank_details(company_id);

-- ═══════════════════════════════════════════════════════════
-- 3. Legacy → company role mapping (P1-C01)
-- ═══════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION atd_role_rank(role TEXT)
RETURNS INT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE lower(COALESCE(role, ''))
    WHEN 'viewer' THEN 1
    WHEN 'employee' THEN 2
    WHEN 'manager' THEN 3
    WHEN 'hr_manager' THEN 4
    WHEN 'admin' THEN 5
    WHEN 'owner' THEN 6
    ELSE 0
  END;
$$;

CREATE OR REPLACE FUNCTION atd_map_warehouse_role(wh_role TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  -- Warehouse "owner" = site owner, NOT company owner (unless explicitly set as LEGACY_OWNER)
  SELECT CASE lower(COALESCE(wh_role, ''))
    WHEN 'owner' THEN 'admin'
    WHEN 'admin' THEN 'admin'
    WHEN 'manager' THEN 'manager'
    WHEN 'viewer' THEN 'viewer'
    ELSE 'viewer'
  END;
$$;

CREATE OR REPLACE FUNCTION atd_map_profile_role(profile_role TEXT, is_platform BOOLEAN)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  -- Platform admins are NOT auto-elevated to company owner
  SELECT CASE
    WHEN is_platform THEN 'admin'  -- ceiling for company membership only; still min()'d with warehouse
    WHEN lower(COALESCE(profile_role, '')) = 'super_admin' THEN 'admin'
    WHEN lower(COALESCE(profile_role, '')) = 'admin' THEN 'admin'
    WHEN lower(COALESCE(profile_role, '')) = 'manager' THEN 'manager'
    WHEN lower(COALESCE(profile_role, '')) = 'viewer' THEN 'viewer'
    WHEN lower(COALESCE(profile_role, '')) = 'employee' THEN 'employee'
    ELSE 'viewer'
  END;
$$;

CREATE OR REPLACE FUNCTION atd_least_role(a TEXT, b TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN atd_role_rank(a) <= atd_role_rank(b) THEN a ELSE b END;
$$;

-- ═══════════════════════════════════════════════════════════
-- 4. Controlled backfill (P1-C01, C02, C11)
-- ═══════════════════════════════════════════════════════════

DO $$
DECLARE
  ctrl atd_migration_control%ROWTYPE;
  cid UUID;
  owner_id UUID;
  existing_companies INT;
  null_wh INT;
  null_emp INT;
  r RECORD;
  mapped TEXT;
  max_wh_role TEXT;
  profile_mapped TEXT;
  wh_roles TEXT[];
  ambiguous BOOLEAN;
BEGIN
  existing_companies := (SELECT count(*) FROM companies);

  -- Incomplete prior backfill: companies exist but tenant rows still NULL → abort (do not skip)
  SELECT count(*) INTO null_wh FROM warehouses WHERE company_id IS NULL;
  SELECT count(*) INTO null_emp FROM employees WHERE company_id IS NULL;

  IF existing_companies > 1 THEN
    RAISE EXCEPTION 'P1-C11: multiple companies already exist (%). Provide approved multi-tenant mapping; aborting.', existing_companies;
  END IF;

  IF existing_companies = 1 AND (null_wh > 0 OR null_emp > 0) THEN
    RAISE EXCEPTION 'P1-C11: incomplete backfill detected (companies=1, warehouses.null=%, employees.null=%). Fix manually; refusing silent skip.', null_wh, null_emp;
  END IF;

  IF existing_companies = 1 AND null_wh = 0 AND null_emp = 0 THEN
    RAISE NOTICE 'v7 backfill already complete — skipping data backfill, continuing triggers/RLS';
    RETURN;
  END IF;

  -- Require explicit control row
  SELECT * INTO ctrl FROM atd_migration_control WHERE id = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'P1-C02: atd_migration_control missing. Insert verified legacy_owner_user_id before migration.';
  END IF;
  IF NOT ctrl.ack_single_tenant OR NOT ctrl.ack_role_mapping THEN
    RAISE EXCEPTION 'P1-C02/C11: ack_single_tenant and ack_role_mapping must both be TRUE';
  END IF;

  owner_id := ctrl.legacy_owner_user_id;

  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = owner_id) THEN
    RAISE EXCEPTION 'P1-C02: legacy_owner_user_id % not found in auth.users', owner_id;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM user_profiles WHERE id = owner_id) THEN
    RAISE EXCEPTION 'P1-C02: legacy_owner_user_id % not found in user_profiles', owner_id;
  END IF;

  -- Platform admin ≠ company owner assumption removed; owner is only the verified ID
  INSERT INTO companies (name, slug, owner_user_id, plan_code, onboarding_step, status)
  VALUES (
    ctrl.legacy_company_name,
    ctrl.legacy_company_slug,
    owner_id,
    'paid',
    'done',
    'active'
  )
  RETURNING id INTO cid;

  -- Owner membership (company owner role only for verified owner)
  INSERT INTO company_members (company_id, user_id, role, is_active)
  VALUES (cid, owner_id, 'owner', TRUE)
  ON CONFLICT (company_id, user_id) DO UPDATE
    SET role = 'owner', is_active = TRUE;

  -- Map each warehouse member without privilege escalation
  FOR r IN
    SELECT DISTINCT wm.user_id
    FROM warehouse_members wm
  LOOP
    IF r.user_id = owner_id THEN
      CONTINUE;
    END IF;

    SELECT array_agg(DISTINCT wm.role ORDER BY wm.role)
      INTO wh_roles
    FROM warehouse_members wm
    WHERE wm.user_id = r.user_id;

    -- Highest warehouse privilege mapped, then min with profile (never escalate)
    SELECT atd_map_warehouse_role(wm.role)
      INTO max_wh_role
    FROM warehouse_members wm
    WHERE wm.user_id = r.user_id
    ORDER BY atd_role_rank(atd_map_warehouse_role(wm.role)) DESC
    LIMIT 1;

    SELECT atd_map_profile_role(up.role, COALESCE(up.is_super_admin, false) OR up.role = 'super_admin')
      INTO profile_mapped
    FROM user_profiles up
    WHERE up.id = r.user_id;

    IF profile_mapped IS NULL THEN
      profile_mapped := 'viewer';
      INSERT INTO atd_migration_role_review (user_id, profile_role, warehouse_roles, mapped_role, reason)
      VALUES (r.user_id, NULL, wh_roles, 'viewer', 'missing user_profiles — defaulted to viewer');
    END IF;

    mapped := atd_least_role(profile_mapped, max_wh_role);

    ambiguous := atd_role_rank(profile_mapped) <> atd_role_rank(max_wh_role);
    IF ambiguous THEN
      INSERT INTO atd_migration_role_review (user_id, profile_role, warehouse_roles, mapped_role, reason)
      VALUES (
        r.user_id,
        (SELECT role FROM user_profiles WHERE id = r.user_id),
        wh_roles,
        mapped,
        format('ambiguous: profile→%s warehouse→%s; chose least privilege %s', profile_mapped, max_wh_role, mapped)
      );
    END IF;

    -- Never assign company owner except verified owner
    IF mapped = 'owner' THEN
      mapped := 'admin';
    END IF;

    INSERT INTO company_members (company_id, user_id, role, is_active)
    VALUES (cid, r.user_id, mapped, TRUE)
    ON CONFLICT (company_id, user_id) DO UPDATE
      SET role = EXCLUDED.role
      WHERE company_members.role <> 'owner'; -- never overwrite verified owner
  END LOOP;

  UPDATE warehouses SET company_id = cid WHERE company_id IS NULL;
  UPDATE employees SET company_id = cid WHERE company_id IS NULL;
  UPDATE attendance_settings SET company_id = cid WHERE company_id IS NULL;
  UPDATE leave_bonus_rules SET company_id = cid WHERE company_id IS NULL;

  UPDATE expense_trips et SET company_id = e.company_id
  FROM employees e WHERE et.employee_id = e.id AND et.company_id IS NULL;

  UPDATE attendance_records ar SET company_id = e.company_id
  FROM employees e WHERE ar.employee_id = e.id AND ar.company_id IS NULL;

  UPDATE advance_payments ap SET company_id = e.company_id
  FROM employees e WHERE ap.employee_id = e.id AND ap.company_id IS NULL;

  UPDATE monthly_salary ms SET company_id = e.company_id
  FROM employees e WHERE ms.employee_id = e.id AND ms.company_id IS NULL;

  UPDATE attendance_requests arq SET company_id = e.company_id
  FROM employees e WHERE arq.employee_id = e.id AND arq.company_id IS NULL;

  UPDATE employee_period_bonuses epb SET company_id = e.company_id
  FROM employees e WHERE epb.employee_id = e.id AND epb.company_id IS NULL;

  UPDATE employee_bank_details ebd SET company_id = e.company_id
  FROM employees e WHERE ebd.employee_id = e.id AND ebd.company_id IS NULL;

  INSERT INTO company_entitlements (company_id, plan_code, status, limits_enforced)
  VALUES (cid, 'paid', 'active', FALSE)
  ON CONFLICT (company_id) DO NOTHING;

  -- Consistency: owner_user_id must have active owner membership
  IF NOT EXISTS (
    SELECT 1 FROM company_members
    WHERE company_id = cid AND user_id = owner_id AND role = 'owner' AND is_active
  ) THEN
    RAISE EXCEPTION 'P1-C02: owner membership inconsistent after backfill';
  END IF;
END $$;

-- ═══════════════════════════════════════════════════════════
-- 5. Relationship integrity triggers (P1-C07, C08)
-- ═══════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION enforce_company_id_immutable()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.company_id IS NOT NULL
     AND NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION 'P1-C08: company_id is immutable (table %). Use authorized transfer workflow.', TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION enforce_employee_warehouse_same_company()
RETURNS TRIGGER AS $$
DECLARE
  wh_company UUID;
BEGIN
  IF NEW.warehouse_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT company_id INTO wh_company FROM warehouses WHERE id = NEW.warehouse_id;
  IF wh_company IS NULL THEN
    RAISE EXCEPTION 'P1-C08: warehouse % has NULL company_id', NEW.warehouse_id;
  END IF;
  IF NEW.company_id IS NULL THEN
    NEW.company_id := wh_company;
  ELSIF NEW.company_id IS DISTINCT FROM wh_company THEN
    RAISE EXCEPTION 'P1-C08: employee.company_id (%) != warehouse.company_id (%)',
      NEW.company_id, wh_company;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION enforce_child_employee_same_company()
RETURNS TRIGGER AS $$
DECLARE
  emp_company UUID;
BEGIN
  IF NEW.employee_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT company_id INTO emp_company FROM employees WHERE id = NEW.employee_id;
  IF emp_company IS NULL THEN
    RAISE EXCEPTION 'P1-C08: employee % has NULL company_id', NEW.employee_id;
  END IF;
  IF NEW.company_id IS NULL THEN
    NEW.company_id := emp_company;
  ELSIF NEW.company_id IS DISTINCT FROM emp_company THEN
    RAISE EXCEPTION 'P1-C08: child.company_id (%) != employee.company_id (%)',
      NEW.company_id, emp_company;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION enforce_invite_warehouse_same_company()
RETURNS TRIGGER AS $$
DECLARE
  wh_company UUID;
BEGIN
  IF NEW.warehouse_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT company_id INTO wh_company FROM warehouses WHERE id = NEW.warehouse_id;
  IF wh_company IS NULL OR wh_company IS DISTINCT FROM NEW.company_id THEN
    RAISE EXCEPTION 'P1-C08: invite warehouse company mismatch';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- P1-C07: require active company membership matching warehouse company
CREATE OR REPLACE FUNCTION enforce_warehouse_member_same_company()
RETURNS TRIGGER AS $$
DECLARE
  wh_company UUID;
  member_ok BOOLEAN;
BEGIN
  SELECT company_id INTO wh_company FROM warehouses WHERE id = NEW.warehouse_id;
  IF wh_company IS NULL THEN
    RAISE EXCEPTION 'P1-C07: warehouse % has NULL company_id — cannot assign members', NEW.warehouse_id;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM company_members cm
    JOIN companies c ON c.id = cm.company_id
    WHERE cm.user_id = NEW.user_id
      AND cm.company_id = wh_company
      AND cm.is_active = TRUE
      AND c.status IN ('active', 'trial')
  ) INTO member_ok;

  IF NOT member_ok THEN
    RAISE EXCEPTION 'P1-C07: user % lacks active membership in warehouse company % (suspended/revoked/foreign/missing denied)',
      NEW.user_id, wh_company;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION enforce_company_owner_consistency()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.owner_user_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM company_members
      WHERE company_id = NEW.id AND user_id = NEW.owner_user_id
        AND role = 'owner' AND is_active = TRUE
    ) THEN
      RAISE EXCEPTION 'P1-C02: companies.owner_user_id must have active owner membership';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_employees_same_company ON employees;
CREATE TRIGGER trg_employees_same_company
  BEFORE INSERT OR UPDATE OF warehouse_id, company_id ON employees
  FOR EACH ROW EXECUTE FUNCTION enforce_employee_warehouse_same_company();

DROP TRIGGER IF EXISTS trg_employees_company_immutable ON employees;
CREATE TRIGGER trg_employees_company_immutable
  BEFORE UPDATE OF company_id ON employees
  FOR EACH ROW EXECUTE FUNCTION enforce_company_id_immutable();

DROP TRIGGER IF EXISTS trg_warehouses_company_immutable ON warehouses;
CREATE TRIGGER trg_warehouses_company_immutable
  BEFORE UPDATE OF company_id ON warehouses
  FOR EACH ROW EXECUTE FUNCTION enforce_company_id_immutable();

DROP TRIGGER IF EXISTS trg_attendance_records_company ON attendance_records;
CREATE TRIGGER trg_attendance_records_company
  BEFORE INSERT OR UPDATE OF employee_id, company_id ON attendance_records
  FOR EACH ROW EXECUTE FUNCTION enforce_child_employee_same_company();

DROP TRIGGER IF EXISTS trg_advance_payments_company ON advance_payments;
CREATE TRIGGER trg_advance_payments_company
  BEFORE INSERT OR UPDATE OF employee_id, company_id ON advance_payments
  FOR EACH ROW EXECUTE FUNCTION enforce_child_employee_same_company();

DROP TRIGGER IF EXISTS trg_monthly_salary_company ON monthly_salary;
CREATE TRIGGER trg_monthly_salary_company
  BEFORE INSERT OR UPDATE OF employee_id, company_id ON monthly_salary
  FOR EACH ROW EXECUTE FUNCTION enforce_child_employee_same_company();

DROP TRIGGER IF EXISTS trg_attendance_requests_company ON attendance_requests;
CREATE TRIGGER trg_attendance_requests_company
  BEFORE INSERT OR UPDATE OF employee_id, company_id ON attendance_requests
  FOR EACH ROW EXECUTE FUNCTION enforce_child_employee_same_company();

DROP TRIGGER IF EXISTS trg_expense_trips_company ON expense_trips;
CREATE TRIGGER trg_expense_trips_company
  BEFORE INSERT OR UPDATE OF employee_id, company_id ON expense_trips
  FOR EACH ROW EXECUTE FUNCTION enforce_child_employee_same_company();

DROP TRIGGER IF EXISTS trg_employee_period_bonuses_company ON employee_period_bonuses;
CREATE TRIGGER trg_employee_period_bonuses_company
  BEFORE INSERT OR UPDATE OF employee_id, company_id ON employee_period_bonuses
  FOR EACH ROW EXECUTE FUNCTION enforce_child_employee_same_company();

DROP TRIGGER IF EXISTS trg_employee_bank_details_company ON employee_bank_details;
CREATE TRIGGER trg_employee_bank_details_company
  BEFORE INSERT OR UPDATE OF employee_id, company_id ON employee_bank_details
  FOR EACH ROW EXECUTE FUNCTION enforce_child_employee_same_company();

DROP TRIGGER IF EXISTS trg_warehouse_members_company ON warehouse_members;
CREATE TRIGGER trg_warehouse_members_company
  BEFORE INSERT OR UPDATE OF warehouse_id, user_id ON warehouse_members
  FOR EACH ROW EXECUTE FUNCTION enforce_warehouse_member_same_company();

DROP TRIGGER IF EXISTS trg_company_invites_warehouse ON company_invites;
CREATE TRIGGER trg_company_invites_warehouse
  BEFORE INSERT OR UPDATE OF warehouse_id, company_id ON company_invites
  FOR EACH ROW EXECUTE FUNCTION enforce_invite_warehouse_same_company();

DROP TRIGGER IF EXISTS trg_companies_owner_consistency ON companies;
CREATE TRIGGER trg_companies_owner_consistency
  BEFORE UPDATE OF owner_user_id ON companies
  FOR EACH ROW EXECUTE FUNCTION enforce_company_owner_consistency();

-- ═══════════════════════════════════════════════════════════
-- 6. Access model B — revoke direct client access + deny RLS
--    (P1-C03, C04, C05, C06)
-- ═══════════════════════════════════════════════════════════

-- Inventory helper view (for operators)
CREATE OR REPLACE VIEW atd_pg_policies_inventory AS
SELECT schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;

-- Drop ALL existing policies on tenant / sensitive tables (P1-C05)
DO $$
DECLARE
  pol RECORD;
  tables TEXT[] := ARRAY[
    'warehouses','employees','attendance_settings','leave_bonus_rules',
    'attendance_records','advance_payments','monthly_salary','attendance_requests',
    'employee_period_bonuses','employee_bank_details','expense_trips','expense_funds',
    'expense_lines','warehouse_members','employee_type_overrides',
    'company_invites','company_entitlements','company_members','companies',
    'audit_logs','user_profiles','user_preferences','plans',
    'atd_migration_control','atd_migration_role_review','atd_schema_version'
  ];
  t TEXT;
BEGIN
  FOREACH t IN ARRAY tables LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      CONTINUE;
    END IF;
    FOR pol IN
      SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = t
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON %I', pol.policyname, t);
    END LOOP;
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

-- Deny-all policies for anon + authenticated (no NULL-tenant bypass — P1-C04)
-- Service role bypasses RLS. No USING (company_id IS NULL) anywhere.

DO $$
DECLARE
  t TEXT;
  tables TEXT[] := ARRAY[
    'warehouses','employees','attendance_settings','leave_bonus_rules',
    'attendance_records','advance_payments','monthly_salary','attendance_requests',
    'employee_period_bonuses','employee_bank_details','expense_trips','expense_funds',
    'expense_lines','warehouse_members','employee_type_overrides',
    'company_invites','company_entitlements','company_members','companies',
    'audit_logs','plans','atd_migration_control','atd_migration_role_review','atd_schema_version'
  ];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
    EXECUTE format(
      'CREATE POLICY %I ON %I AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)',
      t || '_deny_direct', t
    );
  END LOOP;
END $$;

-- user_profiles / user_preferences: users may read/update ONLY their own row (no platform flag writes via client)
DROP POLICY IF EXISTS user_profiles_deny_direct ON user_profiles;
DROP POLICY IF EXISTS user_profiles_self_select ON user_profiles;
DROP POLICY IF EXISTS user_profiles_self_update_safe ON user_profiles;
CREATE POLICY user_profiles_deny_direct ON user_profiles
  AS RESTRICTIVE FOR ALL TO anon USING (false) WITH CHECK (false);
CREATE POLICY user_profiles_self_select ON user_profiles
  FOR SELECT TO authenticated USING (id = auth.uid());
CREATE POLICY user_profiles_self_update_safe ON user_profiles
  FOR UPDATE TO authenticated
  USING (id = auth.uid())
  WITH CHECK (
    id = auth.uid()
    AND is_super_admin IS NOT TRUE
    AND role IS DISTINCT FROM 'super_admin'
    AND role IS DISTINCT FROM 'platform_super_admin'
  );

DROP POLICY IF EXISTS user_preferences_deny_anon ON user_preferences;
DROP POLICY IF EXISTS user_preferences_self ON user_preferences;
CREATE POLICY user_preferences_deny_anon ON user_preferences
  AS RESTRICTIVE FOR ALL TO anon USING (false) WITH CHECK (false);
CREATE POLICY user_preferences_self ON user_preferences
  FOR ALL TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());

-- Revoke table privileges from anon/authenticated (Model B)
DO $$
DECLARE
  t TEXT;
  tables TEXT[] := ARRAY[
    'warehouses','employees','attendance_settings','leave_bonus_rules',
    'attendance_records','advance_payments','monthly_salary','attendance_requests',
    'employee_period_bonuses','employee_bank_details','expense_trips','expense_funds',
    'expense_lines','warehouse_members','employee_type_overrides',
    'company_invites','company_entitlements','company_members','companies',
    'audit_logs','plans','atd_migration_control','atd_migration_role_review',
    'atd_schema_version','atd_pg_policies_inventory'
  ];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC, anon, authenticated', t);
  END LOOP;
  -- Profiles: select/update own via RLS; still revoke broad grants then grant minimal
  REVOKE ALL ON TABLE user_profiles FROM PUBLIC, anon, authenticated;
  REVOKE ALL ON TABLE user_preferences FROM PUBLIC, anon, authenticated;
  GRANT SELECT, UPDATE ON TABLE user_profiles TO authenticated;
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE user_preferences TO authenticated;
END $$;

-- Lock down SECURITY DEFINER helpers (P1-C05)
CREATE OR REPLACE FUNCTION auth_is_platform_admin()
RETURNS BOOLEAN AS $$
  SELECT COALESCE(
    (SELECT is_super_admin FROM user_profiles WHERE id = auth.uid()),
    false
  );
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION auth_company_ids()
RETURNS SETOF UUID AS $$
  SELECT cm.company_id
  FROM company_members cm
  JOIN companies c ON c.id = cm.company_id
  WHERE cm.user_id = auth.uid()
    AND cm.is_active = TRUE
    AND c.status IN ('active', 'trial');
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION auth_is_platform_admin() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION auth_company_ids() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION atd_role_rank(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION atd_map_warehouse_role(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION atd_map_profile_role(TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION atd_least_role(TEXT, TEXT) FROM PUBLIC, anon, authenticated;

-- ═══════════════════════════════════════════════════════════
-- 7. Storage bucket hardening notes (policies in v7-storage)
-- ═══════════════════════════════════════════════════════════
-- expense-proofs must remain private; path c/{company_id}/...
-- See migrations/v7-storage-security.sql

INSERT INTO atd_schema_version (version, notes)
VALUES ('v7', 'tenant foundation corrected P1-C01..C11/C15')
ON CONFLICT (version) DO UPDATE SET applied_at = NOW(), notes = EXCLUDED.notes;

COMMIT;
