# Production deploy (ATD)

| Layer | Host | Notes |
|-------|------|-------|
| Frontend | Vercel | Root Directory = `atd-frontend` (or separate frontend repo) |
| Backend | Oracle Always Free (or any Node VM) | Fastify + PM2 + Nginx — see `docs/oracle/SETUP.md` |
| Database | Supabase | Schema + migrations below |

## 1. Supabase

1. Create project (region near India / Singapore).
2. **Schema path (pick one):**
   - **Legacy DB already in use:** SQL Editor → `docs/schema/compat-legacy-db.sql`, then `migrations/v5-expense-payment-proofs.sql` if columns missing.
   - **Greenfield:** `docs/schema/v1.sql` → `migrations/v4-track-record-expenses.sql` → `migrations/v5-expense-payment-proofs.sql`.
3. Auth → disable public signups.
4. Create first admin in Auth, then:

```sql
INSERT INTO user_profiles (id, role, email, display_name, is_super_admin, is_active)
VALUES ('<auth-user-uuid>', 'super_admin', 'you@example.com', 'Admin', TRUE, TRUE);
```

5. Storage: bucket `expense-proofs` is created as **private** on first upload (service role). Prefer creating it manually as private in Dashboard → Storage.
6. Copy: Project URL, anon key, service role key, JWT secret.

## 2. Backend

```bash
cd atd-backend   # or clone the backend repo
cp .env.example .env
# fill secrets — EMP_JWT_SECRET must be strong in production
npm ci
npm run build
pm2 start dist/index.js --name atd-api
```

`.env` essentials:

```
PORT=4000
HOST=127.0.0.1
NODE_ENV=production
CORS_ORIGIN=https://attendance.yourdomain.com
SUPABASE_URL=...
SUPABASE_SERVICE_ROLE_KEY=...
SUPABASE_JWT_SECRET=...
EMP_JWT_SECRET=<long-random-24+chars>
```

Nginx: proxy to `127.0.0.1:4000`, SSL via Certbot.  
Set `client_max_body_size 12m;` for expense proof uploads.  
UFW: `22,80,443` only.

## 3. Frontend (Vercel)

1. Import `atd-frontend` (monorepo: set Root Directory `atd-frontend`).
2. Env:

```
VITE_API_URL=https://api.attendance.yourdomain.com
VITE_SUPABASE_URL=...
VITE_SUPABASE_ANON_KEY=...
```

3. Build: `npm run build` · Output: `dist`
4. `vercel.json` already rewrites SPA routes to `index.html`.

## 4. Smoke checklist

- [ ] `GET /health` → ok
- [ ] Admin login (profile row exists)
- [ ] Warehouse-scoped admin cannot open other site’s employee/salary/expense by ID
- [ ] Add employee + PIN
- [ ] Mark attendance → Home “Present today” updates without hard reload
- [ ] Salary + advance save
- [ ] Expense: Given UPI + screenshot; employee daily spend + slip
- [ ] Request approve → attendance row
- [ ] Deep-link refresh `/admin/expenses/<id>` works
- [ ] Employee PIN login → own data only

## Memory tips (1GB Oracle)

- One PM2 process only
- Do not run Postgres / Redis / Chromium on the VM
