-- v24: Apply employee PIN, archive, restore, or activation changes and
-- increment emp_token_version in one transaction.
-- Prerequisites: v20-employee-session-atomic.
-- Logout still uses bump_employee_token_version_v1.
-- Rollback: restore the previous API, then drop the function.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v24-employee-change-revoke') THEN
    RAISE EXCEPTION 'v24-employee-change-revoke already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v20-employee-session-atomic') THEN
    RAISE EXCEPTION 'v24 requires v20-employee-session-atomic';
  END IF;
END
$gate$;

CREATE OR REPLACE FUNCTION public.apply_employee_change_and_revoke_v1(
  p_employee_id uuid,
  p_company_id uuid,
  p_patch jsonb,
  p_revoke boolean DEFAULT true
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  saved public.employees%ROWTYPE;
BEGIN
  IF p_patch IS NULL OR jsonb_typeof(p_patch) <> 'object' THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Employee change is required';
  END IF;

  UPDATE public.employees e
    SET
      name = CASE WHEN p_patch ? 'name' THEN p_patch->>'name' ELSE e.name END,
      emp_code = CASE WHEN p_patch ? 'emp_code' THEN p_patch->>'emp_code' ELSE e.emp_code END,
      phone = CASE WHEN p_patch ? 'phone' THEN p_patch->>'phone' ELSE e.phone END,
      joining_date = CASE WHEN p_patch ? 'joining_date' THEN (p_patch->>'joining_date')::date ELSE e.joining_date END,
      exit_date = CASE WHEN p_patch ? 'exit_date' THEN NULLIF(p_patch->>'exit_date', '')::date ELSE e.exit_date END,
      last_working_day = CASE WHEN p_patch ? 'last_working_day' THEN NULLIF(p_patch->>'last_working_day', '')::date ELSE e.last_working_day END,
      warehouse_id = CASE WHEN p_patch ? 'warehouse_id' THEN NULLIF(p_patch->>'warehouse_id', '')::uuid ELSE e.warehouse_id END,
      monthly_salary = CASE WHEN p_patch ? 'monthly_salary' THEN (p_patch->>'monthly_salary')::numeric ELSE e.monthly_salary END,
      per_day_rate = CASE WHEN p_patch ? 'per_day_rate' THEN (p_patch->>'per_day_rate')::numeric ELSE e.per_day_rate END,
      login_pin = CASE WHEN p_patch ? 'login_pin' THEN p_patch->>'login_pin' ELSE e.login_pin END,
      is_active = CASE WHEN p_patch ? 'is_active' THEN (p_patch->>'is_active')::boolean ELSE e.is_active END,
      archive_reason = CASE WHEN p_patch ? 'archive_reason' THEN NULLIF(p_patch->>'archive_reason', '') ELSE e.archive_reason END,
      archived_at = CASE WHEN p_patch ? 'archived_at' THEN NULLIF(p_patch->>'archived_at', '')::timestamptz ELSE e.archived_at END,
      emp_token_version = CASE WHEN p_revoke THEN e.emp_token_version + 1 ELSE e.emp_token_version END,
      updated_at = now()
    WHERE e.id = p_employee_id
      AND (p_company_id IS NULL OR e.company_id = p_company_id)
    RETURNING * INTO saved;

  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT404' USING MESSAGE = 'Employee not found';
  END IF;

  RETURN to_jsonb(saved) - 'login_pin';
END;
$$;

REVOKE ALL ON FUNCTION public.apply_employee_change_and_revoke_v1(uuid, uuid, jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_employee_change_and_revoke_v1(uuid, uuid, jsonb, boolean) TO service_role;

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v24-employee-change-revoke', 'Atomic employee change and session revocation')
ON CONFLICT (version) DO NOTHING;

COMMIT;
