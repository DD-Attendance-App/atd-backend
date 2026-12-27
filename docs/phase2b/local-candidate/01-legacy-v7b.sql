-- =============================================================================
-- v7b: Tenant hardening AFTER v7 backfill validation (P1-C09, C10, C11)
-- Prerequisites: v7 applied; atd_schema_version contains 'v7'
-- DO NOT run on production without explicit approval.
-- =============================================================================

-- Local rehearsal only. This draft is intentionally outside the migration path.
BEGIN;
DO $local_only$
BEGIN
  IF current_database() !~ '^phase2b_[0-9a-f]{20}$'
     OR current_setting('application_name') IS DISTINCT FROM 'attivro-disposable'
     OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1'
     OR current_user !~ '^audit_[0-9a-f]{12}$'
  THEN RAISE EXCEPTION 'Requires the local Phase 2B runner'; END IF;
END
$local_only$;
SET LOCAL lock_timeout = '3s';
SET LOCAL search_path = pg_catalog, public, pg_temp;
-- This transition is specific to the reviewed pre-v7b, v1-shaped branch.
DO $shape$
BEGIN
  IF NOT EXISTS (SELECT FROM public.atd_schema_version WHERE version='v7')
     OR EXISTS (SELECT FROM public.atd_schema_version WHERE version='v7b')
     OR EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.employee_type_overrides'::regclass
                        AND attname='company_id' AND NOT attisdropped)
     OR NOT EXISTS (
       SELECT FROM pg_constraint fk
       JOIN pg_attribute child ON child.attrelid=fk.conrelid AND child.attname='type_code'
       JOIN pg_attribute parent ON parent.attrelid=fk.confrelid AND parent.attname='code'
       WHERE fk.conrelid='public.employee_type_overrides'::regclass
         AND fk.confrelid='public.attendance_settings'::regclass
         AND fk.conname='employee_type_overrides_type_code_fkey'
         AND fk.contype='f' AND fk.convalidated AND fk.confdeltype='c'
         AND fk.conkey=ARRAY[child.attnum] AND fk.confkey=ARRAY[parent.attnum]
     )
  THEN RAISE EXCEPTION 'Expected the v7 baseline with its original v1 override FK'; END IF;
END
$shape$;
-- Keep the original code FK until BOTH new composite FKs are validated.
LOCK TABLE public.employees, public.attendance_settings, public.employee_type_overrides
  IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE public.employee_type_overrides ADD COLUMN company_id uuid;
UPDATE public.employee_type_overrides o
   SET company_id = e.company_id
  FROM public.employees e WHERE e.id = o.employee_id;
ALTER TABLE public.employee_type_overrides ALTER COLUMN company_id SET NOT NULL;
CREATE UNIQUE INDEX uq_employees_override_company_id ON public.employees(company_id,id);
CREATE UNIQUE INDEX uq_attendance_settings_company_code ON public.attendance_settings(company_id,code);
ALTER TABLE public.employee_type_overrides
  ADD CONSTRAINT override_employee_company_fk FOREIGN KEY(company_id,employee_id)
    REFERENCES public.employees(company_id,id) ON DELETE CASCADE,
  ADD CONSTRAINT override_setting_company_fk FOREIGN KEY(company_id,type_code)
    REFERENCES public.attendance_settings(company_id,code) ON DELETE CASCADE;

-- Existing application writes supply employee_id and type_code only.
CREATE FUNCTION public.fill_override_company_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.company_id IS NULL THEN
    SELECT e.company_id INTO NEW.company_id FROM public.employees e WHERE e.id = NEW.employee_id;
  END IF;
  IF TG_OP='UPDATE' AND NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION 'Override company cannot change';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER override_scope_v1 BEFORE INSERT OR UPDATE OF employee_id,company_id
  ON public.employee_type_overrides FOR EACH ROW EXECUTE FUNCTION public.fill_override_company_v1();
ALTER TABLE public.employee_type_overrides DROP CONSTRAINT employee_type_overrides_type_code_fkey;


DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM atd_schema_version WHERE version = 'v7') THEN
    RAISE EXCEPTION 'P1-C11: v7 must be applied before v7b';
  END IF;
END $$;

-- ── NULL company_id checks (all mandatory tenant tables) ───
DO $$
DECLARE
  bad INT;
