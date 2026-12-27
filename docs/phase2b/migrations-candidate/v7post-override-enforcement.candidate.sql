-- REVIEW CANDIDATE. Apply after v7b (tenant-scoped attendance_settings unique exists).

CREATE OR REPLACE FUNCTION public.validate_employee_type_override_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.employees e
    JOIN public.attendance_settings s
      ON s.company_id = e.company_id AND s.code = NEW.type_code
    WHERE e.id = NEW.employee_id
  ) THEN
    RAISE EXCEPTION 'employee_type_overrides.type_code must match an attendance setting for the employee company';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS validate_employee_type_override_v1 ON public.employee_type_overrides;
CREATE TRIGGER validate_employee_type_override_v1
  BEFORE INSERT OR UPDATE OF employee_id, type_code ON public.employee_type_overrides
  FOR EACH ROW EXECUTE FUNCTION public.validate_employee_type_override_v1();