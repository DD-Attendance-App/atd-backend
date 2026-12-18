# Migration execution plan

**Status:** DRAFT — await explicit owner approval  
**Do not** re-run entire historical chain on production.

## Preconditions

- [ ] `sql/01-readonly-production-audit.sql` output archived
- [ ] Render `SUPABASE_URL` confirmed `qsirifxnkwyioyrfctxb`
- [ ] Backup per `BACKUP_AND_ROLLBACK_PLAN.md`
- [ ] Staging / branch database dry-run successful
- [ ] Maintenance window + rollback owner assigned

## Recommended batch order

### Batch 0 — Already live (no action)

| Step | Migration | Notes |
|------|-----------|-------|
| — | v4, v5, v6 | Operational |
| — | v8 | `atd_schema_version` + `app-releases` |

### Batch 1 — Reconcile hybrid v7 (production-specific)

**Goal:** Add missing `company_id` columns + backfill without dropping data.

| Step | Action | Script |
|------|--------|--------|
| 1.1 | Add `warehouses.company_id` (nullable) | Excerpt from v7 §2 or `proposed-reconciliation-v7-hybrid-NOT-AUTHORIZED.sql` |
| 1.2 | Backfill warehouses from `warehouse_members` ⋈ `company_members` | Same |
| 1.3 | Manual review NULL `warehouses.company_id` | SQL selects only |
| 1.4 | Repeat for `employees`, attendance, salary, expense tables per v7 | Full v7 backfill section — **staging first** |
| 1.5 | Insert `atd_schema_version` row `v7` | After verification |
| 1.6 | Deploy backend no change required if already `88c3078` | Probe will flip to v7 path |

**Do not** run full v7 `BEGIN` block blind — it assumes `atd_migration_control` and single-tenant ack.

### Batch 2 — v7b hardening

| Step | Action |
|------|--------|
| 2.1 | Verify zero NULL `company_id` on required tables |
| 2.2 | Apply `v7b-tenant-hardening.sql` |
| 2.3 | Register `v7b` in `atd_schema_version` |

### Batch 3 — Storage security

| Step | Action |
|------|--------|
| 3.1 | Compare storage policies to `v7-storage-security.sql` |
| 3.2 | Apply if drift found |
| 3.3 | Register `v7-storage` |

### Batch 4 — Application config

| Step | Action |
|------|--------|
| 4.1 | Set `TENANT_MODE=true` on Render |
| 4.2 | Restart; confirm `schema-guard` passes |
| 4.3 | Run `POST_MIGRATION_VALIDATION.md` checklist |

## What not to do

- Drop `warehouses_code_key` before per-company codes are backfilled.
- Run v7b with NULL `company_id` values.
- Disable RLS or grant anon SELECT on tenant tables.
- Reset database or delete onboarding partial rows without approval.

## Timing / locks

- `ALTER TABLE ... ADD COLUMN` — brief metadata lock.
- Backfill `UPDATE` — proportional to row counts; run in batches off-peak.
- v7b `SET NOT NULL` — requires exclusive lock per table.

## Compatibility

| Client | During migration |
|--------|------------------|
| Android 1.0.3 | Keep API backward compatible; avoid `TENANT_MODE=true` until Batch 4 |
| Test APK 1.0.4 | Same |

## Legacy fallback retirement

After Batch 4 passes staging + production validation for **≥1 release cycle**, plan code removal of hybrid onboarding paths in a **separate** approved change.