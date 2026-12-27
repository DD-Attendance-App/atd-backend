-- Local rehearsal only. This draft is intentionally outside the migration path.
BEGIN;
DO $local_only$
BEGIN
  IF current_database() !~ '^phase2b_[0-9a-f]{20}$'
     OR current_setting('application_name') IS DISTINCT FROM 'attivro-disposable'
     OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1'
     OR current_user !~ '^audit_[0-9a-f]{12}$'
  THEN RAISE EXCEPTION 'Requires the local Phase 2B runner'; END IF;
END
$local_only$;
SET LOCAL lock_timeout = '3s';
-- Serialize changes affecting approved requests with the register's employee
-- row lock. Include both identities when an approved request is reassigned.
-- Keep the separate payroll table protection until all payroll writers are known.
CREATE FUNCTION public.lock_approved_employee_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  earlier uuid;
  later uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    IF OLD.status = 'approved' THEN earlier := OLD.employee_id; END IF;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    IF NEW.status = 'approved' THEN later := NEW.employee_id; END IF;
  END IF;
  IF earlier IS NOT NULL OR later IS NOT NULL THEN
    PERFORM 1 FROM public.employees e WHERE e.id IN (earlier,later) ORDER BY e.id FOR UPDATE;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER lock_approved_employee_v1
  BEFORE INSERT OR UPDATE OR DELETE ON public.attendance_requests
  FOR EACH ROW EXECUTE FUNCTION public.lock_approved_employee_v1();

ALTER TABLE public.attendance_records
  ADD COLUMN revision uuid NOT NULL DEFAULT gen_random_uuid();

CREATE FUNCTION public.rotate_attendance_revision_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.revision := gen_random_uuid();
  IF TG_OP = 'UPDATE' AND NEW.revision = OLD.revision THEN
    RAISE EXCEPTION 'Revision did not advance';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE TRIGGER rotate_attendance_revision_v1
  BEFORE INSERT OR UPDATE ON public.attendance_records
  FOR EACH ROW EXECUTE FUNCTION public.rotate_attendance_revision_v1();

