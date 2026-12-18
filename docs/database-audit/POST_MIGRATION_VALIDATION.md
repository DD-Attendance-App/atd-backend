# Post-migration validation

Run after **staging** full reconciliation, then again after **production** (if approved).

## Automated SQL

1. `sql/02-post-migration-verification.sql`
2. Sections O–R from `sql/01-readonly-production-audit.sql`

## Backend

```bash
cd atd-backend && npm test && npm run build
```

With `TENANT_MODE=true` on staging Render:

- Server starts (`schema-guard` passes).
- `GET /health` OK.

## API smoke (non-destructive)

| Check | Method |
|-------|--------|
| Health | `GET /health` |
| Capabilities | `GET /api/auth/capabilities` |
| Admin login | Email/password session |
| Google OAuth | New + existing user |
| Onboarding | Create workspace + retry |
| Employee PIN | Login + `/api/auth/me` warehouse fields |
| Warehouse list | `GET /api/admin/warehouses` |
| Tenant isolation | Admin A cannot fetch Admin B employee by ID |
| Salary totals | Outstanding / overpaid fields |
| Expense proof upload | Signed URL path only |
| Platform | Super-admin read companies (if used) |

## Mobile

| Build | Tests |
|-------|-------|
| Production **1.0.3** | Login, attendance, salary read |
| Signed test **1.0.4 build 5** | Google OAuth onboarding path |

## Data integrity

- Row counts vs pre-migration snapshot (± expected deltas).
- No increase in orphan `company_members` without `warehouse_members` after onboarding fixes.
- `atd_schema_version` contains `v7`, `v7b`, `v7-storage` as applicable.

## Failure criteria (stop release)

- Any cross-tenant read in smoke tests.
- Raw Postgres errors returned to clients.
- `TENANT_MODE=true` with schema guard failure.
- Elevated anon/authenticated grants on tenant tables (SQL grants section L).

## Sign-off

- [ ] DBA / owner  
- [ ] Backend deploy SHA recorded  
- [ ] Android physical OAuth retest  