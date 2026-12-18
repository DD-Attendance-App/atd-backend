-- BATCH 1d — v7 section 5-end (triggers, RLS, grants)
-- Extracted from v7-companies-tenant-foundation.sql
BEGIN;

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

DO $$
BEGIN
  IF to_regclass('public.user_preferences') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS user_preferences_deny_anon ON user_preferences';
    EXECUTE 'DROP POLICY IF EXISTS user_preferences_self ON user_preferences';
    EXECUTE $p$
      CREATE POLICY user_preferences_deny_anon ON user_preferences
        AS RESTRICTIVE FOR ALL TO anon USING (false) WITH CHECK (false)$p$;
    EXECUTE $p$
      CREATE POLICY user_preferences_self ON user_preferences
        FOR ALL TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid())$p$;
  END IF;
END $$;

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
  GRANT SELECT, UPDATE ON TABLE user_profiles TO authenticated;
  IF to_regclass('public.user_preferences') IS NOT NULL THEN
    REVOKE ALL ON TABLE user_preferences FROM PUBLIC, anon, authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE user_preferences TO authenticated;
  END IF;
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
