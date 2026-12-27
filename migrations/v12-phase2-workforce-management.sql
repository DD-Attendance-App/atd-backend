-- v12: Phase 2 workforce — shifts, work hours, leave ledger, overtime (all opt-in per company).
-- Prerequisites: v9, v10, v11 recorded. Does not alter attendance codes or payroll formulas by default.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v12-phase2-workforce-management') THEN
    RAISE EXCEPTION 'v12-phase2-workforce-management already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v10-phase1-attendance-automation') THEN
    RAISE EXCEPTION 'v12 requires v10-phase1-attendance-automation';
  END IF;
END
$gate$;

-- Master toggle: when false, shift/leave/OT features are ignored (legacy behavior).
ALTER TABLE public.companies
  ADD COLUMN IF NOT EXISTS workforce_management_enabled BOOLEAN NOT NULL DEFAULT FALSE;

-- Versioned workforce policy (effective dating for grace / sub-features).
CREATE TABLE IF NOT EXISTS public.workforce_policy_versions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  effective_from    DATE NOT NULL,
  effective_to      DATE,
  shift_scheduling_enabled            BOOLEAN NOT NULL DEFAULT FALSE,
  work_hours_from_checkin_enabled     BOOLEAN NOT NULL DEFAULT FALSE,
  late_early_detection_enabled        BOOLEAN NOT NULL DEFAULT FALSE,
  leave_balance_enabled               BOOLEAN NOT NULL DEFAULT FALSE,
  overtime_workflow_enabled           BOOLEAN NOT NULL DEFAULT FALSE,
  default_late_grace_minutes          INT NOT NULL DEFAULT 10,
  default_early_grace_minutes         INT NOT NULL DEFAULT 10,
  missing_checkout_policy             TEXT NOT NULL DEFAULT 'flag_admin'
    CHECK (missing_checkout_policy IN ('none', 'auto_close_shift_end', 'flag_admin')),
  overtime_payroll_mode               TEXT NOT NULL DEFAULT 'legacy_status'
    CHECK (overtime_payroll_mode IN ('legacy_status', 'hours_on_record', 'hours_bonus')),
  overtime_hourly_rate                NUMERIC(12,2),
  overtime_requires_approval          BOOLEAN NOT NULL DEFAULT TRUE,
  auto_deduct_leave_on_approval       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, effective_from)
);

CREATE INDEX IF NOT EXISTS idx_workforce_policy_company_dates
  ON public.workforce_policy_versions (company_id, effective_from DESC);

