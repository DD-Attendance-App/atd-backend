-- v18: Authorized payroll reopen that cannot change financial amounts.
-- Prerequisites: v15-finalized-payroll-lock.
-- Reopen requires a non-empty reason, current finalized state, and matching updated_at.
-- Snapshot invalidation and audit persistence are in the same transaction.
-- Financial correction remains a separate save after reopen.
-- Rollback: restore the previous API, then drop the RPC and restore the v15 trigger.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v18-finalized-payroll-reopen') THEN
    RAISE EXCEPTION 'v18-finalized-payroll-reopen already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v15-finalized-payroll-lock') THEN
    RAISE EXCEPTION 'v18 requires v15-finalized-payroll-lock';
  END IF;
END
$gate$;

ALTER TABLE public.monthly_salary
  ADD COLUMN IF NOT EXISTS payroll_revision INTEGER NOT NULL DEFAULT 1;

CREATE OR REPLACE FUNCTION public.reject_finalized_payroll_mutation_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.is_finalized THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'Finalized payroll';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.is_finalized AND NEW.is_finalized THEN
    IF (to_jsonb(NEW) - 'payslip_snapshot' - 'payslip_finalized_at' - 'updated_at' - 'payroll_revision')
       = (to_jsonb(OLD) - 'payslip_snapshot' - 'payslip_finalized_at' - 'updated_at' - 'payroll_revision') THEN
      RETURN NEW;
    END IF;
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Finalized payroll';
  END IF;

  IF OLD.is_finalized AND NOT NEW.is_finalized THEN
    IF (to_jsonb(NEW) - 'is_finalized' - 'payslip_snapshot' - 'payslip_finalized_at' - 'updated_at' - 'payroll_revision')
       IS DISTINCT FROM (to_jsonb(OLD) - 'is_finalized' - 'payslip_snapshot' - 'payslip_finalized_at' - 'updated_at' - 'payroll_revision') THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'Finalized payroll';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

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
VALUES ('v18-finalized-payroll-reopen', 'Authorized payroll reopen without financial mutation')
ON CONFLICT (version) DO NOTHING;

COMMIT;
