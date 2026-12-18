CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE companies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  onboarding_step text
);

CREATE TABLE company_members (
  company_id uuid REFERENCES companies(id),
  user_id uuid NOT NULL,
  is_active boolean DEFAULT true
);

CREATE TABLE warehouses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text UNIQUE NOT NULL
);

CREATE TABLE warehouse_members (
  warehouse_id uuid REFERENCES warehouses(id),
  user_id uuid NOT NULL
);

CREATE TABLE atd_schema_version (
  version text PRIMARY KEY,
  applied_at timestamptz DEFAULT now(),
  notes text
);

INSERT INTO companies (onboarding_step) VALUES ('warehouse_setup');
INSERT INTO warehouses (code) VALUES ('WH-HYBRID');