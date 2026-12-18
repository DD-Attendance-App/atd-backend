-- Run in SQL Editor or psql AFTER batch-1multi-seed-companies.sql + batch-1a.
-- Edit orphan rows only; then run batch-1b.

CREATE TABLE IF NOT EXISTS attivro_warehouse_company_map (
  warehouse_id UUID PRIMARY KEY REFERENCES warehouses(id),
  company_id UUID NOT NULL REFERENCES companies(id),
  approved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_by TEXT NOT NULL,
  note TEXT
);

-- Clear mappings (idempotent re-run)
TRUNCATE attivro_warehouse_company_map;

-- Verified owner workspaces
INSERT INTO attivro_warehouse_company_map (warehouse_id, company_id, approved_by, note) VALUES
  ('6b553d3c-2bb3-4632-b070-6db8af420c7c', 'a1000001-0001-4001-8001-000000000001', 'owner-confirmed', 'BLR → Divine Digital World'),
  ('80cb08d9-ea26-4332-859d-9d113e105574', 'a1000001-0001-4001-8001-000000000002', 'owner-confirmed', 'DHDH → Abs'),
  ('3fac07d6-ec04-4fa8-aa00-4ccc43e8ac28', 'a1000001-0001-4001-8001-000000000003', 'owner-confirmed', 'HQ → Head Office (6 employees)');

-- Orphan test warehouses removed 2026-12-18 (5 sites deleted via API).