-- v27: Automation job bounded retry/backoff and company-scoped permanent-failure recovery.
-- Prerequisites: v26-advance-operation-idempotency (scheduler RPCs from v11/v12b).
-- Rollback (application-only): restore claim_automation_job from v12b; DROP reset_automation_job_retry;
--   Removing v27 schema_version row is optional; gate prevents accidental double-apply.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v27-automation-job-retry-backoff') THEN
    RAISE EXCEPTION 'v27-automation-job-retry-backoff already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v26-advance-operation-idempotency') THEN
    RAISE EXCEPTION 'v27 requires v26-advance-operation-idempotency';
  END IF;
  IF to_regprocedure('public.claim_automation_job(uuid,text,text)') IS NULL THEN
    RAISE EXCEPTION 'v27 requires claim_automation_job';
  END IF;
END
$gate$;

-- Reclaim failed jobs only when retry budget/backoff allows; never reclaim succeeded.
-- Legacy failed rows (generic JSON, no failure_class) remain reclaimable (failure_class coalesce retryable).
CREATE OR REPLACE FUNCTION public.claim_automation_job(
  p_company uuid, p_job_type text, p_run_key text
) RETURNS uuid
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE job_id uuid;
BEGIN
  IF p_company IS NULL OR p_job_type IS NULL OR p_run_key IS NULL
     OR p_job_type NOT IN ('auto_mark','reminders','leave_accrual','leave_carry_forward','leave_expiry')
  THEN RAISE EXCEPTION 'invalid job claim'; END IF;

  INSERT INTO public.automation_job_runs (company_id, job_type, run_key, status, started_at)
  VALUES (p_company, p_job_type, p_run_key, 'running', NOW())
  ON CONFLICT (company_id, job_type, run_key) DO UPDATE
    SET status = 'running', started_at = NOW(), finished_at = NULL
    WHERE (
      automation_job_runs.status = 'failed'
      AND coalesce(automation_job_runs.result->>'failure_class', 'retryable') <> 'permanent'
      AND coalesce((automation_job_runs.result->>'retry_count')::int, 0)
          < coalesce((automation_job_runs.result->>'max_retries')::int, 12)
      AND (
        automation_job_runs.result->>'next_retry_at' IS NULL
        OR (automation_job_runs.result->>'next_retry_at')::timestamptz <= NOW()
      )
    ) OR (
      automation_job_runs.status = 'running'
      AND automation_job_runs.started_at < NOW() - INTERVAL '30 minutes'
    )
  RETURNING id INTO job_id;

  RETURN job_id;
END;
$$;

-- After configuration correction (e.g. attendance codes provisioned), operators may reset a permanent failed job.
CREATE OR REPLACE FUNCTION public.reset_automation_job_retry(
  p_company uuid,
  p_job_type text,
  p_run_key text,
  p_reason text DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE updated int;
BEGIN
  IF p_company IS NULL OR p_job_type IS NULL OR p_run_key IS NULL
     OR p_job_type NOT IN ('auto_mark','reminders','leave_accrual','leave_carry_forward','leave_expiry')
  THEN RAISE EXCEPTION 'invalid job reset'; END IF;

  PERFORM 1 FROM public.companies WHERE id = p_company FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'company not found'; END IF;

  UPDATE public.automation_job_runs
    SET result = coalesce(result, '{}'::jsonb) || jsonb_build_object(
      'failure_class', 'retryable',
      'retry_count', 0,
      'next_retry_at', NULL,
      'recovery_reset_at', to_jsonb(NOW()),
      'recovery_reason', coalesce(nullif(trim(p_reason), ''), 'operator_reset')
    )
    WHERE company_id = p_company
      AND job_type = p_job_type
      AND run_key = p_run_key
      AND status = 'failed';

  GET DIAGNOSTICS updated = ROW_COUNT;
  RETURN updated = 1;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_automation_job(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_automation_job(uuid, text, text) TO service_role;

REVOKE ALL ON FUNCTION public.reset_automation_job_retry(uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_automation_job_retry(uuid, text, text, text) TO service_role;

INSERT INTO public.atd_schema_version (version, notes)
VALUES (
  'v27-automation-job-retry-backoff',
  'Scheduler claim backoff; reset_automation_job_retry for permanent failures after config fix'
);

COMMIT;