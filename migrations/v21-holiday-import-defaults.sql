-- v21: Atomic holiday import and provisioning defaults with automatic seeding off.
-- Prerequisites: v11 scheduler holidays.
-- Rollback: restore the previous API, then restore the v10 provisioning default.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v21-holiday-import-defaults') THEN
    RAISE EXCEPTION 'v21-holiday-import-defaults already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v11-phase1-scheduler-holidays') THEN
    RAISE EXCEPTION 'v21 requires v11-phase1-scheduler-holidays';
  END IF;
END
$gate$;

CREATE OR REPLACE FUNCTION public.provision_company_attendance_defaults(
  p_company uuid,
  p_weekly_off_weekday smallint DEFAULT 0,
  p_salary_working_days int DEFAULT NULL,
  p_seed_india_holidays boolean DEFAULT FALSE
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

CREATE OR REPLACE FUNCTION public.import_company_holidays_v1(
  p_company_id uuid,
  p_rows jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  item jsonb;
  created int := 0;
  skipped jsonb := '[]'::jsonb;
  holidays jsonb := '[]'::jsonb;
  saved public.company_holidays%ROWTYPE;
BEGIN
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) < 1 THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Holiday import rows required';
  END IF;

  FOR item IN SELECT value FROM jsonb_array_elements(p_rows)
  LOOP
    IF (item->>'holiday_date') IS NULL OR (item->>'name') IS NULL THEN
      RAISE SQLSTATE 'PT400' USING MESSAGE = 'Holiday date and name are required';
    END IF;
    IF (item->>'warehouse_id') IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.warehouses w
      WHERE w.id = (item->>'warehouse_id')::uuid AND w.company_id = p_company_id
    ) THEN
      RAISE SQLSTATE 'PT403' USING MESSAGE = 'Holiday warehouse is outside the selected company';
    END IF;

    BEGIN
      INSERT INTO public.company_holidays (
        company_id, holiday_date, name, kind, region_code, warehouse_id, is_active
      ) VALUES (
        p_company_id,
        (item->>'holiday_date')::date,
        item->>'name',
        coalesce(item->>'kind', 'custom'),
        nullif(item->>'region_code', ''),
        nullif(item->>'warehouse_id', '')::uuid,
        true
      )
      RETURNING * INTO saved;
      created := created + 1;
      holidays := holidays || to_jsonb(saved);
    EXCEPTION WHEN unique_violation THEN
      skipped := skipped || jsonb_build_array(jsonb_build_object(
        'holiday_date', item->>'holiday_date',
        'name', item->>'name',
        'reason', 'duplicate'
      ));
    END;
  END LOOP;

  RETURN jsonb_build_object('created', created, 'skipped', skipped, 'holidays', holidays);
END;
$$;

REVOKE ALL ON FUNCTION public.import_company_holidays_v1(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.import_company_holidays_v1(uuid, jsonb) TO service_role;

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v21-holiday-import-defaults', 'Atomic holiday import; automatic holiday seeding defaults off')
ON CONFLICT (version) DO NOTHING;

COMMIT;
