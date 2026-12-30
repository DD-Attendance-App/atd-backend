-- REVIEW ONLY. Never run the entire file as a single script.
-- Section 1 is read-only. Run separately, after approval. No production writes.
SELECT current_setting('server_version_num') AS server_version;
SELECT version FROM public.atd_schema_version ORDER BY version;
SELECT table_name, column_name, data_type, is_nullable, column_default
FROM information_schema.columns WHERE table_schema='public' AND table_name IN
 ('companies','warehouses','warehouse_weekly_offs','company_holidays','attendance_check_ins',
  'attendance_requests','attendance_records','monthly_salary','app_notifications','push_devices','automation_job_runs')
ORDER BY table_name, ordinal_position;
SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='public' AND tablename IN
 ('warehouse_weekly_offs','company_holidays','attendance_check_ins','attendance_requests',
  'attendance_records','monthly_salary','app_notifications','push_devices','automation_job_runs');
SELECT conrelid::regclass,conname,pg_get_constraintdef(oid) FROM pg_constraint
WHERE connamespace='public'::regnamespace AND conrelid::regclass::text IN
 ('attendance_requests','company_holidays','warehouse_weekly_offs','attendance_check_ins');
SELECT p.oid::regprocedure, p.prosecdef, p.proacl, pg_get_functiondef(p.oid)
FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
WHERE n.nspname='public' AND p.proname IN
 ('save_attendance_day_v1','review_attendance_request_v1','replace_weekly_offs_v1',
  'claim_automation_job','complete_automation_job','lock_approved_employee_v1');
SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class
WHERE relnamespace='public'::regnamespace AND relname IN
 ('warehouse_weekly_offs','company_holidays','automation_job_runs','attendance_check_ins','app_notifications','push_devices');
SELECT event_object_table, trigger_name, action_statement FROM information_schema.triggers
WHERE event_object_schema='public' AND event_object_table IN ('attendance_records','attendance_requests','monthly_salary');
SELECT count(*) AS duplicate_pending_groups FROM (
  SELECT company_id,employee_id,date_from FROM public.attendance_requests
  WHERE request_type='self_mark' AND status='pending' GROUP BY 1,2,3 HAVING count(*)>1
) duplicates;
SELECT count(*) AS duplicate_holiday_groups FROM (
  SELECT company_id,warehouse_id,holiday_date,region_code FROM public.company_holidays
  GROUP BY 1,2,3,4 HAVING count(*)>1
) duplicates;
SELECT holiday_date, warehouse_id, region_code, is_active, kind, name FROM public.company_holidays
WHERE company_id = NULL::uuid -- replace NULL only with the authorized company UUID in a separate read-only session
AND holiday_date BETWEEN DATE '2026-01-01' AND DATE '2027-12-31'
ORDER BY holiday_date,warehouse_id,region_code;
SELECT job_type, status, count(*), max(started_at), max(finished_at)
FROM public.automation_job_runs GROUP BY job_type,status;
SELECT audience, platform, count(*), max(updated_at) FROM public.push_devices GROUP BY audience,platform;

-- Section 2. Proposed writes only. Requires PG15+, v9 guards, v10, v11, v12 and v12b.
-- Take a backup, verify zero duplicate groups, pause old writers and scheduler first.
-- Do not overwrite an existing function without saving its definition and grants.
BEGIN;
ALTER TABLE public.app_notifications ADD COLUMN reminder_key text;
CREATE UNIQUE INDEX uq_d3a2_reminder_key ON public.app_notifications(reminder_key);
CREATE UNIQUE INDEX uq_d3a2_pending_self_mark ON public.attendance_requests(company_id,employee_id,date_from)
  WHERE request_type='self_mark' AND status='pending';
