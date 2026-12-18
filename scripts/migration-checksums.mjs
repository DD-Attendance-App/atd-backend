/**
 * SHA-256 checksums for canonical migration files.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const files = [
  'docs/schema/v1.sql',
  'docs/schema/compat-legacy-db.sql',
  'migrations/v4-track-record-expenses.sql',
  'migrations/v5-expense-payment-proofs.sql',
  'migrations/v6-employee-archive.sql',
  'migrations/v7-companies-tenant-foundation.sql',
  'migrations/v7b-tenant-hardening.sql',
  'migrations/v7-storage-security.sql',
  '../migrations/v8-app-releases-storage.sql',
]

const out = { generated_at: new Date().toISOString(), files: {} }
for (const rel of files) {
  const path = resolve(root, rel)
  try {
    const buf = readFileSync(path)
    out.files[rel.replace(/\\/g, '/')] = createHash('sha256').update(buf).digest('hex')
  } catch {
    out.files[rel] = 'MISSING'
  }
}

const outPath = resolve(root, 'docs/database-audit/MIGRATION_CHECKSUMS.json')
writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`)
console.log('Wrote', outPath)