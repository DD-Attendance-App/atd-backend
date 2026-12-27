# Production Supabase migration plan

**Read-only until operator approval.** No steps below execute automatically.

## 1. Preflight (hosted, read-only)

Run in Supabase SQL editor:

1. `docs/database-audit/sql/00-pre-migration-validation.sql`
2. `docs/database-audit/sql/03-hosted-schema-migration-gap.sql` ← **missing migration matrix**
3. Review `DATABASE_AUDIT_REPORT.md` for Track B vs Track C

## 2. Backup & write freeze

See `docs/database-audit/BACKUP_RESTORE_POWERSHELL.md`:

- Announce window; scale Render API to zero or block traffic.
- `pg_dump -Fc` full + `public` schema; record PITR time **T0**.
- Verify restore on staging or local Postgres (`run-production-db-phase.mjs backup`).

## 3. Execution order

### Path 1 — Already `v7` + `v7b` on hosted

| Step | Artifact | Rollback |
|------|----------|----------|
| 1 | `migrations/v7-storage-security.sql` (if `v7-storage` missing) | Restore pre-T0 dump |
| 2 | `migrations/v7c-payroll-divisor.sql` | Restore dump |
| 3 | `migrations/v8-payroll-atomic-upsert.sql` | Restore dump |
| 4 | `migrations/v9-phase2b-attendance-payroll-safety.sql` | Restore dump |
| 5 | Set `TENANT_MODE=true` on API **after** v8 applied | Set `false` + restore if breaking |

### Path 2 — Hybrid legacy (full tenant)

| Step | Artifact |
|------|----------|
| 1 | Backup + `00-pre-migration-validation.sql` |
| 2 | Audit batches per `docs/database-audit/sql/batches/README.md` **or** `node scripts/run-production-db-phase.mjs migrate-multi` |
| 3 | Path 1 steps 1–5 (skip files already in `atd_schema_version`) |

Each DDL file is a **single transaction** (`BEGIN`/`COMMIT`). On error, Postgres rolls back that file; earlier committed steps remain — **restore from T0** if the chain is left inconsistent.

### Path 3 — Regenerate v9 (required after shape-guard fix)

`node scripts/build-v9-migration.mjs` — applies production semantic child-trigger guard (see `migrations/snippets/v9-enforce-child-shape-guard.sql`).

If v9 failed with **"Review the v7 trigger and bindings"**, run read-only  
`docs/database-audit/sql/04-v9-enforce-child-trigger-diagnostic.sql` on hosted, then re-apply regenerated `v9-phase2b-attendance-payroll-safety.sql`.

## 4. Post-migration verification

| Check | Command / action |
|-------|------------------|
| SQL JSON | `docs/database-audit/sql/02-post-migration-validation.sql` |
| Gap query | Re-run `03-hosted-schema-migration-gap.sql` — `missing_version_rows` should be `[]` |
| API guard | Backend start with `TENANT_MODE=true` (schema guard passes) |
| Payroll atomicity | Save payroll with base-salary change; confirm single RPC (no split write) |
| Attendance | Register save + request approve (409 on stale revision) |
| Clients | Web + Android smoke |

## 5. Application coupling

- With **`TENANT_MODE=true`**, payroll save/finalize **returns 503** `payroll_rpc_missing` if `upsert_payroll_month_v1` is absent (no non-atomic fallback).
- Attendance register/review require **`save_attendance_day_v1`** / **`review_attendance_request_v1`** (deploy backend that calls these RPCs only after **v9**).

## 6. Rollback strategy

- **Primary:** Supabase PITR or restore `attivro-full.dump` to a **new** project; repoint `SUPABASE_URL` / keys; revert Render env.
- **No in-place down migration** for v9/v8 — triggers and functions require dump restore.