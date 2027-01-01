# Changing `production.env` on Oracle (read-only reference)

Secrets live in `/srv/attivro/config/production.env` (mode **600**, directory mode **700**). They are **not** copied into PM2 dumps: the app loads them via Node `--env-file=…` in `ecosystem.config.cjs` (`filter_env: true` on PM2).

## Safe procedure

1. **Edit offline** — Copy the current file back, or draft changes from `.env.example` (no secrets in git).
2. **Upload** — `scp` the new file to `/srv/attivro/config/production.env` on the VM (StrictHostKeyChecking as in `SETUP.md`).
3. **Permissions** — On the VM: `chmod 600 /srv/attivro/config/production.env`.
4. **Apply to the running process** — Env file is read at Node startup only:
   ```bash
   sudo -u ubuntu bash /srv/attivro/deploy/sync-pm2-current.sh
   ```
   This re-binds PM2 to `/srv/attivro/current` (delete + start, verified cwd/script/revision) and runs `pm2 save`.
5. **Verify** — `curl -sf 'http://127.0.0.1:4000/health'` and readiness with revision:
   ```bash
   sha=$(cat /srv/attivro/current/REVISION)
   curl -sf "http://127.0.0.1:4000/health/ready?revision=$sha"
   ```
6. **Do not** paste secrets into chat, tickets, or PM2 `env` blocks.

## Scheduler

Keep `SCHEDULER_ENABLED=false` until owner approval. Changing env does not enable the scheduler unless that variable is set to true deliberately.

## When not to use `sync-pm2-current.sh`

- **New code release** — Use GitHub **Deploy Oracle** (runs `activate-release.sh` with artifact).
- **Broken PM2 paths** after a bad deploy — `sync-pm2-current.sh` after `current` points at a valid release tree.