# Opt-in verification catalog (synthetic data only)

All scenarios: **NOT RUN**. Two companies (`fixtures/two-companies-synthetic.sql`), multiple warehouses, `READ COMMITTED`, service-role RPC calls unless noted.

| # | Scenario | Sessions | After-check |
|---|----------|----------|-------------|
| 1 | 3-day approval; injected failure on day 2 | 1 | request pending; days 0–2 marks unchanged from preview |
| 2 | 3-day approval; fail `attendance_requests` UPDATE | 1 | same rollback expectation |
| 3 | Competing approve / reject | 2 | exactly one terminal status; reviewer metadata |
| 4 | Duplicate `ot_claim` / overlapping approved | 1 | PT409 overlap |
| 5 | 1C manual edit ∥ 1D approval (both orders) | 2 | one winner; revisions consistent |
| 6 | `monthly_salary.is_finalized` | 1 | PT409 protected / Finalized payroll |
| 7 | `clear` with spurious FK vs real dependent row | 1 | metadata PT409 only when dependent |
| 8 | Hold locks → `lock_timeout` (3s) | 2 | neither success; no partial rows |
| 9 | Company A write ∥ Company B write | 2 | note table-level lock may block across tenants |
| 10 | Lost HTTP response after commit | HTTP | refetch; no unsafe replay (`428`/`409`) |

**Supabase / HTTP:** #10 and admin UI paths need Fastify + Auth (existing `*.test.ts` / frontend runtime tests). SQL runner covers RPC rows only.

**Deadlock vs timeout:** distinguish by waiting on `lock_timeout` error vs `deadlock detected` (40P01); do not treat as equivalent.

Implementation: `tests/integration/phase2b/review-attendance-request-v1.scenarios.mjs` (stubs for 2B.2).