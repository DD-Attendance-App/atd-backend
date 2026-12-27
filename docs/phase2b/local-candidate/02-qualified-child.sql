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

-- Change only the table reference and path. Retain the existing trigger bindings.
DO $check$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='public.attendance_records'::regclass
      AND tgfoid='public.enforce_child_employee_same_company()'::regprocedure
      AND NOT tgisinternal AND tgenabled IN ('O','A'))
  THEN RAISE EXCEPTION 'Expected v7 attendance trigger'; END IF;
END
$check$;

CREATE OR REPLACE FUNCTION public.enforce_child_employee_same_company()
RETURNS TRIGGER AS $$
DECLARE
  emp_company UUID;
BEGIN
  IF NEW.employee_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT company_id INTO emp_company FROM public.employees WHERE id = NEW.employee_id;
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
$$ LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp;
COMMIT;