BEGIN
  SELECT count(*) INTO bad FROM warehouses WHERE company_id IS NULL;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: warehouses.company_id NULL count=%', bad; END IF;

  SELECT count(*) INTO bad FROM employees WHERE company_id IS NULL;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: employees.company_id NULL count=%', bad; END IF;

  SELECT count(*) INTO bad FROM attendance_settings WHERE company_id IS NULL;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: attendance_settings.company_id NULL count=%', bad; END IF;

  SELECT count(*) INTO bad FROM leave_bonus_rules WHERE company_id IS NULL;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: leave_bonus_rules.company_id NULL count=%', bad; END IF;

  SELECT count(*) INTO bad FROM expense_trips WHERE company_id IS NULL;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: expense_trips.company_id NULL count=%', bad; END IF;

  SELECT count(*) INTO bad FROM attendance_records WHERE company_id IS NULL;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: attendance_records.company_id NULL count=%', bad; END IF;

  SELECT count(*) INTO bad FROM advance_payments WHERE company_id IS NULL;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: advance_payments.company_id NULL count=%', bad; END IF;

  SELECT count(*) INTO bad FROM monthly_salary WHERE company_id IS NULL;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: monthly_salary.company_id NULL count=%', bad; END IF;

  SELECT count(*) INTO bad FROM attendance_requests WHERE company_id IS NULL;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: attendance_requests.company_id NULL count=%', bad; END IF;

  SELECT count(*) INTO bad FROM employee_period_bonuses WHERE company_id IS NULL;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: employee_period_bonuses.company_id NULL count=%', bad; END IF;

  SELECT count(*) INTO bad FROM employee_bank_details WHERE company_id IS NULL;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: employee_bank_details.company_id NULL count=%', bad; END IF;
END $$;

-- ── Orphans / cross-tenant mismatches ──────────────────────
DO $$
DECLARE
  bad INT;
BEGIN
  SELECT count(*) INTO bad
  FROM employees e
  JOIN warehouses w ON w.id = e.warehouse_id
  WHERE e.warehouse_id IS NOT NULL AND e.company_id IS DISTINCT FROM w.company_id;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: employee/warehouse company mismatch count=%', bad; END IF;

  SELECT count(*) INTO bad
  FROM attendance_records ar
  JOIN employees e ON e.id = ar.employee_id
  WHERE ar.company_id IS DISTINCT FROM e.company_id;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: attendance_records company mismatch=%', bad; END IF;

  SELECT count(*) INTO bad
  FROM advance_payments ap
  JOIN employees e ON e.id = ap.employee_id
  WHERE ap.company_id IS DISTINCT FROM e.company_id;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: advance_payments company mismatch=%', bad; END IF;

  SELECT count(*) INTO bad
  FROM monthly_salary ms
  JOIN employees e ON e.id = ms.employee_id
  WHERE ms.company_id IS DISTINCT FROM e.company_id;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: monthly_salary company mismatch=%', bad; END IF;

  SELECT count(*) INTO bad
  FROM attendance_requests ar
  JOIN employees e ON e.id = ar.employee_id
  WHERE ar.company_id IS DISTINCT FROM e.company_id;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: attendance_requests company mismatch=%', bad; END IF;

  SELECT count(*) INTO bad
  FROM expense_trips et
  JOIN employees e ON e.id = et.employee_id
  WHERE et.company_id IS DISTINCT FROM e.company_id;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: expense_trips company mismatch=%', bad; END IF;

  SELECT count(*) INTO bad
  FROM employee_bank_details ebd
  JOIN employees e ON e.id = ebd.employee_id
  WHERE ebd.company_id IS DISTINCT FROM e.company_id;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: employee_bank_details company mismatch=%', bad; END IF;

  SELECT count(*) INTO bad
  FROM employee_period_bonuses epb
  JOIN employees e ON e.id = epb.employee_id
  WHERE epb.company_id IS DISTINCT FROM e.company_id;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: employee_period_bonuses company mismatch=%', bad; END IF;

  -- Warehouse members without active company membership
  SELECT count(*) INTO bad
  FROM warehouse_members wm
  JOIN warehouses w ON w.id = wm.warehouse_id
  WHERE NOT EXISTS (
    SELECT 1 FROM company_members cm
    WHERE cm.user_id = wm.user_id AND cm.company_id = w.company_id AND cm.is_active
  );
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: warehouse_members without company membership=%', bad; END IF;

  -- Missing owners
  SELECT count(*) INTO bad
  FROM companies c
  WHERE c.owner_user_id IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM company_members cm
       WHERE cm.company_id = c.id AND cm.user_id = c.owner_user_id
         AND cm.role = 'owner' AND cm.is_active
     );
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: companies missing consistent owner=%', bad; END IF;

  -- Entitlements
  SELECT count(*) INTO bad
  FROM companies c
  WHERE NOT EXISTS (SELECT 1 FROM company_entitlements ce WHERE ce.company_id = c.id);
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: companies missing entitlements=%', bad; END IF;
END $$;

