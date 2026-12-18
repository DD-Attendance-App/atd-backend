-- BATCH 1b — Apply OWNER-APPROVED warehouse → company mappings only
-- DO NOT RUN IN PRODUCTION WITHOUT APPROVAL
--
-- 1) Create staging table (session/local — not in git):
-- CREATE TABLE attivro_warehouse_company_map (
--   warehouse_id UUID PRIMARY KEY REFERENCES warehouses(id),
--   company_id UUID NOT NULL REFERENCES companies(id),
--   approved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
--   approved_by TEXT NOT NULL,
--   note TEXT
-- );
-- 2) INSERT only rows you explicitly approved (from audit JSON ambiguous/zero lists).
-- 3) Run this batch.

BEGIN;

DO $$
DECLARE
  ambiguous INT;
BEGIN
  SELECT count(*) INTO ambiguous
  FROM (
    SELECT w.id
    FROM warehouses w
    JOIN warehouse_members wm ON wm.warehouse_id = w.id
    JOIN company_members cm ON cm.user_id = wm.user_id AND cm.is_active IS TRUE
    GROUP BY w.id
    HAVING count(DISTINCT cm.company_id) > 1
  ) x;

  IF ambiguous > 0 AND NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'attivro_warehouse_company_map'
  ) THEN
    RAISE EXCEPTION 'abort: % ambiguous warehouses — populate attivro_warehouse_company_map first', ambiguous;
  END IF;
END $$;

UPDATE warehouses w
SET company_id = m.company_id
FROM attivro_warehouse_company_map m
WHERE w.id = m.warehouse_id
  AND (w.company_id IS NULL OR w.company_id IS DISTINCT FROM m.company_id);

DO $$
DECLARE
  unmapped INT;
BEGIN
  SELECT count(*) INTO unmapped
  FROM warehouses w
  WHERE w.company_id IS NULL
    AND EXISTS (SELECT 1 FROM warehouse_members wm WHERE wm.warehouse_id = w.id);

  IF unmapped > 0 THEN
    RAISE EXCEPTION 'abort: % warehouses with members still lack company_id after approved mappings', unmapped;
  END IF;
END $$;

COMMIT;