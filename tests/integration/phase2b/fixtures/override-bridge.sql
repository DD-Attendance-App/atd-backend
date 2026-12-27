-- TEST ONLY for the v1 -> v7 -> v7b path. Runs inside the v7b transaction.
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
CREATE FUNCTION public.fill_override_company_test() RETURNS trigger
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
CREATE TRIGGER override_scope_test BEFORE INSERT OR UPDATE OF employee_id,company_id
  ON public.employee_type_overrides FOR EACH ROW EXECUTE FUNCTION public.fill_override_company_test();
ALTER TABLE public.employee_type_overrides DROP CONSTRAINT employee_type_overrides_type_code_fkey;
