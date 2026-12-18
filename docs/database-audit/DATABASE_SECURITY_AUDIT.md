# Database security audit

**Model:** Option B — clients use Supabase Auth only; **all tenant CRUD via atd-backend** service role.

## Access paths

| Path | Role | Production expectation |
|------|------|------------------------|
| Mobile/web admin UI | User JWT → Render API | Authorized in Fastify |
| Mobile employee | EMP JWT → Render API | Warehouse/employee scoped |
| Direct PostgREST | anon / authenticated | **Should be deny** on tenant tables (post-v7) |
| Storage upload | Service role from backend | expense-proofs after authz |
| APK download | anon HTTPS to public bucket | v8 `app-releases` |

## Cross-company leakage

| Control | Status |
|---------|--------|
| `company_id` filters in routes | **Active when column exists**; legacy omits filter |
| `warehouse-scope.ts` | Asserts employee/trip warehouse + optional `company_id` match |
| `TENANT_MODE` fail-closed | **Off in prod** — relies on warehouse scoping + backend auth |
| Hybrid onboarding reuse | **Member-scoped only** — cannot attach to another tenant's warehouse by code alone |
| Global `warehouses.code` UNIQUE | **Collision = error**, not cross-tenant link |

**Residual risk (high until SQL audit):** Legacy **RLS `USING (true)`** on `warehouses` (from `compat-legacy-db.sql`) may still allow authenticated users to **read all warehouses** if they use Supabase client directly. Mitigation today: **app does not expose anon key to query warehouses**. Verify policies removed/replaced in SQL Editor.

## Membership enforcement

| Check | Implementation |
|-------|------------------|
| Company membership | `company_members.is_active` in auth plugin |
| Warehouse membership | `warehouse_members` + `warehouse_ids` on admin JWT |
| Onboarding | `authenticateAdmin` + `createOrReuseWorkspace` company member check on create |
| Super-admin | `is_super_admin` / platform routes |

## PIN security

- Bcrypt hashes in `employees.login_pin` (TEXT).
- Legacy plaintext upgraded on login (`auth.ts`).
- Rate limits on employee login route.

## Storage

| Bucket | Intended | Verify |
|--------|----------|--------|
| `expense-proofs` | Private; backend-only | `v7-storage-security.sql` policies |
| `app-releases` | Public **read** only | v8 policy — no write for anon |

**Finding:** Buckets exist; **policy audit pending** (SQL section N in `01-readonly-production-audit.sql`).

## SERVICE ROLE secrets

- `SUPABASE_SERVICE_ROLE_KEY` on Render only — never in APK or Vercel client bundles.
- CI secrets for APK upload — separate from DB.

## SECURITY DEFINER / RPC

v7 may define triggers and helper functions. Inventory via SQL section I. **Requirement:** `SET search_path = public` on any SECURITY DEFINER (verify in staging).

## Duplicate site codes

| Schema | Behavior |
|--------|----------|
| Legacy | Global unique — second company blocked |
| v7b | Per-company unique — different companies may share code |

## Orphan memberships

Audit queries in `01-readonly-production-audit.sql` section P. **No deletes** in this phase.

## Unauthorized workspace creation

- `POST /api/admin/onboarding/workspace` requires admin JWT.
- `PUBLIC_REGISTRATION` / bootstrap gates unchanged.

## Recommendations (do not weaken RLS to ship features)

1. Complete v7 **deny policies + REVOKE** before encouraging direct Supabase client access.
2. Do not set `TENANT_MODE=true` without v7+v7b.
3. Keep expense-proofs **private**; never make bucket public.