-- BATCH 1a — Add nullable company_id columns (v7 §2 subset)
-- DO NOT RUN IN PRODUCTION WITHOUT APPROVAL
-- Preconditions: 00-pre-migration-validation.sql, backup T0, write freeze

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'companies'
  ) THEN
    RAISE EXCEPTION 'abort: companies table required for v7 columns';
  END IF;
END $$;

ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE employees ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE attendance_settings ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE leave_bonus_rules ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE expense_trips ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE attendance_records ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE advance_payments ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE monthly_salary ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE attendance_requests ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE employee_period_bonuses ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
ALTER TABLE employee_bank_details ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);

CREATE INDEX IF NOT EXISTS idx_warehouses_company ON warehouses(company_id);
CREATE INDEX IF NOT EXISTS idx_employees_company ON employees(company_id);

-- Do NOT insert atd_schema_version v7 until full batch 1d + verification passes

COMMIT;