-- =============================================================================
-- v9-phase2b-attendance-payroll-safety.sql
-- Production Phase 2B: override scoping, attendance revision, payroll/request locks,
-- save_attendance_day_v1, review_attendance_request_v1.
-- Source body: docs/phase2b/compat/attivro.compat.review.sql (disposable guard removed)
-- Body SHA-256 (compat compat-minus-guard): a747c6f74f96ddd6805e048fc0c2c534368f1471bfb0b9d32dc214cf53cf5340
-- Patched body SHA-256: 9a3f3e5fbce397d0b7570cbe261b108f977d41d5c9cc5736157cce6e9f63905d
-- Prerequisites: v7, v7b, v7c-payroll-divisor, v8-payroll-atomic-upsert
-- =============================================================================

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v9-phase2b-attendance-payroll-safety') THEN
    RAISE EXCEPTION 'v9-phase2b-attendance-payroll-safety already recorded in atd_schema_version';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7')
     OR NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7b') THEN
    RAISE EXCEPTION 'v9 requires v7 and v7b';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7c-payroll-divisor') THEN
    RAISE EXCEPTION 'v9 requires v7c-payroll-divisor';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v8-payroll-atomic-upsert') THEN
    RAISE EXCEPTION 'v9 requires v8-payroll-atomic-upsert';
  END IF;
END
$gate$;

SET LOCAL lock_timeout = '3s';
SET LOCAL search_path = pg_catalog, pg_temp;
LOCK TABLE public.employees, public.attendance_settings, public.employee_type_overrides IN SHARE ROW EXCLUSIVE MODE;
DO $pre$
BEGIN
  IF NOT EXISTS (SELECT FROM public.atd_schema_version WHERE version='v7')
     OR NOT EXISTS (SELECT FROM public.atd_schema_version WHERE version='v7b')
     OR (SELECT count(*) FROM pg_attribute WHERE attrelid='public.employee_type_overrides'::regclass
          AND attname IN ('employee_id','type_code') AND attnotnull AND NOT attisdropped)<>2
     OR EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.employee_type_overrides'::regclass
           AND attname='company_id' AND NOT attisdropped)
     OR EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.employee_type_overrides'::regclass
           AND contype='f' AND confrelid='public.attendance_settings'::regclass)
  THEN RAISE SQLSTATE 'P7601' USING MESSAGE='Unexpected override baseline'; END IF;

  IF EXISTS (
    SELECT FROM public.employee_type_overrides o
    LEFT JOIN public.employees e ON e.id=o.employee_id
    LEFT JOIN public.attendance_settings s ON s.company_id=e.company_id AND s.code=o.type_code
    WHERE e.id IS NULL OR e.company_id IS NULL OR s.code IS NULL
  ) THEN RAISE SQLSTATE 'P7602' USING MESSAGE='Unmatched employee or company code'; END IF;
  IF EXISTS (SELECT FROM public.employee_type_overrides GROUP BY employee_id,type_code HAVING count(*)>1)
  THEN RAISE SQLSTATE 'P7603' USING MESSAGE='Duplicate employee override'; END IF;
END
$pre$;
ALTER TABLE public.employee_type_overrides ADD COLUMN company_id uuid;
UPDATE public.employee_type_overrides o SET company_id=e.company_id
FROM public.employees e WHERE e.id=o.employee_id;
ALTER TABLE public.employee_type_overrides ALTER COLUMN company_id SET NOT NULL;
-- Reuse an existing composite employee key in either order. The v7b settings
-- key must already exist. The FK creation itself validates that prerequisite.
DO $key$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_index i
    JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attname='company_id'
    JOIN pg_attribute b ON b.attrelid=i.indrelid AND b.attname='id'
    WHERE i.indrelid='public.employees'::regclass AND i.indnkeyatts=2
      AND i.indisunique AND i.indisvalid AND i.indimmediate AND i.indisready
      AND i.indpred IS NULL AND i.indexprs IS NULL
      AND ((i.indkey[0]=a.attnum AND i.indkey[1]=b.attnum)
        OR (i.indkey[0]=b.attnum AND i.indkey[1]=a.attnum))
  ) THEN
    CREATE UNIQUE INDEX uq_employees_override_company_id ON public.employees(company_id,id);
  END IF;
END
$key$;
-- Keep the existing employee lifecycle FK. Do not introduce new delete cascades.
ALTER TABLE public.employee_type_overrides
  ADD CONSTRAINT override_employee_company_fk FOREIGN KEY(company_id,employee_id)
    REFERENCES public.employees(company_id,id) ON DELETE NO ACTION,
  ADD CONSTRAINT override_setting_company_fk FOREIGN KEY(company_id,type_code)
    REFERENCES public.attendance_settings(company_id,code) ON DELETE RESTRICT;

