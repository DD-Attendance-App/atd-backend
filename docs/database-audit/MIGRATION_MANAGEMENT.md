# Permanent migration management

## Canonical directory

**`atd-backend/migrations/`** is the single source of truth.

| Path | Status |
|------|--------|
| `atd-backend/migrations/*.sql` | **Canonical** |
| `migrations/*.sql` (repo root) | **Deprecated duplicate** — keep in sync or delete in a future cleanup PR |
| `atd-backend/docs/schema/v1.sql`, `compat-legacy-db.sql` | **Bootstrap** (greenfield vs legacy upgrade) |
| `docs/database-audit/sql/batches/` | **Reconciliation** (hybrid → v7), not replacements for v7 |

## Checksums

Run from `atd-backend`:

```bash
node scripts/migration-checksums.mjs
```

Produces `docs/database-audit/MIGRATION_CHECKSUMS.json` (hashes only, no secrets).

## Migration history rules

1. **Never** insert `atd_schema_version` until `node scripts/verify-migration-manifest.mjs` passes for that version.
2. Manifest defines required tables, columns, policies per version.
3. Partial apply = **Partial** status, not **Applied**.

## CI schema compatibility

`npm test` includes manifest verification tests (see `scripts/verify-migration-manifest.mjs`).

Before backend release tags, run against production-readonly probe or staging:

```bash
node scripts/prod-schema-audit-extended.mjs
node scripts/verify-migration-manifest.mjs --expect-hybrid
```

`--expect-hybrid` documents current production until v7 complete.

## Drift detection

| Frequency | Action |
|-----------|--------|
| Pre-release | Export `01-readonly-production-audit.sql` JSON; diff `v7_readiness_signals` |
| Post-migration | `02-post-migration-validation.sql` JSON |
| Quarterly | Full audit JSON archive (secure storage) |