-- Shift templates (local times; crosses_midnight for overnight).
CREATE TABLE IF NOT EXISTS public.shift_templates (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  name                TEXT NOT NULL,
  code                TEXT,
  start_local         TIME NOT NULL,
  end_local           TIME NOT NULL,
  crosses_midnight    BOOLEAN NOT NULL DEFAULT FALSE,
  paid_break_minutes  INT NOT NULL DEFAULT 0 CHECK (paid_break_minutes >= 0),
  unpaid_break_minutes INT NOT NULL DEFAULT 0 CHECK (unpaid_break_minutes >= 0),
  late_grace_minutes  INT,
  early_grace_minutes INT,
  expected_work_minutes INT NOT NULL DEFAULT 480 CHECK (expected_work_minutes > 0),
  effective_from      DATE NOT NULL DEFAULT CURRENT_DATE,
  effective_to        DATE,
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order          INT NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_shift_templates_company
  ON public.shift_templates (company_id, is_active, effective_from DESC);

-- Assignments: company default, warehouse, or employee (employee wins over warehouse over company).
CREATE TABLE IF NOT EXISTS public.shift_assignments (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  shift_template_id   UUID NOT NULL REFERENCES public.shift_templates(id) ON DELETE CASCADE,
  scope               TEXT NOT NULL CHECK (scope IN ('company', 'warehouse', 'employee')),
  warehouse_id        UUID REFERENCES public.warehouses(id) ON DELETE CASCADE,
  employee_id         UUID REFERENCES public.employees(id) ON DELETE CASCADE,
  effective_from      DATE NOT NULL DEFAULT CURRENT_DATE,
  effective_to        DATE,
  priority            INT NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (scope = 'company' AND warehouse_id IS NULL AND employee_id IS NULL)
    OR (scope = 'warehouse' AND warehouse_id IS NOT NULL AND employee_id IS NULL)
    OR (scope = 'employee' AND employee_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_shift_assign_company
  ON public.shift_assignments (company_id, effective_from DESC);

-- Extend punches with computed metrics (nullable when feature off).
ALTER TABLE public.attendance_check_ins
  ADD COLUMN IF NOT EXISTS shift_template_id UUID REFERENCES public.shift_templates(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS work_minutes INT,
  ADD COLUMN IF NOT EXISTS late_minutes INT,
  ADD COLUMN IF NOT EXISTS early_leave_minutes INT,
  ADD COLUMN IF NOT EXISTS overtime_minutes INT,
  ADD COLUMN IF NOT EXISTS missing_checkout BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS metrics_computed_at TIMESTAMPTZ;

-- Leave types (configurable; maps to attendance code, default L).
CREATE TABLE IF NOT EXISTS public.leave_types (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  code                TEXT NOT NULL,
  label               TEXT NOT NULL,
  attendance_code     TEXT NOT NULL DEFAULT 'L',
  is_paid             BOOLEAN NOT NULL DEFAULT TRUE,
  counts_against_balance BOOLEAN NOT NULL DEFAULT TRUE,
  annual_limit_days   NUMERIC(8,2),
  carry_forward_max_days NUMERIC(8,2),
  accrual_days_per_month NUMERIC(8,4),
  effective_from      DATE NOT NULL DEFAULT CURRENT_DATE,
  effective_to        DATE,
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order          INT NOT NULL DEFAULT 0,
  UNIQUE (company_id, code)
);

CREATE TABLE IF NOT EXISTS public.leave_balances (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id         UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  leave_type_id       UUID NOT NULL REFERENCES public.leave_types(id) ON DELETE CASCADE,
  balance_days        NUMERIC(10,3) NOT NULL DEFAULT 0,
  as_of_date          DATE NOT NULL DEFAULT CURRENT_DATE,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (employee_id, leave_type_id)
);

CREATE TABLE IF NOT EXISTS public.leave_ledger_entries (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id         UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  leave_type_id       UUID NOT NULL REFERENCES public.leave_types(id) ON DELETE CASCADE,
  effective_date      DATE NOT NULL,
  delta_days          NUMERIC(10,3) NOT NULL,
  entry_kind          TEXT NOT NULL CHECK (entry_kind IN (
    'opening', 'accrual', 'carry_forward', 'usage', 'adjustment', 'cancellation', 'correction'
  )),
  attendance_request_id UUID REFERENCES public.attendance_requests(id) ON DELETE SET NULL,
  note                TEXT,
  created_by          UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_leave_ledger_emp
  ON public.leave_ledger_entries (employee_id, effective_date DESC);

-- Overtime entries (manual / check-in / approved from requests).
CREATE TABLE IF NOT EXISTS public.overtime_entries (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id         UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  work_date           DATE NOT NULL,
  hours               NUMERIC(8,2) NOT NULL CHECK (hours >= 0),
  source              TEXT NOT NULL CHECK (source IN ('check_in', 'manual', 'request')),
  status              TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  attendance_request_id UUID REFERENCES public.attendance_requests(id) ON DELETE SET NULL,
  check_in_id         UUID REFERENCES public.attendance_check_ins(id) ON DELETE SET NULL,
  note                TEXT,
  reviewed_by         UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  reviewed_at         TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_overtime_checkin
  ON public.overtime_entries (check_in_id) WHERE check_in_id IS NOT NULL;

ALTER TABLE public.attendance_requests
  ADD COLUMN IF NOT EXISTS leave_type_id UUID REFERENCES public.leave_types(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS leave_days   NUMERIC(8,3);

ALTER TABLE public.attendance_requests DROP CONSTRAINT IF EXISTS attendance_requests_request_type_check;
ALTER TABLE public.attendance_requests ADD CONSTRAINT attendance_requests_request_type_check
  CHECK (request_type IN ('leave', 'half_day', 'ot_claim', 'correction', 'self_mark', 'leave_cancel'));

-- Resolve applicable shift for employee on a calendar date (policy-effective shift rows).
CREATE OR REPLACE FUNCTION public.resolve_employee_shift_v1(
  p_company UUID, p_employee UUID, p_date DATE
) RETURNS public.shift_templates
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  emp public.employees%ROWTYPE;
  picked public.shift_templates%ROWTYPE;
  assign public.shift_assignments%ROWTYPE;
BEGIN
  SELECT * INTO emp FROM public.employees WHERE id = p_employee AND company_id = p_company;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT sa.* INTO assign FROM public.shift_assignments sa
    JOIN public.shift_templates st ON st.id = sa.shift_template_id
    WHERE sa.company_id = p_company
      AND sa.effective_from <= p_date
      AND (sa.effective_to IS NULL OR sa.effective_to >= p_date)
      AND st.is_active
      AND st.effective_from <= p_date
      AND (st.effective_to IS NULL OR st.effective_to >= p_date)
      AND (
        (sa.scope = 'employee' AND sa.employee_id = p_employee)
        OR (sa.scope = 'warehouse' AND sa.warehouse_id IS NOT DISTINCT FROM emp.warehouse_id)
        OR (sa.scope = 'company')
      )
    ORDER BY
      CASE sa.scope WHEN 'employee' THEN 3 WHEN 'warehouse' THEN 2 ELSE 1 END DESC,
      sa.priority DESC,
      sa.effective_from DESC
    LIMIT 1;

  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO picked FROM public.shift_templates WHERE id = assign.shift_template_id;
  RETURN picked;
END;
$$;

-- Leave ledger helper (service_role only via API).
CREATE OR REPLACE FUNCTION public.post_leave_ledger_v1(
  p_company UUID, p_employee UUID, p_leave_type UUID, p_effective DATE,
  p_delta NUMERIC, p_kind TEXT, p_request UUID, p_note TEXT, p_actor UUID
) RETURNS UUID
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  lid UUID;
  lt public.leave_types%ROWTYPE;
  new_bal NUMERIC;
BEGIN
  SELECT * INTO lt FROM public.leave_types
    WHERE id = p_leave_type AND company_id = p_company AND is_active FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Leave type unavailable'; END IF;

  INSERT INTO public.leave_ledger_entries (
    company_id, employee_id, leave_type_id, effective_date, delta_days, entry_kind,
    attendance_request_id, note, created_by
  ) VALUES (
    p_company, p_employee, p_leave_type, p_effective, p_delta, p_kind,
    p_request, p_note, p_actor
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
      RAISE EXCEPTION 'Insufficient leave balance';
    END IF;
  END IF;
  RETURN lid;
END;
$$;

-- Patch review RPC: leave_cancel + leave ledger (v10 behavior preserved for attendance writes).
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
  hours numeric;
  seen jsonb;
  applied int := 0;
  i int;
  leave_units numeric;
  wfp_found boolean := false;
BEGIN
  IF p_decision NOT IN ('approved', 'rejected') OR p_request IS NULL OR p_company IS NULL
     OR p_reviewer IS NULL OR p_expected IS NULL
  THEN RAISE EXCEPTION 'Invalid review'; END IF;

  SET LOCAL lock_timeout = '3s';
  LOCK TABLE public.attendance_records IN ROW EXCLUSIVE MODE;
  LOCK TABLE public.attendance_requests IN ROW EXCLUSIVE MODE;
  LOCK TABLE public.monthly_salary IN ROW EXCLUSIVE MODE;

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
      'leave_type_id', req.leave_type_id, 'leave_days', req.leave_days)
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
      IF co.workforce_management_enabled AND wfp_found AND wfp.leave_balance_enabled
         AND req.leave_type_id IS NOT NULL AND wfp.auto_deduct_leave_on_approval
      THEN
        leave_units := coalesce(req.leave_days, last_day - req.date_from + 1);
        PERFORM public.post_leave_ledger_v1(
          p_company, emp.id, req.leave_type_id, req.date_from, leave_units, 'cancellation',
          req.id, p_note, p_reviewer);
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

      FOR i IN 0..(last_day - req.date_from) LOOP
        day_key := req.date_from + i;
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

      IF co.workforce_management_enabled AND wfp_found AND wfp.leave_balance_enabled
         AND wfp.auto_deduct_leave_on_approval
         AND req.request_type IN ('leave', 'half_day') AND req.leave_type_id IS NOT NULL
      THEN
        leave_units := coalesce(req.leave_days,
          CASE WHEN req.request_type = 'half_day' THEN 0.5 ELSE (last_day - req.date_from + 1)::numeric END);
        PERFORM public.post_leave_ledger_v1(
          p_company, emp.id, req.leave_type_id, req.date_from, -leave_units, 'usage',
          req.id, p_note, p_reviewer);
      END IF;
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

REVOKE ALL ON FUNCTION public.review_attendance_request_v1(uuid,uuid,uuid[],uuid,text,text,jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.review_attendance_request_v1(uuid,uuid,uuid[],uuid,text,text,jsonb)
  TO service_role;

DO $rls$
DECLARE _tbl text;
BEGIN
  FOREACH _tbl IN ARRAY ARRAY[
    'workforce_policy_versions','shift_templates','shift_assignments',
    'leave_types','leave_balances','leave_ledger_entries','overtime_entries'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', _tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', _tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_deny_direct ON public.%I', _tbl, _tbl);
    EXECUTE format(
      'CREATE POLICY %I_deny_direct ON public.%I AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)',
      _tbl, _tbl);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', _tbl);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', _tbl);
  END LOOP;
END
$rls$;

GRANT EXECUTE ON FUNCTION public.resolve_employee_shift_v1(uuid,uuid,date) TO service_role;
GRANT EXECUTE ON FUNCTION public.post_leave_ledger_v1(uuid,uuid,uuid,date,numeric,text,uuid,text,uuid) TO service_role;

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v12-phase2-workforce-management', 'Workforce shifts, leave ledger, overtime, policy versions')
ON CONFLICT (version) DO NOTHING;

COMMIT;