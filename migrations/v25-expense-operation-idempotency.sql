-- v25: Company-scoped expense operation identifiers and atomic idempotent writes.
-- Prerequisites: v24-employee-change-revoke, expense_trips, expense_funds.
-- Repeating the same operation key with the same fingerprint returns the stored result.
-- Reusing a key with different input is rejected.
-- Trip and fund writes commit with their operation records.
-- Rollback: restore the previous API, then drop the functions and table after backing up rows.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v25-expense-operation-idempotency') THEN
    RAISE EXCEPTION 'v25-expense-operation-idempotency already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v24-employee-change-revoke') THEN
    RAISE EXCEPTION 'v25 requires v24-employee-change-revoke';
  END IF;
  IF to_regclass('public.expense_trips') IS NULL OR to_regclass('public.expense_funds') IS NULL THEN
    RAISE EXCEPTION 'v25 requires expense_trips and expense_funds';
  END IF;
END
$gate$;

CREATE TABLE IF NOT EXISTS public.expense_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id),
  workflow text NOT NULL CHECK (workflow IN ('trip_create', 'fund_entry', 'proof_upload')),
  operation_key text NOT NULL,
  parent_key text,
  request_fingerprint text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
  trip_id uuid REFERENCES public.expense_trips(id) ON DELETE SET NULL,
  fund_id uuid,
  expects_fund boolean NOT NULL DEFAULT false,
  result jsonb,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, workflow, operation_key)
);

