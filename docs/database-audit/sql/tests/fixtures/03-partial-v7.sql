CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE companies (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), onboarding_step text);
CREATE TABLE warehouses (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text UNIQUE, company_id uuid);
CREATE TABLE employees (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), warehouse_id uuid REFERENCES warehouses(id), company_id uuid, is_active boolean DEFAULT true);
CREATE TABLE company_members (company_id uuid REFERENCES companies(id), user_id uuid, is_active boolean DEFAULT true);
CREATE TABLE warehouse_members (warehouse_id uuid REFERENCES warehouses(id), user_id uuid);
CREATE TABLE atd_schema_version (version text PRIMARY KEY, applied_at timestamptz DEFAULT now(), notes text);

INSERT INTO atd_schema_version (version) VALUES ('v7');
INSERT INTO companies (id, onboarding_step) VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', NULL);
INSERT INTO warehouses (id, code, company_id) VALUES ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'WH-PART', NULL);