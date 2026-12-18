-- Approved mappings: 3 remaining warehouses after orphan cleanup (2026-12-18)

BEGIN;

CREATE TABLE IF NOT EXISTS attivro_warehouse_company_map (
  warehouse_id UUID PRIMARY KEY REFERENCES warehouses(id),
  company_id UUID NOT NULL REFERENCES companies(id),
  approved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_by TEXT NOT NULL,
  note TEXT
);

DELETE FROM attivro_warehouse_company_map;

INSERT INTO attivro_warehouse_company_map (warehouse_id, company_id, approved_by, note) VALUES
  ('6b553d3c-2bb3-4632-b070-6db8af420c7c', 'a1000001-0001-4001-8001-000000000001', 'multi-tenant-exec', 'BLR'),
  ('80cb08d9-ea26-4332-859d-9d113e105574', 'a1000001-0001-4001-8001-000000000002', 'multi-tenant-exec', 'DHDH'),
  ('3fac07d6-ec04-4fa8-aa00-4ccc43e8ac28', 'a1000001-0001-4001-8001-000000000003', 'multi-tenant-exec', 'HQ');

COMMIT;