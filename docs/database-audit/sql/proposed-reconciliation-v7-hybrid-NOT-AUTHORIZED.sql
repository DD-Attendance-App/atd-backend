-- =============================================================================
-- PROPOSED reconciliation for HYBRID production (companies exist, warehouses.company_id missing)
-- STATUS: DRAFT — DO NOT RUN IN PRODUCTION WITHOUT EXPLICIT OWNER APPROVAL
-- Prerequisites: full backup, staging dry-run, maintenance window, Render TENANT_MODE plan
-- =============================================================================
-- This is NOT a substitute for v7-companies-tenant-foundation.sql when greenfield.
-- Use only when: companies/company_members already exist, operational data must be preserved,
-- and v7 was never completed.

BEGIN;

-- 0. Preconditions (abort if false — run in audit first)
-- - companies, company_members, warehouses, warehouse_members exist
-- - warehouses.company_id column does NOT exist yet
-- - atd_migration_control populated if running full v7 backfill script section

-- 1. Add column only (subset of v7 section 2)
-- ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
-- CREATE INDEX IF NOT EXISTS idx_warehouses_company ON warehouses(company_id);

-- 2. Backfill warehouses.company_id from warehouse_members → company_members (deterministic)
-- UPDATE warehouses w
-- SET company_id = sub.company_id
-- FROM (
--   SELECT DISTINCT ON (wm.warehouse_id)
--     wm.warehouse_id,
--     cm.company_id
--   FROM warehouse_members wm
--   JOIN company_members cm ON cm.user_id = wm.user_id AND cm.is_active
--   ORDER BY wm.warehouse_id, cm.created_at NULLS LAST
-- ) sub
-- WHERE w.id = sub.warehouse_id AND w.company_id IS NULL;

-- 3. Manual review rows still NULL:
-- SELECT w.id, w.code FROM warehouses w WHERE w.company_id IS NULL;

-- 4. Apply remaining v7 column adds + backfills for employees, attendance, salary, expenses (see v7 file)
-- 5. Only after backfill verification: v7b NOT NULL + per-company unique constraints
-- 6. v7-storage.sql (expense-proofs private)
-- 7. Set TENANT_MODE=true on Render after schema guard passes

-- INSERT INTO atd_schema_version (version, notes) VALUES ('v7-reconciliation-manual', '…') ON CONFLICT …;

COMMIT;

-- ROLLBACK (column-only, if no v7b NOT NULL yet):
-- ALTER TABLE warehouses DROP COLUMN IF EXISTS company_id;