CREATE INDEX IF NOT EXISTS idx_expense_operations_company_status
  ON public.expense_operations (company_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_expense_operations_parent
  ON public.expense_operations (company_id, parent_key);

ALTER TABLE public.expense_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.expense_operations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS expense_operations_deny_direct ON public.expense_operations;
CREATE POLICY expense_operations_deny_direct ON public.expense_operations
  AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
REVOKE ALL ON TABLE public.expense_operations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.expense_operations TO service_role;

CREATE OR REPLACE FUNCTION public.lock_expense_operation_v1(
  p_company_id uuid,
  p_workflow text,
  p_operation_key text,
  p_fingerprint text,
  p_parent_key text,
  p_trip_id uuid,
  p_expects_fund boolean
) RETURNS public.expense_operations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  op public.expense_operations%ROWTYPE;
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

  INSERT INTO public.expense_operations (
    company_id, workflow, operation_key, parent_key, request_fingerprint,
    status, trip_id, expects_fund
  ) VALUES (
    p_company_id, p_workflow, btrim(p_operation_key), NULLIF(btrim(coalesce(p_parent_key, '')), ''),
    p_fingerprint, 'pending', p_trip_id, coalesce(p_expects_fund, false)
  )
  ON CONFLICT (company_id, workflow, operation_key) DO NOTHING;

  SELECT * INTO op
    FROM public.expense_operations
    WHERE company_id = p_company_id
      AND workflow = p_workflow
      AND operation_key = btrim(p_operation_key)
    FOR UPDATE;

  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Expense operation could not be locked';
  END IF;
  IF op.request_fingerprint IS DISTINCT FROM p_fingerprint THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Operation identifier was reused with different input';
  END IF;
  RETURN op;
END;
$$;

CREATE OR REPLACE FUNCTION public.create_expense_trip_idempotent_v1(
  p_company_id uuid,
  p_operation_key text,
  p_fingerprint text,
  p_employee_id uuid,
  p_category text,
  p_title text,
  p_location text,
  p_start_date date,
  p_end_date date,
  p_notes text,
  p_created_by_name text,
  p_expects_fund boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  op public.expense_operations%ROWTYPE;
  saved public.expense_trips%ROWTYPE;
  emp_company uuid;
BEGIN
  SELECT company_id INTO emp_company FROM public.employees WHERE id = p_employee_id;
  IF emp_company IS NULL OR emp_company IS DISTINCT FROM p_company_id THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Employee is outside company scope';
  END IF;

  op := public.lock_expense_operation_v1(
    p_company_id, 'trip_create', p_operation_key, p_fingerprint, NULL, NULL, p_expects_fund
  );
  IF op.status = 'completed' THEN
    RETURN op.result;
  END IF;

  INSERT INTO public.expense_trips (
    employee_id, company_id, category, title, location, start_date, end_date,
    notes, created_by_name, status
  ) VALUES (
    p_employee_id, p_company_id, coalesce(p_category, 'trip'), btrim(p_title),
    p_location, p_start_date, p_end_date, p_notes, p_created_by_name, 'open'
  )
  RETURNING * INTO saved;

  UPDATE public.expense_operations
    SET status = 'completed',
        trip_id = saved.id,
        expects_fund = coalesce(p_expects_fund, false),
        result = jsonb_build_object('trip', to_jsonb(saved)),
        last_error = NULL,
        updated_at = now()
    WHERE id = op.id;

  RETURN jsonb_build_object('trip', to_jsonb(saved));
END;
$$;

CREATE OR REPLACE FUNCTION public.create_expense_fund_idempotent_v1(
  p_company_id uuid,
  p_operation_key text,
  p_fingerprint text,
  p_trip_id uuid,
  p_amount numeric,
  p_given_date date,
  p_given_by text,
  p_notes text,
  p_payment_method text,
  p_proof_url text,
  p_proof_name text,
  p_parent_key text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  op public.expense_operations%ROWTYPE;
  trip public.expense_trips%ROWTYPE;
  saved public.expense_funds%ROWTYPE;
BEGIN
  SELECT * INTO trip FROM public.expense_trips WHERE id = p_trip_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT404' USING MESSAGE = 'Trip not found';
  END IF;
  IF trip.company_id IS DISTINCT FROM p_company_id THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Trip is outside company scope';
  END IF;
  IF trip.status IS DISTINCT FROM 'open' THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Trip is not open — reopen to add given cash';
  END IF;

  op := public.lock_expense_operation_v1(
    p_company_id, 'fund_entry', p_operation_key, p_fingerprint, p_parent_key, p_trip_id, false
  );
  IF op.status = 'completed' THEN
    RETURN op.result;
  END IF;

  INSERT INTO public.expense_funds (
    trip_id, amount, given_date, given_by, notes, payment_method, proof_url, proof_name
  ) VALUES (
    p_trip_id, p_amount, coalesce(p_given_date, CURRENT_DATE), btrim(p_given_by),
    p_notes, coalesce(p_payment_method, 'cash'), p_proof_url, p_proof_name
  )
  RETURNING * INTO saved;

  UPDATE public.expense_operations
    SET status = 'completed',
        trip_id = p_trip_id,
        fund_id = saved.id,
        result = jsonb_build_object('fund', to_jsonb(saved)),
        last_error = NULL,
        updated_at = now()
    WHERE id = op.id;

  RETURN jsonb_build_object('fund', to_jsonb(saved));
END;
$$;

CREATE OR REPLACE FUNCTION public.begin_expense_proof_v1(
  p_company_id uuid,
  p_operation_key text,
  p_fingerprint text,
  p_trip_id uuid,
  p_parent_key text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  op public.expense_operations%ROWTYPE;
  trip public.expense_trips%ROWTYPE;
BEGIN
  SELECT * INTO trip FROM public.expense_trips WHERE id = p_trip_id;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT404' USING MESSAGE = 'Trip not found';
  END IF;
  IF trip.company_id IS DISTINCT FROM p_company_id THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Trip is outside company scope';
  END IF;

  op := public.lock_expense_operation_v1(
    p_company_id, 'proof_upload', p_operation_key, p_fingerprint, p_parent_key, p_trip_id, false
  );
  RETURN jsonb_build_object(
    'status', op.status,
    'result', op.result,
    'trip_id', op.trip_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_expense_proof_v1(
  p_company_id uuid,
  p_operation_key text,
  p_fingerprint text,
  p_result jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  op public.expense_operations%ROWTYPE;
BEGIN
  SELECT * INTO op
    FROM public.expense_operations
    WHERE company_id = p_company_id
      AND workflow = 'proof_upload'
      AND operation_key = btrim(p_operation_key)
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT404' USING MESSAGE = 'Proof operation not found';
  END IF;
  IF op.request_fingerprint IS DISTINCT FROM p_fingerprint THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Operation identifier was reused with different input';
  END IF;
  IF op.status = 'completed' THEN
    RETURN op.result;
  END IF;

  UPDATE public.expense_operations
    SET status = 'completed',
        result = p_result,
        last_error = NULL,
        updated_at = now()
    WHERE id = op.id;

  RETURN p_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.list_recoverable_expense_operations_v1(
  p_company_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_company_id IS NULL THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Company is required';
  END IF;

  RETURN coalesce((
    SELECT jsonb_agg(to_jsonb(op) ORDER BY op.updated_at DESC)
    FROM public.expense_operations op
    WHERE op.company_id = p_company_id
      AND (
        op.status = 'pending'
        OR (
          op.workflow = 'trip_create'
          AND op.status = 'completed'
          AND op.expects_fund
          AND NOT EXISTS (
            SELECT 1
            FROM public.expense_operations child
            WHERE child.company_id = op.company_id
              AND child.workflow = 'fund_entry'
              AND child.parent_key = op.operation_key
              AND child.status = 'completed'
          )
        )
      )
  ), '[]'::jsonb);
END;
$$;

REVOKE ALL ON FUNCTION public.lock_expense_operation_v1(uuid,text,text,text,text,uuid,boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_expense_trip_idempotent_v1(uuid,text,text,uuid,text,text,text,date,date,text,text,boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_expense_fund_idempotent_v1(uuid,text,text,uuid,numeric,date,text,text,text,text,text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.begin_expense_proof_v1(uuid,text,text,uuid,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.complete_expense_proof_v1(uuid,text,text,jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.list_recoverable_expense_operations_v1(uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.lock_expense_operation_v1(uuid,text,text,text,text,uuid,boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_expense_trip_idempotent_v1(uuid,text,text,uuid,text,text,text,date,date,text,text,boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_expense_fund_idempotent_v1(uuid,text,text,uuid,numeric,date,text,text,text,text,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.begin_expense_proof_v1(uuid,text,text,uuid,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_expense_proof_v1(uuid,text,text,jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.list_recoverable_expense_operations_v1(uuid) TO service_role;

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v25-expense-operation-idempotency', 'Durable expense trip, fund, and proof operation identifiers')
ON CONFLICT (version) DO NOTHING;

COMMIT;
