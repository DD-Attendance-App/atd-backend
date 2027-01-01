#!/usr/bin/env node
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ecosystemSrc = join(import.meta.dirname, '../../ecosystem.config.cjs')

const dir = mkdtempSync(join(tmpdir(), 'eco-test-'))
try {
  copyFileSync(ecosystemSrc, join(dir, 'ecosystem.config.cjs'))
  writeFileSync(join(dir, 'REVISION'), 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n')
  const prev = process.env.DEPLOY_REVISION
  delete process.env.DEPLOY_REVISION
  const loaded = require(join(dir, 'ecosystem.config.cjs'))
  const app = loaded.apps[0]
  assert.equal(app.env.DEPLOY_REVISION, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef')
  assert.ok(app.interpreter.includes('node'))
  assert.equal(app.script, join(dir, 'dist/index.js'))
  assert.equal(app.cwd, dir)
  assert.match(app.node_args, /--env-file=\/srv\/attivro\/config\/production\.env/)
  for (const key of ['SUPABASE_SERVICE_ROLE_KEY', 'EMP_JWT_SECRET', 'SUPABASE_JWT_SECRET']) {
    assert.equal(app.env[key], undefined, `secret ${key} must not be in PM2 env`)
  }
  if (prev !== undefined) process.env.DEPLOY_REVISION = prev
  console.log('PASS ecosystem REVISION file and absolute paths')
} finally {
  rmSync(dir, { recursive: true, force: true })
}