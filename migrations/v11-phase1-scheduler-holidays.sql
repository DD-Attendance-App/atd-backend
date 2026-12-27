-- v11: Scheduler job claims + state/region holidays (after v10).
-- Idempotent claim prevents duplicate auto-mark / reminder runs across instances.

BEGIN;

-- Company default region for state holidays (ISO-ish, e.g. IN-MH, IN-KA)
ALTER TABLE public.companies
  ADD COLUMN IF NOT EXISTS holiday_region_code TEXT;

ALTER TABLE public.companies
  ADD COLUMN IF NOT EXISTS auto_mark_lookback_days INT NOT NULL DEFAULT 7;

ALTER TABLE public.companies DROP CONSTRAINT IF EXISTS companies_auto_mark_lookback_days_check;
ALTER TABLE public.companies ADD CONSTRAINT companies_auto_mark_lookback_days_check
  CHECK (auto_mark_lookback_days >= 1 AND auto_mark_lookback_days <= 62);

ALTER TABLE public.company_holidays
  ADD COLUMN IF NOT EXISTS region_code TEXT;

ALTER TABLE public.company_holidays DROP CONSTRAINT IF EXISTS company_holidays_kind_check;
ALTER TABLE public.company_holidays ADD CONSTRAINT company_holidays_kind_check
  CHECK (kind IN ('national', 'state', 'festival', 'custom'));

-- Allow multiple state holidays on the same date for different regions.
ALTER TABLE public.company_holidays
  DROP CONSTRAINT IF EXISTS company_holidays_company_id_warehouse_id_holiday_date_key;
DROP INDEX IF EXISTS company_holidays_company_id_warehouse_id_holiday_date_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_company_holidays_scope
  ON public.company_holidays (company_id, warehouse_id, holiday_date, region_code)
  NULLS NOT DISTINCT;

CREATE TABLE IF NOT EXISTS public.automation_job_runs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  job_type      TEXT NOT NULL CHECK (job_type IN ('auto_mark', 'reminders')),
  run_key       TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  started_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at   TIMESTAMPTZ,
  result        JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (company_id, job_type, run_key)
);

CREATE INDEX IF NOT EXISTS idx_automation_job_runs_status
  ON public.automation_job_runs(status, started_at);

-- Claim a job row. Returns id when this caller owns the run; NULL if already done or held.
CREATE OR REPLACE FUNCTION public.claim_automation_job(
  p_company uuid,
  p_job_type text,
  p_run_key text
) RETURNS uuid
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE
  job_id uuid;
BEGIN
  IF p_company IS NULL OR p_job_type IS NULL OR p_run_key IS NULL
     OR p_job_type NOT IN ('auto_mark', 'reminders')
  THEN RAISE EXCEPTION 'invalid job claim'; END IF;

  INSERT INTO public.automation_job_runs (company_id, job_type, run_key, status, started_at)
  VALUES (p_company, p_job_type, p_run_key, 'running', NOW())
  ON CONFLICT (company_id, job_type, run_key) DO UPDATE
    SET status = 'running',
        started_at = NOW(),
        finished_at = NULL,
        result = '{}'::jsonb
    WHERE public.automation_job_runs.status = 'failed'
       OR (
         public.automation_job_runs.status = 'running'
         AND public.automation_job_runs.started_at < NOW() - INTERVAL '30 minutes'
       )
  RETURNING id INTO job_id;

  RETURN job_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_automation_job(
  p_job_id uuid,
  p_status text,
  p_result jsonb DEFAULT '{}'::jsonb
) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
BEGIN
  IF p_status NOT IN ('succeeded', 'failed') THEN RAISE EXCEPTION 'invalid job status'; END IF;
  UPDATE public.automation_job_runs
    SET status = p_status, finished_at = NOW(), result = coalesce(p_result, '{}'::jsonb)
    WHERE id = p_job_id AND status = 'running';
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_automation_job(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_automation_job(uuid, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.complete_automation_job(uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_automation_job(uuid, text, jsonb) TO service_role;

DO $$
BEGIN
  ALTER TABLE public.automation_job_runs ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.automation_job_runs FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS automation_job_runs_deny_direct ON public.automation_job_runs;
  CREATE POLICY automation_job_runs_deny_direct ON public.automation_job_runs
    AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);
  REVOKE ALL ON TABLE public.automation_job_runs FROM anon, authenticated;
  GRANT ALL ON TABLE public.automation_job_runs TO service_role;
END $$;

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v11-phase1-scheduler-holidays', 'Scheduler job claims + state/region holidays')
ON CONFLICT (version) DO NOTHING;

COMMIT;
