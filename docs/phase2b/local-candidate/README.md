# Attivro local database rehearsal

Use the backend root in Windows PowerShell with the existing PostgreSQL 17 installation.

```powershell
node --test tests/integration/phase2b/preflight.test.mjs tests/integration/phase2b/candidate.test.mjs
if ($LASTEXITCODE -eq 0) {
    node tests/integration/phase2b/run-isolated-audit.mjs --candidate
}
```

The baseline mode `--run` still demonstrates the original failure and a temporary repair. The separate `--candidate` mode loads these four SQL files from checked buffers. A trigger error stops that run. The original backend migration and checksum files are unchanged. No connection string is required or accepted. All rows are synthetic.

## What the rehearsal covers

1. The unchanged v7b failure is a deliberate negative control. File 01 covers the legacy v1 foreign key after a successful v7 backfill. The candidate validates employee and attendance code within the company before removing the legacy reference. A forced rollback runs first. The successful pass executes file 01 as written. A database already on v7b or with another FK layout needs a separate assessment.
2. File 02 names public.employees directly and keeps the trigger under the caller's permissions. Both a valid insert and a mismatched company are checked.
3. File 03 retains the payroll protection and narrows request coordination to the affected employees. The register requires the request trigger to be active. Concurrent edits, lock timeouts, and a separate direct approval update are checked. Payroll writes can still block unrelated companies because the monthly salary lock remains global.
4. File 04 checks active company membership and warehouse assignment for non-platform reviewers. The proposed company roles allowed to decide requests are owner, admin and manager. The tests try all six v7 membership roles against admin, manager and viewer profiles. A final comparison uses the backend's actual effectiveAdminRole and can helpers after cluster cleanup. A mismatch requires a decision on permissions before rollout.

A successful run ends in CANDIDATE DONE and process exit code 0. A release hold remains. Confirm the deployed migration history, the real override constraints, the active trigger definitions, all payroll and approval writers, the hosted role grants and PostgREST behavior, and web and Android compatibility before considering a rollout. The service grants in these tests are fixtures. Do not run these files on a hosted database or copy them into an automatic migration directory.