CREATE FUNCTION public.fill_override_company_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE own_company uuid;
BEGIN
  SELECT e.company_id INTO own_company FROM public.employees e WHERE e.id=NEW.employee_id;
  IF TG_OP='UPDATE' THEN
    IF NEW.company_id IS DISTINCT FROM OLD.company_id OR own_company IS DISTINCT FROM OLD.company_id THEN
      RAISE SQLSTATE '23503' USING MESSAGE='Override ownership is immutable', CONSTRAINT='override_employee_company_fk';
    END IF;
  END IF;
  IF NEW.company_id IS NULL THEN NEW.company_id:=own_company; END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER override_scope_v1 BEFORE INSERT OR UPDATE OF employee_id,company_id
  ON public.employee_type_overrides FOR EACH ROW EXECUTE FUNCTION public.fill_override_company_v1();

-- The existing trigger is shared by seven tables. Refuse unreviewed
-- differences instead of silently overwriting a customized function.
-- Semantic v7 child-trigger guard (production Supabase-tolerant). Replaces compat $shape$ byte match.
DO $shape$
DECLARE
  child_oid oid := to_regprocedure('public.enforce_child_employee_same_company()');
  src text;
  trig_total int;
  trig_named int;
  meta_nullable int;
BEGIN
  IF child_oid IS NULL THEN
    RAISE EXCEPTION 'v9 shape: missing function public.enforce_child_employee_same_company()';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_proc WHERE oid = child_oid AND prosecdef) THEN
    RAISE EXCEPTION 'v9 shape: enforce_child_employee_same_company must be SECURITY INVOKER (not DEFINER)';
  END IF;

  SELECT replace(prosrc, chr(13), '') INTO src FROM pg_proc WHERE oid = child_oid;

  IF src NOT LIKE '%P1-C08: employee%' OR src NOT LIKE '%P1-C08: child.company_id%' THEN
    RAISE EXCEPTION 'v9 shape: child function missing P1-C08 tenant guards (unexpected body)';
  END IF;

  IF lower(src) NOT LIKE '%from%employees%' THEN
    RAISE EXCEPTION 'v9 shape: child function does not SELECT from employees';
  END IF;

  SELECT count(*) INTO trig_total
  FROM pg_trigger g WHERE g.tgfoid = child_oid AND NOT g.tgisinternal;
  IF trig_total <> 7 THEN
    RAISE EXCEPTION 'v9 shape: expected 7 triggers on enforce_child_employee_same_company, found %', trig_total;
  END IF;

  SELECT count(DISTINCT c.relname) INTO trig_named
  FROM pg_trigger g
  JOIN pg_class c ON c.oid = g.tgrelid
  WHERE g.tgfoid = child_oid AND NOT g.tgisinternal AND g.tgenabled IN ('O','A')
    AND c.relnamespace = 'public'::regnamespace
    AND c.relname IN (
      'attendance_records','attendance_requests','advance_payments','monthly_salary',
      'expense_trips','employee_period_bonuses','employee_bank_details'
    );
  IF trig_named <> 7 THEN
    RAISE EXCEPTION 'v9 shape: expected 7 enabled bindings on canonical child tables, found %', trig_named;
  END IF;

  SELECT count(*) INTO meta_nullable
  FROM pg_attribute
  WHERE attrelid = 'public.attendance_records'::regclass AND NOT attisdropped AND NOT attnotnull
    AND (
      (attname = 'ot_hours' AND atttypid = 'numeric'::regtype)
      OR (attname = 'notes' AND atttypid = 'text'::regtype)
      OR (attname = 'marked_by' AND atttypid = 'uuid'::regtype)
    );
  IF meta_nullable <> 3 THEN
    RAISE EXCEPTION 'v9 shape: attendance_records needs nullable ot_hours, notes, marked_by (found %)', meta_nullable;
  END IF;
END
$shape$;

-- Change only the table reference and path. Retain the existing trigger bindings.
DO $check$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='public.attendance_records'::regclass
      AND tgfoid='public.enforce_child_employee_same_company()'::regprocedure
      AND NOT tgisinternal AND tgenabled IN ('O','A'))
  THEN RAISE EXCEPTION 'Expected v7 attendance trigger'; END IF;
END
$check$;

CREATE OR REPLACE FUNCTION public.enforce_child_employee_same_company()
RETURNS TRIGGER AS $$
DECLARE
  emp_company UUID;
