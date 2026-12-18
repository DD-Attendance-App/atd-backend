-- legacy_p0 slice: 21 public tables + 10 unsafe authenticated ALL (qual true) policies
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;

DO $$ BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE service_role NOLOGIN BYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE ROLE authenticator NOINHERIT; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT anon, authenticated, service_role TO authenticator;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role, authenticator;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role, authenticator;

CREATE OR REPLACE FUNCTION update_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;

CREATE TABLE user_profiles (
  id uuid PRIMARY KEY,
  role text NOT NULL DEFAULT 'admin',
  is_super_admin boolean NOT NULL DEFAULT false,
  employee_id uuid,
  is_active boolean NOT NULL DEFAULT true
);
CREATE TABLE warehouses (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text UNIQUE NOT NULL);
CREATE TABLE warehouse_members (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), warehouse_id uuid REFERENCES warehouses(id), user_id uuid);
CREATE TABLE employees (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), emp_code text UNIQUE);
CREATE TABLE employee_bank_details (employee_id uuid PRIMARY KEY REFERENCES employees(id), account_number text);
CREATE TABLE attendance_settings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text UNIQUE);
CREATE TABLE attendance_types (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text UNIQUE);
CREATE TABLE attendance_records (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid);
CREATE TABLE attendance_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid);
CREATE TABLE employee_type_overrides (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE employee_period_bonuses (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE employee_sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE expense_trips (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE expense_funds (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), amount numeric DEFAULT 1);
CREATE TABLE expense_lines (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE leave_bonus_rules (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text UNIQUE);
CREATE TABLE extra_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE holidays (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE monthly_salary (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid);
CREATE TABLE advance_payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), employee_id uuid);
CREATE TABLE atd_schema_version (version text PRIMARY KEY, applied_at timestamptz DEFAULT now(), notes text);

CREATE OR REPLACE FUNCTION is_admin() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT EXISTS (
    SELECT 1 FROM user_profiles up
    WHERE up.id = auth.uid() AND (up.role IN ('admin','super_admin') OR up.is_super_admin)
  );
$$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'user_profiles','warehouses','warehouse_members','employees','employee_bank_details',
    'attendance_settings','attendance_types','attendance_records','attendance_requests',
    'employee_type_overrides','employee_period_bonuses','employee_sessions',
    'expense_trips','expense_funds','expense_lines','leave_bonus_rules',
    'extra_payments','holidays','monthly_salary','advance_payments','atd_schema_version'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

CREATE POLICY "Users manage own profile" ON user_profiles FOR ALL TO public USING (id = auth.uid());
CREATE POLICY auth_warehouses ON warehouses FOR ALL TO authenticated USING (true) WITH CHECK (true);
CREATE POLICY auth_warehouse_members ON warehouse_members FOR ALL TO authenticated USING (true) WITH CHECK (true);
CREATE POLICY auth_employee_bank ON employee_bank_details FOR ALL TO authenticated USING (true) WITH CHECK (true);
CREATE POLICY auth_all_settings ON attendance_settings FOR ALL TO authenticated USING (true);
CREATE POLICY auth_all_overrides ON employee_type_overrides FOR ALL TO authenticated USING (true);
CREATE POLICY auth_emp_period_bonuses ON employee_period_bonuses FOR ALL TO authenticated USING (true) WITH CHECK (true);
CREATE POLICY auth_expense_funds ON expense_funds FOR ALL TO authenticated USING (true) WITH CHECK (true);
CREATE POLICY auth_expense_lines ON expense_lines FOR ALL TO authenticated USING (true) WITH CHECK (true);
CREATE POLICY auth_expense_trips ON expense_trips FOR ALL TO authenticated USING (true) WITH CHECK (true);
CREATE POLICY auth_leave_bonus_rules ON leave_bonus_rules FOR ALL TO authenticated USING (true) WITH CHECK (true);

GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT EXECUTE ON FUNCTION is_admin() TO anon, authenticated, service_role, PUBLIC;

INSERT INTO atd_schema_version (version) VALUES ('v8-app-releases');