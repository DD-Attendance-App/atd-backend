-- v14: Atomic weekly-off replacement, reminder dedup keys, pending self-mark uniqueness.
-- Prerequisites: v11 scheduler/holiday schema. Safe to apply after v13 in the numbered chain.
-- Does not change salary formulas, attendance revisions, or payroll locks.
-- Review duplicate pending self_mark rows and holiday duplicates before applying.
-- Rollback: restore the previous API first, then DROP FUNCTION replace_weekly_offs_v1.
-- Keep reminder_key and uniqueness unless a backup of delivery history exists.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v14-attendance-calendar-reminders') THEN
    RAISE EXCEPTION 'v14-attendance-calendar-reminders already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v11-phase1-scheduler-holidays') THEN
    RAISE EXCEPTION 'v14 requires v11-phase1-scheduler-holidays';
  END IF;
  IF to_regclass('public.warehouse_weekly_offs') IS NULL THEN
    RAISE EXCEPTION 'v14 requires warehouse_weekly_offs';
  END IF;
  IF to_regclass('public.app_notifications') IS NULL THEN
    RAISE EXCEPTION 'v14 requires app_notifications';
  END IF;
END
$gate$;

ALTER TABLE public.app_notifications ADD COLUMN IF NOT EXISTS reminder_key text;
CREATE UNIQUE INDEX IF NOT EXISTS uq_d3a2_reminder_key ON public.app_notifications(reminder_key);

CREATE UNIQUE INDEX IF NOT EXISTS uq_d3a2_pending_self_mark
  ON public.attendance_requests(company_id, employee_id, date_from)
  WHERE request_type = 'self_mark' AND status = 'pending';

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
  IF did_change AND previous IS DISTINCT FROM p_expected THEN
    RETURN jsonb_build_object('conflict', true);
  END IF;
  IF did_change THEN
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

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v14-attendance-calendar-reminders', 'Atomic weekly offs, reminder keys, pending self-mark uniqueness')
ON CONFLICT (version) DO NOTHING;

COMMIT;
