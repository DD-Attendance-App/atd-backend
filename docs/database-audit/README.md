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

**SQL (read-only):** `sql/01-readonly-production-audit.sql`, `sql/02-post-migration-verification.sql`  
**Proposed (not authorized):** `sql/proposed-reconciliation-v7-hybrid-NOT-AUTHORIZED.sql`  
**Automated probe:** `node scripts/prod-schema-audit-extended.mjs` (PostgREST; not a substitute for SQL Editor)