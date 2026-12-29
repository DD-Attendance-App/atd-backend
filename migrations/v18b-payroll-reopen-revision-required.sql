-- v18b: Require a matching expected revision on authorized payroll reopen.
-- Prerequisites: v18-finalized-payroll-reopen.
-- Does not replay v18 and does not bypass the v18 version gate.
-- Use this forward file when an environment already recorded v18 with an older
-- reopen_payroll_month_v1 definition that accepted a NULL expected revision.
-- Fresh installs apply current v18, then this file, then v19 onward.
-- Rollback: restore the previous API, then restore the previous reopen function
-- from backup. Do not re-apply v18.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v18b-payroll-reopen-revision-required') THEN
    RAISE EXCEPTION 'v18b-payroll-reopen-revision-required already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v18-finalized-payroll-reopen') THEN
    RAISE EXCEPTION 'v18b requires v18-finalized-payroll-reopen';
  END IF;
END
$gate$;

CREATE OR REPLACE FUNCTION public.reopen_payroll_month_v1(
  p_company_id uuid,
  p_employee_id uuid,
  p_month int,
  p_year int,
  p_reason text,
  p_expected_updated_at timestamptz,
  p_actor_user_id uuid,
  p_actor_label text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  existing public.monthly_salary%ROWTYPE;
  saved public.monthly_salary%ROWTYPE;
BEGIN
  IF p_reason IS NULL OR length(btrim(p_reason)) = 0 THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Reopening reason is required';
  END IF;

  SELECT * INTO existing FROM public.monthly_salary
    WHERE employee_id = p_employee_id AND company_id = p_company_id
      AND month = p_month AND year = p_year
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT404' USING MESSAGE = 'Payroll month not found';
  END IF;
  IF NOT existing.is_finalized THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Payroll is not finalized for this month.';
  END IF;
  IF p_expected_updated_at IS NULL THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Expected payroll revision is required';
  END IF;
  IF existing.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Payroll changed. Reload and try again.';
  END IF;

  UPDATE public.monthly_salary
    SET is_finalized = false,
        payslip_snapshot = NULL,
        payslip_finalized_at = NULL,
        payroll_revision = coalesce(payroll_revision, 1) + 1,
        updated_at = now()
    WHERE employee_id = p_employee_id AND company_id = p_company_id
      AND month = p_month AND year = p_year
      AND is_finalized = true
    RETURNING * INTO saved;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Payroll is not finalized for this month.';
  END IF;

  INSERT INTO public.tenant_audit_log (
    company_id, category, action, entity_type, entity_id,
    actor_user_id, actor_label, metadata
  ) VALUES (
    p_company_id, 'payroll', 'reopen', 'monthly_salary', p_employee_id,
    p_actor_user_id, p_actor_label,
    jsonb_build_object(
      'month', p_month,
      'year', p_year,
      'reason', btrim(p_reason),
      'payroll_revision', saved.payroll_revision,
      'payable_amount', saved.payable_amount
    )
  );

  RETURN to_jsonb(saved);
END;
$$;

REVOKE ALL ON FUNCTION public.reopen_payroll_month_v1(uuid,uuid,int,int,text,timestamptz,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reopen_payroll_month_v1(uuid,uuid,int,int,text,timestamptz,uuid,text) TO service_role;

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v18b-payroll-reopen-revision-required', 'Require expected revision on authorized payroll reopen')
ON CONFLICT (version) DO NOTHING;

COMMIT;
