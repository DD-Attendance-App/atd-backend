-- Read-only: simulate salary compute failure modes for active companies.
BEGIN READ ONLY;

WITH active_emps AS (
  SELECT e.id AS employee_id, e.company_id, e.emp_code
  FROM public.employees e
  WHERE e.is_active AND e.company_id IS NOT NULL
),
att AS (
  SELECT a.employee_id, a.company_id, a.status
  FROM public.attendance_records a
  WHERE a.year = EXTRACT(YEAR FROM CURRENT_DATE)::int
    AND a.month = EXTRACT(MONTH FROM CURRENT_DATE)::int
),
active_codes AS (
  SELECT s.company_id, s.code
  FROM public.attendance_settings s
  WHERE s.is_active
),
bad_status AS (
  SELECT DISTINCT a.employee_id, a.company_id, a.status
  FROM att a
  WHERE NOT EXISTS (
    SELECT 1 FROM active_codes c
    WHERE c.company_id = a.company_id AND c.code = a.status
  )
),
dup_settings AS (
  SELECT company_id, code, count(*) AS n
  FROM public.attendance_settings
  WHERE is_active
  GROUP BY company_id, code
  HAVING count(*) > 1
),
dup_overrides AS (
  SELECT employee_id, type_code, count(*) AS n
  FROM public.employee_type_overrides
  GROUP BY employee_id, type_code
  HAVING count(*) > 1
),
emps_missing_company AS (
  SELECT count(*) AS n FROM public.employees WHERE is_active AND (company_id IS NULL OR btrim(company_id::text) = '')
)
SELECT jsonb_pretty(jsonb_build_object(
  'active_employees', (SELECT count(*) FROM active_emps),
  'employees_missing_company', (SELECT n FROM emps_missing_company),
  'bad_status_employees', (SELECT count(*) FROM bad_status),
  'bad_status_sample', (SELECT COALESCE(jsonb_agg(to_jsonb(b)), '[]'::jsonb) FROM (SELECT * FROM bad_status LIMIT 10) b),
  'dup_active_settings', (SELECT COALESCE(jsonb_agg(to_jsonb(d)), '[]'::jsonb) FROM dup_settings d),
  'dup_overrides', (SELECT COALESCE(jsonb_agg(to_jsonb(d)), '[]'::jsonb) FROM dup_overrides d),
  'override_fk_ok', (
    SELECT count(*) = 0 FROM public.employee_type_overrides o
    LEFT JOIN public.employees e ON e.id = o.employee_id AND e.company_id = o.company_id
    WHERE e.id IS NULL
  ),
  'advance_updated_at_exists', EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='advance_payments' AND column_name='updated_at'
  ),
  'attendance_updated_at_exists', EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='attendance_records' AND column_name='updated_at'
  )
)) AS path_diagnostic;

COMMIT;
