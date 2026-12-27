-- Disposable rehearsal only. No legacy v7b file is replayed in this transition.
BEGIN;
DO $local$
BEGIN
  IF current_database() !~ '^phase2b_[0-9a-f]{20}$'
     OR current_setting('application_name') IS DISTINCT FROM 'attivro-disposable'
     OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1'
     OR current_user !~ '^audit_[0-9a-f]{12}$'
  THEN RAISE EXCEPTION 'Requires the disposable Attivro runner'; END IF;
END
$local$;
SET LOCAL lock_timeout = '3s';
SET LOCAL search_path = pg_catalog, pg_temp;
LOCK TABLE public.employees, public.attendance_settings, public.employee_type_overrides IN SHARE ROW EXCLUSIVE MODE;
DO $pre$
BEGIN
  IF NOT EXISTS (SELECT FROM public.atd_schema_version WHERE version='v7')
     OR NOT EXISTS (SELECT FROM public.atd_schema_version WHERE version='v7b')
     OR (SELECT count(*) FROM pg_attribute WHERE attrelid='public.employee_type_overrides'::regclass
          AND attname IN ('employee_id','type_code') AND attnotnull AND NOT attisdropped)<>2
     OR EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.employee_type_overrides'::regclass
           AND attname='company_id' AND NOT attisdropped)
     OR EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.employee_type_overrides'::regclass
           AND contype='f' AND confrelid='public.attendance_settings'::regclass)
  THEN RAISE SQLSTATE 'P7601' USING MESSAGE='Unexpected override baseline'; END IF;

  IF EXISTS (
    SELECT FROM public.employee_type_overrides o
    LEFT JOIN public.employees e ON e.id=o.employee_id
    LEFT JOIN public.attendance_settings s ON s.company_id=e.company_id AND s.code=o.type_code
    WHERE e.id IS NULL OR e.company_id IS NULL OR s.code IS NULL
  ) THEN RAISE SQLSTATE 'P7602' USING MESSAGE='Unmatched employee or company code'; END IF;
  IF EXISTS (SELECT FROM public.employee_type_overrides GROUP BY employee_id,type_code HAVING count(*)>1)
  THEN RAISE SQLSTATE 'P7603' USING MESSAGE='Duplicate employee override'; END IF;
END
$pre$;
ALTER TABLE public.employee_type_overrides ADD COLUMN company_id uuid;
UPDATE public.employee_type_overrides o SET company_id=e.company_id
FROM public.employees e WHERE e.id=o.employee_id;
ALTER TABLE public.employee_type_overrides ALTER COLUMN company_id SET NOT NULL;
-- Reuse an existing composite employee key in either order. The v7b settings
-- key must already exist. The FK creation itself validates that prerequisite.
DO $key$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_index i
    JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attname='company_id'
    JOIN pg_attribute b ON b.attrelid=i.indrelid AND b.attname='id'
    WHERE i.indrelid='public.employees'::regclass AND i.indnkeyatts=2
      AND i.indisunique AND i.indisvalid AND i.indimmediate AND i.indisready
      AND i.indpred IS NULL AND i.indexprs IS NULL
      AND ((i.indkey[0]=a.attnum AND i.indkey[1]=b.attnum)
        OR (i.indkey[0]=b.attnum AND i.indkey[1]=a.attnum))
  ) THEN
    CREATE UNIQUE INDEX uq_employees_override_company_id ON public.employees(company_id,id);
  END IF;
END
$key$;
-- Keep the existing employee lifecycle FK. Do not introduce new delete cascades.
ALTER TABLE public.employee_type_overrides
  ADD CONSTRAINT override_employee_company_fk FOREIGN KEY(company_id,employee_id)
    REFERENCES public.employees(company_id,id) ON DELETE NO ACTION,
  ADD CONSTRAINT override_setting_company_fk FOREIGN KEY(company_id,type_code)
    REFERENCES public.attendance_settings(company_id,code) ON DELETE RESTRICT;

CREATE FUNCTION public.fill_override_company_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE own_company uuid;
BEGIN
  SELECT e.company_id INTO own_company FROM public.employees e WHERE e.id=NEW.employee_id;
  IF TG_OP='UPDATE' THEN
    IF NEW.company_id IS DISTINCT FROM OLD.company_id OR own_company IS DISTINCT FROM OLD.company_id THEN
      RAISE SQLSTATE '23503' USING MESSAGE='Override ownership is immutable', CONSTRAINT='override_employee_company_fk';
    END IF;
  END IF;
  IF NEW.company_id IS NULL THEN NEW.company_id:=own_company; END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER override_scope_v1 BEFORE INSERT OR UPDATE OF employee_id,company_id
  ON public.employee_type_overrides FOR EACH ROW EXECUTE FUNCTION public.fill_override_company_v1();
COMMIT;
