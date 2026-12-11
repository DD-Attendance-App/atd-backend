# ATD Rebuild — Phases

| Phase | Status | Deliverable |
|-------|--------|-------------|
| P0 | done | Docs, schema, scaffolds, salary calc + tests |
| P1 | done | Backend core APIs |
| P2 | done | Frontend shell + auth UI |
| P3 | done | Core screens |
| P4 | done | Token-based UI + responsive shells (dark-safe) |
| P5 | done | Production deploy docs |

**Hosting:** FE Vercel Free · BE Oracle Always Free (1GB) · DB Supabase Free

**Auth:** Admin = Supabase Auth (email/password) · Employee = PIN → backend JWT

## Local run

```bash
# terminal 1
cd atd-backend && cp .env.example .env && npm install && npm run dev

# terminal 2
cd atd-frontend && cp .env.example .env && npm install && npm run dev
```

Apply `docs/schema/v1.sql` in Supabase before API DB calls.
