-- v10: Phase 1 — Core Attendance Automation
-- Provisioning, weekly offs, holidays, check-in/out, notifications, self_mark requests.
-- Apply after v9. Service-role API only; RLS deny-direct for client roles.

BEGIN;

-- ── Company attendance / reminder policy ───────────────────
ALTER TABLE public.companies
  ADD COLUMN IF NOT EXISTS self_attendance_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS self_attendance_require_approval BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS check_in_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS auto_mark_weekly_offs BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS auto_mark_holidays BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS attendance_reminder_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS attendance_reminder_hour INT NOT NULL DEFAULT 18,
  ADD COLUMN IF NOT EXISTS missing_lookback_days INT NOT NULL DEFAULT 7;

ALTER TABLE public.companies DROP CONSTRAINT IF EXISTS companies_attendance_reminder_hour_check;
ALTER TABLE public.companies ADD CONSTRAINT companies_attendance_reminder_hour_check
  CHECK (attendance_reminder_hour >= 0 AND attendance_reminder_hour <= 23);

ALTER TABLE public.companies DROP CONSTRAINT IF EXISTS companies_missing_lookback_days_check;
ALTER TABLE public.companies ADD CONSTRAINT companies_missing_lookback_days_check
  CHECK (missing_lookback_days >= 1 AND missing_lookback_days <= 62);

-- ── Weekly offs (company default or per-warehouse override) ─
CREATE TABLE IF NOT EXISTS public.warehouse_weekly_offs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  warehouse_id  UUID REFERENCES public.warehouses(id) ON DELETE CASCADE,
  weekday       SMALLINT NOT NULL CHECK (weekday BETWEEN 0 AND 6), -- 0=Sunday
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE NULLS NOT DISTINCT (company_id, warehouse_id, weekday)
);

CREATE INDEX IF NOT EXISTS idx_weekly_offs_company ON public.warehouse_weekly_offs(company_id);
CREATE INDEX IF NOT EXISTS idx_weekly_offs_warehouse ON public.warehouse_weekly_offs(warehouse_id);

-- ── Configurable holiday calendar ──────────────────────────
CREATE TABLE IF NOT EXISTS public.company_holidays (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  warehouse_id  UUID REFERENCES public.warehouses(id) ON DELETE CASCADE,
  holiday_date  DATE NOT NULL,
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'custom'
                CHECK (kind IN ('national', 'festival', 'custom')),
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE NULLS NOT DISTINCT (company_id, warehouse_id, holiday_date)
);

CREATE INDEX IF NOT EXISTS idx_company_holidays_company_date
  ON public.company_holidays(company_id, holiday_date);

-- ── Check-in / check-out punches ───────────────────────────
CREATE TABLE IF NOT EXISTS public.attendance_check_ins (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  employee_id   UUID NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  work_date     DATE NOT NULL,
  check_in_at   TIMESTAMPTZ,
  check_out_at  TIMESTAMPTZ,
  status        TEXT NOT NULL DEFAULT 'open'
                CHECK (status IN ('open', 'complete', 'cancelled')),
  notes         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (employee_id, work_date)
);

CREATE INDEX IF NOT EXISTS idx_check_ins_company_date
  ON public.attendance_check_ins(company_id, work_date);

