# Attivro database audit (2026-12-18)

| # | Document |
|---|----------|
| 1 | [DATABASE_AUDIT_REPORT.md](./DATABASE_AUDIT_REPORT.md) |
| 2 | [MIGRATION_INVENTORY.md](./MIGRATION_INVENTORY.md) |
| 3 | [SCHEMA_DRIFT_REPORT.md](./SCHEMA_DRIFT_REPORT.md) |
| 4 | [DATABASE_SECURITY_AUDIT.md](./DATABASE_SECURITY_AUDIT.md) |
| 5 | [MIGRATION_EXECUTION_PLAN.md](./MIGRATION_EXECUTION_PLAN.md) |
| 6 | [BACKUP_AND_ROLLBACK_PLAN.md](./BACKUP_AND_ROLLBACK_PLAN.md) |
| 7 | [POST_MIGRATION_VALIDATION.md](./POST_MIGRATION_VALIDATION.md) |
| 8 | [SCHEMA_RECONCILIATION_PLAN.md](./SCHEMA_RECONCILIATION_PLAN.md) |
| 9 | [TENANT_MAPPING_AMBIGUITY_AUDIT.md](./TENANT_MAPPING_AMBIGUITY_AUDIT.md) |
| 10 | [BACKUP_RESTORE_POWERSHELL.md](./BACKUP_RESTORE_POWERSHELL.md) |
| 11 | [MIGRATION_MANAGEMENT.md](./MIGRATION_MANAGEMENT.md) |
| 12 | [RISK_AND_READINESS_REPORT.md](./RISK_AND_READINESS_REPORT.md) |

## Deliverables (corrected 2026-12-18.2)

| # | Artifact | Path |
|---|----------|------|
| 1 | Read-only production audit (single JSON, **v2026-12-18.3**) | `sql/01-readonly-production-audit.sql` |
| 2 | Schema reconciliation plan | `SCHEMA_RECONCILIATION_PLAN.md` |
| 3 | Tenant mapping ambiguity audit | `TENANT_MAPPING_AMBIGUITY_AUDIT.md` |
| 4 | Backup / restore (PowerShell) | `BACKUP_RESTORE_POWERSHELL.md` |
| 5 | Ordered migration batches | `sql/batches/README.md` |
| 6 | Pre-migration validation | `sql/00-pre-migration-validation.sql` |
| 7 | Post-migration validation (JSON) | `sql/02-post-migration-validation.sql` |

**Deprecated:** `sql/proposed-reconciliation-v7-hybrid-NOT-AUTHORIZED.sql` (pointer only).  
**Automated probe:** `node scripts/prod-schema-audit-extended.mjs` — not a substitute for SQL Editor export.

**STOP:** No production DDL until audit JSON is reviewed and migration window approved.