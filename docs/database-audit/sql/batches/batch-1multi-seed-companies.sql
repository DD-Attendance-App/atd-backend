-- BATCH 1multi — Owner-approved multi-company seed (FEXO-style; NOT single-tenant backfill)
-- Preconditions: P0 applied, batch-0 applied, ZERO rows in companies OR idempotent upsert by slug
-- Run only after orphan warehouse → company decisions in attivro_warehouse_company_map prep.
--
-- Companies below match PRODUCTION_MULTI_TENANT_MAPPING.md (3 clear owners).
-- Orphan warehouses (FF, HEADQ, HQJJJ, HQS, QQ) are NOT inserted here — map via attivro_warehouse_company_map.

BEGIN;

DO $$
BEGIN
  IF to_regclass('public.companies') IS NULL THEN
    RAISE EXCEPTION 'abort: run batch-0 first';
  END IF;
END $$;

-- Stable IDs for repeatable mapping scripts (change only with explicit approval)
INSERT INTO companies (id, name, slug, owner_user_id, plan_code, onboarding_step, status)
VALUES
  (
    'a1000001-0001-4001-8001-000000000001'::uuid,
    'Divine Digital World',
    'divine-digital-world',
    '56e92ce2-31ff-4911-a37f-4f88aa64627a'::uuid,
    'free',
    'done',
    'active'
  ),
  (
    'a1000001-0001-4001-8001-000000000002'::uuid,
    'Abs',
    'abs-sghs',
    '3f853cbe-f8ab-49b7-b487-d4e19b47dfc8'::uuid,
    'free',
    'done',
    'active'
  ),
  (
    'a1000001-0001-4001-8001-000000000003'::uuid,
    'Head Office',
    'head-office-hq',
    'd5d86b92-5461-4778-ab0a-9af08b332bd8'::uuid,
    'free',
    'done',
    'active'
  )
ON CONFLICT (slug) DO UPDATE SET
  name = EXCLUDED.name,
  owner_user_id = EXCLUDED.owner_user_id,
  updated_at = NOW();

INSERT INTO company_members (company_id, user_id, role, is_active)
VALUES
  ('a1000001-0001-4001-8001-000000000001'::uuid, '56e92ce2-31ff-4911-a37f-4f88aa64627a'::uuid, 'owner', TRUE),
  ('a1000001-0001-4001-8001-000000000002'::uuid, '3f853cbe-f8ab-49b7-b487-d4e19b47dfc8'::uuid, 'owner', TRUE),
  ('a1000001-0001-4001-8001-000000000003'::uuid, 'd5d86b92-5461-4778-ab0a-9af08b332bd8'::uuid, 'owner', TRUE)
ON CONFLICT (company_id, user_id) DO UPDATE SET
  role = EXCLUDED.role,
  is_active = TRUE;

INSERT INTO atd_migration_control (
  legacy_owner_user_id, legacy_company_name, legacy_company_slug,
  ack_single_tenant, ack_role_mapping, verified_by
)
VALUES (
  '56e92ce2-31ff-4911-a37f-4f88aa64627a'::uuid,
  'multi-tenant-production',
  'multi-tenant-production',
  FALSE,
  TRUE,
  'multi-track-batch-1multi'
)
ON CONFLICT (id) DO UPDATE SET
  legacy_owner_user_id = EXCLUDED.legacy_owner_user_id,
  legacy_company_name = EXCLUDED.legacy_company_name,
  legacy_company_slug = EXCLUDED.legacy_company_slug,
  ack_single_tenant = FALSE,
  ack_role_mapping = TRUE,
  verified_by = EXCLUDED.verified_by,
  verified_at = NOW();

COMMIT;