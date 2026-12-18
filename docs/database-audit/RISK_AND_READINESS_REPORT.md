# Final risk and readiness report

**Date:** 2026-12-18  
**Production DB:** `qsirifxnkwyioyrfctxb` (Render-confirmed)  
**Android live:** 1.0.3 build 4  
**Backend live:** `88c3078` (hybrid onboarding)  
**Migration execution:** **NOT APPROVED**

## Readiness gates

| Gate | Status |
|------|--------|
| Full audit JSON from `01-readonly-production-audit.sql` | **Required — run in SQL Editor** |
| Ambiguous warehouse mappings resolved | **Pending audit** |
| Backup T0 + restore rehearsal | **Pending operator** |
| Staging batch 1a–3 dry-run | **Pending** |
| `TENANT_MODE=true` | **Blocked** |

## Risk register

| ID | Risk | Level | Mitigation |
|----|------|-------|------------|
| R1 | Hybrid schema (catalog without `company_id`) | **Critical** | Batches 1a–1d; keep app `88c3078` |
| R2 | Wrong warehouse→company backfill | **Critical** | Owner mapping table; abort on ambiguity |
| R3 | Legacy permissive RLS | **High** | Confirm in audit JSON; apply v7 deny |
| R4 | v8 recorded but v7 not | **Medium** | Manifest rules; no mark applied until verified |
| R5 | Global `warehouses.code` UNIQUE | **Medium** | v7b after backfill |
| R6 | Partial OAuth onboarding rows | **Low** | Retry via app; audit counts only |

## Summary counts (from prior PostgREST probe)

| Category | Value |
|----------|--------|
| Migrations in canonical dir | **6** versioned + **2** bootstrap + **v8** (root duplicate) |
| Fully applied (operational) | v4, v5, v6, v8 |
| Partial | **v7** |
| Pending | v7b, v7-storage (verify policies), v7 columns/backfill/RLS |
| Conflicting | v7 tables vs missing columns |
| Unverified | RLS/triggers until SQL JSON export |

## Recommended order

1. Execute **`01-readonly-production-audit.sql`** → save `attivro_audit_json`.
2. Resolve **`ambiguous_warehouses`** (if any).
3. Backup + staging rehearsal (`BACKUP_RESTORE_POWERSHELL.md`).
4. Batches **1a → 1b → 1c → 1d** (staging).
5. **v7b** → **v7-storage**.
6. **`02-post-migration-validation.sql`** + API/mobile smokes.
7. **`TENANT_MODE=true`** only after all above pass.

## Manual actions

- [ ] Export audit JSON from production SQL Editor.
- [ ] Confirm Supabase backup/PITR tier.
- [ ] Populate `attivro_warehouse_company_map` if needed.
- [ ] Approve production migration window.

**STOP** — no production DDL until explicit approval.