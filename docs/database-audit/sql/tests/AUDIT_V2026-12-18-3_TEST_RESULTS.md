# Audit v2026-12-18.3 — local execution tests

**Engine:** embedded PostgreSQL 19.0 (Windows), via `node docs/database-audit/sql/tests/run-audit-scenarios.mjs`  
**Not executed:** production Supabase (`qsirifxnkwyioyrfctxb`)

| Scenario | Fixture | Status | `inferred_profile` | `transaction_read_only_actual` | Ambiguous warehouses |
|----------|---------|--------|--------------------|--------------------------------|----------------------|
| legacy | `01-legacy.sql` | **ok** | `legacy_p0` | `on` | n/a (tables missing) |
| hybrid | `02-hybrid.sql` | **ok** | `hybrid_v7_catalog_without_company_id_columns` | `on` | 0 |
| partial_v7 | `03-partial-v7.sql` | **ok** | `v7_tenant_wired` | `on` | 0 |
| full_v7 | `04-full-v7.sql` | **ok** | `v7_tenant_wired` | `on` | 0 |
| edge_ambiguous | `05-edge-ambiguous.sql` | **ok** | `hybrid_v7_catalog_without_company_id_columns` | `on` | **1** (2 candidate company IDs) |

Machine-readable: `AUDIT_V2026-12-18-3_TEST_RESULTS.json` (generated on each test run).

Re-run:

```bash
cd atd-backend
node docs/database-audit/sql/tests/run-audit-scenarios.mjs
```