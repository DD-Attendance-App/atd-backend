# Pending Supabase migrations (execution order)

**No automatic runs.** Confirm `atd_schema_version` and `docs/database-audit/DATABASE_AUDIT_REPORT.md` on the target project before applying.

## A. Already multi-tenant (`v7` + `v7b` in `atd_schema_version`)

Apply in order (psql or SQL editor, `ON_ERROR_STOP`):

| Order | File | Purpose |
|-------|------|---------|
| 1 | `migrations/v7-storage-security.sql` | If not applied (`v7-storage` missing) |
| 2 | `migrations/v7c-payroll-divisor.sql` | `companies.salary_working_days` |
| 3 | `migrations/v8-payroll-atomic-upsert.sql` | `upsert_payroll_month_v1` RPC |

Then set backend **`TENANT_MODE=true`** if not already. Reload PostgREST schema cache if self-hosted.

## B. Hybrid / legacy production (Track C in audit batches)

Full ordered chain is documented in `docs/database-audit/sql/batches/README.md`. Scripted sequence (after backup):

`node scripts/run-production-db-phase.mjs migrate-multi`

That runs: P0 remediation → audit batches `batch-0` … `batch-1d` → `v7b-tenant-hardening.sql` → `v7-storage-security.sql`.

After **migrate-multi**, run **§A** items 2–3 (v7c, v8). Register schema versions if batches did not insert them.

## C. Phase 2B attendance / payroll safety

`migrations/v9-phase2b-attendance-payroll-safety.sql` (production; generated from compat source via `scripts/build-v9-migration.mjs`). Apply **after v8**. Rehearse with `run-isolated-audit.mjs --compat` on PG 17.

See **`docs/PRODUCTION_SUPABASE_MIGRATION_PLAN.md`** for backup, rollback, and verification.

## D. Post-migrate checks

- `docs/database-audit/sql/02-post-migration-validation.sql`
- Backend schema guard startup with `TENANT_MODE=true`
- Web + Android smoke (payroll save/finalize, workspace switch, employee PIN)