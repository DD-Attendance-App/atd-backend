# Backup and rollback plan

## Supabase capabilities (operator actions)

| Method | Use |
|--------|-----|
| **Dashboard → Database → Backups** | Daily automated backups (plan-dependent) |
| **Point-in-time recovery (PITR)** | If enabled on Pro plan |
| **Manual `pg_dump`** | Before migration window (schema + data) |
| **Branching / duplicate project** | Staging rehearsal |

This audit **did not** create or restore backups — you must verify usability on your plan.

## Pre-migration backup checklist

1. Note current backend SHA (`88c3078`) and rollback (`c660886` app-only).
2. Export `atd_schema_version` and row counts for core tables.
3. Create Supabase **manual backup** or verified PITR timestamp **T0**.
4. Store `pg_dump` securely (**not in git**):
   - Schema: `pg_dump --schema-only`
   - Data: `pg_dump --data-only` (or full custom format)
5. Document Auth users: Supabase Auth export / user count.
6. Storage: bucket list + critical object inventory (`expense-proofs`, `app-releases`).

## Rollback procedures

### A. Application-only (current P0 fix)

- Render redeploy **`c660886`**.
- **No DB change.**

### B. Failed migration before COMMIT

- `ROLLBACK` if still in SQL session.
- If committed partial DDL: use **PITR** to T0 or restore dump.

### C. After v7 columns added but backfill wrong

- Stop writes (`TENANT_MODE` stays false).
- Restore from backup **or** forward-fix with audited UPDATE scripts.
- Do not drop columns in panic without backup.

### D. v7b applied

- Rollback **requires** restore or reverse migration script (not provided — prefer PITR).

## Auth / storage recovery

- Restoring DB **does not** restore Auth users if dump excludes `auth` schema — use Supabase Auth backup procedures.
- Storage objects are **external** to DB dump — replicate buckets or rely on Supabase storage redundancy.

## Secrets

Never commit service role keys, dumps, or passwords to GitHub.

## Validation after backup

Restore to **disposable** project and run:

- `sql/02-post-migration-verification.sql` (baseline)
- Sample admin login + employee login smoke