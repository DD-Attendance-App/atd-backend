-- v7c: Per-company salary working-days divisor (local / staging review)
-- Default 26 preserves existing payroll formulas.

BEGIN;

ALTER TABLE companies
  ADD COLUMN IF NOT EXISTS salary_working_days INT NOT NULL DEFAULT 26;

ALTER TABLE companies DROP CONSTRAINT IF EXISTS companies_salary_working_days_check;
ALTER TABLE companies ADD CONSTRAINT companies_salary_working_days_check
  CHECK (salary_working_days >= 1 AND salary_working_days <= 31);

COMMENT ON COLUMN companies.salary_working_days IS 'Divisor for monthly_salary → per-day rate (default 26).';

INSERT INTO atd_schema_version (version, notes)
VALUES ('v7c-payroll-divisor', 'Company salary_working_days column')
ON CONFLICT (version) DO NOTHING;

COMMIT;