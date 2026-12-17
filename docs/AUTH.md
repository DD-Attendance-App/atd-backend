# Auth design

## Admin (Supabase Auth)

1. Frontend signs in with Supabase JS (`anon` key only): email + password, Google OAuth, or phone OTP.
2. Sends `Authorization: Bearer <access_token>` to `atd-backend`.
3. Backend verifies JWT (Supabase JWKS / JWT secret).
4. Loads `user_profiles` by `auth.users.id` → role + permissions.
5. If profile is missing (new sign-up), `POST /api/auth/bootstrap-profile` creates an `admin` row.
6. Service role used only on backend for DB access.

**Self-serve sign-up (FEXO-style):** Full name + email + password, Google, or phone OTP → **immediate session** (no check-email gate) → **company onboarding** creates an isolated company (`owner` in `company_members`) and first site. Returning users with warehouses go straight to the admin app. Platform super-admin is separate (`is_super_admin` only via SQL on test DB). Company team users are still added under **Organization → New team user** (not public self-serve).

**Abuse protection:** `POST /api/auth/bootstrap-profile` rate-limited (10/min/IP). Production keeps `PUBLIC_REGISTRATION=false` until tenant isolation is approved; use `DEV_REGISTRATION=true` locally.

**Unverified email:** Sign-up does not require confirmation. `email_verified` on `/api/auth/me` reflects Supabase `email_confirmed_at` (optional future verification email / stricter actions). Password reset via forgot-password still works (SMTP required).

## Employee (PIN → backend JWT)

1. `POST /api/auth/employee/login` with `{ emp_code, pin }`.
2. Backend: rate-limit, bcrypt compare, issue short-lived employee JWT.
3. Employee routes accept only employee tokens.

## Enable providers (Supabase — required for Google / Phone)

Project: Authentication dashboard for `qsirifxnkwyioyrfctxb` (or your project).

### Instant sign-up (required for FEXO-style UX)

In Supabase → **Authentication**:

| Setting | Value |
|--------|--------|
| **Providers → Email** | Enabled |
| **Confirm email** | **OFF** (users get a session immediately after `signUp`) |
| **Allow new users to sign up** | ON (app also gates profile creation via `PUBLIC_REGISTRATION` / `DEV_REGISTRATION`) |

Optional later: send a non-blocking verification email without turning on mandatory confirm.

### Google (new + returning accounts)
1. Google Cloud Console → OAuth client (Web) → authorized redirect:
   `https://qsirifxnkwyioyrfctxb.supabase.co/auth/v1/callback`
2. **Google Cloud → OAuth consent screen** → Application name **Attivro** (users see this name in the consent UI).
3. Google’s account picker still says **“Continue to …supabase.co”** — that is the OAuth redirect host (Supabase Auth). It is normal unless you add a **[Supabase custom auth domain](https://supabase.com/docs/guides/platform/custom-domains)** (paid) pointing at your brand domain.
4. Supabase → **Authentication → Providers → Google** → enable → paste Client ID + Secret.
5. Same project must **Allow new users to sign up** (Google creates auth users on first OAuth).
6. **URL configuration** → Site URL `https://ddatd-app.vercel.app` (or `http://localhost:5173` for local)  
   Redirect URLs include:
   - `https://ddatd-app.vercel.app/auth/callback`
7. **Vercel frontend:** set `VITE_API_URL` to your HTTPS API (not empty). Rebuild after deploy.  
   Web build uses Vite `base: '/'` so `/auth/callback` loads JavaScript (relative `./` base breaks OAuth return on deep paths).
   - `http://localhost:5173/auth/callback`
   - `https://localhost/auth/callback`
   - `https://localhost/#/auth/callback` (Capacitor fallback)
   - `com.attivro.attendance://auth/callback` (**Capacitor Android/iOS** — primary mobile OAuth return)

### Phone OTP (sign-up + sign-in)
1. Supabase → **Providers → Phone** → enable.
2. Configure SMS (Twilio / MessageBird) or Supabase test OTP in development.
3. Backend: `AUTH_PHONE_ENABLED=true` when SMS works.
4. Frontend: `VITE_AUTH_PHONE=1` (hidden until both are set).
5. App uses `signInWithOtp` with `shouldCreateUser: true` (new mobiles get an account, then onboarding).

### Frontend env flags
```
VITE_AUTH_GOOGLE=1   # show Google button (default on)
VITE_AUTH_PHONE=0    # show phone OTP (default off until provider ready)
```

## Token types on API

| Header | Type | Access |
|--------|------|--------|
| Bearer (Supabase) | admin session | role-gated admin APIs |
| Bearer (ATD emp JWT) | employee | own attendance/salary/requests |

## Password recovery (Phase 2 — in progress)

- `POST /api/auth/forgot-password` `{ email, redirectTo? }` — triggers Supabase reset email (requires SMTP). Always returns generic success.
- Client completes new password via Supabase session from the email link (`/auth/callback` + updateUser).
- Google / phone providers remain external configuration (see below).

## Development registration (not production)

Pair these for full sign-up UX on **localhost** without opening production registration:

| Layer | Variable | Value |
|--------|----------|--------|
| Backend | `DEV_REGISTRATION` | `true` (never in production — server refuses to start) |
| Frontend | `VITE_DEV_REGISTRATION` | `1` (default in Vite dev) |

`GET /api/auth/capabilities` reports whether registration and phone providers are enabled.

## Platform super admin

- **URL:** `http://localhost:5173/platform` (overview, companies, users, plans, permissions, audit).
- **Access:** `user_profiles.is_super_admin = true` on your account (test database only).
- **Assign (SQL on test project — replace email, run once):**

```sql
UPDATE user_profiles
SET is_super_admin = true
WHERE email = 'your-verified-email@example.com';
```

Sign out and back in. Visiting `/platform` without the flag shows an in-app access guide (no silent redirect).

**Never** auto-promote users via API. Platform user PATCH blocks changes to super admins.

**Migrations:** `companies` / `plans` need `v7-companies-tenant-foundation.sql`; platform mutations that audit require `audit_logs` from `v7b-tenant-hardening.sql`.

## Secrets (backend env only)

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `SUPABASE_JWT_SECRET` (or JWKS)
- `EMP_JWT_SECRET`
- `PUBLIC_REGISTRATION` (default false)
- `DEV_REGISTRATION` (default false; local testing only)
- `AUTH_PHONE_ENABLED` (default false; set true when Supabase Phone + SMS work)
- `TENANT_MODE` (default false; production + v7 schema requires true)
- `CORS_ORIGIN` — include web origin + `https://localhost` for Android
