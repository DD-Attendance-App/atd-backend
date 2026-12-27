# Attivro attendance and payroll compatibility check

This draft belongs to a temporary local PostgreSQL 17 cluster. It refuses outside targets. Leave it out of automatic migration paths and hosted SQL editors. The earlier baseline modes remain available for comparison.

## Run in the Windows backend directory

```powershell
node --test --test-concurrency=1 tests/integration/phase2b/preflight.test.mjs tests/integration/phase2b/candidate.test.mjs tests/integration/phase2b/forward.test.mjs tests/integration/phase2b/compat.test.mjs
if ($LASTEXITCODE -eq 0) {
    node tests/integration/phase2b/run-isolated-audit.mjs --compat
}
```

Look for COMPAT DONE, a zero process exit code and confirmation of cleanup. An unexpected error stops the run. The original application, hosted service, Git index and released migrations are outside this rehearsal.

## What changed

The test starts with the same synthetic post-v7b baseline as the forward test. It adds nullable marked_by, notes and a numeric ot_hours default of zero, then seeds both attributed and ordinary marks. The exercise includes a code that exists only in a different company, forced transaction abort, successful forward migration, and rejection of a second application. It verifies that the original marks survive and every existing mark receives a unique revision.

The draft treats zero and NULL hours as no overtime for a manual clear. It preserves the default and keeps nonzero hours, any recorded attribution, notes, unrecognized non-null metadata, stale revisions, approved dates and finalized payroll protected. A clear still removes a permitted attendance row. This does not add new marker attribution or authorize deletion of attributed history.

The former monthly_salary table-wide SHARE lock is replaced with a trigger that locks the old and new employee rows in UUID order. It covers direct salary inserts, updates and deletes. Both attendance functions check for the enabled trigger before writing. The tests exercise concurrent work across companies, two people in the same company, and competing changes for one employee. Same-employee conflict handling is intentionally conservative across months. An overlapping payroll change that cannot obtain its employee row lock raises PT409. The caller should refresh and recalculate before a deliberate retry. The database signal does not guarantee a particular HTTP response from the current application.

## Remaining release checks

- Confirm that the hosted v7 trigger body, its seven bindings, other triggers, grants and constraints agree with the reviewed copy. The fixture includes a synthetic salary INSERT grant. A custom function body requires review.
- Payroll computations that start before the write transaction can still become stale. Verify the actual calculation and finalization path and its conflict response in staging. No automatic retry is safe for a stale calculation.
- Confirm the backend and both clients allow zero-hour clear requests to reach the RPC and keep attributed marks protected. Test service-role RPC access via PostgREST, old-client update handling and actual Android behavior.
- Use a separately reviewed staging migration with verified backup and restore before considering any production rollout. The local-only SQL file is not a deployment command.
