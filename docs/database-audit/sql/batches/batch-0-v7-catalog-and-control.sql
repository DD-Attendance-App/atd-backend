-- BATCH 0 — v7 tenant catalog + migration control tables (legacy_p0 track)
-- DO NOT RUN IN PRODUCTION WITHOUT APPROVAL
-- Preconditions: P0 security remediation applied (or parallel track approved), backup T0
-- Does NOT add company_id columns (use batch-1a) or backfill data (use batch-1legacy)
-- Canonical source: atd-backend/migrations/v7-companies-tenant-foundation.sql (section 1)

BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'companies'
  ) THEN
    RAISE EXCEPTION 'abort: companies already exists — use hybrid track (skip batch-0; start at batch-1a)';
  END IF;
END $$;

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS atd_migration_control (
  id                    INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  legacy_owner_user_id  UUID NOT NULL,
  legacy_company_name   TEXT NOT NULL DEFAULT 'Head Office',
  legacy_company_slug   TEXT NOT NULL DEFAULT 'tenant-legacy-hq',
  ack_single_tenant     BOOLEAN NOT NULL DEFAULT FALSE,
  ack_role_mapping      BOOLEAN NOT NULL DEFAULT FALSE,
  verified_by           TEXT,
  verified_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS atd_migration_role_review (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL,
  profile_role    TEXT,
  warehouse_roles TEXT[],
  mapped_role     TEXT NOT NULL,
  reason          TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
  IF to_regclass('public.warehouses') IS NULL
     OR to_regclass('public.user_profiles') IS NULL
     OR to_regclass('public.warehouse_members') IS NULL
     OR to_regclass('public.employees') IS NULL THEN
    RAISE EXCEPTION 'P1-C11: prerequisite tables missing';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS companies (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            TEXT NOT NULL,
  slug            TEXT NOT NULL UNIQUE,
  timezone        TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  status          TEXT NOT NULL DEFAULT 'active'
                  CHECK (status IN ('active', 'suspended', 'trial')),
  owner_user_id   UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  plan_code       TEXT NOT NULL DEFAULT 'free',
  trial_ends_at   TIMESTAMPTZ,
  onboarding_step TEXT NOT NULL DEFAULT 'company'
                  CHECK (onboarding_step IN ('company', 'warehouse', 'timezone', 'done')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS company_members (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id       UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role          TEXT NOT NULL DEFAULT 'viewer'
                CHECK (role IN (
                  'owner', 'admin', 'hr_manager', 'manager', 'employee', 'viewer'
                )),
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_company_members_user ON company_members(user_id);
CREATE INDEX IF NOT EXISTS idx_company_members_company ON company_members(company_id);

CREATE TABLE IF NOT EXISTS company_invites (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  email           TEXT NOT NULL,
  role            TEXT NOT NULL DEFAULT 'viewer'
                  CHECK (role IN (
                    'owner', 'admin', 'hr_manager', 'manager', 'employee', 'viewer'
                  )),
  warehouse_id    UUID REFERENCES warehouses(id) ON DELETE SET NULL,
  token_hash      TEXT NOT NULL UNIQUE,
  invited_by      UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  expires_at      TIMESTAMPTZ NOT NULL,
  accepted_at     TIMESTAMPTZ,
  revoked_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id    UUID REFERENCES companies(id) ON DELETE SET NULL,
  actor_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  action        TEXT NOT NULL,
  resource_type TEXT,
  resource_id   TEXT,
  metadata      JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip_address    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_company_created ON audit_logs(company_id, created_at DESC);

CREATE TABLE IF NOT EXISTS plans (
  code              TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  max_employees     INT,
  max_warehouses    INT,
  max_admins        INT,
  features          JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active         BOOLEAN NOT NULL DEFAULT TRUE,
  limits_enforced   BOOLEAN NOT NULL DEFAULT FALSE,
  provisional       BOOLEAN NOT NULL DEFAULT TRUE
);

INSERT INTO plans (code, name, max_employees, max_warehouses, max_admins, features, limits_enforced, provisional)
VALUES
  ('free', 'Free (provisional limits — not enforced)', 25, 2, 3, '{"reports": true}'::jsonb, FALSE, TRUE),
  ('trial', 'Trial (provisional limits — not enforced)', 100, 5, 10, '{"reports": true, "expenses": true}'::jsonb, FALSE, TRUE),
  ('paid', 'Paid (provisional — not enforced)', NULL, NULL, NULL, '{"reports": true, "expenses": true, "api": true}'::jsonb, FALSE, TRUE)
ON CONFLICT (code) DO UPDATE SET
  provisional = TRUE,
  limits_enforced = FALSE,
  name = EXCLUDED.name;

CREATE TABLE IF NOT EXISTS company_entitlements (
  company_id        UUID PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  plan_code         TEXT NOT NULL REFERENCES plans(code),
  max_employees     INT,
  max_warehouses    INT,
  max_admins        INT,
  features_override JSONB NOT NULL DEFAULT '{}'::jsonb,
  status            TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'past_due', 'canceled', 'trialing')),
  limits_enforced   BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMIT;

-- NEXT: Owner verifies legacy_owner_user_id and inserts atd_migration_control (see v7 header comment)
-- THEN: batch-1a → batch-1legacy-controlled-backfill.sql