CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$ BEGIN
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE companies (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), onboarding_step text DEFAULT 'done');
CREATE TABLE company_members (company_id uuid REFERENCES companies(id), user_id uuid, is_active boolean DEFAULT true, role text DEFAULT 'owner');
CREATE TABLE company_entitlements (company_id uuid PRIMARY KEY REFERENCES companies(id));
CREATE TABLE company_invites (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), company_id uuid REFERENCES companies(id));
CREATE TABLE plans (code text PRIMARY KEY);
CREATE TABLE audit_logs (id bigserial PRIMARY KEY, company_id uuid);

CREATE TABLE warehouses (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text, company_id uuid REFERENCES companies(id));
CREATE TABLE employees (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), warehouse_id uuid REFERENCES warehouses(id), company_id uuid REFERENCES companies(id), is_active boolean DEFAULT true);
CREATE TABLE warehouse_members (warehouse_id uuid REFERENCES warehouses(id), user_id uuid, company_id uuid);

CREATE TABLE atd_schema_version (version text PRIMARY KEY, applied_at timestamptz DEFAULT now(), notes text);
INSERT INTO atd_schema_version (version) VALUES ('v7'), ('v7b'), ('v7-storage');

CREATE OR REPLACE FUNCTION enforce_company_id_immutable() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$;
CREATE OR REPLACE FUNCTION atd_role_rank(t text) RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;
CREATE OR REPLACE FUNCTION atd_map_warehouse_role(t text) RETURNS text LANGUAGE sql AS $$ SELECT 'member' $$;
CREATE OR REPLACE FUNCTION atd_map_profile_role(a text, b boolean) RETURNS text LANGUAGE sql AS $$ SELECT 'member' $$;
CREATE OR REPLACE FUNCTION atd_least_role(a text, b text) RETURNS text LANGUAGE sql AS $$ SELECT a $$;
CREATE OR REPLACE FUNCTION enforce_employee_warehouse_same_company() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$;
CREATE OR REPLACE FUNCTION enforce_child_employee_same_company() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$;
CREATE OR REPLACE FUNCTION enforce_invite_warehouse_same_company() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$;
CREATE OR REPLACE FUNCTION enforce_warehouse_member_same_company() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$;
CREATE OR REPLACE FUNCTION enforce_company_owner_consistency() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$;
CREATE OR REPLACE FUNCTION auth_is_platform_admin() RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
CREATE OR REPLACE FUNCTION auth_company_ids() RETURNS uuid[] LANGUAGE sql AS $$ SELECT '{}'::uuid[] $$;

CREATE TRIGGER trg_warehouses_company_immutable BEFORE UPDATE ON warehouses FOR EACH ROW EXECUTE FUNCTION enforce_company_id_immutable();
CREATE TRIGGER trg_employees_same_company BEFORE INSERT ON employees FOR EACH ROW EXECUTE FUNCTION enforce_employee_warehouse_same_company();
CREATE TRIGGER trg_employees_company_immutable BEFORE UPDATE ON employees FOR EACH ROW EXECUTE FUNCTION enforce_company_id_immutable();
CREATE TRIGGER trg_warehouse_members_company BEFORE INSERT ON warehouse_members FOR EACH ROW EXECUTE FUNCTION enforce_warehouse_member_same_company();

CREATE SCHEMA IF NOT EXISTS storage;
CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);

INSERT INTO companies (id) VALUES ('cccccccc-cccc-cccc-cccc-cccccccccccc');
INSERT INTO warehouses (id, code, company_id) VALUES ('dddddddd-dddd-dddd-dddd-dddddddddddd', 'WH-FULL', 'cccccccc-cccc-cccc-cccc-cccccccccccc');