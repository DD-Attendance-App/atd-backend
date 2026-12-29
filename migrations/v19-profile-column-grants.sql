-- v19: Restrict authenticated writes on user_profiles.
-- Prerequisites: v7 and v16.
-- Authenticated clients may update only display_name on their own row.
-- Role, activation, platform flags, and avatar ownership stay service-role only.
-- Rollback: restore the previous API, then restore GRANT SELECT, UPDATE ON user_profiles.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v19-profile-column-grants') THEN
    RAISE EXCEPTION 'v19-profile-column-grants already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7') THEN
    RAISE EXCEPTION 'v19 requires v7';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v16-profile-avatars') THEN
    RAISE EXCEPTION 'v19 requires v16-profile-avatars';
  END IF;
END
$gate$;

REVOKE ALL ON TABLE public.user_profiles FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.user_profiles TO authenticated;
GRANT UPDATE (display_name) ON TABLE public.user_profiles TO authenticated;

DROP POLICY IF EXISTS user_profiles_self_update_safe ON public.user_profiles;
CREATE POLICY user_profiles_self_update_safe ON public.user_profiles
  FOR UPDATE TO authenticated
  USING (id = auth.uid())
  WITH CHECK (
    id = auth.uid()
    AND is_super_admin IS NOT TRUE
    AND role IS DISTINCT FROM 'super_admin'
    AND role IS DISTINCT FROM 'platform_super_admin'
  );

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v19-profile-column-grants', 'Authenticated profile updates limited to display_name')
ON CONFLICT (version) DO NOTHING;

COMMIT;
