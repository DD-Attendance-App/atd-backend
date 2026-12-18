-- P0 targeted rollback - restores production legacy_p0 ACL from audit 2026-12-18.3
-- Does NOT grant sequences (not in audit export). Does NOT disable RLS.

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

DELETE FROM public.atd_schema_version WHERE version = 'p0-rls-hardening-2026-12-18';

DROP POLICY IF EXISTS user_profiles_self_select ON public.user_profiles;
DROP POLICY IF EXISTS user_profiles_self_update_safe ON public.user_profiles;

DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT policyname, tablename FROM pg_policies
    WHERE schemaname = 'public' AND policyname LIKE 'attivro_p0_deny_%'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', r.policyname, r.tablename);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS trg_user_profiles_privilege_immutable ON public.user_profiles;
DROP FUNCTION IF EXISTS public.enforce_user_profile_privilege_immutable();

ALTER FUNCTION public.is_admin() RESET search_path;

-- Policies (audit JSON exact definitions)
DROP POLICY IF EXISTS auth_all_settings ON public.attendance_settings;
CREATE POLICY auth_all_settings ON public.attendance_settings
  FOR ALL TO authenticated USING (true);

DROP POLICY IF EXISTS auth_employee_bank ON public.employee_bank_details;
CREATE POLICY auth_employee_bank ON public.employee_bank_details
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS auth_emp_period_bonuses ON public.employee_period_bonuses;
CREATE POLICY auth_emp_period_bonuses ON public.employee_period_bonuses
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS auth_all_overrides ON public.employee_type_overrides;
CREATE POLICY auth_all_overrides ON public.employee_type_overrides
  FOR ALL TO authenticated USING (true);

DROP POLICY IF EXISTS auth_expense_funds ON public.expense_funds;
CREATE POLICY auth_expense_funds ON public.expense_funds
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS auth_expense_lines ON public.expense_lines;
CREATE POLICY auth_expense_lines ON public.expense_lines
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS auth_expense_trips ON public.expense_trips;
CREATE POLICY auth_expense_trips ON public.expense_trips
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS auth_leave_bonus_rules ON public.leave_bonus_rules;
CREATE POLICY auth_leave_bonus_rules ON public.leave_bonus_rules
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS auth_warehouse_members ON public.warehouse_members;
CREATE POLICY auth_warehouse_members ON public.warehouse_members
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS auth_warehouses ON public.warehouses;
CREATE POLICY auth_warehouses ON public.warehouses
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "Users manage own profile" ON public.user_profiles;
CREATE POLICY "Users manage own profile" ON public.user_profiles
  FOR ALL TO public USING (id = auth.uid());

-- Table privileges (audit: arwdDxtm on each public table for anon + authenticated)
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
      EXECUTE format('GRANT ALL ON TABLE public.%I TO anon, authenticated', t);
    END IF;
  END LOOP;
END $$;

-- Routine EXECUTE (audit routine_grants)
DO $$
BEGIN
  IF to_regprocedure('public.is_admin()') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.is_admin() TO PUBLIC, anon, authenticated, service_role;
  END IF;
  IF to_regprocedure('public.update_updated_at()') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.update_updated_at() TO PUBLIC, anon, authenticated, service_role;
  END IF;
  IF to_regprocedure('public.rls_auto_enable()') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.rls_auto_enable() TO PUBLIC, anon, authenticated, service_role;
  END IF;
END $$;

COMMIT;