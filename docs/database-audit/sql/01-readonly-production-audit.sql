-- =============================================================================
-- Attivro — READ-ONLY production database audit (Supabase SQL Editor)
-- Run as postgres / service role. Do NOT run proposed migration scripts here.
-- =============================================================================
-- BEFORE RUNNING: confirm project ref matches Render SUPABASE_URL host
--   e.g. https://<PROJECT_REF>.supabase.co → project ref = <PROJECT_REF>

-- A. Identity / connection
SELECT
  current_database() AS db_name,
  current_user AS db_user,
  version() AS pg_version;

-- B. Schema version registry (migration history signal — not proof of full apply)
SELECT * FROM atd_schema_version ORDER BY applied_at;

-- C. All public tables
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
ORDER BY table_name;

-- D. Column inventory (public)
SELECT table_name, column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public'
ORDER BY table_name, ordinal_position;

-- E. Primary keys & uniques (constraints)
SELECT
  tc.table_name,
  tc.constraint_type,
  tc.constraint_name,
  kcu.column_name
FROM information_schema.table_constraints tc
JOIN information_schema.key_column_usage kcu
  ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
WHERE tc.table_schema = 'public'
  AND tc.constraint_type IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY')
ORDER BY tc.table_name, tc.constraint_type, tc.constraint_name;

-- F. Foreign keys detail
SELECT
  conrelid::regclass AS source_table,
  a.attname AS source_column,
  confrelid::regclass AS target_table,
  af.attname AS target_column,
  con.conname AS fk_name
FROM pg_constraint con
JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY (con.conkey)
JOIN pg_attribute af ON af.attrelid = con.confrelid AND af.attnum = ANY (con.confkey)
WHERE con.contype = 'f' AND con.connamespace = 'public'::regnamespace
ORDER BY 1, 2;

-- G. Indexes
SELECT tablename, indexname, indexdef
FROM pg_indexes
WHERE schemaname = 'public'
ORDER BY tablename, indexname;

-- H. Triggers
SELECT event_object_table AS table_name, trigger_name, action_timing, event_manipulation
FROM information_schema.triggers
WHERE trigger_schema = 'public'
ORDER BY 1, 2;

-- I. Functions (public) + SECURITY DEFINER
SELECT
  p.proname AS function_name,
  pg_get_function_identity_arguments(p.oid) AS args,
  p.prosecdef AS security_definer
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
ORDER BY 1;

-- J. RLS enabled
SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r'
ORDER BY 1;

-- K. RLS policies
SELECT schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;

-- L. Table grants (anon, authenticated, service_role)
SELECT grantee, table_name, privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND grantee IN ('anon', 'authenticated', 'service_role', 'postgres')
ORDER BY table_name, grantee, privilege_type;

-- M. Storage buckets
SELECT id, name, public, file_size_limit, allowed_mime_types
FROM storage.buckets
ORDER BY id;

-- N. Storage policies (objects)
SELECT policyname, roles, cmd, qual, with_check
FROM pg_policies
WHERE schemaname = 'storage' AND tablename = 'objects'
ORDER BY policyname;

-- O. v7 drift probes (expected after full tenant migration)
SELECT
  EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'warehouses' AND column_name = 'company_id'
  ) AS warehouses_has_company_id,
  EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'companies'
  ) AS companies_table_exists,
  EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'company_members'
  ) AS company_members_exists;

-- P. Partial onboarding / orphan signals (counts only)
SELECT count(*) AS companies_not_done
FROM companies
WHERE onboarding_step IS DISTINCT FROM 'done';

SELECT count(*) AS company_members_without_warehouse_member
FROM company_members cm
WHERE cm.is_active
  AND NOT EXISTS (
    SELECT 1 FROM warehouse_members wm WHERE wm.user_id = cm.user_id
  );

SELECT count(*) AS warehouses_without_company_id
FROM warehouses
WHERE company_id IS NULL;

-- Q. Global site code constraint (legacy vs v7b)
SELECT conname, contype
FROM pg_constraint
WHERE conrelid = 'public.warehouses'::regclass;

-- R. Employee PIN column type
SELECT column_name, data_type, character_maximum_length
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'employees' AND column_name = 'login_pin';