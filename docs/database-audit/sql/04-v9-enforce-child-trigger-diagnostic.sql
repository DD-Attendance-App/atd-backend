-- Read-only: diagnose v9 failure "Review the v7 trigger and bindings before proceeding".
-- Run on hosted Supabase before re-attempting migrations/v9-phase2b-attendance-payroll-safety.sql.
BEGIN READ ONLY;

WITH child AS (
  SELECT
    p.oid,
    p.prosecdef,
    p.proconfig,
    replace(p.prosrc, chr(13), '') AS prosrc_crlf,
    lower(p.prosrc) LIKE '%p1-c08: employee%' AS has_emp_guard,
    lower(p.prosrc) LIKE '%p1-c08: child.company_id%' AS has_mismatch_guard,
    lower(p.prosrc) LIKE '%from employees%' AS bare_employees_ref,
    lower(p.prosrc) LIKE '%from public.employees%' AS public_employees_ref,
    (p.prosrc = $expected$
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
$expected$) AS strict_v7_body_match,
    NOT p.prosecdef AS invoker_ok,
    (p.proconfig IS NULL) AS proconfig_null,
    EXISTS (
      SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) cfg
      WHERE cfg LIKE 'search_path=%'
    ) AS has_search_path_config
  FROM pg_proc p
  WHERE p.oid = to_regprocedure('public.enforce_child_employee_same_company()')
),
triggers AS (
  SELECT
    count(*) FILTER (WHERE NOT g.tgisinternal) AS total_bindings,
    count(DISTINCT c.relname) FILTER (
      WHERE NOT g.tgisinternal AND g.tgenabled IN ('O','A')
        AND c.relnamespace = 'public'::regnamespace
        AND c.relname IN (
          'attendance_records','attendance_requests','advance_payments','monthly_salary',
          'expense_trips','employee_period_bonuses','employee_bank_details'
        )
    ) AS enabled_canonical_tables,
    coalesce(jsonb_agg(jsonb_build_object(
      'table', c.relname,
      'trigger', g.tgname,
      'enabled', g.tgenabled,
      'columns', pg_get_triggerdef(g.oid, true)
    ) ORDER BY c.relname) FILTER (WHERE NOT g.tgisinternal), '[]'::jsonb) AS bindings
  FROM pg_trigger g
  JOIN pg_class c ON c.oid = g.tgrelid
  WHERE g.tgfoid = to_regprocedure('public.enforce_child_employee_same_company()')
),
att_meta AS (
  SELECT count(*) AS nullable_meta_cols
  FROM pg_attribute
  WHERE attrelid = 'public.attendance_records'::regclass AND NOT attisdropped AND NOT attnotnull
    AND (
      (attname = 'ot_hours' AND atttypid = 'numeric'::regtype)
      OR (attname = 'notes' AND atttypid = 'text'::regtype)
      OR (attname = 'marked_by' AND atttypid = 'uuid'::regtype)
    )
)
SELECT jsonb_pretty(jsonb_build_object(
  'function_present', (SELECT child.oid IS NOT NULL FROM child),
  'legacy_strict_guard_would_fail_because', (
    SELECT coalesce(jsonb_agg(reason), '[]'::jsonb) FROM (
      SELECT 'missing_function' AS reason WHERE NOT EXISTS (SELECT 1 FROM child WHERE oid IS NOT NULL)
      UNION ALL SELECT 'security_definer' FROM child WHERE prosecdef
      UNION ALL SELECT 'proconfig_not_null' FROM child WHERE NOT proconfig_null AND NOT has_search_path_config
      UNION ALL SELECT 'prosrc_not_byte_identical_to_v7' FROM child WHERE oid IS NOT NULL AND NOT strict_v7_body_match
      UNION ALL SELECT 'trigger_count_not_7' FROM triggers WHERE total_bindings <> 7
      UNION ALL SELECT 'canonical_enabled_bindings_not_7' FROM triggers WHERE enabled_canonical_tables <> 7
      UNION ALL SELECT 'attendance_metadata_layout' FROM att_meta WHERE nullable_meta_cols <> 3
    ) r
  ),
  'child_function', (SELECT to_jsonb(child) - 'prosrc_crlf' || jsonb_build_object(
    'prosrc_length', length(prosrc_crlf),
    'prosrc_excerpt', left(prosrc_crlf, 400)
  ) FROM child),
  'semantic_checks', (SELECT jsonb_build_object(
    'invoker_ok', invoker_ok,
    'p1_c08_guards', has_emp_guard AND has_mismatch_guard,
    'employees_reference', bare_employees_ref OR public_employees_ref,
    'strict_v7_body_match', strict_v7_body_match,
    'has_search_path_config', has_search_path_config
  ) FROM child),
  'triggers', (SELECT to_jsonb(triggers) FROM triggers),
  'attendance_nullable_metadata_cols', (SELECT nullable_meta_cols FROM att_meta),
  'v9_regenerated_note', 'Re-run migrations/v9 built after scripts/build-v9-migration.mjs (semantic shape guard).'
)) AS v9_enforce_child_diagnostic_json;

COMMIT;