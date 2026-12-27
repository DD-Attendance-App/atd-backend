# Phase 2B opt-in integration tests

**Not wired** to `npm run test:integration`. Requires an explicit disposable database URL.

```text
set PHASE2B_DATABASE_URL=postgres://postgres:***@127.0.0.1:5432/atd_phase2b_empty
node tests/integration/phase2b/run-phase2b.mjs
```

Optional subsets:

```text
node tests/integration/phase2b/v7-abort-session.regression.mjs
node tests/integration/phase2b/save-attendance-day-v1.regression.mjs
node tests/integration/phase2b/review-attendance-request-v1.scenarios.mjs
```

Never point at staging, production, or a non-empty workspace DB. The runner refuses URLs without `phase2b` or `disposable` in the database name (light guard).

**NOT RUN** in Phase 2B.1 preparation.