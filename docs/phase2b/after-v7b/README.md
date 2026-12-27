# Attivro after v7b

Only Read-only-check.txt is for a hosted SQL editor. It is a single SELECT returning eight rows of aggregate counts and metadata. It does not return employee codes, identifiers, PINs, salary amounts or function source. Incomplete visibility, an unmatched employee or company code, duplicate override pairs and inactive codes need review. The login count groups exact stored codes. It does not test the login screen or PIN verification.

## Local Windows rehearsal

Run from the backend repository on the existing PostgreSQL 17 installation.

```powershell
node --test tests/integration/phase2b/preflight.test.mjs tests/integration/phase2b/candidate.test.mjs tests/integration/phase2b/forward.test.mjs
if ($LASTEXITCODE -eq 0) {
    node tests/integration/phase2b/run-isolated-audit.mjs --after-v7b
}
```

The synthetic baseline uses the project's v1 source with the old code FK omitted in memory and v7b applied once to the new disposable database. Tenant rows and an override with a valid zero are seeded before the forward change. No hosted URL is used. The registry, constraints and existing values must survive rollback. The scenario uses a code available exclusively in company B and verifies that assigning it to an A employee stops the transition.

The local draft derives override ownership from each employee, keeps the existing employee lifecycle reference, and refuses deletion or rename of a setting with dependent overrides. This is a proposed policy for review. No existing settings are deleted. Tables and functions in a hosted project may differ. Editable payroll settings should be retired deliberately with a historical rate policy.

The rehearsal reuses the exact local trigger and RPC candidates 02, 03 and 04 and compares the backend review roles. It also tries a payroll update in company B while a manual register transaction in A is open. Reproducing the lock wait documents contention. It does not fix latency or prove payroll finalization is ready for production.

## Release remains on hold

The legacy 01 transition is inapplicable to the reported database. Do not paste any .sql draft into Supabase or add this test directory to automatic migrations. Do not remove the local-only guards. A separate forward migration for staging should account for the real trigger body, all approval and payroll writers, existing constraints, access policies, grants and a verified backup and restore. Rehearse on staging, confirm the PostgREST functions and perform web and Android tests including older clients before rollout.