CREATE OR REPLACE FUNCTION public.replace_weekly_offs_v1(
  p_company uuid, p_warehouse uuid, p_weekdays integer[], p_expected integer[]
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp
AS $$
DECLARE
  previous integer[];
  requested integer[];
  did_change boolean;
BEGIN
  IF p_expected IS NULL OR p_weekdays IS NULL OR EXISTS (
    SELECT 1 FROM unnest(p_weekdays) d WHERE d IS NULL OR d NOT BETWEEN 0 AND 6
  ) THEN RAISE EXCEPTION 'Invalid weekday'; END IF;
  PERFORM 1 FROM public.companies WHERE id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown company'; END IF;
  IF p_warehouse IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.warehouses WHERE id = p_warehouse AND company_id = p_company AND is_active
  ) THEN RAISE EXCEPTION 'Unknown site'; END IF;

  SELECT coalesce(array_agg(weekday::integer ORDER BY weekday) FILTER (WHERE is_active), '{}')
    INTO previous FROM public.warehouse_weekly_offs
    WHERE company_id = p_company AND warehouse_id IS NOT DISTINCT FROM p_warehouse;
  IF NOT EXISTS (SELECT 1 FROM public.warehouse_weekly_offs
      WHERE company_id = p_company AND warehouse_id IS NOT DISTINCT FROM p_warehouse) THEN
    IF p_warehouse IS NOT NULL THEN
      SELECT coalesce(array_agg(weekday::integer ORDER BY weekday) FILTER (WHERE is_active), '{}')
        INTO previous FROM public.warehouse_weekly_offs WHERE company_id = p_company AND warehouse_id IS NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.warehouse_weekly_offs
        WHERE company_id = p_company AND warehouse_id IS NULL) THEN previous := ARRAY[0]; END IF;
  END IF;
  SELECT coalesce(array_agg(DISTINCT d ORDER BY d), '{}') INTO requested FROM unnest(p_weekdays) d;
  did_change := requested IS DISTINCT FROM previous;
  IF did_change AND p_expected IS NOT NULL AND previous IS DISTINCT FROM p_expected THEN
    RETURN jsonb_build_object('conflict', true);
  END IF;
  IF did_change THEN
    -- Store an inactive sentinel for a newly cleared inherited schedule.
    IF cardinality(requested) = 0 THEN
      INSERT INTO public.warehouse_weekly_offs(company_id, warehouse_id, weekday, is_active)
      VALUES (p_company, p_warehouse, 0, false)
      ON CONFLICT (company_id, warehouse_id, weekday) DO NOTHING;
    END IF;
    UPDATE public.warehouse_weekly_offs SET is_active = false
      WHERE company_id = p_company AND warehouse_id IS NOT DISTINCT FROM p_warehouse
        AND is_active AND NOT (weekday = ANY(requested));
    INSERT INTO public.warehouse_weekly_offs(company_id, warehouse_id, weekday, is_active)
      SELECT p_company, p_warehouse, d, true FROM unnest(requested) d
      ON CONFLICT (company_id, warehouse_id, weekday) DO UPDATE SET is_active = true
      WHERE NOT warehouse_weekly_offs.is_active;
  END IF;
  RETURN jsonb_build_object('changed', did_change, 'weekly_offs', (
    SELECT coalesce(jsonb_agg(to_jsonb(w) ORDER BY w.weekday), '[]'::jsonb)
    FROM public.warehouse_weekly_offs w WHERE w.company_id = p_company
  ));
END;
$$;
REVOKE ALL ON FUNCTION public.replace_weekly_offs_v1(uuid,uuid,integer[],integer[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replace_weekly_offs_v1(uuid,uuid,integer[],integer[]) TO service_role;
COMMIT;

-- After an approved commit, refresh PostgREST schema and verify the exact signatures.
-- Rollback after pausing writers and restoring compatible API: restore prior RPC definition/grants
-- or drop only the newly added function. Preserve reminder keys and pending uniqueness where possible.
-- Removing new indexes or the column requires separate approval and a backup of delivery history.
