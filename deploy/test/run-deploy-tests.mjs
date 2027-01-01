#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync } from 'node:fs'
import { platform } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '../..')
const script = join(root, 'deploy/test/run-deploy-tests.sh')

if (platform() !== 'linux') {
  console.log('SKIP deploy orchestration tests (linux-only; executed on GitHub Actions / Oracle VM tooling)')
  process.exit(0)
}

for (const rel of [
  'deploy/activate-release.sh',
  'deploy/pm2-lifecycle.sh',
  'deploy/sync-pm2-current.sh',
  'deploy/parse-pm2-jlist.mjs',
  'deploy/verify-pm2-dump-secrets.mjs',
  'deploy/test/run-deploy-tests.sh',
  'deploy/test/fake-bin/pm2',
  'deploy/test/fake-bin/curl',
]) {
  const p = join(root, rel)
  if (existsSync(p)) chmodSync(p, 0o755)
}

const result = spawnSync('bash', [script], { stdio: 'inherit', cwd: root })
process.exit(result.status ?? 1)