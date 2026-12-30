-- REVIEW ONLY. Requires v10 warehouse_weekly_offs and its NULLS NOT DISTINCT key.
-- Each PostgREST RPC runs in one transaction. Lock the company even when the
-- calendar is empty, compare the caller's snapshot and return the stored rows.
-- Rollback: restore the previous API first, then DROP FUNCTION
-- public.replace_weekly_offs_v1(uuid,uuid,integer[],integer[]).
-- No existing constraint, role or table is changed.
BEGIN;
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
  IF p_weekdays IS NULL OR EXISTS (
    SELECT 1 FROM unnest(p_weekdays) d WHERE d IS NULL OR d NOT BETWEEN 0 AND 6
  ) THEN RAISE EXCEPTION 'Invalid weekday'; END IF;
  PERFORM 1 FROM public.companies WHERE id = p_company FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unknown company'; END IF;
  IF p_warehouse IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.warehouses WHERE id = p_warehouse AND company_id = p_company
  ) THEN RAISE EXCEPTION 'Unknown site'; END IF;

  SELECT coalesce(array_agg(weekday::integer ORDER BY weekday) FILTER (WHERE is_active), '{}')
    INTO previous FROM public.warehouse_weekly_offs
    WHERE company_id = p_company AND warehouse_id IS NOT DISTINCT FROM p_warehouse;
  SELECT coalesce(array_agg(DISTINCT d ORDER BY d), '{}') INTO requested FROM unnest(p_weekdays) d;
  did_change := requested IS DISTINCT FROM previous;
  IF did_change AND p_expected IS NOT NULL AND previous IS DISTINCT FROM p_expected THEN
    RETURN jsonb_build_object('conflict', true);
  END IF;
  IF did_change THEN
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
