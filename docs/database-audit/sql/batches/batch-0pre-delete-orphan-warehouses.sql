-- BATCH 0pre — Remove orphan test warehouses (no warehouse_members, no employees)
-- Authorized: production test data cleanup before v7 multi-tenant seed.
-- Does NOT touch auth.users, app-releases storage, or membered workspaces (BLR, DHDH, HQ).

BEGIN;

DO $$
DECLARE
  orphan_ids UUID[] := ARRAY[
    '9d2a419c-26dc-479e-85a9-f700e056124b'::uuid, -- FF
    '66b44281-be6f-484c-8197-642953193c68'::uuid, -- HEADQ
    '85e92133-908b-48e3-a2c4-110d5accc71a'::uuid, -- HQJJJ
    'bec28a2f-efad-4d4e-8630-3c9aab018a55'::uuid, -- HQS
    'b59a9bf5-e9ac-461f-87fd-3e3fd29a15dd'::uuid  -- QQ
  ];
  wid UUID;
  emp_count INT;
  mem_count INT;
BEGIN
  FOREACH wid IN ARRAY orphan_ids LOOP
    SELECT count(*) INTO emp_count FROM employees WHERE warehouse_id = wid;
    SELECT count(*) INTO mem_count FROM warehouse_members WHERE warehouse_id = wid;
    IF emp_count > 0 OR mem_count > 0 THEN
      RAISE EXCEPTION 'abort: warehouse % still has employees=% members=%', wid, emp_count, mem_count;
    END IF;
  END LOOP;
END $$;

DELETE FROM warehouses
WHERE id IN (
  '9d2a419c-26dc-479e-85a9-f700e056124b'::uuid,
  '66b44281-be6f-484c-8197-642953193c68'::uuid,
  '85e92133-908b-48e3-a2c4-110d5accc71a'::uuid,
  'bec28a2f-efad-4d4e-8630-3c9aab018a55'::uuid,
  'b59a9bf5-e9ac-461f-87fd-3e3fd29a15dd'::uuid
);

COMMIT;