-- ── In-app notifications ───────────────────────────────────
CREATE TABLE IF NOT EXISTS public.app_notifications (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  audience      TEXT NOT NULL CHECK (audience IN ('admin', 'employee')),
  user_id       UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  employee_id   UUID REFERENCES public.employees(id) ON DELETE CASCADE,
  type          TEXT NOT NULL,
  title         TEXT NOT NULL,
  body          TEXT NOT NULL DEFAULT '',
  payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
  read_at       TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (audience = 'admin' AND user_id IS NOT NULL)
    OR (audience = 'employee' AND employee_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_app_notifications_admin
  ON public.app_notifications(company_id, user_id, created_at DESC)
  WHERE audience = 'admin';
CREATE INDEX IF NOT EXISTS idx_app_notifications_employee
  ON public.app_notifications(company_id, employee_id, created_at DESC)
  WHERE audience = 'employee';

-- ── Push device tokens ─────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.push_devices (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  audience      TEXT NOT NULL CHECK (audience IN ('admin', 'employee')),
  user_id       UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  employee_id   UUID REFERENCES public.employees(id) ON DELETE CASCADE,
  platform      TEXT NOT NULL DEFAULT 'android',
  token         TEXT NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (token),
  CHECK (
    (audience = 'admin' AND user_id IS NOT NULL)
    OR (audience = 'employee' AND employee_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_push_devices_employee
  ON public.push_devices(employee_id) WHERE audience = 'employee';
CREATE INDEX IF NOT EXISTS idx_push_devices_admin
  ON public.push_devices(user_id) WHERE audience = 'admin';

-- ── Extend attendance_requests for self_mark ───────────────
ALTER TABLE public.attendance_requests DROP CONSTRAINT IF EXISTS attendance_requests_request_type_check;
ALTER TABLE public.attendance_requests ADD CONSTRAINT attendance_requests_request_type_check
  CHECK (request_type IN ('leave', 'half_day', 'ot_claim', 'correction', 'self_mark'));

-- Patch review RPC to accept self_mark (default status P)
CREATE OR REPLACE FUNCTION public.review_attendance_request_v1(
  p_request uuid, p_company uuid, p_warehouses uuid[], p_reviewer uuid,
  p_decision text, p_note text, p_expected jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  req public.attendance_requests%ROWTYPE;
  emp public.employees%ROWTYPE;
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
  IF NOT FOUND OR emp.company_id IS DISTINCT FROM p_company
    OR (p_warehouses IS NOT NULL AND (emp.warehouse_id IS NULL OR emp.warehouse_id <> ALL (p_warehouses)))
  THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Employee unavailable'; END IF;

  SELECT COALESCE(u.is_super_admin, false) OR u.role IN ('super_admin', 'platform_super_admin')
    INTO platform
    FROM public.user_profiles u WHERE u.id = p_reviewer AND u.is_active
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
    OR req.request_type NOT IN ('leave', 'half_day', 'ot_claim', 'correction', 'self_mark')
    OR (p_expected - 'marks') IS DISTINCT FROM jsonb_build_object(
      'id', req.id, 'employee_id', req.employee_id, 'warehouse_id', emp.warehouse_id,
      'request_type', req.request_type, 'date_from', req.date_from, 'date_to', req.date_to,
      'requested_status', req.requested_status, 'ot_hours', req.ot_hours, 'reason', req.reason)
  THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Request changed'; END IF;

  IF p_decision = 'approved' THEN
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
    IF EXISTS (SELECT FROM public.attendance_requests a WHERE a.employee_id = emp.id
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

-- ── Idempotent company defaults (never overwrite existing rows) ─
CREATE OR REPLACE FUNCTION public.provision_company_attendance_defaults(
  p_company uuid,
  p_weekly_off_weekday smallint DEFAULT 0,
  p_salary_working_days int DEFAULT NULL,
  p_seed_india_holidays boolean DEFAULT TRUE
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
  inserted_types int := 0;
  inserted_offs int := 0;
  inserted_holidays int := 0;
  y int;
BEGIN
  IF p_company IS NULL THEN RAISE EXCEPTION 'company required'; END IF;
  PERFORM 1 FROM public.companies WHERE id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'company not found'; END IF;

  IF p_salary_working_days IS NOT NULL THEN
    UPDATE public.companies
      SET salary_working_days = GREATEST(1, LEAST(31, p_salary_working_days)),
          updated_at = NOW()
      WHERE id = p_company;
  END IF;

  INSERT INTO public.attendance_settings
    (company_id, code, label, color, text_color, calc_type, fixed_amount, multiplier, sort_order, is_system, is_active)
  VALUES
    (p_company, 'P',   'Present',        '#00A651','#FFFFFF','present',          0, 1,   1, TRUE, TRUE),
    (p_company, 'A',   'Absent',         '#EF4444','#FFFFFF','absent',           0, 1,   2, TRUE, TRUE),
    (p_company, 'H',   'Half Day',       '#F59E0B','#FFFFFF','half',             0, 0.5, 3, TRUE, TRUE),
    (p_company, 'L',   'Leave',          '#EC4899','#FFFFFF','absent',           0, 1,   4, TRUE, TRUE),
    (p_company, 'OT',  'Overtime',       '#F97316','#FFFFFF','ot_fixed',       300, 1,   5, TRUE, TRUE),
    (p_company, '2OT', 'Double OT',      '#8B5CF6','#FFFFFF','ot_fixed',       600, 1,   6, FALSE, TRUE),
    (p_company, '2P',  'Double Present', '#3B82F6','#FFFFFF','per_day_multiply', 0, 2,   8, FALSE, TRUE),
    (p_company, 'HD',  'Holiday',        '#9CA3AF','#111827','no_effect',        0, 1,   9, TRUE, TRUE),
    (p_company, 'WO',  'Week Off',       '#E5E7EB','#374151','no_effect',        0, 1,  10, TRUE, TRUE)
  ON CONFLICT (company_id, code) DO NOTHING;
  GET DIAGNOSTICS inserted_types = ROW_COUNT;

  IF p_weekly_off_weekday IS NOT NULL AND p_weekly_off_weekday BETWEEN 0 AND 6 THEN
    INSERT INTO public.warehouse_weekly_offs (company_id, warehouse_id, weekday, is_active)
    VALUES (p_company, NULL, p_weekly_off_weekday, TRUE)
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS inserted_offs = ROW_COUNT;
  END IF;

  IF p_seed_india_holidays THEN
    y := EXTRACT(YEAR FROM CURRENT_DATE)::int;
    INSERT INTO public.company_holidays (company_id, warehouse_id, holiday_date, name, kind, is_active)
    SELECT p_company, NULL, d::date, n, k, TRUE
    FROM (VALUES
      (make_date(y, 1, 26), 'Republic Day', 'national'),
      (make_date(y, 8, 15), 'Independence Day', 'national'),
      (make_date(y, 10, 2), 'Gandhi Jayanti', 'national'),
      (make_date(y, 12, 25), 'Christmas', 'festival'),
      (make_date(y + 1, 1, 26), 'Republic Day', 'national'),
      (make_date(y + 1, 8, 15), 'Independence Day', 'national'),
      (make_date(y + 1, 10, 2), 'Gandhi Jayanti', 'national'),
      (make_date(y + 1, 12, 25), 'Christmas', 'festival')
    ) AS h(d, n, k)
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS inserted_holidays = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'company_id', p_company,
    'inserted_types', inserted_types,
    'inserted_weekly_offs', inserted_offs,
    'inserted_holidays', inserted_holidays
  );
END;
$$;

REVOKE ALL ON FUNCTION public.provision_company_attendance_defaults(uuid, smallint, int, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.provision_company_attendance_defaults(uuid, smallint, int, boolean)
  TO service_role;

-- Backfill existing companies that have zero attendance types
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT c.id
    FROM public.companies c
    WHERE NOT EXISTS (
      SELECT 1 FROM public.attendance_settings s WHERE s.company_id = c.id
    )
  LOOP
    PERFORM public.provision_company_attendance_defaults(r.id, 0, NULL, TRUE);
  END LOOP;
END $$;

-- RLS deny-direct (service role bypasses)
DO $$
DECLARE
  t TEXT;
  tables TEXT[] := ARRAY[
    'warehouse_weekly_offs', 'company_holidays', 'attendance_check_ins',
    'app_notifications', 'push_devices'
  ];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_deny_direct', t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)',
      t || '_deny_direct', t
    );
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', t);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);
  END LOOP;
END $$;

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v10-phase1-attendance-automation', 'Attendance automation: defaults, calendar, check-in, notifications')
ON CONFLICT (version) DO NOTHING;

COMMIT;