BEGIN
  IF NEW.employee_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT company_id INTO emp_company FROM public.employees WHERE id = NEW.employee_id;
  IF emp_company IS NULL THEN
    RAISE EXCEPTION 'P1-C08: employee % has NULL company_id', NEW.employee_id;
  END IF;
  IF NEW.company_id IS NULL THEN
    NEW.company_id := emp_company;
  ELSIF NEW.company_id IS DISTINCT FROM emp_company THEN
    RAISE EXCEPTION 'P1-C08: child.company_id (%) != employee.company_id (%)',
      NEW.company_id, emp_company;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp;

-- Both attendance RPCs already lock employees before checking the month.
-- Claim the same employee(s) for every salary change, even the first insert
-- in a month. Reject conflicts before persisting a possibly stale calculation.
-- The application must reload and recalculate on conflict. This does not
-- validate the freshness of calculations made before these transactions.
CREATE FUNCTION public.lock_salary_employee_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp AS $lock$
DECLARE
  previous_employee uuid;
  next_employee uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN previous_employee := OLD.employee_id; END IF;
  IF TG_OP <> 'DELETE' THEN next_employee := NEW.employee_id; END IF;
  BEGIN
    PERFORM 1 FROM public.employees e
      WHERE e.id IN (previous_employee,next_employee)
      ORDER BY e.id FOR NO KEY UPDATE NOWAIT;
  EXCEPTION WHEN lock_not_available THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE='Employee busy. Reload and recalculate payroll.';
  END;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$lock$;
CREATE TRIGGER lock_salary_employee_v1
  BEFORE INSERT OR UPDATE OR DELETE ON public.monthly_salary
  FOR EACH ROW EXECUTE FUNCTION public.lock_salary_employee_v1();

-- Serialize changes affecting approved requests with the register's employee
-- row lock. Include both identities when an approved request is reassigned.
-- Payroll changes coordinate on the same employee rows.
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
  -- Row-exclusive locks allow ordinary writes in other companies and
  -- prevent concurrent trigger changes during validation and the write.
  LOCK TABLE public.monthly_salary IN ROW EXCLUSIVE MODE;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid='public.monthly_salary'::regclass
      AND tgname='lock_salary_employee_v1' AND NOT tgisinternal
      AND tgfoid=to_regprocedure('public.lock_salary_employee_v1()')
      AND tgenabled IN ('O','A') AND tgtype=31 AND tgqual IS NULL AND tgattr=''::int2vector
  ) THEN RAISE SQLSTATE 'PT503' USING MESSAGE='Payroll lock prerequisite unavailable'; END IF;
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
      -- Default numeric zero and NULL both represent no overtime for a
      -- manual clear. Keep attribution, notes and all unknown metadata.
      current_row.notes IS NOT NULL OR current_row.marked_by IS NOT NULL
      OR coalesce(current_row.ot_hours,0) <> 0
      OR jsonb_strip_nulls(to_jsonb(current_row) - ARRAY['id','employee_id','company_id','date',
        'month','year','status','revision','created_at','updated_at','ot_hours']) <> '{}'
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

  -- Same table order as the register. Manual edits hold employee FOR SHARE,
  -- approvals take FOR UPDATE on that employee. Other companies can proceed.
  LOCK TABLE public.attendance_records IN ROW EXCLUSIVE MODE;
  LOCK TABLE public.attendance_requests IN ROW EXCLUSIVE MODE;
  -- Row-exclusive locks allow ordinary writes in other companies and
  -- prevent concurrent trigger changes during validation and the write.
  LOCK TABLE public.monthly_salary IN ROW EXCLUSIVE MODE;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid='public.monthly_salary'::regclass
      AND tgname='lock_salary_employee_v1' AND NOT tgisinternal
      AND tgfoid=to_regprocedure('public.lock_salary_employee_v1()')
      AND tgenabled IN ('O','A') AND tgtype=31 AND tgqual IS NULL AND tgattr=''::int2vector
  ) THEN RAISE SQLSTATE 'PT503' USING MESSAGE='Payroll lock prerequisite unavailable'; END IF;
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

  -- A global profile must be active. For non-platform reviewers recheck
  -- the active company role under a row lock, then the warehouse assignment.
  SELECT (u.is_super_admin IS TRUE OR u.role = 'super_admin') INTO platform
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


INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v9-phase2b-attendance-payroll-safety', 'Phase 2B attendance RPCs, revision, payroll coordination triggers')
ON CONFLICT (version) DO NOTHING;

COMMIT;
