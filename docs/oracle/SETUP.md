# Oracle deployment reference (Attivro backend)

The VM (`attivro-backend`, Ubuntu 26.04) is already bootstrapped: directory layout under `/srv/attivro`, **config mode `700`**, **`production.env` mode `600`**, PM2 systemd startup (`ubuntu` user), and logrotate for `/home/ubuntu/.pm2/logs`. This doc covers deploy wiring only — do not re-run bootstrap steps here.

## Runtime layout

| Path | Purpose |
|------|---------|
| `/srv/attivro/releases/<sha>/` | Immutable release trees (from CI tarball) |
| `/srv/attivro/current` | Symlink → active release |
| `/srv/attivro/config/production.env` | Secrets + production env (never in git/artifacts) |
| `/srv/attivro/deploy/activate-release.sh` | Synced each deploy from GitHub Actions |
| `/srv/attivro/deploy/pm2-lifecycle.sh` | PM2 delete+start + metadata verification |
| `/srv/attivro/deploy/parse-pm2-jlist.mjs` | Parses `pm2 jlist` during deploy verification |
| `/srv/attivro/deploy/verify-pm2-dump-secrets.mjs` | Blocks `pm2 save` if secrets appear in dump |
| `/srv/attivro/deploy/sync-pm2-current.sh` | Re-bind PM2 to `current` after env-only changes |

Node interpreter on VM: **`/opt/node-v24.16.0-linux-x64/bin/node`** (`ATTIVRO_NODE_BIN` in CI activate step).

PM2 app name: **`attivro-backend`**. Process listens on **`127.0.0.1:4000`**; Nginx serves `attivro-api.fexo.in` (`deploy/nginx/attivro-api.fexo.in.conf`).

Secrets are loaded with **Node ` --env-file=/srv/attivro/config/production.env`** (see `ecosystem.config.cjs`). They are not inlined in the PM2 ecosystem file.

Each deploy runs **PM2 delete + start** from the new release directory (not `pm2 reload` alone), verifies cwd/script/revision, then prunes old trees. `REVISION` in the release tree backs `DEPLOY_REVISION` after reboot. See `PRODUCTION_ENV.md` for env-only restarts.

## Oracle scheduler (initial)

In `production.env`:

```bash
SCHEDULER_ENABLED=false
```

Keep Render in-process scheduler and Supabase `attivro-scheduler-tick` inactive until one scheduler source is approved for Oracle.

## GitHub deployment

**Variable:** `ORACLE_DEPLOY_ENABLED` = `true` (default off until approved)

**Secrets (all required):**

| Secret | Purpose |
|--------|---------|
| `ORACLE_SSH_KEY` | Deploy private key |
| `ORACLE_HOST` | VM address |
| `ORACLE_USER` | e.g. `ubuntu` |
| `ORACLE_SSH_HOST_KEY` | Independently verified `known_hosts` line(s) — **not** `ssh-keyscan` in CI |

Obtain host key out-of-band (console/serial), verify fingerprint, then store in `ORACLE_SSH_HOST_KEY`.

## Secure env transfer

1. Build `production.env` from `.env.example` offline.
2. `scp -o StrictHostKeyChecking=yes production.env ubuntu@<host>:/srv/attivro/config/production.env`
3. On VM: `chmod 600 /srv/attivro/config/production.env` (config dir stays `700`).

## Schema (readiness)

No **v27** migration exists in this repo (misleading commit message only). Production readiness (`GET /health/ready`) requires read-only checks:

- Tenant **schema-guard** (v7 / `TENANT_MODE`)
- **`atd_schema_version`** rows for **v25** and **v26** (no SQL migrations or write RPCs from deploy)

## First deploy checklist

- [ ] `production.env` present, `SCHEDULER_ENABLED=false`
- [ ] All four GitHub secrets + `ORACLE_DEPLOY_ENABLED=true`
- [ ] After workflow: `curl -sf 'http://127.0.0.1:4000/health/ready?revision=<sha>'`

## Cutover checklist

- [ ] Render scheduler off; pg_cron inactive
- [ ] DNS → Oracle; smoke via Nginx
- [ ] Stop Render after validation; enable Oracle scheduler only when approved