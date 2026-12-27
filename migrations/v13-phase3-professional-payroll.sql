-- v13: Phase 3 — payslip snapshots, company branding, audit log, employee exit dates.
-- Prerequisites: v12b recorded.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v13-phase3-professional-payroll') THEN
    RAISE EXCEPTION 'v13-phase3-professional-payroll already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v12b-phase2-workforce-hardening') THEN
    RAISE EXCEPTION 'v13 requires v12b-phase2-workforce-hardening';
  END IF;
END
$gate$;

ALTER TABLE public.companies
  ADD COLUMN IF NOT EXISTS legal_name TEXT,
  ADD COLUMN IF NOT EXISTS business_address TEXT,
  ADD COLUMN IF NOT EXISTS business_phone TEXT,
  ADD COLUMN IF NOT EXISTS business_email TEXT,
  ADD COLUMN IF NOT EXISTS tax_id TEXT,
  ADD COLUMN IF NOT EXISTS payslip_footer_note TEXT,
  ADD COLUMN IF NOT EXISTS logo_storage_path TEXT;

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS exit_date DATE,
  ADD COLUMN IF NOT EXISTS last_working_day DATE;

COMMENT ON COLUMN public.employees.exit_date IS 'HR exit / separation date; eligibility ends after this day when set.';
COMMENT ON COLUMN public.employees.last_working_day IS 'Last day counted for attendance/payroll; defaults to exit_date when only one is set.';

ALTER TABLE public.monthly_salary
  ADD COLUMN IF NOT EXISTS payslip_snapshot JSONB,
  ADD COLUMN IF NOT EXISTS payslip_finalized_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.tenant_audit_log (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  category        TEXT NOT NULL CHECK (category IN (
    'attendance', 'payroll', 'salary_payment', 'employee', 'company_settings', 'bulk_import'
  )),
  action          TEXT NOT NULL,
  entity_type     TEXT,
  entity_id       UUID,
  actor_user_id   UUID,
  actor_label     TEXT,
  old_values      JSONB,
  new_values      JSONB,
  metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tenant_audit_company_created
  ON public.tenant_audit_log (company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tenant_audit_company_category
  ON public.tenant_audit_log (company_id, category, created_at DESC);

ALTER TABLE public.tenant_audit_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tenant_audit_log FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.tenant_audit_log TO service_role;

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v13-phase3-professional-payroll', 'Payslip snapshots, branding fields, audit log, employee exit dates')
ON CONFLICT (version) DO NOTHING;

COMMIT;