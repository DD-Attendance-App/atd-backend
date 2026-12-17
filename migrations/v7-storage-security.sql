-- =============================================================================
-- v7-storage-security.sql (P1-C12)
-- Private expense-proofs bucket + deny direct storage access for anon/authenticated.
-- Backend service role performs upload/signed URL after app-layer authz.
-- Apply after v7. Safe to re-run.
-- =============================================================================

BEGIN;

-- Ensure bucket exists and is private (Supabase storage schema)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'expense-proofs',
  'expense-proofs',
  false,
  8388608,
  ARRAY['image/jpeg','image/jpg','image/png','image/webp','image/gif','application/pdf']
)
ON CONFLICT (id) DO UPDATE SET
  public = false,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Drop existing policies on storage.objects for this bucket
DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
      AND (
        policyname ILIKE '%expense%'
        OR qual::text ILIKE '%expense-proofs%'
        OR with_check::text ILIKE '%expense-proofs%'
      )
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON storage.objects', pol.policyname);
  END LOOP;
END $$;

-- Deny all direct client access to expense-proofs objects
DROP POLICY IF EXISTS expense_proofs_deny_anon ON storage.objects;
DROP POLICY IF EXISTS expense_proofs_deny_authenticated ON storage.objects;

CREATE POLICY expense_proofs_deny_anon ON storage.objects
  AS RESTRICTIVE FOR ALL TO anon
  USING (bucket_id <> 'expense-proofs')
  WITH CHECK (bucket_id <> 'expense-proofs');

CREATE POLICY expense_proofs_deny_authenticated ON storage.objects
  AS RESTRICTIVE FOR ALL TO authenticated
  USING (bucket_id <> 'expense-proofs')
  WITH CHECK (bucket_id <> 'expense-proofs');

-- Note: service_role bypasses RLS and is the only writer/reader via backend.
-- Path convention enforced in application: c/{company_uuid}/{tripId}/{kind}/{file}
-- Legacy paths without c/ prefix are readable only via backend after trip authz.

INSERT INTO atd_schema_version (version, notes)
VALUES ('v7-storage', 'private expense-proofs; deny anon/authenticated object access')
ON CONFLICT (version) DO UPDATE SET applied_at = NOW(), notes = EXCLUDED.notes;

COMMIT;
