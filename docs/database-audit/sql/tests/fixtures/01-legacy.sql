CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE warehouses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text UNIQUE NOT NULL
);

CREATE TABLE employees (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  warehouse_id uuid REFERENCES warehouses(id),
  is_active boolean DEFAULT true
);

INSERT INTO warehouses (code) VALUES ('WH-LEGACY');