-- ── NOT NULL on all tenant company_id columns ───────────────
ALTER TABLE warehouses ALTER COLUMN company_id SET NOT NULL;
ALTER TABLE employees ALTER COLUMN company_id SET NOT NULL;
ALTER TABLE attendance_settings ALTER COLUMN company_id SET NOT NULL;
ALTER TABLE leave_bonus_rules ALTER COLUMN company_id SET NOT NULL;
ALTER TABLE expense_trips ALTER COLUMN company_id SET NOT NULL;
ALTER TABLE attendance_records ALTER COLUMN company_id SET NOT NULL;
ALTER TABLE advance_payments ALTER COLUMN company_id SET NOT NULL;
ALTER TABLE monthly_salary ALTER COLUMN company_id SET NOT NULL;
ALTER TABLE attendance_requests ALTER COLUMN company_id SET NOT NULL;
ALTER TABLE employee_period_bonuses ALTER COLUMN company_id SET NOT NULL;
ALTER TABLE employee_bank_details ALTER COLUMN company_id SET NOT NULL;

-- ── Unique constraints / indexes (P1-C10) — explicit, not generic ──
-- Inventory known global uniques and replace with tenant-scoped.

-- warehouses.code
ALTER TABLE warehouses DROP CONSTRAINT IF EXISTS warehouses_code_key;
DROP INDEX IF EXISTS warehouses_code_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_warehouses_company_code ON warehouses (company_id, code);

-- employees.emp_code
ALTER TABLE employees DROP CONSTRAINT IF EXISTS employees_emp_code_key;
DROP INDEX IF EXISTS employees_emp_code_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_employees_company_emp_code ON employees (company_id, emp_code);

-- attendance_settings.code
ALTER TABLE attendance_settings DROP CONSTRAINT IF EXISTS attendance_settings_code_key;
DROP INDEX IF EXISTS attendance_settings_code_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_attendance_settings_company_code
  ON attendance_settings (company_id, code);

-- leave_bonus_rules.code (explicit — must allow reuse across companies)
ALTER TABLE leave_bonus_rules DROP CONSTRAINT IF EXISTS leave_bonus_rules_code_key;
DROP INDEX IF EXISTS leave_bonus_rules_code_key;
-- Also drop any standalone unique index solely on (code)
DO $$
DECLARE
  idx RECORD;
BEGIN
  FOR idx IN
    SELECT i.relname AS index_name
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'leave_bonus_rules'
      AND x.indisunique
      AND NOT x.indisprimary
      AND pg_get_indexdef(x.indexrelid) ~ '\(code\)'
      AND pg_get_indexdef(x.indexrelid) !~ 'company_id'
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I', idx.index_name);
  END LOOP;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS uq_leave_bonus_rules_company_code
  ON leave_bonus_rules (company_id, code);

-- Duplicate tenant-scoped identifier check (post-index)
DO $$
DECLARE
  bad INT;
BEGIN
  SELECT count(*) INTO bad FROM (
    SELECT company_id, emp_code FROM employees GROUP BY 1, 2 HAVING count(*) > 1
  ) d;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: duplicate (company_id, emp_code)=%', bad; END IF;

  SELECT count(*) INTO bad FROM (
    SELECT company_id, code FROM warehouses GROUP BY 1, 2 HAVING count(*) > 1
  ) d;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: duplicate (company_id, warehouse.code)=%', bad; END IF;

  SELECT count(*) INTO bad FROM (
    SELECT company_id, code FROM leave_bonus_rules GROUP BY 1, 2 HAVING count(*) > 1
  ) d;
  IF bad > 0 THEN RAISE EXCEPTION 'v7b: duplicate (company_id, leave_bonus_rules.code)=%', bad; END IF;
END $$;

INSERT INTO atd_schema_version (version, notes)
VALUES ('v7b', 'tenant hardening NOT NULL + scoped uniques + integrity checks')
ON CONFLICT (version) DO UPDATE SET applied_at = NOW(), notes = EXCLUDED.notes;

COMMIT;
