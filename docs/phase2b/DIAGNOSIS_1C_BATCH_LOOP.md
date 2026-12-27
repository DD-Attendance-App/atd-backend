# 1C validation loop — corrected diagnosis (Phase 2A withdrawal)

## Phase 2A claim (withdrawn)

Prior report alleged that non-STRICT `SELECT … INTO current_row` on **NOT FOUND** leaves `current_row` from the **previous** loop iteration, breaking mixed insert/update batches.

## Actual PL/pgSQL semantics (PostgreSQL)

For `SELECT … INTO` **without** `STRICT`, zero rows → target fields set to **NULL**, `FOUND` = **false**. Only `STRICT` raises `NO_DATA_FOUND`.

## Local evidence (`attendance-register.review.sql`)

Each validation iteration **always** runs:

```91:95:docs/attendance-register.review.sql
    SELECT * INTO current_row FROM public.attendance_records
      WHERE employee_id = change.employee_id AND date = p_date FOR UPDATE;
    IF current_row.revision IS DISTINCT FROM change.expected
      OR (FOUND AND current_row.company_id IS DISTINCT FROM p_company)
    THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'stale', DETAIL = conflict_id; END IF;
```

- `PERFORM` / `IF NOT FOUND` blocks at lines 75–80 use **separate** statements; they do not consume `FOUND` for the attendance `SELECT`.
- **New mark** (`change.expected IS NULL`): after `NOT FOUND`, `current_row.revision` is NULL → `NULL IS DISTINCT FROM NULL` is **false** → no false `stale` from a prior row.
- **Absent row but nonzero `expected`**: NULL revision vs UUID `expected` → **stale** (intended).
- **`company_id` check** gated on `FOUND` → skipped when row absent.

DML loop (lines 106–130) does not reuse `current_row`; it keys off `change.expected` and row counts — independent of the withdrawn diagnosis.

## Updated 1C verdict

Logic for mixed batches is **consistent with PostgreSQL semantics** on paper. **READY FOR ISOLATED TESTING** on a schema that satisfies prerequisites, subject to:

- **v7b / v1 FK** blocker on full baseline (separate proposal).
- **Clear `metadata` guard** (lines 101–102): any FK **to** `attendance_records` blocks all clears — behaviour to confirm in tests.
- **Table-level `ROW EXCLUSIVE`** (line 55): may serialize unrelated companies — test isolation case.

Regression coverage: `tests/integration/phase2b/save-attendance-day-v1.regression.mjs` (**NOT RUN**).