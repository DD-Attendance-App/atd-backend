#!/usr/bin/env node
/** Parse `pm2 jlist` JSON for deploy verification (shipped to /srv/attivro/deploy/). */
import { readFileSync } from 'node:fs'

const apps = JSON.parse(readFileSync(0, 'utf8'))
const name = process.env.PM2_APP_NAME
const app = apps.find((a) => a.name === name)
if (!app) process.exit(2)
const env = app.pm2_env || {}
const cwd = String(env.pm_cwd || '')
const exec = String(env.pm_exec_path || '')
const rev = String((env.env && env.env.DEPLOY_REVISION) || '')
process.stdout.write([cwd, exec, rev].join('\t'))