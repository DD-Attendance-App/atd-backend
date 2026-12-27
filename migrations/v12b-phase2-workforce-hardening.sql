-- v12b: Workforce hardening (requires v12). IANA warehouse TZ, ledger idempotency, scheduler leave jobs, transactional leave_cancel.

BEGIN;

DO $gate$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v12-phase2-workforce-management') THEN
    RAISE EXCEPTION 'v12b requires v12-phase2-workforce-management';
  END IF;
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v12b-phase2-workforce-hardening') THEN
    RAISE EXCEPTION 'v12b already applied';
  END IF;
END
$gate$;

ALTER TABLE public.warehouses
  ADD COLUMN IF NOT EXISTS timezone TEXT;

ALTER TABLE public.attendance_requests
  ADD COLUMN IF NOT EXISTS cancels_request_id UUID REFERENCES public.attendance_requests(id) ON DELETE SET NULL;

ALTER TABLE public.leave_ledger_entries
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_leave_ledger_idempotency
  ON public.leave_ledger_entries (employee_id, leave_type_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

ALTER TABLE public.leave_types
  ADD COLUMN IF NOT EXISTS carry_forward_enabled BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.automation_job_runs DROP CONSTRAINT IF EXISTS automation_job_runs_job_type_check;
ALTER TABLE public.automation_job_runs ADD CONSTRAINT automation_job_runs_job_type_check
  CHECK (job_type IN ('auto_mark', 'reminders', 'leave_accrual', 'leave_carry_forward', 'leave_expiry'));

CREATE OR REPLACE FUNCTION public.claim_automation_job(
  p_company uuid, p_job_type text, p_run_key text
) RETURNS uuid
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE job_id uuid;
BEGIN
  IF p_company IS NULL OR p_job_type IS NULL OR p_run_key IS NULL
     OR p_job_type NOT IN ('auto_mark','reminders','leave_accrual','leave_carry_forward','leave_expiry')
  THEN RAISE EXCEPTION 'invalid job claim'; END IF;

  INSERT INTO public.automation_job_runs (company_id, job_type, run_key, status, started_at)
  VALUES (p_company, p_job_type, p_run_key, 'running', NOW())
  ON CONFLICT (company_id, job_type, run_key) DO UPDATE
    SET status = 'running', started_at = NOW(), finished_at = NULL, result = '{}'::jsonb
    WHERE automation_job_runs.status IN ('failed')
       OR (automation_job_runs.status = 'running'
           AND automation_job_runs.started_at < NOW() - INTERVAL '30 minutes')
  RETURNING id INTO job_id;

  RETURN job_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.post_leave_ledger_v1(
  p_company UUID, p_employee UUID, p_leave_type UUID, p_effective DATE,
  p_delta NUMERIC, p_kind TEXT, p_request UUID, p_note TEXT, p_actor UUID,
  p_idempotency_key TEXT DEFAULT NULL
) RETURNS UUID
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  lid UUID;
  lt public.leave_types%ROWTYPE;
  new_bal NUMERIC;
BEGIN
  IF p_idempotency_key IS NOT NULL THEN
    SELECT id INTO lid FROM public.leave_ledger_entries
      WHERE employee_id = p_employee AND leave_type_id = p_leave_type
        AND idempotency_key = p_idempotency_key;
    IF FOUND THEN RETURN lid; END IF;
  END IF;

  SELECT * INTO lt FROM public.leave_types
    WHERE id = p_leave_type AND company_id = p_company AND is_active FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Leave type unavailable'; END IF;

  IF lt.counts_against_balance AND p_delta < 0 THEN
    INSERT INTO public.leave_balances (company_id, employee_id, leave_type_id, balance_days, as_of_date, updated_at)
      VALUES (p_company, p_employee, p_leave_type, 0, p_effective, now())
      ON CONFLICT (employee_id, leave_type_id) DO NOTHING;
    PERFORM 1 FROM public.leave_balances
      WHERE employee_id = p_employee AND leave_type_id = p_leave_type FOR UPDATE;
  END IF;

  INSERT INTO public.leave_ledger_entries (
    company_id, employee_id, leave_type_id, effective_date, delta_days, entry_kind,
    attendance_request_id, note, created_by, idempotency_key
  ) VALUES (
    p_company, p_employee, p_leave_type, p_effective, p_delta, p_kind,
    p_request, p_note, p_actor, p_idempotency_key
  ) RETURNING id INTO lid;

  IF lt.counts_against_balance THEN
    INSERT INTO public.leave_balances (company_id, employee_id, leave_type_id, balance_days, as_of_date, updated_at)
      VALUES (p_company, p_employee, p_leave_type, p_delta, p_effective, now())
      ON CONFLICT (employee_id, leave_type_id) DO UPDATE
        SET balance_days = leave_balances.balance_days + EXCLUDED.balance_days,
            as_of_date = GREATEST(leave_balances.as_of_date, p_effective),
            updated_at = now();
    SELECT balance_days INTO new_bal FROM public.leave_balances
      WHERE employee_id = p_employee AND leave_type_id = p_leave_type;
    IF new_bal < -0.001 THEN
      RAISE EXCEPTION 'Insufficient leave balance' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN lid;
END;
$$;

-- Review RPC: transactional leave_cancel restores marks from expected snapshot; ledger credit.
CREATE OR REPLACE FUNCTION public.review_attendance_request_v1(
  p_request uuid, p_company uuid, p_warehouses uuid[], p_reviewer uuid,
  p_decision text, p_note text, p_expected jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  req public.attendance_requests%ROWTYPE;
  emp public.employees%ROWTYPE;
  co public.companies%ROWTYPE;
  wfp public.workforce_policy_versions%ROWTYPE;
  previous public.attendance_records%ROWTYPE;
  saved public.attendance_records%ROWTYPE;
  platform boolean;
  last_day date;
  day_key date;
  target text;
  restore_status text;
  hours numeric;
  seen jsonb;
  applied int := 0;
  cancel_applied int := 0;
  deleted int;
  i int;
  leave_units numeric;
  wfp_found boolean := false;
  orig_leave public.attendance_requests%ROWTYPE;
BEGIN
  IF p_decision NOT IN ('approved', 'rejected') OR p_request IS NULL OR p_company IS NULL
     OR p_reviewer IS NULL OR p_expected IS NULL
  THEN RAISE EXCEPTION 'Invalid review'; END IF;

  SET LOCAL lock_timeout = '3s';
  LOCK TABLE public.attendance_records IN ROW EXCLUSIVE MODE;
  LOCK TABLE public.attendance_requests IN ROW EXCLUSIVE MODE;
  LOCK TABLE public.monthly_salary IN ROW EXCLUSIVE MODE;
  LOCK TABLE public.leave_balances IN ROW EXCLUSIVE MODE;

  IF current_setting('transaction_isolation') <> 'read committed'
    OR to_regprocedure('public.save_attendance_day_v1(uuid,uuid[],date,jsonb)') IS NULL
    OR NOT EXISTS (
      SELECT FROM pg_trigger WHERE tgrelid = 'public.attendance_records'::regclass
        AND tgname = 'rotate_attendance_revision_v1' AND NOT tgisinternal
        AND tgenabled IN ('O','A'))
  THEN RAISE SQLSTATE 'PT503' USING MESSAGE = 'Request review prerequisites unavailable'; END IF;

  SELECT * INTO req FROM public.attendance_requests
    WHERE id = p_request AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Request changed'; END IF;

  SELECT * INTO emp FROM public.employees WHERE id = req.employee_id FOR SHARE;
  SELECT * INTO co FROM public.companies WHERE id = p_company FOR SHARE;
  IF NOT FOUND OR emp.company_id IS DISTINCT FROM p_company
    OR (p_warehouses IS NOT NULL AND (emp.warehouse_id IS NULL OR emp.warehouse_id <> ALL (p_warehouses)))
  THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Employee unavailable'; END IF;

  SELECT COALESCE(u.is_super_admin, false) OR u.role IN ('super_admin', 'platform_super_admin')
    INTO platform FROM public.user_profiles u WHERE u.id = p_reviewer AND u.is_active
      AND (u.is_super_admin IS TRUE OR u.role <> 'employee') FOR SHARE;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Reviewer unavailable'; END IF;
  PERFORM 1 FROM public.companies WHERE id = p_company AND status IN ('active','trial') FOR SHARE;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Company unavailable'; END IF;
  IF emp.warehouse_id IS NOT NULL THEN
    PERFORM 1 FROM public.warehouses WHERE id = emp.warehouse_id AND company_id = p_company FOR SHARE;
    IF NOT FOUND THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Warehouse unavailable'; END IF;
  END IF;
  IF platform IS NOT TRUE THEN
    PERFORM 1 FROM public.company_members
      WHERE user_id = p_reviewer AND company_id = p_company AND is_active
        AND role IN ('owner','admin','manager') FOR SHARE;
    IF NOT FOUND THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Company access changed'; END IF;
    PERFORM 1 FROM public.warehouse_members
      WHERE user_id = p_reviewer AND warehouse_id = emp.warehouse_id FOR SHARE;
    IF NOT FOUND THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Warehouse access changed'; END IF;
  END IF;

  last_day := coalesce(req.date_to, req.date_from);
  IF req.status IS DISTINCT FROM 'pending' OR last_day < req.date_from
    OR req.date_from IS NULL OR req.date_from < emp.joining_date OR emp.joining_date IS NULL
    OR req.request_type NOT IN ('leave', 'half_day', 'ot_claim', 'correction', 'self_mark', 'leave_cancel')
    OR (p_expected - 'marks') IS DISTINCT FROM jsonb_build_object(
      'id', req.id, 'employee_id', req.employee_id, 'warehouse_id', emp.warehouse_id,
      'request_type', req.request_type, 'date_from', req.date_from, 'date_to', req.date_to,
      'requested_status', req.requested_status, 'ot_hours', req.ot_hours, 'reason', req.reason,
      'leave_type_id', req.leave_type_id, 'leave_days', req.leave_days,
      'cancels_request_id', req.cancels_request_id)
  THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Request changed'; END IF;

  IF co.workforce_management_enabled IS TRUE THEN
    SELECT * INTO wfp FROM public.workforce_policy_versions w
      WHERE w.company_id = p_company AND w.effective_from <= req.date_from
        AND (w.effective_to IS NULL OR w.effective_to >= req.date_from)
      ORDER BY w.effective_from DESC LIMIT 1;
    wfp_found := FOUND;
  END IF;

  IF p_decision = 'approved' THEN
    IF req.request_type = 'leave_cancel' THEN
      IF req.cancels_request_id IS NOT NULL THEN
        SELECT * INTO orig_leave FROM public.attendance_requests
          WHERE id = req.cancels_request_id AND employee_id = emp.id AND company_id = p_company
            AND status = 'approved' FOR SHARE;
        IF NOT FOUND THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Original leave request unavailable'; END IF;
      END IF;

      FOR i IN 0..(last_day - req.date_from) LOOP
        day_key := req.date_from + i;
        IF day_key < emp.joining_date THEN CONTINUE; END IF;
        IF EXISTS (SELECT FROM public.monthly_salary m WHERE m.employee_id = emp.id AND m.is_finalized
          AND m.month = extract(month FROM day_key) AND m.year = extract(year FROM day_key))
        THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Finalized payroll'; END IF;

        seen := p_expected->'marks'->to_char(day_key, 'YYYY-MM-DD');
        SELECT * INTO previous FROM public.attendance_records
          WHERE employee_id = emp.id AND date = day_key FOR UPDATE;
        IF FOUND AND previous.company_id IS DISTINCT FROM p_company THEN
          RAISE SQLSTATE 'PT409' USING MESSAGE = 'Mark changed';
        END IF;

        IF seen IS NULL THEN
          IF FOUND THEN
            IF seen IS DISTINCT FROM jsonb_build_object(
              'revision', previous.revision, 'status', previous.status, 'ot_hours', previous.ot_hours)
            THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Mark changed'; END IF;
            DELETE FROM public.attendance_records
              WHERE employee_id = emp.id AND company_id = p_company AND date = day_key
              AND revision = previous.revision;
            GET DIAGNOSTICS deleted = ROW_COUNT;
            IF deleted <> 1 THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Attendance restore not confirmed'; END IF;
          END IF;
        ELSE
          IF FOUND THEN
            IF seen IS DISTINCT FROM jsonb_build_object(
              'revision', previous.revision, 'status', previous.status, 'ot_hours', previous.ot_hours)
            THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Mark changed'; END IF;
          ELSIF seen->>'status' IS NULL THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'Mark cleared';
          END IF;
          restore_status := seen->>'status';
          hours := COALESCE((seen->>'ot_hours')::numeric, previous.ot_hours);
          IF NOT FOUND THEN
            INSERT INTO public.attendance_records(company_id, employee_id, date, month, year, status, ot_hours)
              VALUES (p_company, emp.id, day_key, extract(month FROM day_key)::int,
                      extract(year FROM day_key)::int, restore_status, hours)
              RETURNING * INTO saved;
          ELSE
            UPDATE public.attendance_records SET status = restore_status, ot_hours = hours
              WHERE employee_id = emp.id AND company_id = p_company AND date = day_key
                AND revision = previous.revision RETURNING * INTO saved;
          END IF;
          IF NOT FOUND OR saved.revision IS NULL
            OR saved.status IS DISTINCT FROM restore_status
          THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Attendance restore not confirmed'; END IF;
        END IF;
        cancel_applied := cancel_applied + 1;
      END LOOP;
      applied := cancel_applied;

      IF co.workforce_management_enabled AND wfp_found AND wfp.leave_balance_enabled
         AND req.leave_type_id IS NOT NULL AND wfp.auto_deduct_leave_on_approval
      THEN
        leave_units := coalesce(req.leave_days, last_day - req.date_from + 1);
        PERFORM public.post_leave_ledger_v1(
          p_company, emp.id, req.leave_type_id, req.date_from, leave_units, 'cancellation',
          req.id, p_note, p_reviewer, 'cancel:' || req.id::text);
      END IF;
    ELSE
      target := coalesce(nullif(btrim(req.requested_status), ''),
        CASE req.request_type
          WHEN 'leave' THEN 'L'
          WHEN 'half_day' THEN 'H'
          WHEN 'ot_claim' THEN 'OT'
          WHEN 'self_mark' THEN 'P'
        END);
      PERFORM 1 FROM public.attendance_settings
        WHERE company_id = p_company AND code = target AND is_active FOR SHARE;
      IF NOT FOUND THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Attendance code unavailable'; END IF;
      IF req.request_type <> 'correction' AND EXISTS (SELECT FROM public.attendance_requests a WHERE a.employee_id = emp.id
        AND a.id <> p_request AND a.status = 'approved' AND a.date_from <= last_day
        AND coalesce(a.date_to, a.date_from) >= req.date_from)
      THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Approved request overlaps'; END IF;

      IF req.request_type IN ('leave', 'half_day') AND req.leave_type_id IS NOT NULL
         AND co.workforce_management_enabled AND wfp_found AND wfp.leave_balance_enabled
         AND wfp.auto_deduct_leave_on_approval
      THEN
        leave_units := coalesce(req.leave_days,
          CASE WHEN req.request_type = 'half_day' THEN 0.5 ELSE (last_day - req.date_from + 1)::numeric END);
        PERFORM 1 FROM public.leave_balances
          WHERE employee_id = emp.id AND leave_type_id = req.leave_type_id FOR UPDATE;
        PERFORM public.post_leave_ledger_v1(
          p_company, emp.id, req.leave_type_id, req.date_from, -leave_units, 'usage',
          req.id, p_note, p_reviewer, NULL);
      END IF;

      FOR i IN 0..(last_day - req.date_from) LOOP
        day_key := req.date_from + i;
        IF day_key < emp.joining_date THEN
          RAISE SQLSTATE 'PT409' USING MESSAGE = 'Date before joining';
        END IF;
        IF EXISTS (SELECT FROM public.monthly_salary m WHERE m.employee_id = emp.id AND m.is_finalized
          AND m.month = extract(month FROM day_key) AND m.year = extract(year FROM day_key))
        THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Finalized payroll'; END IF;

        seen := p_expected->'marks'->to_char(day_key, 'YYYY-MM-DD');
        SELECT * INTO previous FROM public.attendance_records
          WHERE employee_id = emp.id AND date = day_key FOR UPDATE;
        IF FOUND THEN
          IF previous.company_id IS DISTINCT FROM p_company OR seen IS DISTINCT FROM
            jsonb_build_object('revision', previous.revision, 'status', previous.status, 'ot_hours', previous.ot_hours)
          THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Mark changed'; END IF;
        ELSIF seen IS NOT NULL THEN
          RAISE SQLSTATE 'PT409' USING MESSAGE = 'Mark cleared';
        END IF;

        hours := CASE WHEN req.request_type = 'ot_claim' AND req.ot_hours IS NOT NULL
                      THEN req.ot_hours ELSE previous.ot_hours END;
        IF seen IS NULL THEN
          INSERT INTO public.attendance_records(company_id, employee_id, date, month, year, status, ot_hours)
            VALUES (p_company, emp.id, day_key, extract(month FROM day_key)::int,
                    extract(year FROM day_key)::int, target, hours)
            ON CONFLICT (employee_id, date) DO NOTHING RETURNING * INTO saved;
        ELSE
          UPDATE public.attendance_records SET status = target, ot_hours = hours
            WHERE employee_id = emp.id AND company_id = p_company AND date = day_key
              AND revision = previous.revision RETURNING * INTO saved;
        END IF;
        IF NOT FOUND OR saved.revision IS NULL OR saved.revision IS NOT DISTINCT FROM previous.revision
          OR saved.employee_id IS DISTINCT FROM emp.id OR saved.company_id IS DISTINCT FROM p_company
          OR saved.date IS DISTINCT FROM day_key OR saved.month <> extract(month FROM day_key)
          OR saved.year <> extract(year FROM day_key) OR saved.status IS DISTINCT FROM target
          OR saved.ot_hours IS DISTINCT FROM hours OR saved.notes IS DISTINCT FROM previous.notes
          OR saved.marked_by IS DISTINCT FROM previous.marked_by
        THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Attendance write not confirmed'; END IF;
        applied := applied + 1;
      END LOOP;
      IF applied <> last_day - req.date_from + 1 THEN RAISE EXCEPTION 'Incomplete attendance'; END IF;
    END IF;
  END IF;

  UPDATE public.attendance_requests
    SET status = p_decision, reviewed_by = p_reviewer, reviewed_at = clock_timestamp(), review_note = p_note
    WHERE id = p_request AND company_id = p_company AND employee_id = emp.id AND status = 'pending'
    RETURNING * INTO req;
  IF NOT FOUND OR req.status IS DISTINCT FROM p_decision OR req.reviewed_at IS NULL
    OR req.reviewed_by IS DISTINCT FROM p_reviewer OR req.review_note IS DISTINCT FROM p_note
  THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Decision not confirmed'; END IF;

  RETURN jsonb_build_object('request_id', req.id, 'status', req.status, 'reviewed_by', req.reviewed_by,
                            'reviewed_at', req.reviewed_at, 'applied', applied);
END;
$$;

GRANT EXECUTE ON FUNCTION public.post_leave_ledger_v1(uuid,uuid,uuid,date,numeric,text,uuid,text,uuid,text) TO service_role;

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v12b-phase2-workforce-hardening', 'TZ, ledger locks, leave_cancel restore, scheduler leave jobs')
ON CONFLICT (version) DO NOTHING;

COMMIT;