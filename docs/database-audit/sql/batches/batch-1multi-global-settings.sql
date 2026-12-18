-- Legacy global attendance_settings / leave_bonus_rules → Head Office company (live employee data).
-- Other companies seed attendance codes via backend onboarding after v7b (company_id, code) unique index.

BEGIN;

UPDATE attendance_settings
SET company_id = 'a1000001-0001-4001-8001-000000000003'::uuid
WHERE company_id IS NULL;

UPDATE leave_bonus_rules
SET company_id = 'a1000001-0001-4001-8001-000000000003'::uuid
WHERE company_id IS NULL;

COMMIT;