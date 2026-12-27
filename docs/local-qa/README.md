# Attivro practical local QA

Isolated **Postgres 17** on port **55432**, **PostgREST** on **3000**, backend **4000**, web **5173**. Does **not** use production Supabase (`qsirifxnkwyioyrfctxb`).

## One-time / reset bootstrap

From `atd-backend`:

```bash
npm run qa:bootstrap          # first time
npm run qa:bootstrap:reset    # wipe PG data and re-seed
```

Then verify payroll row locking + atomic RPC:

```bash
npm run qa:verify
```

## Start the stack

Requires **PostgreSQL 17 `bin`** on `PATH` (for `libpq.dll` when launching PostgREST). Default: `C:\Program Files\PostgreSQL\17\bin`, or set `PG_BIN`.

```bash
npm run qa:start
```

Stops with Ctrl+C (PostgREST + backend + frontend).

## URLs

| Service    | URL |
|-----------|-----|
| Web app   | http://localhost:5173 |
| Backend API | http://localhost:4000 |
| PostgREST | http://127.0.0.1:3000 |
| Health    | http://localhost:4000/health |

**Android emulator** API base: `http://10.0.2.2:4000` (baked into `.env.mobile.local` after bootstrap).

## Test accounts

| Role | Login | Secret |
|------|--------|--------|
| Admin (both companies) | `admin@qa.local` | `QAAdmin1!` |
| Manager (Company A) | `manager-a@qa.local` | `QAManager1!` |
| Employee (Company A) | Emp code `EA1` | PIN `1234` |
| Employee (Company B) | Emp code `EB1` | PIN `5678` |

Synthetic companies: **Tenant A** (`c1111111-…`) and **Tenant B** (`c2222222-…`) from the phase-2b two-company fixture.

Admin login uses `POST /api/auth/local-qa/admin-login` when `VITE_LOCAL_QA=1`. Employees use normal `POST /api/auth/employee/login`.

## Android debug APK (local API)

After bootstrap (writes `atd-frontend/.env.mobile.local`):

```bash
cd atd-frontend
npm run cap:sync
cd android
./gradlew assembleDebug
```

APK: `atd-frontend/android/app/build/outputs/apk/debug/app-debug.apk`

Physical device: replace `10.0.2.2` with your PC LAN IP in `.env.mobile.local`, rebuild, and allow cleartext HTTP if needed.

## Functional QA checklist

- [ ] **Health**: `GET /health` returns OK with backend on `.env.qa.local`.
- [ ] **Admin multi-company**: Sign in as `admin@qa.local`, switch workspace A ↔ B; salary/employee lists change.
- [ ] **Manager scope**: `manager-a@qa.local` sees Company A only; cannot access B data.
- [ ] **Employee PIN**: `EA1`/`1234` and `EB1`/`5678`; duplicate-code guard without `company_id` when both exist.
- [ ] **Payroll preview**: Change attendance → payroll detail shows stale warning / 409 on save until reload.
- [ ] **Payroll save + base salary**: Change monthly base on save; employee row + `monthly_salary` update together (atomic RPC).
- [ ] **Finalize**: Finalize month; edits blocked until reopen.
- [ ] **Android**: Debug APK hits local API (create attendance or view salary while stack runs).

## Payroll atomicity

`upsert_payroll_month_v1` locks the employee row (`FOR UPDATE`), optionally updates `employees.monthly_salary`, and upserts `monthly_salary` in one transaction. Backend prefers this RPC; `LOCAL_QA` requires it. Production without the function still uses the legacy two-step path.