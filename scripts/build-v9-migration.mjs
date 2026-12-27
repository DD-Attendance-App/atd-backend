#!/usr/bin/env node
import fs from 'node:fs'
import { createHash } from 'node:crypto'

const compatPath = 'docs/phase2b/compat/attivro.compat.review.sql'
const compat = fs.readFileSync(compatPath, 'utf8').replace(/\r\n/g, '\n')
const body = compat.split('\n').slice(11).join('\n')
const hash = createHash('sha256').update(body).digest('hex')

const header = `-- =============================================================================
-- v9-phase2b-attendance-payroll-safety.sql
-- Production Phase 2B: override scoping, attendance revision, payroll/request locks,
-- save_attendance_day_v1, review_attendance_request_v1.
-- Source body: docs/phase2b/compat/attivro.compat.review.sql (disposable guard removed)
-- Body SHA-256: ${hash}
-- Prerequisites: v7, v7b, v7c-payroll-divisor, v8-payroll-atomic-upsert
-- =============================================================================

BEGIN;

DO $gate$
BEGIN
  IF EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v9-phase2b-attendance-payroll-safety') THEN
    RAISE EXCEPTION 'v9-phase2b-attendance-payroll-safety already recorded in atd_schema_version';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7')
     OR NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7b') THEN
    RAISE EXCEPTION 'v9 requires v7 and v7b';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v7c-payroll-divisor') THEN
    RAISE EXCEPTION 'v9 requires v7c-payroll-divisor';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.atd_schema_version WHERE version = 'v8-payroll-atomic-upsert') THEN
    RAISE EXCEPTION 'v9 requires v8-payroll-atomic-upsert';
  END IF;
END
$gate$;

`

const footer = `
INSERT INTO public.atd_schema_version (version, notes)
VALUES ('v9-phase2b-attendance-payroll-safety', 'Phase 2B attendance RPCs, revision, payroll coordination triggers')
ON CONFLICT (version) DO NOTHING;
`

let withoutCommit = body.replace(/\nCOMMIT;\s*$/, '')

const shapeGuard = fs.readFileSync('migrations/snippets/v9-enforce-child-shape-guard.sql', 'utf8')
if (!/DO \$shape\$[\s\S]*?\$shape\$;/.test(withoutCommit)) {
  throw new Error('compat body missing DO $shape$ block — cannot patch')
}
withoutCommit = withoutCommit.replace(/DO \$shape\$[\s\S]*?\$shape\$;/, shapeGuard.trim())

withoutCommit = withoutCommit.replace(
  /(CREATE OR REPLACE FUNCTION public\.enforce_child_employee_same_company\(\)[\s\S]*?)\$\$ LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp;/,
  (_match, body) => `${body}$$ LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp;`,
)

if (/\n\$ LANGUAGE plpgsql/.test(withoutCommit)) {
  throw new Error('Generated SQL has a broken dollar-quote close ($ LANGUAGE). Fix build-v9-migration.mjs.')
}

const bodyHash = createHash('sha256').update(withoutCommit).digest('hex')
const out = `${header.replace(
  /Body SHA-256: .+/,
  `Body SHA-256 (compat compat-minus-guard): ${hash}\n-- Patched body SHA-256: ${bodyHash}`,
)}${withoutCommit}\n${footer}\nCOMMIT;\n`
fs.writeFileSync('migrations/v9-phase2b-attendance-payroll-safety.sql', out)
console.log('wrote migrations/v9-phase2b-attendance-payroll-safety.sql', bodyHash.slice(0, 16))