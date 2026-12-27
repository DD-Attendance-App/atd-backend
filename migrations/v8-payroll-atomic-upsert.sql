-- v8: Atomic employee base salary + monthly_salary upsert (single transaction).
-- Requires v7c (salary_working_days on companies) for per-day rate when base salary changes.

BEGIN;

CREATE OR REPLACE FUNCTION public.upsert_payroll_month_v1(
  p_company_id uuid,
  p_employee_id uuid,
  p_month int,
  p_year int,
  p_extra_work numeric,
  p_other_deductions numeric,
  p_paid_amount numeric,
  p_is_finalized boolean,
  p_row jsonb,
  p_employee_monthly_salary numeric DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  emp public.employees%ROWTYPE;
  divisor numeric;
  per_day numeric;
  saved public.monthly_salary%ROWTYPE;
BEGIN
  PERFORM 1 FROM public.companies WHERE id = p_company_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Company not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO emp FROM public.employees
    WHERE id = p_employee_id AND company_id = p_company_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Employee not found' USING ERRCODE = 'P0002';
  END IF;

  IF p_employee_monthly_salary IS NOT NULL
     AND abs(p_employee_monthly_salary - emp.monthly_salary) > 0.001 THEN
    SELECT coalesce(nullif(salary_working_days, 0), 26) INTO divisor FROM companies WHERE id = p_company_id;
    per_day := round((p_employee_monthly_salary / divisor)::numeric, 2);
    UPDATE public.employees
      SET monthly_salary = p_employee_monthly_salary, per_day_rate = per_day, updated_at = now()
      WHERE id = p_employee_id AND company_id = p_company_id;
  END IF;

  INSERT INTO public.monthly_salary AS ms (
    employee_id, company_id, month, year,
    total_working_days, present_days, absent_days, half_days, extra_days,
    base_salary, per_day_rate, absent_deduction, halfday_deduction, ot_amount,
    extra_work_amount, advance_total, other_deductions, gross_earning,
    payable_amount, paid_amount, balance_amount, is_finalized, updated_at
  ) VALUES (
    p_employee_id, p_company_id, p_month, p_year,
    (p_row->>'total_working_days')::numeric,
    (p_row->>'present_days')::numeric,
    (p_row->>'absent_days')::numeric,
    (p_row->>'half_days')::numeric,
    (p_row->>'extra_days')::numeric,
    (p_row->>'base_salary')::numeric,
    (p_row->>'per_day_rate')::numeric,
    (p_row->>'absent_deduction')::numeric,
    (p_row->>'halfday_deduction')::numeric,
    (p_row->>'ot_amount')::numeric,
    p_extra_work, (p_row->>'advance_total')::numeric, p_other_deductions,
    (p_row->>'gross_earning')::numeric,
    (p_row->>'payable_amount')::numeric,
    p_paid_amount,
    (p_row->>'balance_amount')::numeric,
    p_is_finalized, now()
  )
  ON CONFLICT (employee_id, month, year) DO UPDATE SET
    company_id = EXCLUDED.company_id,
    total_working_days = EXCLUDED.total_working_days,
    present_days = EXCLUDED.present_days,
    absent_days = EXCLUDED.absent_days,
    half_days = EXCLUDED.half_days,
    extra_days = EXCLUDED.extra_days,
    base_salary = EXCLUDED.base_salary,
    per_day_rate = EXCLUDED.per_day_rate,
    absent_deduction = EXCLUDED.absent_deduction,
    halfday_deduction = EXCLUDED.halfday_deduction,
    ot_amount = EXCLUDED.ot_amount,
    extra_work_amount = EXCLUDED.extra_work_amount,
    advance_total = EXCLUDED.advance_total,
    other_deductions = EXCLUDED.other_deductions,
    gross_earning = EXCLUDED.gross_earning,
    payable_amount = EXCLUDED.payable_amount,
    paid_amount = EXCLUDED.paid_amount,
    balance_amount = EXCLUDED.balance_amount,
    is_finalized = EXCLUDED.is_finalized,
    updated_at = now()
  RETURNING * INTO saved;

  RETURN to_jsonb(saved);
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_payroll_month_v1(uuid,uuid,int,int,numeric,numeric,numeric,boolean,jsonb,numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.upsert_payroll_month_v1(uuid,uuid,int,int,numeric,numeric,numeric,boolean,jsonb,numeric) TO service_role;

INSERT INTO atd_schema_version (version, notes)
VALUES ('v8-payroll-atomic-upsert', 'upsert_payroll_month_v1 RPC for atomic payroll save')
ON CONFLICT (version) DO NOTHING;

COMMIT;