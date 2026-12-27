# P1-C17 runner — aborted transaction after expected v7 failure

## Observed behaviour (`run-integration.mjs`)

1. `reset()` runs autocommit DDL.
2. `execMigration('v7-companies-tenant-foundation.sql')` without control table.
3. Migration file opens `BEGIN;` at line 38 and ends `COMMIT;` (single transaction).
4. On `P1-C02` / missing `atd_migration_control`, PostgreSQL aborts the transaction.
5. Next `await reset()` (line 61) may run on the **same** `pg` client while the session is still aborted.

**NOT RUN:** live confirmation on PG 17; consistent with PostgreSQL + node-pg docs.

## Smallest correction (proposal only — do not edit `run-integration.mjs` until approved)

After the `catch` on the intentional failure (lines 52–57), before `reset()`:

```js
await client.query('ROLLBACK').catch(() => {})
```

Alternatively `await client.end();` + new `Client` + `connect()` before the happy path.

## Separate Phase 2B opt-in test

`tests/integration/phase2b/v7-abort-session.regression.mjs`:

- Connect disposable URL.
- `reset` lean baseline.
- Expect v7 failure; assert message matches `/P1-C02|atd_migration_control/`.
- Apply `ROLLBACK` or reconnect.
- Run benign `SELECT 1` or `reset()` again; must succeed.
- Unexpected non-abort errors → fail.

Keeps the migration-failure case **separate** from the positive 1C→1D sequence in `run-phase2b.mjs`.