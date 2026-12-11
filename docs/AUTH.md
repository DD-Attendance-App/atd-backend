# Auth design

## Admin (Supabase Auth)

1. Frontend signs in with Supabase JS (`anon` key only): email + password.
2. Sends `Authorization: Bearer <access_token>` to `atd-backend`.
3. Backend verifies JWT (Supabase JWT secret / JWKS).
4. Loads `user_profiles` by `auth.users.id` → role + permissions.
5. Service role used only on backend for DB access.

**Rules:** No self-signup in production (invite/create admin only). MFA optional later for `super_admin`.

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
