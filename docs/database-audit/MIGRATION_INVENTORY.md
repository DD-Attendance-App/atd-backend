# Migration inventory

**Audit date:** 2026-12-18  
**Repository sources:** `atd-backend/docs/schema/`, `atd-backend/migrations/`, `migrations/` (monorepo root duplicate), `docs/schema/`  
**No Supabase CLI migration folder** — migrations are manual SQL Editor scripts.

## Intended production end-state

| Mode | Schema stack | `TENANT_MODE` |
|------|----------------|---------------|
| **P0 legacy (original)** | `v1.sql` or `compat-legacy-db.sql` + v4–v6 + v8 | `false` |
| **Phase 1 tenant (design target)** | Above + **full** `v7` + `v7b` + `v7-storage` + v8 | `true` |

Application backend (`88c3078`) supports **hybrid**: tenant catalog without `warehouses.company_id` via runtime probe + member-scoped onboarding.

## Duplicate files

| Path A | Path B | Notes |
|--------|--------|-------|
| `atd-backend/migrations/*` | `migrations/*` | **Same content** for v4–v7b, v7-storage; root adds **v8** only in `migrations/v8-app-releases-storage.sql` |

**Risk:** Operators may apply scripts from wrong path or apply v8 without v7.

## Inventory

| ID | File | Registers `atd_schema_version` | Intended changes (summary) | Production state (PostgREST probe) | Status | Risk |
|----|------|-------------------------------|----------------------------|-------------------------------------|--------|------|
| **base-v1** | `atd-backend/docs/schema/v1.sql` | No | Greenfield core tables | Core tables present | **Applied** (equiv.) | Low |
| **base-compat** | `docs/schema/compat-legacy-db.sql`, `atd-backend/docs/schema/compat-legacy-db.sql` | No | Legacy upgrade: warehouses, members, employee warehouse, PIN TEXT, salary cols | Present | **Applied** (equiv.) | Low |
| **v4** | `migrations/v4-track-record-expenses.sql` | No | Bank, leave bonus, expense trips/funds/lines + RLS enable | All tables exist | **Applied** | Low |
| **v5** | `migrations/v5-expense-payment-proofs.sql` | No | Payment method, proof columns on funds/lines | `expense_funds.payment_method` present | **Applied** | Low |
| **v6** | `migrations/v6-employee-archive.sql` | No | `archive_reason`, `archived_at`, PIN nullable | `archive_reason` present | **Applied** | Low |
| **v7** | `migrations/v7-companies-tenant-foundation.sql` | `v7` | Companies catalog, `company_id` on all tenant tables, backfill, triggers, RLS deny, grants | **Companies catalog tables exist**; **`warehouses.company_id` and `employees.company_id` missing**; **`atd_schema_version` has no `v7` row** | **Partially applied / Conflicting** | **Critical** |
| **v7b** | `migrations/v7b-tenant-hardening.sql` | `v7b` | NOT NULL `company_id`, per-company unique codes | Not applied (requires v7 columns) | **Pending** | High |
| **v7-storage** | `migrations/v7-storage-security.sql` | `v7-storage` | Private `expense-proofs`, deny anon/auth storage | Bucket exists; policies **unverified** in SQL Editor | **Unverified / Partial** | High |
| **v8** | `migrations/v8-app-releases-storage.sql` | `v8-app-releases` | Public `app-releases` bucket | Row in `atd_schema_version`; bucket + APK object | **Applied** | Low |

## Dependency order (canonical)

```text
base (v1 OR compat-legacy)
  → v4 → v5 → v6
  → v7 (full transaction, migration_control, backfill)
  → v7b
  → v7-storage
  → v8 (can run on legacy; already applied in prod)
```

## Obsolete / do not blindly re-run

- **Full v7** on production with live data: **unsafe without cutover plan** — use `sql/proposed-reconciliation-v7-hybrid-NOT-AUTHORIZED.sql` + staging rehearsal.
- **v7b** before all `company_id` backfilled: will **fail** or **lock** incorrectly.
- **compat-legacy** on already-migrated DB: idempotent but may recreate permissive RLS if re-applied without v7 cleanup.

## Affected modules (v7 gap)

| Module | Impact of partial v7 |
|--------|----------------------|
| Google OAuth / workspace onboarding | **Was broken** on `c660886`; **mitigated** in `88c3078` app layer |
| Admin warehouse list (`company_id` filter) | Fallback in `warehouses.ts` |
| Employee/expense tenant scoping | `company_id` filters fail open to legacy paths when column missing |
| Platform super-admin | Requires `companies`, `audit_logs` — tables exist |
| `TENANT_MODE=true` | **Must not enable** until v7+v7b complete (`schema-guard.ts`) |