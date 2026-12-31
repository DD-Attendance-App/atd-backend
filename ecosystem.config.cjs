// PM2 — Oracle production. Secrets load via Node --env-file only (PM2 has no native env_file).
// Usage from /srv/attivro/current:
//   pm2 start ecosystem.config.cjs
//   pm2 reload ecosystem.config.cjs

const PRODUCTION_ENV = '/srv/attivro/config/production.env'

module.exports = {
  apps: [
    {
      name: 'attivro-backend',
      script: 'dist/index.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      node_args: `--env-file=${PRODUCTION_ENV}`,
      // Avoid persisting shell secrets into PM2 metadata; non-secret overrides only in env.
      filter_env: true,
      env: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: '4000',
        DEPLOY_REVISION: process.env.DEPLOY_REVISION || '',
      },
      watch: false,
      max_restarts: 10,
      min_uptime: '10s',
      restart_delay: 5000,
      max_memory_restart: process.env.PM2_MAX_MEMORY_RESTART || '400M',
      kill_timeout: 15_000,
      listen_timeout: 8000,
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
    },
  ],
}