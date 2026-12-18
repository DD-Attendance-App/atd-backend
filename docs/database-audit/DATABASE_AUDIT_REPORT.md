# Database audit report

**Scope:** Full Attivro stack (backend service-role data plane, Supabase Auth, Storage)  
**Phase:** Read-only audit + migration preparation — **no production changes executed**  
**Production Android release:** 1.0.3 / build 4 (unchanged)

## Executive summary

Production Supabase project **`qsirifxnkwyioyrfctxb`** is in a **hybrid tenant state**:

- **v4–v6 and v8** behaviors are present.
- **v7 catalog tables** (`companies`, `company_members`, …) exist.
- **`v7` column wiring** (`warehouses.company_id`, `employees.company_id`, …) is **not applied**.
- **`atd_schema_version`** only records **`v8-app-releases`**, not **`v7`**.

This matches the Google OAuth onboarding failure (`warehouses.company_id does not exist`) and explains why **code assumed full v7** while the database stopped mid-migration. Backend **`88c3078`** adds a **safe legacy fallback**; **full v7 reconciliation is still required** for `TENANT_MODE=true` and long-term isolation guarantees.

## Phase 1 — Repository findings

### Migration artifacts (complete list)

| Location | Artifacts |
|----------|-----------|
| `atd-backend/docs/schema/v1.sql` | Greenfield schema |
| `atd-backend/docs/schema/compat-legacy-db.sql` | Legacy upgrade path |
| `atd-backend/migrations/v4` … `v7-storage` | Versioned deltas |
| `migrations/v8-app-releases-storage.sql` | Android APK bucket (root only) |
| `docs/schema/*` | Duplicates of v1/compat |
| Supabase `supabase/migrations` | **None** |

### Ordering issues

1. **v8 applied without v7 registry** — production has `v8-app-releases` row but no `v7` row while some v7 **tables** exist → manual/partial DDL.
2. **Duplicate migration paths** (`atd-backend/migrations` vs `migrations/`) — operational hazard.
3. **v7b must never run** before `company_id` columns + backfill complete.

### Intended final schema

See `docs/saas/RLS_AND_GRANTS_INVENTORY.md` and `migrations/v7-companies-tenant-foundation.sql`: deny direct anon/authenticated access to tenant tables; backend-only CRUD; `company_id` on all operational tables; storage private except `app-releases` public read.

### Frontend database touchpoints

- **Supabase Auth only** (Google OAuth, session) — no direct tenant table access from mobile/web client.
- **Release manifest / APK** — public `app-releases` URLs (v8).
- All business data → **Render API** with service role.

## Phase 2 — Production probe results (automated, read-only)

**Script:** `scripts/prod-schema-audit-extended.mjs`  
**Project ref:** `qsirifxnkwyioyrfctxb`

| Signal | Finding |
|--------|---------|
| `atd_schema_version` | Only `v8-app-releases` |
| Tenant catalog tables | **Exist** |
| `warehouses.company_id` | **Missing** |
| `employees.company_id` | **Missing** |
| `employees.warehouse_id`, `archive_reason` | Present |
| `expense_funds.payment_method` | Present |
| `storage:app-releases` | OK |
| `storage:expense-proofs` | OK (policy detail needs SQL Editor) |

**Not inferred:** trigger bodies, RLS policy text, FK graph, SECURITY DEFINER functions — run `sql/01-readonly-production-audit.sql`.

## Phase 3 — Module dependency matrix

| Module | Primary tables / storage | Production probe | Gap / notes |
|--------|--------------------------|------------------|-------------|
| Admin auth | `user_profiles`, Auth | OK | — |
| Employee PIN | `employees` | OK | PIN hashed in app; column TEXT |
| Google OAuth | Auth + `user_profiles` bootstrap | OK | — |
| Profile bootstrap | `user_profiles` | OK | — |
| Workspace onboarding | `companies`, `company_members`, `warehouses`, `warehouse_members` | **Partial** | No `warehouses.company_id`; app fallback |
| Org / sites | `warehouses`, `warehouse_members` | OK | List filter uses fallback |
| Team | `warehouse_members`, `company_members` | OK | — |
| Employees | `employees` | OK | No `company_id` column |
| Attendance | `attendance_records`, `attendance_settings` | OK | Tenant column unverified |
| Salary / payroll | `monthly_salary`, advances | OK | Tenant column unverified |
| Leave / bonus | `leave_bonus_rules`, `employee_period_bonuses` | OK | — |
| Expenses | `expense_*` | OK | v5 columns present |
| Requests | `attendance_requests` | OK | — |
| Reports | aggregates above | OK | — |
| Platform admin | `companies`, `audit_logs`, `plans` | Tables OK | Entitlements depend on migration |
| Subscriptions | `plans`, `company_entitlements` | OK | — |
| Audit logs | `audit_logs` | OK | — |
| Settings | `user_preferences` | OK | — |
| Android releases | `storage.app-releases` | v8 applied | — |

## Phase 4 — Security (summary)

Detail: `DATABASE_SECURITY_AUDIT.md`.

- **Primary control:** Fastify + service role (correct for model B).
- **Drift risk:** Without v7 RLS deny + grants, any **permissive legacy RLS** on `warehouses`/`employees` would expose data to **authenticated** Supabase clients — **verify in SQL Editor**.
- **Hybrid onboarding:** App prevents cross-tenant warehouse reuse by code without membership (see security audit).
- **PIN:** Server-side bcrypt; not returned in APIs.

## Phase 5–6 pointers

- Reconciliation: `MIGRATION_EXECUTION_PLAN.md`, `sql/proposed-reconciliation-v7-hybrid-NOT-AUTHORIZED.sql`
- Backup: `BACKUP_AND_ROLLBACK_PLAN.md`
- Post-apply checks: `POST_MIGRATION_VALIDATION.md`

## Recommendations (no execution)

1. Run full SQL Editor audit; archive output securely.
2. Stage **reconciliation** SQL on a **fork** or Supabase branch DB.
3. Complete v7 column adds + backfill + `atd_schema_version` rows before `v7b`.
4. Apply `v7-storage` if expense-proof policies are still permissive.
5. Only then consider `TENANT_MODE=true` on Render.
6. Keep **1.0.3 / 1.0.4 test APK** on backend `88c3078` until DB reconciliation is staged.

## Manual actions required

1. Confirm Render `SUPABASE_URL` = `qsirifxnkwyioyrfctxb`.
2. Run `sql/01-readonly-production-audit.sql`; share aggregates (not secrets).
3. Approve migration batch + maintenance window.
4. Physical regression after any DB change.