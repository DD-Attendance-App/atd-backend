-- v23: Audit trail for platform MFA factor replacement.
-- Prerequisites: v7. Does not enable MFA in Auth; that remains an owner action.
-- Recovery authority is not defined here.
-- Rollback: restore the previous API, then drop the table after backing up rows.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v23-platform-mfa-audit') THEN
    RAISE EXCEPTION 'v23-platform-mfa-audit already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7') THEN
    RAISE EXCEPTION 'v23 requires v7';
  END IF;
END
$gate$;

CREATE TABLE IF NOT EXISTS public.platform_mfa_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  action text NOT NULL,
  factor_id text,
  aal text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE public.platform_mfa_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.platform_mfa_events TO service_role;

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v23-platform-mfa-audit', 'Platform MFA enrollment and challenge audit events')
ON CONFLICT (version) DO NOTHING;

COMMIT;
