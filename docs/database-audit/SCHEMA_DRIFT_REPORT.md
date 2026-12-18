# Schema drift report

## Production database identity

| Check | Result |
|-------|--------|
| Mobile production `VITE_SUPABASE_URL` | `https://qsirifxnkwyioyrfctxb.supabase.co` |
| Backend repo `.env` `SUPABASE_URL` host | **Same ref:** `qsirifxnkwyioyrfctxb` |
| Render backend | **You must confirm** Dashboard → Environment → `SUPABASE_URL` matches this ref |
| Conclusion | Automated probes target the **same project as the production mobile build**; treat as production **if Render matches** |

## Evidence sources

| Source | Coverage |
|--------|----------|
| `node scripts/prod-schema-audit-extended.mjs` | Tables, key columns, `atd_schema_version`, storage buckets |
| `sql/01-readonly-production-audit.sql` | **Required** for RLS, FKs, triggers, grants (not available via PostgREST) |

## Drift summary (probe-confirmed)

### `atd_schema_version`

| version | applied_at |
|---------|------------|
| `v8-app-releases` | 2026-12-17 |

**Missing rows:** `v7`, `v7b`, `v7-storage` (does not prove scripts never ran — manual DDL may have created objects without registry insert).

### Tables

**Present:** All P0 + v4 expense tables + v7 catalog tables (`companies`, `company_members`, `company_invites`, `company_entitlements`, `audit_logs`, `plans`, `atd_migration_control`).

### Critical column drift (v7 section 2 not applied)

| Table | Expected (full v7) | Production |
|-------|-------------------|------------|
| `warehouses` | `company_id UUID` FK → companies | **Column absent** |
| `employees` | `company_id UUID` | **Column absent** |
| `attendance_*`, `monthly_salary`, expenses, etc. | `company_id` | **Not probed individually** — assume absent until SQL Editor confirms |

### Constraints (inferred)

| Constraint | Legacy (v1) | v7b target |
|------------|-------------|------------|
| `warehouses.code` | **GLOBAL UNIQUE** (`warehouses_code_key`) | Per-`(company_id, code)` unique |
| `employees.emp_code` | **GLOBAL UNIQUE** | Per-company unique |

**Drift impact:** Second tenant cannot reuse site codes; onboarding must use **member-scoped** reuse (backend `88c3078`).

### Storage

| Bucket | Probe |
|--------|-------|
| `app-releases` | Exists; public read (v8) |
| `expense-proofs` | Exists; objects present; **RLS policies unverified** |

## Hybrid state diagram

```mermaid
flowchart LR
  subgraph applied [Applied in production]
    V1[P0 core tables]
    V4[v4 expenses]
    V5[v5 proofs cols]
    V6[v6 archive]
    V8[v8 app-releases]
    V7T[v7 catalog tables only]
  end
  subgraph missing [Missing / not registered]
    V7C[v7 company_id columns + backfill]
    V7B[v7b NOT NULL + uniques]
    V7S[v7-storage policies]
    REG[v7 in atd_schema_version]
  end
  V1 --> V4 --> V5 --> V6
  V6 -.-> V7T
  V7T -.-> V7C
  V7C --> V7B
  V7C --> V7S
```

## SQL Editor follow-up (mandatory)

Run `sql/01-readonly-production-audit.sql` and store results. Sections **P** (`warehouses.company_id`) skip or adapt if column still missing — use section **O** instead.

## Legacy app fallback necessity

| Until | Keep hybrid fallback in backend? |
|-------|--------------------------------|
| `warehouses.company_id` added + backfilled + verified | **Yes** |
| `v7b` applied + `TENANT_MODE=true` + schema guard green | Can plan removal in a **later** release after staging proof |

Do **not** remove fallback in the same migration window as 1.0.4 ship without staging validation.