-- REVIEW CANDIDATE. Apply after v7-companies-tenant-foundation, before v7b-tenant-hardening.
-- Does not modify released migration history under B/migrations/.

DO $$
DECLARE
  bad INT;
BEGIN
  SELECT count(*) INTO bad
  FROM public.employee_type_overrides o
  JOIN public.employees e ON e.id = o.employee_id
  LEFT JOIN public.attendance_settings s
    ON s.company_id = e.company_id AND s.code = o.type_code
  WHERE s.id IS NULL;
  IF bad > 0 THEN
    RAISE EXCEPTION 'employee_type_overrides: % rows lack matching (company_id, code) setting', bad;
  END IF;
END $$;

ALTER TABLE public.employee_type_overrides
  DROP CONSTRAINT IF EXISTS employee_type_overrides_type_code_fkey;