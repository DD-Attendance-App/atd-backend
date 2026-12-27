# Local audit progress (Phase 2B)

## Completed (local)
- **Payroll atomic save**: preview fingerprint covers attendance, advances, attendance settings, employee overrides, divisor, and base salary; `expected_saved_at` + `employee_monthly_salary` in same POST; DB **PT409** mapped on upsert/finalize/advances
- **AUTH-01** + **FE-01**: employee PIN + company hint; employee-scoped React Query keys
- **ORG-01**: multi-company workspace picker (`/admin/workspaces`), header switcher (Web + Android shell), `X-Company-Id` via stored preference
- **P1-C07 / ORG-04**: team create ordering + `effectiveAdminRole`
- **Orphan Auth diagnostic**: `GET /api/admin/team/auth-orphans` (read-only, no deletes)
- **Isolated audit** (`run-isolated-audit.mjs --compat`): **48/48 PASS** (PG 17)

## Genuine remaining blockers (not fixable locally alone)
- Apply `migrations/v7c-payroll-divisor.sql` + Phase 2B compat SQL on **staging/production** only after explicit approval (**RELEASE HOLD**)
- Production DB still **hybrid v7** per `docs/database-audit/DATABASE_AUDIT_REPORT.md` — reconciliation SQL not executed here
- Physical device QA on hosted/dev API; orphan remediation in Supabase Auth UI if any rows reported

## Last local verification (this pass)
- Backend `npm test`, frontend `npm test` + `npm run build`, `run-isolated-audit.mjs --compat`, Android `assembleDebug` — see handoff report