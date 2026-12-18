-- BATCH 1c — Backfill company_id on dependent rows from employees / warehouses
-- DO NOT RUN IN PRODUCTION WITHOUT APPROVAL
-- Requires: warehouses.company_id and employees.company_id columns exist (batch 1a)
--           warehouses mapped (batch 1b) where members exist

BEGIN;

-- Employees from warehouse
UPDATE employees e
SET company_id = w.company_id
FROM warehouses w
WHERE e.warehouse_id = w.id
  AND e.company_id IS NULL
  AND w.company_id IS NOT NULL;

-- Employees still null: abort if any active employee lacks company when warehouse mapped
DO $$
DECLARE bad INT;
BEGIN
  SELECT count(*) INTO bad FROM employees e
  WHERE e.company_id IS NULL AND e.is_active IS TRUE;
  IF bad > 0 THEN
    RAISE EXCEPTION 'abort: % active employees still missing company_id — manual mapping required', bad;
  END IF;
END $$;

-- Attendance / salary / advances via employee
UPDATE attendance_records ar SET company_id = e.company_id
FROM employees e WHERE ar.employee_id = e.id AND ar.company_id IS NULL AND e.company_id IS NOT NULL;

UPDATE monthly_salary ms SET company_id = e.company_id
FROM employees e WHERE ms.employee_id = e.id AND ms.company_id IS NULL AND e.company_id IS NOT NULL;

UPDATE advance_payments ap SET company_id = e.company_id
FROM employees e WHERE ap.employee_id = e.id AND ap.company_id IS NULL AND e.company_id IS NOT NULL;

UPDATE attendance_requests arq SET company_id = e.company_id
FROM employees e WHERE arq.employee_id = e.id AND arq.company_id IS NULL AND e.company_id IS NOT NULL;

UPDATE employee_period_bonuses epb SET company_id = e.company_id
FROM employees e WHERE epb.employee_id = e.id AND epb.company_id IS NULL AND e.company_id IS NOT NULL;

UPDATE employee_bank_details ebd SET company_id = e.company_id
FROM employees e
WHERE ebd.employee_id = e.id AND ebd.company_id IS NULL AND e.company_id IS NOT NULL;

UPDATE expense_trips et SET company_id = e.company_id
FROM employees e WHERE et.employee_id = e.id AND et.company_id IS NULL AND e.company_id IS NOT NULL;

-- Singleton settings / rules: assign only when single company in DB (legacy single-tenant)
-- For multi-company, requires owner SQL — do not guess
DO $$
DECLARE co_count INT;
BEGIN
  SELECT count(*) INTO co_count FROM companies;
  IF co_count = 1 THEN
    UPDATE attendance_settings SET company_id = (SELECT id FROM companies LIMIT 1) WHERE company_id IS NULL;
    UPDATE leave_bonus_rules SET company_id = (SELECT id FROM companies LIMIT 1) WHERE company_id IS NULL;
  ELSIF EXISTS (SELECT 1 FROM attendance_settings WHERE company_id IS NULL) THEN
    RAISE EXCEPTION 'abort: multiple companies — attendance_settings need manual company_id';
  END IF;
END $$;

COMMIT;