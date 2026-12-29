-- v16: Private profile photo columns and storage bucket.
-- Prerequisites: v7b tenant hardening and v13 professional payroll chain.
-- Does not change attendance or payroll formulas.
-- Storage bucket insert runs only when the Supabase storage schema is present.
-- Rollback: restore the previous API first, then drop the columns and bucket after backing up objects.

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v16-profile-avatars') THEN
    RAISE EXCEPTION 'v16-profile-avatars already applied';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7b') THEN
    RAISE EXCEPTION 'v16 requires v7b';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v13-phase3-professional-payroll') THEN
    RAISE EXCEPTION 'v16 requires v13-phase3-professional-payroll';
  END IF;
END
$gate$;

ALTER TABLE public.user_profiles
  ADD COLUMN IF NOT EXISTS avatar_storage_path TEXT;

ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS avatar_storage_path TEXT;

DO $storage$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'storage')
     AND EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'storage' AND table_name = 'buckets'
     ) THEN
    INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    VALUES (
      'profile-avatars',
      'profile-avatars',
      false,
      409600,
      ARRAY['image/png', 'image/jpeg', 'image/webp']
    )
    ON CONFLICT (id) DO NOTHING;
  END IF;
END
$storage$;

INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v16-profile-avatars', 'Private profile photo columns and storage bucket')
ON CONFLICT (version) DO NOTHING;

COMMIT;
