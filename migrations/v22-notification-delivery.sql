-- v22: Per-recipient/device notification delivery and retry state.
-- Prerequisites: v14 reminder keys.
-- Exactly-once external delivery is not claimed; FCM cannot guarantee it.
-- Rollback: restore the previous API, then drop the table after backing up rows.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v22-notification-delivery') THEN
    RAISE EXCEPTION 'v22-notification-delivery already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v14-attendance-calendar-reminders') THEN
    RAISE EXCEPTION 'v22 requires v14-attendance-calendar-reminders';
  END IF;
END
$gate$;

CREATE TABLE IF NOT EXISTS public.notification_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id),
  reminder_key text,
  audience text NOT NULL CHECK (audience IN ('admin', 'employee')),
  user_id uuid,
  employee_id uuid,
  device_token text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'sent', 'failed', 'invalid')),
  attempt_count integer NOT NULL DEFAULT 0,
  last_error text,
  claimed_at timestamptz,
  sent_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, reminder_key, device_token)
);

CREATE INDEX IF NOT EXISTS idx_notification_deliveries_retry
  ON public.notification_deliveries (company_id, status, updated_at);

REVOKE ALL ON TABLE public.notification_deliveries FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.notification_deliveries TO service_role;

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v22-notification-delivery', 'Per-device notification delivery and retry state')
ON CONFLICT (version) DO NOTHING;

COMMIT;
