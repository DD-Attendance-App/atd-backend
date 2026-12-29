-- v17: Employee JWT revocation via emp_token_version.
-- Prerequisites: v13 professional payroll chain. Apply after v16 in the paired release.
-- Logout, PIN change, and archive increment the version so earlier tokens fail.
-- Refresh reissues a token with the current version and does not restore a revoked session.
-- Rollback: restore the previous API first, then drop the column.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v17-employee-session-revocation') THEN
    RAISE EXCEPTION 'v17-employee-session-revocation already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v13-phase3-professional-payroll') THEN
    RAISE EXCEPTION 'v17 requires v13-phase3-professional-payroll';
  END IF;
END
$gate$;

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS emp_token_version INTEGER NOT NULL DEFAULT 1;

ALTER TABLE public.employees
  DROP CONSTRAINT IF EXISTS employees_emp_token_version_check;
ALTER TABLE public.employees
  ADD CONSTRAINT employees_emp_token_version_check
  CHECK (emp_token_version >= 1);

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v17-employee-session-revocation', 'Employee JWT revocation via emp_token_version')
ON CONFLICT (version) DO NOTHING;

COMMIT;
