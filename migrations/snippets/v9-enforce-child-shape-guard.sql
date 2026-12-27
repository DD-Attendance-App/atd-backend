-- Semantic v7 child-trigger guard (production Supabase-tolerant). Replaces compat $shape$ byte match.
DO $shape$
DECLARE
  child_oid oid := to_regprocedure('public.enforce_child_employee_same_company()');
  src text;
  trig_total int;
  trig_named int;
  meta_nullable int;
BEGIN
  IF child_oid IS NULL THEN
    RAISE EXCEPTION 'v9 shape: missing function public.enforce_child_employee_same_company()';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_proc WHERE oid = child_oid AND prosecdef) THEN
    RAISE EXCEPTION 'v9 shape: enforce_child_employee_same_company must be SECURITY INVOKER (not DEFINER)';
  END IF;

  SELECT replace(prosrc, chr(13), '') INTO src FROM pg_proc WHERE oid = child_oid;

  IF src NOT LIKE '%P1-C08: employee%' OR src NOT LIKE '%P1-C08: child.company_id%' THEN
    RAISE EXCEPTION 'v9 shape: child function missing P1-C08 tenant guards (unexpected body)';
  END IF;

  IF lower(src) NOT LIKE '%from%employees%' THEN
    RAISE EXCEPTION 'v9 shape: child function does not SELECT from employees';
  END IF;

  SELECT count(*) INTO trig_total
  FROM pg_trigger g WHERE g.tgfoid = child_oid AND NOT g.tgisinternal;
  IF trig_total <> 7 THEN
    RAISE EXCEPTION 'v9 shape: expected 7 triggers on enforce_child_employee_same_company, found %', trig_total;
  END IF;

  SELECT count(DISTINCT c.relname) INTO trig_named
  FROM pg_trigger g
  JOIN pg_class c ON c.oid = g.tgrelid
  WHERE g.tgfoid = child_oid AND NOT g.tgisinternal AND g.tgenabled IN ('O','A')
    AND c.relnamespace = 'public'::regnamespace
    AND c.relname IN (
      'attendance_records','attendance_requests','advance_payments','monthly_salary',
      'expense_trips','employee_period_bonuses','employee_bank_details'
    );
  IF trig_named <> 7 THEN
    RAISE EXCEPTION 'v9 shape: expected 7 enabled bindings on canonical child tables, found %', trig_named;
  END IF;

  SELECT count(*) INTO meta_nullable
  FROM pg_attribute
  WHERE attrelid = 'public.attendance_records'::regclass AND NOT attisdropped AND NOT attnotnull
    AND (
      (attname = 'ot_hours' AND atttypid = 'numeric'::regtype)
      OR (attname = 'notes' AND atttypid = 'text'::regtype)
      OR (attname = 'marked_by' AND atttypid = 'uuid'::regtype)
    );
  IF meta_nullable <> 3 THEN
    RAISE EXCEPTION 'v9 shape: attendance_records needs nullable ot_hours, notes, marked_by (found %)', meta_nullable;
  END IF;
END
$shape$;