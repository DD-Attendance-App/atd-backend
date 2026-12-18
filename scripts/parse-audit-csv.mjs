import { readFileSync } from 'node:fs'

const path = process.argv[2]
const csv = readFileSync(path, 'utf8')
const jsonStart = csv.indexOf('{')
const jsonEnd = csv.lastIndexOf('}"')
if (jsonStart < 0 || jsonEnd <= jsonStart) throw new Error('Could not extract attivro_audit_json from CSV')
const field = csv.slice(jsonStart, jsonEnd + 1).replace(/""/g, '"')
const j = JSON.parse(field)

const openAuth = (j.rls_policies_public ?? []).filter(
  (p) =>
    p.cmd === 'ALL' &&
    String(p.roles).includes('authenticated') &&
    (p.qual === 'true' || p.qual === null),
)

console.log(
  JSON.stringify(
    {
      audit_version: j.audit_meta?.audit_version,
      generated_at: j.audit_meta?.generated_at,
      tables: j.all_public_tables,
      schema_mode: j.schema_mode_inferred,
      v7: j.v7_readiness_signals,
      registry: j.schema_version_registry,
      rls_policy_count: j.rls_policies_public?.length,
      open_authenticated_all: openAuth.map((p) => p.table),
      user_profiles_policies: j.rls_policies_public?.filter((p) => p.table === 'user_profiles'),
      functions: j.functions_public,
      storage_buckets: j.storage_buckets,
      partial_onboarding: j.partial_onboarding_audit,
      mapping: j.warehouse_company_mapping_ambiguity,
    },
    null,
    2,
  ),
)