// Pin the exact reviewed SQL, accepting Windows line endings.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { backendRoot } from './paths.mjs'

export const approvedInputs = {
  auth: ['tests/integration/sql/00-bootstrap-auth-stub.sql', 'cc4fba038c93408750893f6eeb19519c4b8a51cd4f57cf40d5512758d3f741b1'],
  v4: ['migrations/v4-track-record-expenses.sql', '11d9a84955462f569b8eaabe6dd16b1fdb2283401c64e1a70543dd450450a848'],
  v5: ['migrations/v5-expense-payment-proofs.sql', '1b0bc372f3625ca54acfe5d7aeeae4376f83dffaa26bbb39ed1c68c9d631b135'],
  v6: ['migrations/v6-employee-archive.sql', '91c7480ace546514eb51c3104e190a9ee601ed2631d6c60f8caabc42f07e356b'],
  v1: ['docs/schema/v1.sql', 'a3477282afb4e9b924adf9bfb8905ed6067d68b14ffa14aa6d3aff5194eea08b'],
  v7: ['migrations/v7-companies-tenant-foundation.sql', '70d9c3ea25e1605464b614593ca0801ef6b3cee812ec219830b95fea8a2d745d'],
  v7b: ['migrations/v7b-tenant-hardening.sql', '1f7a82e782b546827c2da1a8b827ce019824b481534b6074ce4663b4eb978cd2'],
  register: ['docs/attendance-register.review.sql', '68d0f677d79d00572501030342a62f22524ffb29e490e46d2794ff59f0023652'],
  request: ['docs/request-review.review.sql', 'fe68fa69d9a8f5a0960e369c44a0f3d3c735d34443e10e0572e701079a6a79d2'],
  legacy: ['tests/integration/phase2b/fixtures/local-legacy.sql', 'f9d83ab9bea1b28cec7b08c896356ec464e9770c17cec4bba822ee0c0bb7ea7f'],
  control: ['tests/integration/phase2b/fixtures/migration-control.sql', 'b14292912d47489ce310ced90de96a1f28787b8cb242a353d839d626d8d85204'],
  bridge: ['tests/integration/phase2b/fixtures/override-bridge.sql', 'b990c8859ba4c0438a6ba27398654cfa02c2f215ba2c8e0e86771c1fda76e6ab'],
  tenants: ['tests/integration/phase2b/fixtures/two-companies-synthetic.sql', '8661171bc767eb74d3aa55df75bc40f474f7ec43e923c62b37d2a8ea37fb49f6'],
}

export function readInputs(root = backendRoot) {
  const loaded = {}
  for (const [name,[relative,expected]] of Object.entries(approvedInputs)) {
    const bytes = readFileSync(join(root,relative),'utf8').replace(/\r\n/g,'\n')
    const hash = createHash('sha256').update(bytes).digest('hex')
    if (hash !== expected) throw new Error('SQL changed: '+relative+' SHA256 '+hash+' (expected '+expected+')')
    loaded[name] = bytes
  }
  console.log('Reviewed input hashes verified (Auth stub, v1, v4, v5, v6, v7, backend v7b, fixtures and both RPCs).')
  return loaded
}
