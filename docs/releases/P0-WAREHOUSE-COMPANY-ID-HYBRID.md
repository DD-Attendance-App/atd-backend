# P0: Hybrid schema — companies without `warehouses.company_id`

## Observed production failure

`column warehouses.company_id does not exist` during Google OAuth → workspace onboarding.

## Root cause

- Application code on `c660886` assumes v7 tenant wiring: warehouse lookup and access checks use `warehouses.company_id`.
- Production database is **hybrid**: tenant catalog tables (`companies`, `company_members`, …) may exist from partial rollout, but **`warehouses.company_id` was never added** (full `v7-companies-tenant-foundation.sql` not applied).
- `workspace-onboarding.ts` only handled missing column on **INSERT**; **SELECT** paths (`findWarehouseByCompanyCode`, `userMayAccessWarehouse`) failed first.
- Automated tests used mocks / v7-shaped in-memory data or source-contract string checks — not PostgREST “column does not exist” behavior.

## Application fix (no production SQL required)

`warehouse-schema.ts` probes for `warehouses.company_id`. Legacy path:

- Reuse warehouses by **code + `warehouse_members`** (never cross-tenant global code reuse).
- Create warehouses without `company_id`; link via `warehouse_members` + `company_members`.
- Sanitize DB errors in `friendlyWorkspaceError`.

Deploy backend fix only; existing Attivro **1.0.4 build 5** test APK unchanged (same API).

## Optional approved migration (tenant completeness)

When approved, apply the **warehouses.company_id** portion of v7 with backfill — not before staging validation.

### Impact

- Adds FK `warehouses.company_id → companies(id)`.
- Enables per-company site codes (`uq_warehouses_company_code` in v7b).
- Requires backfill for existing warehouses.

### Backfill (single legacy tenant example)

```sql
-- READ-ONLY verification first:
SELECT w.id, w.code, w.name FROM warehouses w;
SELECT c.id, c.name FROM companies c;

-- After approval (excerpt — run inside controlled migration session):
-- ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS company_id UUID REFERENCES companies(id);
-- UPDATE warehouses w
-- SET company_id = (
--   SELECT cm.company_id
--   FROM warehouse_members wm
--   JOIN company_members cm ON cm.user_id = wm.user_id AND cm.is_active
--   WHERE wm.warehouse_id = w.id
--   LIMIT 1
-- )
-- WHERE w.company_id IS NULL;
```

### Rollback

- App fix remains safe with or without column.
- To roll back migration only: `ALTER TABLE warehouses DROP COLUMN IF EXISTS company_id;` (only if no v7b constraints depend on it).

### Partial onboarding cleanup (read-only audit)

```sql
SELECT c.id, c.name, c.onboarding_step, c.owner_user_id
FROM companies c
WHERE c.onboarding_step <> 'done';

SELECT cm.company_id, cm.user_id
FROM company_members cm
LEFT JOIN warehouse_members wm ON wm.user_id = cm.user_id
WHERE wm.user_id IS NULL;
```

Do not delete rows without owner approval.