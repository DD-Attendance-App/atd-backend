-- =============================================================================
-- Optional Supabase scheduler (pg_cron + pg_net) — evaluation / staging only.
-- Triggers the existing Render backend tick endpoint; no extra paid cron service.
--
-- Prerequisites (Supabase Dashboard → Database → Extensions):
--   pg_cron, pg_net enabled.
-- Vault: store scheduler secret (Dashboard → Project Settings → Vault) as
--   scheduler_cron_secret matching Render env SCHEDULER_CRON_SECRET.
--
-- Replace placeholders before running in SQL editor (NOT part of v10/v11 chain):
--   {{RENDER_API_BASE}}  e.g. https://your-service.onrender.com
-- =============================================================================

-- Example: run every 15 minutes UTC (adjust for your traffic / Render cold starts).
SELECT cron.schedule(
  'attivro-scheduler-tick',
  '*/15 * * * *',
  $$
  SELECT net.http_post(
    url := '{{RENDER_API_BASE}}/api/internal/scheduler/tick',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-Scheduler-Secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'scheduler_cron_secret' LIMIT 1)
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  ) AS request_id;
  $$
);

-- Verify jobs: SELECT * FROM cron.job;
-- Unschedule: SELECT cron.unschedule('attivro-scheduler-tick');

-- Notes:
-- • In-process SCHEDULER_ENABLED on Render still works; pg_cron is an independent wake-up.
-- • Disable in-process tick if you rely solely on pg_cron to avoid duplicate work (claims dedupe).
-- • pg_net failures appear in net._http_response; monitor via Supabase logs.