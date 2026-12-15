# Auth design

## Admin (Supabase Auth)

1. Frontend signs in with Supabase JS (`anon` key only): email + password.
2. Sends `Authorization: Bearer <access_token>` to `atd-backend`.
3. Backend verifies JWT (Supabase JWT secret / JWKS).
4. Loads `user_profiles` by `auth.users.id` → role + permissions.
5. Service role used only on backend for DB access.

**Rules:** No self-signup in production (invite/create admin only). MFA optional later for `super_admin`.

### Disable public sign-up (Supabase — required)

In [Supabase Dashboard](https://supabase.com/dashboard) → **Authentication** → **Providers** → **Email**:

1. Turn **off** “Enable sign-ups” (or “Allow new users to sign up”).
2. Keep **sign-in** enabled for existing users.

Only super admins should create team accounts via **Organization → New team user** (`POST /api/admin/team/users`), which uses the service role `auth.admin.createUser`. The app UI has no sign-up form; blocking sign-ups in Supabase stops public self-registration even if someone calls the Auth API directly.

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
