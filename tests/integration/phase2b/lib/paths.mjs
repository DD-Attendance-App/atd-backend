import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const backendRoot = path.resolve(__dirname, '../../../..')

/** Production-aligned migration directory (checksum + migrate-multi). */
export const canonicalMigrationsDir = path.join(backendRoot, 'migrations')

/** Repo-root copy used by P1-C17 run-integration.mjs — flagged, not used for positive 2B path. */
export const integrationV7bCopy = path.resolve(backendRoot, '../migrations/v7b-tenant-hardening.sql')

/** P1-C17 runner now loads backend migrations (aligned with release tooling). */
export const integrationRunnerMigrationsDir = path.join(backendRoot, 'migrations')

export const reviewSql = {
  register: path.join(backendRoot, 'docs/attendance-register.review.sql'),
  request: path.join(backendRoot, 'docs/request-review.review.sql'),
}

export const v1Schema = path.join(backendRoot, 'docs/schema/v1.sql')
export const authStub = path.join(backendRoot, 'tests/integration/sql/00-bootstrap-auth-stub.sql')
export const fkProposal = path.join(backendRoot, 'docs/phase2b/v7b-employee-type-override-fk.proposal.sql')

export function sha256(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

export function readSql(filePath) {
  return fs.readFileSync(filePath, 'utf8')
}