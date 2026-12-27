-- Synthetic control row for v7 on disposable DBs (Phase 2B only).
CREATE TABLE IF NOT EXISTS atd_migration_control (
  id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  legacy_owner_user_id UUID NOT NULL,
  legacy_company_name TEXT NOT NULL DEFAULT 'Head Office',
  legacy_company_slug TEXT NOT NULL DEFAULT 'tenant-legacy-hq',
  ack_single_tenant BOOLEAN NOT NULL DEFAULT FALSE,
  ack_role_mapping BOOLEAN NOT NULL DEFAULT FALSE,
  verified_by TEXT,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO atd_migration_control (
  legacy_owner_user_id, ack_single_tenant, ack_role_mapping, verified_by
) VALUES (
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', TRUE, TRUE, 'phase2b@synthetic'
) ON CONFLICT (id) DO UPDATE SET
  legacy_owner_user_id = EXCLUDED.legacy_owner_user_id,
  ack_single_tenant = TRUE,
  ack_role_mapping = TRUE,
  verified_by = EXCLUDED.verified_by;