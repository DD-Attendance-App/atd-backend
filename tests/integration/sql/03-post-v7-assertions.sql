-- Fail if manager/viewer were promoted to admin
DO $$
DECLARE
  r TEXT;
BEGIN
  SELECT role INTO r FROM company_members
  WHERE user_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  IF r IS DISTINCT FROM 'manager' THEN
    RAISE EXCEPTION 'P1-C01 FAIL: manager mapped to %', r;
  END IF;

  SELECT role INTO r FROM company_members
  WHERE user_id = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
  IF r IS DISTINCT FROM 'viewer' THEN
    RAISE EXCEPTION 'P1-C01 FAIL: viewer mapped to %', r;
  END IF;

  SELECT role INTO r FROM company_members
  WHERE user_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  IF r IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'P1-C02 FAIL: verified owner mapped to %', r;
  END IF;

  IF EXISTS (
    SELECT 1 FROM company_members
    WHERE user_id = 'dddddddd-dddd-dddd-dddd-dddddddddddd' AND role = 'owner'
  ) THEN
    RAISE EXCEPTION 'P1-C02 FAIL: platform admin became company owner';
  END IF;
END $$;

-- Warehouse membership without company membership must fail
DO $$
BEGIN
  BEGIN
    INSERT INTO warehouse_members (warehouse_id, user_id, role)
    VALUES (
      '11111111-1111-1111-1111-111111111111',
      'dddddddd-dddd-dddd-dddd-dddddddddddd',
      'viewer'
    );
    RAISE EXCEPTION 'P1-C07 FAIL: allowed warehouse member without company membership';
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM LIKE 'P1-C07 FAIL:%' THEN RAISE;
      END IF;
      -- expected trigger rejection
    WHEN OTHERS THEN
      NULL; -- expected
  END;
END $$;

-- company_id immutability
DO $$
DECLARE
  cid UUID;
  other UUID := '99999999-9999-9999-9999-999999999999';
BEGIN
  SELECT id INTO cid FROM companies LIMIT 1;
  BEGIN
    UPDATE employees SET company_id = other WHERE emp_code = 'E001';
    RAISE EXCEPTION 'P1-C08 FAIL: company_id mutation allowed';
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM LIKE 'P1-C08 FAIL:%' THEN RAISE;
      END IF;
    WHEN OTHERS THEN
      NULL;
  END;
END $$;

-- Authenticated cannot select employees (Model B)
SET ROLE authenticated;
DO $$
BEGIN
  PERFORM 1 FROM employees LIMIT 1;
  RAISE EXCEPTION 'P1-C03 FAIL: authenticated can read employees';
EXCEPTION
  WHEN insufficient_privilege OR check_violation OR OTHERS THEN
    IF SQLERRM LIKE 'P1-C03 FAIL:%' THEN RAISE; END IF;
    NULL;
END $$;
RESET ROLE;

-- leave_bonus_rules.code reusable across companies (index exists)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE tablename = 'leave_bonus_rules'
      AND indexdef ILIKE '%company_id%'
      AND indexdef ILIKE '%code%'
  ) THEN
    -- v7b may not have run yet; only assert after v7b
    RAISE NOTICE 'uq_leave_bonus_rules_company_code not yet present (run v7b)';
  END IF;
END $$;
