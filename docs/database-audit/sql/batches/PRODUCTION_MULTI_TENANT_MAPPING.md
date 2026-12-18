# Production multi-tenant mapping (legacy_p0 → FEXO-style)

**Snapshot:** 2026-12-18 (PostgREST read-only). **Do not run SQL until backup + P0 complete and orphan rows confirmed.**

## Admins (3)

| User | Profile | Super admin | Warehouse access |
|------|---------|-------------|------------------|
| `56e92ce2-31ff-4911-a37f-4f88aa64627a` | (owner profile) | yes | **BLR** (owner) |
| `3f853cbe-f8ab-49b7-b487-d4e19b47dfc8` | (owner profile) | no | **DHDH** (owner) |
| `d5d86b92-5461-4778-ab0a-9af08b332bd8` | (owner profile) | no | **HQ** (admin) |

## Workspaces with clear ownership (proposed company = 1:1 with warehouse owner)

| Code | Warehouse | Proposed company (slug) | Owner | Members | Active employees |
|------|-----------|---------------------------|-------|---------|------------------|
| **BLR** | Divine Digital World — Head Office | `divine-digital-world` | `56e92ce2…` | 1 owner | 0 |
| **DHDH** | Abs — Sghs | `abs-sghs` | `3f853cbe…` | 1 owner | 0 |
| **HQ** | Head Office | `head-office-hq` | `d5d86b92…` | 1 admin | **6** (all prod employees) |

**Production data:** 56 attendance rows, 2 monthly_salary, 1 expense_trip — all tied to **HQ** employees.

## Orphan warehouses (no `warehouse_members`) — **confirm before migration**

| Code | Warehouse name | Suggested default |
|------|----------------|-------------------|
| **FF** | FDK — Head Office | Assign to owner of **BLR** *or* leave unmapped until onboarding deletes them |
| **HEADQ** | Divine Digital — Bangalore | Same as **BLR** company *or* separate company if intentional |
| **HQJJJ** | Heheu — Head Office | Confirm owner |
| **HQS** | ssasas — Head OfficesSS | Confirm owner |
| **QQ** | Abc — Head Office | Confirm owner |

## Migration track (after P0)

1. `batch-0-v7-catalog-and-control.sql`
2. `batch-1multi-seed-companies.sql` (owner-approved; creates 3+ companies, **not** single-tenant backfill)
3. `batch-1a-v7-add-company-id-columns.sql`
4. Create + fill `attivro_warehouse_company_map` (orphans per your answers)
5. `batch-1b-owner-warehouse-company-mappings.sql`
6. `batch-1c-v7-employee-expense-backfill.sql` (+ manual `attendance_settings` / `leave_bonus_rules` if multi-company)
7. `v7-companies-tenant-foundation.sql` §5–end, `v7b`, `v7-storage`, registry rows