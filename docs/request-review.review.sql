-- REVIEW ONLY. Never run from an automatic migration path.
-- Prerequisites, in order
-- 1. Full v1 attendance_records (notes, ot_hours, UNIQUE(employee_id,date)),
--    attendance_requests (requested_status, ot_hours, reason and review fields),
--    monthly_salary.is_finalized, active user profiles and v7 tenant columns,
--    relationships and membership tables. The lean integration baseline is insufficient.
-- 2. docs/attendance-register.review.sql, including revision uuid NOT NULL,
--    rotate_attendance_revision_v1 and save_attendance_day_v1. Verify trigger
--    behavior, RLS, service-role access and READ COMMITTED isolation first.
-- 3. This service-role-only RPC, then refresh PostgREST schema metadata.
-- The API supplies authenticated identity and permitted warehouse IDs (NULL
-- only for unrestricted access). p_expected is the preview of request fields
-- and a date-keyed map of existing {status, ot_hours, revision} marks. Missing
-- map entries mean expected blank. These are preconditions only.
-- Returns {request_id, status, reviewed_by, reviewed_at, applied} as JSONB.
-- Rollback plan: disable decision writes, then drop only
-- public.review_attendance_request_v1(uuid,uuid,uuid[],uuid,text,text,jsonb).
-- Retain 1C. Do not restore status-first writes or undo committed decisions.

BEGIN;
CREATE FUNCTION public.review_attendance_request_v1(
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
  seen jsonb;
  target text;
  hours numeric;
  applied integer := 0;
BEGIN
  SET LOCAL lock_timeout = '3s';
  IF p_decision IS NULL OR p_decision NOT IN ('approved','rejected')
     OR jsonb_typeof(p_expected->'marks') IS DISTINCT FROM 'object'
  THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Missing decision or preview'; END IF;

  -- Match the 1C table order. ROW EXCLUSIVE on requests conflicts with
  -- 1C's SHARE before either operation locks an attendance row (even for
  -- an absent day). Do not take SHARE and then upgrade it for the decision.
  LOCK TABLE public.attendance_records IN ROW EXCLUSIVE MODE;
  LOCK TABLE public.attendance_requests IN ROW EXCLUSIVE MODE;
  LOCK TABLE public.monthly_salary IN SHARE MODE;
  IF current_setting('transaction_isolation') <> 'read committed'
    OR to_regprocedure('public.save_attendance_day_v1(uuid,uuid[],date,jsonb)') IS NULL
    OR NOT EXISTS (
      SELECT FROM pg_trigger WHERE tgrelid = 'public.attendance_records'::regclass
        AND tgname = 'rotate_attendance_revision_v1' AND NOT tgisinternal
        AND tgfoid = to_regprocedure('public.rotate_attendance_revision_v1()')
        AND tgenabled IN ('O','A') AND tgtype = 23 AND tgqual IS NULL AND tgattr = ''::int2vector
    )
  THEN RAISE SQLSTATE 'PT503' USING MESSAGE = 'Register prerequisite unavailable'; END IF;

  SELECT * INTO req FROM public.attendance_requests
    WHERE id = p_request AND company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Request unavailable'; END IF;

  -- Serialize different overlapping requests for the same employee as well.
  SELECT * INTO emp FROM public.employees
    WHERE id = req.employee_id AND company_id = p_company AND is_active FOR UPDATE;
  IF NOT FOUND OR (p_warehouses IS NOT NULL AND
    (emp.warehouse_id IS NULL OR (emp.warehouse_id = ANY(p_warehouses)) IS NOT TRUE))
  THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Employee unavailable'; END IF;

  -- requests:review follows the existing active profile role. Membership and
  -- warehouse checks are additional requirements for non-platform accounts.
  SELECT (u.is_super_admin IS TRUE OR u.role = 'super_admin') INTO platform
    FROM public.user_profiles u WHERE u.id = p_reviewer AND u.is_active
      AND (u.is_super_admin OR u.role IN ('super_admin','owner','admin','manager')) FOR SHARE;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Reviewer unavailable'; END IF;
  PERFORM 1 FROM public.companies WHERE id = p_company AND status IN ('active','trial') FOR SHARE;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Company unavailable'; END IF;
  IF emp.warehouse_id IS NOT NULL THEN
    PERFORM 1 FROM public.warehouses WHERE id = emp.warehouse_id AND company_id = p_company FOR SHARE;
    IF NOT FOUND THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Warehouse unavailable'; END IF;
  END IF;
  IF platform IS NOT TRUE THEN
    PERFORM 1 FROM public.company_members
      WHERE user_id = p_reviewer AND company_id = p_company AND is_active FOR SHARE;
    IF NOT FOUND THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Company access changed'; END IF;
    PERFORM 1 FROM public.warehouse_members
      WHERE user_id = p_reviewer AND warehouse_id = emp.warehouse_id FOR SHARE;
    IF NOT FOUND THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Warehouse access changed'; END IF;
  END IF;

  last_day := coalesce(req.date_to, req.date_from);
  IF req.status IS DISTINCT FROM 'pending' OR last_day < req.date_from
    OR req.date_from IS NULL OR req.date_from < emp.joining_date OR emp.joining_date IS NULL
    OR req.request_type NOT IN ('leave', 'half_day', 'ot_claim', 'correction')
    OR (p_expected - 'marks') IS DISTINCT FROM jsonb_build_object(
      'id', req.id, 'employee_id', req.employee_id, 'warehouse_id', emp.warehouse_id,
      'request_type', req.request_type, 'date_from', req.date_from, 'date_to', req.date_to,
      'requested_status', req.requested_status, 'ot_hours', req.ot_hours, 'reason', req.reason)
  THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Request changed'; END IF;

  IF p_decision = 'approved' THEN
    target := coalesce(nullif(btrim(req.requested_status), ''),
      CASE req.request_type WHEN 'leave' THEN 'L' WHEN 'half_day' THEN 'H' WHEN 'ot_claim' THEN 'OT' END);
    PERFORM 1 FROM public.attendance_settings
      WHERE company_id = p_company AND code = target AND is_active FOR SHARE;
    IF NOT FOUND THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Attendance code unavailable'; END IF;
    IF EXISTS (SELECT FROM public.attendance_requests a WHERE a.employee_id = emp.id
      AND a.id <> p_request AND a.status = 'approved' AND a.date_from <= last_day
      AND coalesce(a.date_to, a.date_from) >= req.date_from)
    THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Approved request overlaps'; END IF;

    -- Date + integer uses calendar days, independent of time zones and DST.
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
COMMIT;

-- Later verification only, in a disposable full-schema database
-- * Apply 1C then 1D. Verify service-only grants, trigger rotation and schema cache.
-- * Use two READ COMMITTED sessions. Hold A open after approval, then approve
--   or reject from B. Release A, check exactly one decision, reviewer and set of days.
-- * Race 1C vs 1D in both orders for existing and blank marks. Exercise the
--   three-second timeout and check for no deadlock or silent replacement.
-- * Inject a raising and a zero-row trigger on day two, then on decision update.
--   After each failure compare all original marks, hours, revisions and pending state.
-- * Check overlapping approvals, locked payroll, leap days and a lost response
--   after commit using a fresh reader. Replaying the old preview must conflict.
