// PM2 — Oracle production. Secrets load via Node --env-file only (PM2 has no native env_file).
// Usage from each release directory under /srv/attivro/releases/<sha>/:
//   pm2 start ecosystem.config.cjs
// Do not use pm2 reload alone after switching releases — cwd/script must be recreated (see deploy/pm2-lifecycle.sh).

const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const PRODUCTION_ENV = '/srv/attivro/config/production.env'
const RELEASE_DIR = __dirname
/** Verified on Oracle production VM (do not assume /usr/bin/node). */
const ORACLE_NODE_BIN = '/opt/node-v24.16.0-linux-x64/bin/node'

function resolveNodeInterpreter() {
  const pinned = process.env.ATTIVRO_NODE_BIN?.trim()
  if (pinned && fs.existsSync(pinned)) return pinned
  if (fs.existsSync(ORACLE_NODE_BIN)) return ORACLE_NODE_BIN
  try {
    return execFileSync('command', ['-v', 'node'], { encoding: 'utf8' }).trim()
  } catch {
    for (const candidate of ['/usr/local/bin/node']) {
      if (fs.existsSync(candidate)) return candidate
    }
    return 'node'
  }
}

function deployRevision() {
  const fromFile = (() => {
    try {
      return fs.readFileSync(path.join(RELEASE_DIR, 'REVISION'), 'utf8').trim()
    } catch {
      return ''
    }
  })()
  const fromEnv = process.env.DEPLOY_REVISION?.trim()
  if (fromFile && fromEnv && fromFile !== fromEnv) {
    throw new Error(
      `DEPLOY_REVISION env (${fromEnv}) does not match REVISION file (${fromFile}) in ${RELEASE_DIR}`,
    )
  }
  return fromFile || fromEnv || ''
}

const nodeInterpreter = resolveNodeInterpreter()
const scriptPath = path.join(RELEASE_DIR, 'dist/index.js')

module.exports = {
  apps: [
    {
      name: 'attivro-backend',
      script: scriptPath,
      cwd: RELEASE_DIR,
      instances: 1,
      exec_mode: 'fork',
      interpreter: nodeInterpreter,
      node_args: `--env-file=${PRODUCTION_ENV}`,
      filter_env: true,
      env: {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: '4000',
        DEPLOY_REVISION: deployRevision(),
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