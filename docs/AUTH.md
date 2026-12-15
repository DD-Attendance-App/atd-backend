# Auth design

## Admin (Supabase Auth)

1. Frontend signs in with Supabase JS (`anon` key only): email + password.
2. Sends `Authorization: Bearer <access_token>` to `atd-backend`.
3. Backend verifies JWT (Supabase JWT secret / JWKS).
4. Loads `user_profiles` by `auth.users.id` → role + permissions.
5. Service role used only on backend for DB access.

**Rules:** Public self-sign-up is supported in the app (email, Google, phone OTP). First login calls `POST /api/auth/bootstrap-profile` to create a `user_profiles` row with role `admin`. Team invites via **Organization → New team user** still use `auth.admin.createUser`. MFA optional later for `super_admin`.

### Enable sign-up providers (Supabase)

1. **Authentication → Providers → Email** — enable sign-ups (and confirm email if you want).
2. **Google** — enable, add OAuth client ID/secret from Google Cloud Console; set redirect URLs to your site and `https://<project>.supabase.co/auth/v1/callback`.
3. **Phone** — enable SMS; configure Twilio/MessageBird (or Supabase test OTP in dev). India numbers use `+91` in the app.
4. **Authentication → URL configuration** — add site URL (e.g. `https://ddatd-app.vercel.app`) and redirect allow-list (same URL + `http://localhost:5173` for dev).

## Employee (PIN → backend JWT)

1. `POST /api/auth/employee/login` with `{ emp_code, pin }`.
2. Backend: rate-limit, bcrypt compare `pin_hash`, issue short-lived JWT  
   claims: `{ sub, typ: "employee", emp_id, role: "employee" }` (8–12h).
3. Employee routes accept only `typ === "employee"` tokens.
4. Admin Supabase tokens never grant employee-only shortcuts without role check.

## Token types on API

| Header | Type | Access |
|--------|------|--------|
| Bearer (Supabase) | admin session | role-gated admin APIs |
| Bearer (ATD emp JWT) | employee | own attendance/salary/requests |

## Secrets (backend env only)

- `SUPABASE_URL`
- `SUPABASE_ANON_KEY` (optional; usually FE only)
- `SUPABASE_SERVICE_ROLE_KEY`
- `SUPABASE_JWT_SECRET` (or JWKS URL)
- `EMP_JWT_SECRET` (long random)
- `CORS_ORIGIN` (frontend URL)
