-- Read-only: hosted schema snapshot + missing migration signals (Supabase SQL editor / psql READ ONLY).
BEGIN READ ONLY;

SELECT jsonb_pretty(jsonb_build_object(
  'generated_at', now(),
  'database', current_database(),
  'expected_migrations', jsonb_build_array(
    'v7', 'v7b', 'v7-storage', 'v7c-payroll-divisor', 'v8-payroll-atomic-upsert', 'v9-phase2b-attendance-payroll-safety'
  ),
  'applied_versions', (
    SELECT COALESCE(jsonb_agg(version ORDER BY applied_at), '[]'::jsonb)
    FROM public.atd_schema_version
    WHERE EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'atd_schema_version')
  ),
  'missing_version_rows', (
    SELECT COALESCE(jsonb_agg(req ORDER BY req), '[]'::jsonb)
    FROM (VALUES
      ('v7'), ('v7b'), ('v7-storage'), ('v7c-payroll-divisor'),
      ('v8-payroll-atomic-upsert'), ('v9-phase2b-attendance-payroll-safety')
    ) AS expected(req)
    WHERE EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'atd_schema_version')
      AND NOT EXISTS (SELECT 1 FROM public.atd_schema_version v WHERE v.version = expected.req)
  ),
  'structural_checks', jsonb_build_object(
    'companies_table', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'companies'),
    'companies_salary_working_days', EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'companies' AND column_name = 'salary_working_days'
    ),
    'employee_type_overrides_company_id', EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'employee_type_overrides' AND column_name = 'company_id'
    ),
    'attendance_records_revision', EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'attendance_records' AND column_name = 'revision'
    ),
    'monthly_salary_company_id_nulls', (
      SELECT count(*) FROM public.monthly_salary WHERE company_id IS NULL
    ),
    'employees_company_id_nulls', (
      SELECT count(*) FROM public.employees WHERE company_id IS NULL
    )
  ),
  'rpc_and_triggers', jsonb_build_object(
    'upsert_payroll_month_v1', EXISTS (
      SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'upsert_payroll_month_v1'
    ),
    'save_attendance_day_v1', EXISTS (
      SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'save_attendance_day_v1'
    ),
    'review_attendance_request_v1', EXISTS (
      SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'review_attendance_request_v1'
    ),
    'lock_salary_employee_v1_trigger', EXISTS (
      SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.monthly_salary'::regclass
        AND NOT tgisinternal AND tgname = 'lock_salary_employee_v1'
    )
  ),
  'service_role_execute_grants', jsonb_build_object(
    'upsert_payroll_month_v1', (
      SELECT has_function_privilege('service_role', p.oid, 'EXECUTE')
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'upsert_payroll_month_v1' LIMIT 1
    ),
    'save_attendance_day_v1', (
      SELECT has_function_privilege('service_role', p.oid, 'EXECUTE')
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'save_attendance_day_v1' LIMIT 1
    )
  ),
  'recommended_next_files', (
    SELECT COALESCE(jsonb_agg(step ORDER BY ord), '[]'::jsonb)
    FROM (
      SELECT 1 AS ord, 'Complete tenant track B/C first (see docs/database-audit/sql/batches/README.md)' AS step
      WHERE NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7')
      UNION ALL
      SELECT 2, 'migrations/v7b-tenant-hardening.sql' WHERE EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7')
        AND NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7b')
      UNION ALL
      SELECT 3, 'migrations/v7-storage-security.sql' WHERE NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7-storage')
      UNION ALL
      SELECT 4, 'migrations/v7c-payroll-divisor.sql' WHERE NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7c-payroll-divisor')
      UNION ALL
      SELECT 5, 'migrations/v8-payroll-atomic-upsert.sql' WHERE NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v8-payroll-atomic-upsert')
      UNION ALL
      SELECT 6, 'migrations/v9-phase2b-attendance-payroll-safety.sql' WHERE NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v9-phase2b-attendance-payroll-safety')
    ) s
  )
)) AS hosted_migration_gap_json;

COMMIT;