BEGIN;
INSERT INTO company_entitlements (company_id, plan_code)
SELECT c.id, c.plan_code FROM companies c
WHERE NOT EXISTS (SELECT 1 FROM company_entitlements ce WHERE ce.company_id = c.id);
COMMIT;
