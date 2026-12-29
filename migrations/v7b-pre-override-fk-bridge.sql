-- Documented upgrade bridge for databases that still have the original
-- employee_type_overrides.type_code foreign key to attendance_settings(code).
-- Apply AFTER v7 and BEFORE v7b. v7b drops the global unique on
-- attendance_settings(code), which the original foreign key requires.
-- This file validates existing override data, then drops only that code-only
-- foreign key. Company-aware referential integrity is restored by v9
-- (override_setting_company_fk). Do not drop the employee_id foreign key.
-- Idempotent when the original foreign key is already absent.
-- Rollback: restore from backup. Do not recreate the code-only foreign key
-- after v7b has introduced company-scoped attendance_settings codes.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7b-pre-override-fk-bridge') THEN
    RAISE EXCEPTION 'v7b-pre-override-fk-bridge already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7') THEN
    RAISE EXCEPTION 'v7b-pre-override-fk-bridge requires v7';
  END IF;
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7b') THEN
    RAISE EXCEPTION 'v7b-pre-override-fk-bridge must run before v7b';
  END IF;
END
$gate$;

LOCK TABLE public.employees, public.attendance_settings, public.employee_type_overrides
  IN SHARE ROW EXCLUSIVE MODE;

DO $validate$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.employee_type_overrides o
    LEFT JOIN public.employees e ON e.id = o.employee_id
    WHERE e.id IS NULL
  ) THEN
    RAISE EXCEPTION 'override bridge: employee_type_overrides has orphan employee_id rows';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.employee_type_overrides o
    WHERE NOT EXISTS (
      SELECT 1 FROM public.attendance_settings s WHERE s.code = o.type_code
    )
  ) THEN
    RAISE EXCEPTION 'override bridge: employee_type_overrides has unmatched type_code rows';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.employee_type_overrides
    GROUP BY employee_id, type_code HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'override bridge: duplicate employee override rows';
  END IF;
END
$validate$;

ALTER TABLE public.employee_type_overrides
  DROP CONSTRAINT IF EXISTS employee_type_overrides_type_code_fkey;

INSERT INTO public.atd_schema_version (version, notes)
VALUES (
  'v7b-pre-override-fk-bridge',
  'Validated drop of code-only override FK before company-scoped attendance_settings uniqueness'
)
ON CONFLICT (version) DO NOTHING;

COMMIT;
