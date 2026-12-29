-- v8b: Documented attendance_records shape required by v9.
-- Prerequisites: v8-payroll-atomic-upsert.
-- Fresh v1 databases have nullable ot_hours and notes, but no marked_by.
-- This bridge adds nullable marked_by, keeps ot_hours and notes nullable,
-- and sets the hosted-equivalent ot_hours default of 0.
-- Existing attendance rows are preserved. No financial formulas change.
-- Apply after v8 and before v9. Do not rewrite v9.
-- Rollback: restore from backup. Do not drop marked_by after v9 has used it.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v8b-attendance-record-shape') THEN
    RAISE EXCEPTION 'v8b-attendance-record-shape already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v8-payroll-atomic-upsert') THEN
    RAISE EXCEPTION 'v8b requires v8-payroll-atomic-upsert';
  END IF;
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v9-phase2b-attendance-payroll-safety') THEN
    RAISE EXCEPTION 'v8b must run before v9-phase2b-attendance-payroll-safety';
  END IF;
END
$gate$;

LOCK TABLE public.attendance_records IN SHARE ROW EXCLUSIVE MODE;

DO $validate$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'attendance_records' AND column_name = 'ot_hours'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'attendance_records' AND column_name = 'notes'
  ) THEN
    RAISE EXCEPTION 'v8b requires attendance_records.ot_hours and notes from the v1 baseline';
  END IF;
END
$validate$;

ALTER TABLE public.attendance_records
  ALTER COLUMN ot_hours DROP NOT NULL,
  ALTER COLUMN notes DROP NOT NULL,
  ALTER COLUMN ot_hours SET DEFAULT 0;

ALTER TABLE public.attendance_records
  ADD COLUMN IF NOT EXISTS marked_by uuid REFERENCES public.user_profiles(id);

DO $shape$
DECLARE
  meta_nullable int;
BEGIN
  SELECT count(*) INTO meta_nullable
  FROM pg_attribute
  WHERE attrelid = 'public.attendance_records'::regclass AND NOT attisdropped AND NOT attnotnull
    AND (
      (attname = 'ot_hours' AND atttypid = 'numeric'::regtype)
      OR (attname = 'notes' AND atttypid = 'text'::regtype)
      OR (attname = 'marked_by' AND atttypid = 'uuid'::regtype)
    );
  IF meta_nullable <> 3 THEN
    RAISE EXCEPTION 'v8b shape: attendance_records needs nullable ot_hours, notes, marked_by (found %)', meta_nullable;
  END IF;
END
$shape$;

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v8b-attendance-record-shape', 'Nullable marked_by and hosted-equivalent attendance metadata before v9')
ON CONFLICT (version) DO NOTHING;

COMMIT;
