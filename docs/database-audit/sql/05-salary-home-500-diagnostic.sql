-- Read-only diagnostic for Home/Salary 500 after v7c/v8/v9.
-- Does not mutate data.
BEGIN READ ONLY;

SELECT jsonb_pretty(jsonb_build_object(
  'generated_at', now(),
  'companies_salary_working_days', (
    SELECT jsonb_build_object(
      'column_exists', EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'companies'
          AND column_name = 'salary_working_days'
      ),
      'null_or_missing_rows', (
        SELECT count(*) FROM public.companies c
        WHERE NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'companies'
            AND column_name = 'salary_working_days'
        ) OR c.salary_working_days IS NULL
      )
    )
  ),
  'attendance_revision_column', EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'attendance_records'
      AND column_name = 'revision'
  ),
  'attendance_status_not_in_active_settings', (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'company_id', company_id, 'status', status, 'n', n
    ) ORDER BY n DESC), '[]'::jsonb)
    FROM (
      SELECT ar.company_id, ar.status, count(*)::int AS n
      FROM public.attendance_records ar
      WHERE ar.year = EXTRACT(YEAR FROM CURRENT_DATE)::int
        AND ar.month = EXTRACT(MONTH FROM CURRENT_DATE)::int
        AND NOT EXISTS (
          SELECT 1 FROM public.attendance_settings s
          WHERE s.company_id = ar.company_id AND s.code = ar.status AND s.is_active
        )
      GROUP BY ar.company_id, ar.status
      ORDER BY count(*) DESC
      LIMIT 20
    ) x
  ),
  'override_rows_missing_company_id', (
    SELECT count(*) FROM public.employee_type_overrides WHERE company_id IS NULL
  ),
  'sample_company_ids', (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('id', id, 'name', name) ORDER BY name), '[]'::jsonb)
    FROM (SELECT id, name FROM public.companies ORDER BY name LIMIT 5) c
  )
)) AS diagnostic_json;

COMMIT;
