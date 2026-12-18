# Ordered migration batches (NOT AUTHORIZED for production)

Execute only after: backup verified, write freeze, production audit JSON reviewed.

## Track A — Urgent (legacy_p0 production today)

| Order | Script |
|-------|--------|
| — | `../P0_SECURITY_REMEDIATION.sql` (separate window; aborts if `companies` exists) |

## Track B — Tenant (legacy_p0: `inferred_profile` = `legacy_p0`)

| Order | Script | Abort if |
|-------|--------|----------|
| 0 | `../00-pre-migration-validation.sql` | read-only signals fail |
| 0b | Owner inserts `atd_migration_control` (see `v7-companies-tenant-foundation.sql` header) | unverified owner |
| 1 | `batch-0-v7-catalog-and-control.sql` | `companies` already exists |
| 1a | `batch-1a-v7-add-company-id-columns.sql` | companies missing |
| 1legacy | `batch-1legacy-controlled-backfill.sql` | control row / acks missing |
| 1d | `atd-backend/migrations/v7-companies-tenant-foundation.sql` **§5–end only** (staging) | NULL `company_id` |
| 2 | `atd-backend/migrations/v7b-tenant-hardening.sql` | any NULL `company_id` |
| 3 | `atd-backend/migrations/v7-storage-security.sql` | — |
| 4 | Register `v7` / `v7b` / `v7-storage` in `atd_schema_version` + `TENANT_MODE=true` | schema-guard fails |

## Track C — Tenant (hybrid: catalog without `company_id` columns)

| Order | Script | Abort if |
|-------|--------|----------|
| 1a | `batch-1a-v7-add-company-id-columns.sql` | companies missing |
| 1b | `batch-1b-owner-warehouse-company-mappings.sql` | ambiguous warehouses unmapped |
| 1c | `batch-1c-v7-employee-expense-backfill.sql` | active employees still NULL |
| 1d+ | same as Track B from §5–end | — |

Rollback: see `BACKUP_RESTORE_POWERSHELL.md`.