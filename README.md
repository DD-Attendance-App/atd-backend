# atd-backend

Fastify + TypeScript API for DDW Attendance.

Repo: `DD-Attendance-App/atd-backend`  
SSH (this machine): `git@github-ddattendance:DD-Attendance-App/atd-backend.git`

## Setup

```bash
cp .env.example .env
npm ci
npm run dev
```

## Database

In Supabase SQL Editor:

- Legacy: `docs/schema/compat-legacy-db.sql` then `migrations/v5-expense-payment-proofs.sql` if needed
- Greenfield: `docs/schema/v1.sql` → `migrations/v4-track-record-expenses.sql` → `migrations/v5-expense-payment-proofs.sql`

See `docs/DEPLOY.md`.

## Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | Watch mode |
| `npm test` | Vitest |
| `npm run lint` | `tsc --noEmit` |
| `npm run build` | Compile to `dist/` |
| `npm start` | Run production build |
