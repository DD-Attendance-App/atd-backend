import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  authStub, backendRoot, canonicalMigrationsDir, readSql, reviewSql, sha256, v1Schema,
} from './paths.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const fixturesDir = path.join(__dirname, '../fixtures')

// There is no safe reset target in this legacy URL-based workflow.
export async function dropPublic() {
  throw new Error('Schema resets disabled. The isolated runner creates a new empty database.')
}

const fkPre = path.join(backendRoot, 'docs/phase2b/migrations-candidate/v7pre-drop-override-code-fk.candidate.sql')
const fkPost = path.join(backendRoot, 'docs/phase2b/migrations-candidate/v7post-override-enforcement.candidate.sql')

export async function bootstrapThroughV7(client) {
  await dropPublic(client)
  await client.query(readSql(authStub))
  await client.query(readSql(v1Schema))
  for (const name of ['v4-track-record-expenses.sql', 'v5-expense-payment-proofs.sql', 'v6-employee-archive.sql']) {
    await client.query(readSql(path.join(canonicalMigrationsDir, name)))
  }
  await client.query(readSql(path.join(fixturesDir, 'migration-control.sql')))
  await client.query(readSql(path.join(canonicalMigrationsDir, 'v7-companies-tenant-foundation.sql')))
}

/** Attempt v7b on v1-shaped DB without FK transition — expect failure (negative case). */
export async function expectV7bBlockedWithoutFkFix(client) {
  const v7b = path.join(canonicalMigrationsDir, 'v7b-tenant-hardening.sql')
  let failed = false
  try {
    await client.query(readSql(v7b))
  } catch (e) {
    failed = /attendance_settings_code_key|depends on|unique constraint/i.test(String(e.message))
    if (!failed) throw e
  }
  if (!failed) throw new Error('Expected v7b to fail on v1 FK dependency without transition')
}

export async function applyFkPreV7b(client) {
  await client.query(readSql(fkPre))
}

export async function applyCanonicalV7b(client) {
  const v7b = path.join(canonicalMigrationsDir, 'v7b-tenant-hardening.sql')
  console.log('canonical v7b sha256', sha256(v7b))
  await client.query(readSql(v7b))
  await client.query(readSql(fkPost))
}

export async function applyReviewSql(client) {
  await client.query(readSql(reviewSql.register))
  await client.query(readSql(reviewSql.request))
}

export async function seedSyntheticTenants(client) {
  await client.query(readSql(path.join(fixturesDir, 'two-companies-synthetic.sql')))
}

/** After operator applies FK proposal steps out-of-band, run this for 1C/1D positive path. */
export async function bootstrapFullWithReviews(client) {
  await bootstrapThroughV7(client)
  await applyFkPreV7b(client)
  await applyCanonicalV7b(client)
  await applyReviewSql(client)
  await seedSyntheticTenants(client)
}

export const fkProposalPath = path.join(backendRoot, 'docs/phase2b/v7b-employee-type-override-fk.proposal.sql')