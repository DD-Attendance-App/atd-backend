-- v20: Atomic employee session revocation.
-- Prerequisites: v17-employee-session-revocation.
-- Concurrent PIN, archive, restore, and logout increments cannot lose updates.
-- Rollback: restore the previous API, then drop the function.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v20-employee-session-atomic') THEN
    RAISE EXCEPTION 'v20-employee-session-atomic already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v17-employee-session-revocation') THEN
    RAISE EXCEPTION 'v20 requires v17-employee-session-revocation';
  END IF;
END
$gate$;

CREATE OR REPLACE FUNCTION public.bump_employee_token_version_v1(p_employee_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  next_version integer;
BEGIN
  UPDATE public.employees
    SET emp_token_version = emp_token_version + 1
    WHERE id = p_employee_id
    RETURNING emp_token_version INTO next_version;
  IF next_version IS NULL THEN
    RAISE SQLSTATE 'PT404' USING MESSAGE = 'Employee not found';
  END IF;
  RETURN next_version;
END;
$$;

REVOKE ALL ON FUNCTION public.bump_employee_token_version_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bump_employee_token_version_v1(uuid) TO service_role;

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v20-employee-session-atomic', 'Atomic emp_token_version increment')
ON CONFLICT (version) DO NOTHING;

COMMIT;
