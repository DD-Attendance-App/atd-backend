# Tenant DB integration tests (P1-C17)

These tests require a **disposable local Postgres** (not remote staging/production).

## Setup

1. Install Postgres locally (or any disposable instance).
2. Create an empty database.
3. Set:
   ```
   INTEGRATION_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/atd_tenant_test
   ```
4. From `atd-backend`:
   ```
   npm install
   npm run test:integration
   ```

Without `INTEGRATION_DATABASE_URL`, the suite **skips** (exit 0) so CI without Postgres stays green.

## What is covered

- Fresh schema apply (v1 baseline stub + v7 + v7b)
- Explicit owner required (abort without `atd_migration_control`)
- Role mapping does not promote manager/viewer → admin
- Deny RLS / revoked grants for anon & authenticated
- NULL company_id inaccessible
- Cross-tenant FK / company_id immutability
- Warehouse membership without company membership rejected
- Suspended company membership denied at membership trigger

SQL fixtures: `sql/`  
Runner: `run-integration.mjs`
