-- v26: Company-scoped payroll advance operation identifiers and atomic idempotent writes.
-- Prerequisites: v25-expense-operation-idempotency, advance_payments.
-- Same operation key + fingerprint replays the stored advance; key reuse with different input is rejected.
-- Preserve payroll_operations and the recovery functions across application rollback.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v26-advance-operation-idempotency') THEN
    RAISE EXCEPTION 'v26-advance-operation-idempotency already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v25-expense-operation-idempotency') THEN
    RAISE EXCEPTION 'v26 requires v25-expense-operation-idempotency';
  END IF;
  IF to_regclass('public.advance_payments') IS NULL THEN
    RAISE EXCEPTION 'v26 requires advance_payments';
  END IF;
END
$gate$;

CREATE TABLE IF NOT EXISTS public.payroll_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id),
  workflow text NOT NULL CHECK (workflow IN ('advance_create')),
  operation_key text NOT NULL,
  request_fingerprint text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
  employee_id uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  advance_id uuid REFERENCES public.advance_payments(id) ON DELETE SET NULL,
  result jsonb,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, workflow, operation_key)
);

CREATE INDEX IF NOT EXISTS idx_payroll_operations_company_status
  ON public.payroll_operations (company_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_payroll_operations_employee_fingerprint
  ON public.payroll_operations (company_id, employee_id, request_fingerprint, updated_at DESC);

ALTER TABLE public.payroll_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payroll_operations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS payroll_operations_deny_direct ON public.payroll_operations;
CREATE POLICY payroll_operations_deny_direct ON public.payroll_operations
  AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
REVOKE ALL ON TABLE public.payroll_operations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.payroll_operations TO service_role;

CREATE OR REPLACE FUNCTION public.lock_payroll_operation_v1(
  p_company_id uuid,
  p_workflow text,
  p_operation_key text,
  p_fingerprint text
) RETURNS public.payroll_operations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  op public.payroll_operations%ROWTYPE;
BEGIN
  IF p_company_id IS NULL THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Company is required';
  END IF;
  IF p_operation_key IS NULL OR length(btrim(p_operation_key)) = 0 THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Operation identifier is required';
  END IF;
  IF p_fingerprint IS NULL OR length(btrim(p_fingerprint)) = 0 THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Operation fingerprint is required';
  END IF;

  INSERT INTO public.payroll_operations (
    company_id, workflow, operation_key, request_fingerprint, status
  ) VALUES (
    p_company_id, p_workflow, btrim(p_operation_key), p_fingerprint, 'pending'
  )
  ON CONFLICT (company_id, workflow, operation_key) DO NOTHING;

  SELECT * INTO op
    FROM public.payroll_operations
    WHERE company_id = p_company_id
      AND workflow = p_workflow
      AND operation_key = btrim(p_operation_key)
    FOR UPDATE;

  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Payroll operation could not be locked';
  END IF;
  IF op.request_fingerprint IS DISTINCT FROM p_fingerprint THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Operation identifier was reused with different input';
  END IF;
  RETURN op;
END;
$$;

CREATE OR REPLACE FUNCTION public.create_advance_payment_idempotent_v1(
  p_company_id uuid,
  p_operation_key text,
  p_fingerprint text,
  p_employee_id uuid,
  p_amount numeric,
  p_date date,
  p_description text,
  p_deduct_month integer,
  p_deduct_year integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  op public.payroll_operations%ROWTYPE;
  saved public.advance_payments%ROWTYPE;
  emp_company uuid;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Advance amount must be positive';
  END IF;

  SELECT company_id INTO emp_company FROM public.employees WHERE id = p_employee_id;
  IF emp_company IS NULL OR emp_company IS DISTINCT FROM p_company_id THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Employee is outside company scope';
  END IF;

  op := public.lock_payroll_operation_v1(
    p_company_id, 'advance_create', p_operation_key, p_fingerprint
  );
  IF op.employee_id IS NOT NULL AND op.employee_id IS DISTINCT FROM p_employee_id THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Operation identifier belongs to a different employee';
  END IF;
  IF op.employee_id IS NULL THEN
    UPDATE public.payroll_operations SET employee_id = p_employee_id, updated_at = now() WHERE id = op.id;
    op.employee_id := p_employee_id;
  END IF;
  IF op.status = 'completed' AND op.result IS NOT NULL THEN
    RETURN op.result;
  END IF;

  INSERT INTO public.advance_payments (
    company_id, employee_id, amount, date, description, deduct_month, deduct_year
  ) VALUES (
    p_company_id, p_employee_id, p_amount, p_date, p_description,
    p_deduct_month, p_deduct_year
  )
  RETURNING * INTO saved;

  UPDATE public.payroll_operations
    SET status = 'completed',
        advance_id = saved.id,
        result = jsonb_build_object('advance', to_jsonb(saved)),
        last_error = NULL,
        updated_at = now()
    WHERE id = op.id;

  RETURN jsonb_build_object('advance', to_jsonb(saved));
END;
$$;

CREATE OR REPLACE FUNCTION public.list_recoverable_payroll_operations_v1(
  p_company_id uuid,
  p_employee_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_company_id IS NULL OR p_employee_id IS NULL THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Company and employee are required';
  END IF;

  RETURN coalesce((
    SELECT jsonb_agg(
      jsonb_build_object(
        'workflow', op.workflow,
        'operation_key', op.operation_key,
        'request_fingerprint', op.request_fingerprint,
        'status', op.status,
        'advance_id', op.advance_id,
        'result', op.result,
        'last_error', op.last_error,
        'updated_at', op.updated_at
      )
      ORDER BY op.updated_at DESC
    )
    FROM public.payroll_operations op
    WHERE op.company_id = p_company_id
      AND op.employee_id = p_employee_id
      AND op.workflow = 'advance_create'
      AND (op.status IN ('pending', 'failed') OR (op.status = 'completed' AND op.advance_id IS NOT NULL))
  ), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION public.lookup_payroll_advance_operations_v1(
  p_company_id uuid,
  p_employee_id uuid,
  p_fingerprint text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_company_id IS NULL OR p_employee_id IS NULL OR p_fingerprint IS NULL THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Company, employee, and fingerprint are required';
  END IF;

  RETURN coalesce((
    SELECT jsonb_agg(
      jsonb_build_object(
        'workflow', op.workflow,
        'operation_key', op.operation_key,
        'request_fingerprint', op.request_fingerprint,
        'status', op.status,
        'advance_id', op.advance_id,
        'result', op.result,
        'last_error', op.last_error,
        'updated_at', op.updated_at
      )
      ORDER BY op.updated_at DESC
    )
    FROM public.payroll_operations op
    WHERE op.company_id = p_company_id
      AND op.employee_id = p_employee_id
      AND op.workflow = 'advance_create'
      AND op.request_fingerprint = p_fingerprint
      AND (op.status <> 'completed' OR op.advance_id IS NOT NULL)
  ), '[]'::jsonb);
END;
$$;

REVOKE ALL ON FUNCTION public.lock_payroll_operation_v1(uuid,text,text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_advance_payment_idempotent_v1(uuid,text,text,uuid,numeric,date,text,integer,integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.list_recoverable_payroll_operations_v1(uuid,uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.lookup_payroll_advance_operations_v1(uuid,uuid,text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.lock_payroll_operation_v1(uuid,text,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_advance_payment_idempotent_v1(uuid,text,text,uuid,numeric,date,text,integer,integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.list_recoverable_payroll_operations_v1(uuid,uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.lookup_payroll_advance_operations_v1(uuid,uuid,text) TO service_role;

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v26-advance-operation-idempotency', 'Durable payroll advance operation identifiers')
ON CONFLICT (version) DO NOTHING;

COMMIT;
