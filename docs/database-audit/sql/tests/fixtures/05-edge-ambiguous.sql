CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE companies (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), onboarding_step text);
CREATE TABLE company_members (company_id uuid REFERENCES companies(id), user_id uuid, is_active boolean DEFAULT true);
CREATE TABLE warehouses (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text UNIQUE NOT NULL);
CREATE TABLE warehouse_members (warehouse_id uuid REFERENCES warehouses(id), user_id uuid NOT NULL);

INSERT INTO companies (id, onboarding_step) VALUES
  ('11111111-1111-1111-1111-111111111111', NULL),
  ('22222222-2222-2222-2222-222222222222', 'done');

INSERT INTO warehouses (id, code) VALUES ('33333333-3333-3333-3333-333333333333', 'WH-AMB');

INSERT INTO warehouse_members (warehouse_id, user_id) VALUES
  ('33333333-3333-3333-3333-333333333333', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  ('33333333-3333-3333-3333-333333333333', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');

INSERT INTO company_members (company_id, user_id, is_active) VALUES
  ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', true),
  ('22222222-2222-2222-2222-222222222222', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', true);