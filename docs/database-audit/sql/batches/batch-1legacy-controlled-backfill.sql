-- BATCH 1legacy — Controlled single-tenant backfill (legacy_p0 track)
-- DO NOT RUN IN PRODUCTION WITHOUT APPROVAL
-- Preconditions:
--   batch-0 + batch-1a applied
--   atd_migration_control row inserted with verified legacy_owner_user_id and both ack flags TRUE
--   Zero rows in companies OR backfill will abort (see guards below)
-- Canonical source: v7-companies-tenant-foundation.sql sections 3–4

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'atd_migration_control'
  ) THEN
    RAISE EXCEPTION 'abort: run batch-0 first';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'warehouses' AND column_name = 'company_id'
  ) THEN
    RAISE EXCEPTION 'abort: run batch-1a first';
  END IF;
END $$;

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
  SELECT CASE
    WHEN is_platform THEN 'admin'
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
  SELECT count(*) INTO null_wh FROM warehouses WHERE company_id IS NULL;
  SELECT count(*) INTO null_emp FROM employees WHERE company_id IS NULL;

  IF existing_companies > 1 THEN
    RAISE EXCEPTION 'P1-C11: multiple companies already exist (%). Use hybrid track (batch-1b/1c).', existing_companies;
  END IF;

  IF existing_companies = 1 AND (null_wh > 0 OR null_emp > 0) THEN
    RAISE EXCEPTION 'P1-C11: incomplete backfill (warehouses.null=%, employees.null=%)', null_wh, null_emp;
  END IF;

  IF existing_companies = 1 AND null_wh = 0 AND null_emp = 0 THEN
    RAISE NOTICE 'backfill already complete — no-op';
    RETURN;
  END IF;

  SELECT * INTO ctrl FROM atd_migration_control WHERE id = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'P1-C02: atd_migration_control missing';
  END IF;
  IF NOT ctrl.ack_single_tenant OR NOT ctrl.ack_role_mapping THEN
    RAISE EXCEPTION 'P1-C02/C11: ack_single_tenant and ack_role_mapping must both be TRUE';
  END IF;

  owner_id := ctrl.legacy_owner_user_id;

  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = owner_id) THEN
    RAISE EXCEPTION 'P1-C02: legacy_owner_user_id % not in auth.users', owner_id;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM user_profiles WHERE id = owner_id) THEN
    RAISE EXCEPTION 'P1-C02: legacy_owner_user_id % not in user_profiles', owner_id;
  END IF;

  INSERT INTO companies (name, slug, owner_user_id, plan_code, onboarding_step, status)
  VALUES (ctrl.legacy_company_name, ctrl.legacy_company_slug, owner_id, 'paid', 'done', 'active')
  RETURNING id INTO cid;

  INSERT INTO company_members (company_id, user_id, role, is_active)
  VALUES (cid, owner_id, 'owner', TRUE)
  ON CONFLICT (company_id, user_id) DO UPDATE SET role = 'owner', is_active = TRUE;

  FOR r IN SELECT DISTINCT wm.user_id FROM warehouse_members wm LOOP
    IF r.user_id = owner_id THEN CONTINUE; END IF;

    SELECT array_agg(DISTINCT wm.role ORDER BY wm.role) INTO wh_roles
    FROM warehouse_members wm WHERE wm.user_id = r.user_id;

    SELECT atd_map_warehouse_role(wm.role) INTO max_wh_role
    FROM warehouse_members wm
    WHERE wm.user_id = r.user_id
    ORDER BY atd_role_rank(atd_map_warehouse_role(wm.role)) DESC
    LIMIT 1;

    SELECT atd_map_profile_role(up.role, COALESCE(up.is_super_admin, false) OR up.role = 'super_admin')
      INTO profile_mapped FROM user_profiles up WHERE up.id = r.user_id;

    IF profile_mapped IS NULL THEN
      profile_mapped := 'viewer';
      INSERT INTO atd_migration_role_review (user_id, profile_role, warehouse_roles, mapped_role, reason)
      VALUES (r.user_id, NULL, wh_roles, 'viewer', 'missing user_profiles — defaulted to viewer');
    END IF;

    mapped := atd_least_role(profile_mapped, max_wh_role);

    IF atd_role_rank(profile_mapped) <> atd_role_rank(max_wh_role) THEN
      INSERT INTO atd_migration_role_review (user_id, profile_role, warehouse_roles, mapped_role, reason)
      VALUES (
        r.user_id,
        (SELECT role FROM user_profiles WHERE id = r.user_id),
        wh_roles, mapped,
        format('ambiguous: profile→%s warehouse→%s; least privilege %s', profile_mapped, max_wh_role, mapped)
      );
    END IF;

    IF mapped = 'owner' THEN mapped := 'admin'; END IF;

    INSERT INTO company_members (company_id, user_id, role, is_active)
    VALUES (cid, r.user_id, mapped, TRUE)
    ON CONFLICT (company_id, user_id) DO UPDATE SET role = EXCLUDED.role
      WHERE company_members.role <> 'owner';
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

  IF NOT EXISTS (
    SELECT 1 FROM company_members
    WHERE company_id = cid AND user_id = owner_id AND role = 'owner' AND is_active
  ) THEN
    RAISE EXCEPTION 'P1-C02: owner membership inconsistent after backfill';
  END IF;
END $$;

-- Register v7 only after batch-1d (triggers/RLS) + post-migration validation pass:
-- INSERT INTO atd_schema_version (version, notes) VALUES ('v7', 'batch 0/1a/1legacy/1d');

COMMIT;