CREATE FUNCTION public.save_attendance_day_v1(
  p_company uuid, p_warehouses uuid[], p_date date, p_changes jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  change record;
  current_row public.attendance_records%ROWTYPE;
  next_revision uuid;
  result jsonb := '[]';
  conflict_id text;
BEGIN
  IF p_company IS NULL OR p_date IS NULL OR jsonb_array_length(p_changes) < 1
     OR p_changes IS NULL OR jsonb_array_length(p_changes) <>
       (SELECT count(DISTINCT (x->>'employee_id')::uuid) FROM jsonb_array_elements(p_changes) x)
  THEN RAISE EXCEPTION 'Invalid attendance batch'; END IF;

  -- Bound lock waits. A timeout aborts the call without reporting success.
  SET LOCAL lock_timeout = '3s';
  -- Allow unrelated request decisions while keeping DDL out. Lock each target
  -- employee before reading its approvals, including days without a mark.
  LOCK TABLE public.attendance_records IN ROW EXCLUSIVE MODE;
  LOCK TABLE public.attendance_requests IN ROW EXCLUSIVE MODE;
  LOCK TABLE public.monthly_salary IN SHARE MODE;
  IF current_setting('transaction_isolation') <> 'read committed' OR NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid='public.attendance_requests'::regclass
      AND tgname='lock_approved_employee_v1' AND NOT tgisinternal
      AND tgfoid=to_regprocedure('public.lock_approved_employee_v1()')
      AND tgenabled IN ('O','A') AND tgtype=31 AND tgqual IS NULL AND tgattr=''::int2vector
  ) THEN RAISE SQLSTATE 'PT503' USING MESSAGE='Request lock prerequisite unavailable'; END IF;
  -- tgtype = ROW (1) + BEFORE (2) + INSERT (4) + UPDATE (16).
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
      WHERE tgrelid = 'public.attendance_records'::regclass AND NOT tgisinternal
        AND tgname = 'rotate_attendance_revision_v1' AND tgenabled IN ('O','A')
        AND tgfoid = 'public.rotate_attendance_revision_v1()'::regprocedure
        AND tgtype = 23 AND tgqual IS NULL AND tgattr = ''::int2vector)
  THEN RAISE EXCEPTION 'Revision trigger unavailable'; END IF;

  -- Lock targets in a stable order. Validate the complete batch before DML.
  FOR change IN SELECT * FROM jsonb_to_recordset(p_changes)
    AS c(employee_id uuid, warehouse_id uuid, op text, expected uuid, status text)
    ORDER BY employee_id
  LOOP
    conflict_id := change.employee_id::text;
    PERFORM 1 FROM public.employees e
      WHERE e.id = change.employee_id AND e.company_id = p_company AND e.is_active
        AND e.joining_date <= p_date AND e.warehouse_id IS NOT DISTINCT FROM change.warehouse_id
        AND (p_warehouses IS NULL OR e.warehouse_id = ANY(p_warehouses)) FOR SHARE;
    IF NOT FOUND THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'moved', DETAIL = conflict_id; END IF;

    IF change.op = 'set' THEN
      PERFORM 1 FROM public.attendance_settings s
        WHERE s.company_id = p_company AND s.code = change.status AND s.is_active FOR SHARE;
      IF NOT FOUND THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'status', DETAIL = conflict_id; END IF;
    ELSIF change.op IS DISTINCT FROM 'clear' OR change.expected IS NULL OR change.status IS NOT NULL THEN
      RAISE EXCEPTION 'Invalid operation';
    END IF;

    IF EXISTS (SELECT FROM public.monthly_salary m WHERE m.employee_id = change.employee_id
        AND m.year = extract(year FROM p_date) AND m.month = extract(month FROM p_date) AND m.is_finalized)
      OR EXISTS (SELECT FROM public.attendance_requests q WHERE q.employee_id = change.employee_id
        AND q.status = 'approved' AND p_date BETWEEN q.date_from AND coalesce(q.date_to, q.date_from))
    THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'protected', DETAIL = conflict_id; END IF;

    SELECT * INTO current_row FROM public.attendance_records
      WHERE employee_id = change.employee_id AND date = p_date FOR UPDATE;
    IF current_row.revision IS DISTINCT FROM change.expected
      OR (FOUND AND current_row.company_id IS DISTINCT FROM p_company)
    THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'stale', DETAIL = conflict_id; END IF;

    IF change.op = 'clear' AND (
      current_row.notes IS NOT NULL OR current_row.ot_hours IS NOT NULL
      OR jsonb_strip_nulls(to_jsonb(current_row) - ARRAY['id','employee_id','company_id','date',
        'month','year','status','revision','created_at','updated_at']) <> '{}'
      OR EXISTS (SELECT FROM pg_constraint WHERE contype = 'f'
        AND confrelid = 'public.attendance_records'::regclass)
    ) THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'metadata', DETAIL = conflict_id; END IF;
  END LOOP;

  FOR change IN SELECT * FROM jsonb_to_recordset(p_changes)
    AS c(employee_id uuid, warehouse_id uuid, op text, expected uuid, status text)
    ORDER BY employee_id
  LOOP
    IF change.op = 'clear' THEN
      DELETE FROM public.attendance_records WHERE company_id = p_company
        AND employee_id = change.employee_id AND date = p_date AND revision = change.expected
        RETURNING NULL::uuid INTO next_revision;
    ELSIF change.expected IS NULL THEN
      INSERT INTO public.attendance_records(company_id, employee_id, date, month, year, status)
        VALUES (p_company, change.employee_id, p_date, extract(month FROM p_date)::int,
          extract(year FROM p_date)::int, change.status)
        ON CONFLICT (employee_id, date) DO NOTHING RETURNING revision INTO next_revision;
    ELSE
      UPDATE public.attendance_records SET status = change.status
        WHERE company_id = p_company AND employee_id = change.employee_id
          AND date = p_date AND revision = change.expected RETURNING revision INTO next_revision;
    END IF;
    -- Raise, never return an error value: a late conflict rolls back earlier rows too.
    IF NOT FOUND OR (change.op = 'set' AND (next_revision IS NULL OR next_revision = change.expected)) THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'stale', DETAIL = change.employee_id::text;
    END IF;
    result := result || jsonb_build_array(jsonb_build_object('employee_id', change.employee_id,
      'revision', next_revision, 'status', change.status));
  END LOOP;
  RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION public.save_attendance_day_v1(uuid,uuid[],date,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.save_attendance_day_v1(uuid,uuid[],date,jsonb) TO service_role;
COMMIT;
