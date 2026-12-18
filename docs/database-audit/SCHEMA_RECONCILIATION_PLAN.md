# Complete schema reconciliation plan

**Production:** `qsirifxnkwyioyrfctxb` (confirmed via Render)  
**Status:** DESIGN ONLY — no production execution

## Current state (probe + your confirmation)

- **Hybrid:** `companies` catalog present; **`company_id` columns absent** on operational tables.
- **`atd_schema_version`:** `v8-app-releases` only.
- **App mitigation:** backend `88c3078` hybrid onboarding (not a substitute for DB completion).

## Target state

Full **v7** + **v7b** + **v7-storage** per `atd-backend/migrations/` with verified `atd_schema_version` rows — **only after** staging proof.

## Reconciliation principles

1. **No arbitrary warehouse → company assignment.**
2. **Abort** if `warehouse_company_mapping_ambiguity.ambiguous_warehouses` non-empty in audit JSON.
3. **Owner-approved mapping file** for zero-candidate and any manual corrections.
4. **Preserve** all rows in employees, attendance, salary, expenses, payments, warehouses, companies.
5. **Android 1.0.3 / test 1.0.4** remain on backend API — no `TENANT_MODE=true` until Batch 4.

## Batch overview

| Batch | File | Purpose |
|-------|------|---------|
| 0 | `sql/00-pre-migration-validation.sql` | Read-only abort signals |
| 1a | `sql/batches/batch-1a-v7-add-company-id-columns.sql` | Nullable `company_id` columns + indexes |
| 1b | `sql/batches/batch-1b-owner-warehouse-company-mappings.sql` | Apply **only** approved mappings |
| 1c | `sql/batches/batch-1c-v7-employee-expense-backfill.sql` | Derive `company_id` from employees/warehouse rules |
| 1d | `migrations/v7-companies-tenant-foundation.sql` **selected sections** | Triggers, RLS deny, grants, functions (staging first) |
| 2 | `migrations/v7b-tenant-hardening.sql` | NOT NULL + per-company uniques |
| 3 | `migrations/v7-storage-security.sql` | expense-proofs policies |
| 4 | Render env | `TENANT_MODE=true` after `schema-guard` passes |

See `sql/batches/README.md` for gates between batches.

## v7 sections **not** to run blindly on hybrid prod

- Full single-tenant backfill block without `atd_migration_control` acks.
- `INSERT` into `atd_schema_version` for `v7` until **verify manifest** passes (see `scripts/verify-migration-manifest.mjs`).

## Legacy fallback retirement

Keep backend hybrid paths until:

- `warehouses.company_id` populated and verified,
- v7b applied,
- `TENANT_MODE=true` validated in staging + production smoke.

Then schedule code simplification in a **later** release (not 1.0.4).

## Canonical migration directory

**`atd-backend/migrations/`** — root `migrations/` is **deprecated duplicate** (see `MIGRATION_MANAGEMENT.md`).