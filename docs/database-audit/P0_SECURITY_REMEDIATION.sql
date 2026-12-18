-- Attivro P0 security remediation - legacy_p0 (idempotent, single transaction)
-- NOT AUTHORIZED for production until backup + staging pass.
-- Target: qsirifxnkwyioyrfctxb

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

-- 0) Pre-check
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'companies'
  ) THEN
    RAISE EXCEPTION 'abort: companies table present - use tenant track';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'user_profiles'
  ) THEN
    RAISE EXCEPTION 'abort: user_profiles missing';
  END IF;
END $$;

-- 1) Ensure RLS on all legacy public heap tables (audit 2026-12-18.3: all 21 enabled)
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'advance_payments','atd_schema_version','attendance_records','attendance_requests',
    'attendance_settings','attendance_types','employee_bank_details','employee_period_bonuses',
    'employee_sessions','employee_type_overrides','employees','expense_funds','expense_lines',
    'expense_trips','extra_payments','holidays','leave_bonus_rules','monthly_salary',
    'user_profiles','warehouse_members','warehouses'
  ] LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    END IF;
  END LOOP;
END $$;

-- 2) SECURITY DEFINER hardening
ALTER FUNCTION public.is_admin() SET search_path = public, pg_temp;

CREATE OR REPLACE FUNCTION public.enforce_user_profile_privilege_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  jwt_role text := nullif(trim(current_setting('request.jwt.claim.role', true)), '');
BEGIN
  IF jwt_role = 'service_role' THEN
    RETURN NEW;
  END IF;
  -- Direct SQL Editor (no JWT); never bypass when JWT role is set (PostgREST paths)
  IF jwt_role IS NULL AND session_user IN ('postgres', 'supabase_admin') THEN
    RETURN NEW;
  END IF;
  IF NEW.role IS DISTINCT FROM OLD.role
     OR NEW.is_super_admin IS DISTINCT FROM OLD.is_super_admin
     OR NEW.is_active IS DISTINCT FROM OLD.is_active THEN
    RAISE EXCEPTION 'P0: role, is_super_admin and is_active are not client-writable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_user_profiles_privilege_immutable ON public.user_profiles;
CREATE TRIGGER trg_user_profiles_privilege_immutable
  BEFORE UPDATE ON public.user_profiles
  FOR EACH ROW EXECUTE FUNCTION public.enforce_user_profile_privilege_immutable();

-- 3) user_profiles: backend-only (drop client self-manage; no replacement policies)
DROP POLICY IF EXISTS "Users manage own profile" ON public.user_profiles;
DROP POLICY IF EXISTS user_profiles_self_select ON public.user_profiles;
DROP POLICY IF EXISTS user_profiles_self_update_safe ON public.user_profiles;

-- 4) Drop permissive authenticated ALL (qual true) - 10 production policies
DROP POLICY IF EXISTS auth_all_settings ON public.attendance_settings;
DROP POLICY IF EXISTS auth_employee_bank ON public.employee_bank_details;
DROP POLICY IF EXISTS auth_emp_period_bonuses ON public.employee_period_bonuses;
DROP POLICY IF EXISTS auth_all_overrides ON public.employee_type_overrides;
DROP POLICY IF EXISTS auth_expense_funds ON public.expense_funds;
DROP POLICY IF EXISTS auth_expense_lines ON public.expense_lines;
DROP POLICY IF EXISTS auth_expense_trips ON public.expense_trips;
DROP POLICY IF EXISTS auth_leave_bonus_rules ON public.leave_bonus_rules;
DROP POLICY IF EXISTS auth_warehouse_members ON public.warehouse_members;
DROP POLICY IF EXISTS auth_warehouses ON public.warehouses;
DROP POLICY IF EXISTS "auth_warehouses" ON public.warehouses;
DROP POLICY IF EXISTS "auth_warehouse_members" ON public.warehouse_members;

-- 5) Restrictive deny for anon + authenticated (idempotent)
DO $$
DECLARE
  r record;
  pol text;
BEGIN
  FOR r IN
    SELECT c.relname AS tbl
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relispartition
      AND c.relname <> 'atd_schema_version'
  LOOP
    pol := 'attivro_p0_deny_' || r.tbl;
    BEGIN
      EXECUTE format(
        'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)',
        pol, r.tbl
      );
    EXCEPTION
      WHEN duplicate_object THEN NULL;
    END;
  END LOOP;
END $$;

-- 6) Revoke direct client table/sequence/routine access (service_role unchanged)
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM anon, authenticated;

GRANT USAGE ON SCHEMA public TO anon, authenticated;

-- 7) Revoke client EXECUTE on public routines that inherited PUBLIC (audit 2026-12-18.3)
DO $$
BEGIN
  IF to_regprocedure('public.is_admin()') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.is_admin() FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.is_admin() TO service_role;
  END IF;
  IF to_regprocedure('public.update_updated_at()') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.update_updated_at() FROM PUBLIC, anon, authenticated;
  END IF;
  IF to_regprocedure('public.rls_auto_enable()') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.rls_auto_enable() FROM PUBLIC, anon, authenticated;
  END IF;
END $$;

-- 8) Registry
INSERT INTO public.atd_schema_version (version, notes)
VALUES (
  'p0-rls-hardening-2026-12-18',
  'P0: RLS enforce, deny direct anon/authenticated, revoke grants/routine EXECUTE, profile privilege trigger'
)
ON CONFLICT (version) DO UPDATE SET applied_at = NOW(), notes = EXCLUDED.notes;

COMMIT;