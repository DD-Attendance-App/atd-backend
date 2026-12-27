# Phase 2B — established inputs (static)

Generated for offline review. **NOT RUN** against any database.

## Review SQL drafts (read in order)

| File | SHA-256 |
|------|---------|
| `docs/attendance-register.review.sql` | `68D0F677D79D00572501030342A62F22524FFB29E490E46D2794FF59F0023652` |
| `docs/request-review.review.sql` | `FE68FA69D9A8F5A0960E369C44A0F3D3C735D34443E10E0572E701079A6A79D2` |

Services: `src/services/attendance-register.ts`, `src/services/request-review.ts` (working tree; untracked).

## Schema baselines compared

| Artifact | SHA-256 | Role |
|----------|---------|------|
| `docs/schema/v1.sql` | `A3477282AFB4E9B924ADF9BFB8905ED6067D68B14FFA14AA6D3AFF5194EEA08B` | Full reference: `notes`, `ot_hours`, request review columns, `employee_type_overrides.type_code` **FK → `attendance_settings(code)`** (lines 105–112) |
| `tests/integration/sql/01-legacy-baseline.sql` | `505D7CD170E896B794B1C976B1F15066281671F93816697079DBB9C72867880D` | Lean P1-C17 stub: no FK on overrides, no `ot_hours`/`notes`, thin `attendance_requests`, no tenant tables until v7 |

Neither baseline includes 1C `revision` / RPCs (added only by review SQL).

## `v7b-tenant-hardening.sql` resolution

| Consumer | Resolved path | SHA-256 |
|----------|---------------|---------|
| `tests/integration/run-integration.mjs` (`execMigration`) | `D:\ATD\migrations\v7b-tenant-hardening.sql` | `B947F4088210F7577ECE8DFE6B51FF89B49106639C7470D4523145446A915912` |
| `scripts/run-production-db-phase.mjs` (`migrate-multi`) | `D:\ATD\atd-backend\migrations\v7b-tenant-hardening.sql` | `1F7A82E782B546827C2DA1A8B827CE019824B481534B6074CE4663B4EB978CD2` |
| `scripts/migration-checksums.mjs` | Same as production (`migrations/v7b-tenant-hardening.sql` under backend root) | `1F7A82E7…` |

Files differ only in **DROP INDEX vs DROP CONSTRAINT order** on global uniques (e.g. `attendance_settings.code`); intent matches. **Do not sync** copies without an explicit merge decision.

## Proposed canonical path for Phase 2B positive tests

Align with **production tooling** (`run-production-db-phase.mjs`):

1. Disposable DB + `tests/integration/sql/00-bootstrap-auth-stub.sql` (local auth roles; Supabase not required for SQL-only RPC tests).
2. `docs/schema/v1.sql` (+ `v4`, `v5`, `v6` from `atd-backend/migrations/` when exercising expense/archive dependents).
3. `atd_migration_control` seed (see `tests/integration/phase2b/fixtures/migration-control.sql`).
4. `atd-backend/migrations/v7-companies-tenant-foundation.sql` (requires control table).
5. **Review-only** `docs/phase2b/v7b-employee-type-override-fk.proposal.sql` when starting from **v1** (negative test without it; positive after transition).
6. `atd-backend/migrations/v7b-tenant-hardening.sql` (**canonical hash** `1F7A82E7…`).
7. `docs/attendance-register.review.sql` then `docs/request-review.review.sql`.

**Supabase-specific** (not needed for `psql`/`pg` RPC isolation): PostgREST schema cache, pooler host, `auth.users` linkage beyond the stub. HTTP/API layers need a running backend + Supabase Auth separately.

Production **migrate-multi** batch chain under `docs/database-audit/sql/batches/` is an alternate, heavier path for parity with live multi-tenant cutover; Phase 2B SQL tests default to **v1 + v7 + v7b (backend copy)** unless a scenario explicitly targets batch SQL.

## Existing runner discovery

`package.json` → `test:integration` → **only** `tests/integration/run-integration.mjs`. No glob; `phase2b/` is **opt-in** via `node tests/integration/phase2b/run-phase2b.mjs` (requires explicit `PHASE2B_DATABASE_URL`).