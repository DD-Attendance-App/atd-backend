# Tenant mapping ambiguity audit

**Purpose:** Identify warehouses that cannot be safely assigned to a single `company_id` without owner-approved mappings.

## Rules

| Candidate companies per warehouse | Action |
|-----------------------------------|--------|
| **0** | Map via approved rule (e.g. new OAuth company only) or manual `warehouse_id` → `company_id` table |
| **1** | Safe for automated backfill **only after** owner confirms pattern holds for all rows |
| **> 1** | **BLOCK migration** until explicit mapping per `warehouse_id` |

**Never** use `DISTINCT ON` + “earliest” `company_members` row when a user has multiple active company memberships.

## Read-only detection

Embedded in [`sql/01-readonly-production-audit.sql`](./sql/01-readonly-production-audit.sql) → `warehouse_company_mapping_ambiguity`.

Standalone detail query (IDs + codes only, no PII):

```sql
BEGIN READ ONLY;
SELECT w.id AS warehouse_id, w.code,
       count(DISTINCT cm.company_id) FILTER (WHERE cm.is_active) AS candidate_companies
FROM warehouses w
LEFT JOIN warehouse_members wm ON wm.warehouse_id = w.id
LEFT JOIN company_members cm ON cm.user_id = wm.user_id
GROUP BY w.id, w.code
HAVING count(DISTINCT cm.company_id) FILTER (WHERE cm.is_active) <> 1
ORDER BY w.code;
COMMIT;
```

## Partial Google OAuth onboarding (no deletes)

Audit section `partial_onboarding_audit` in `01-readonly-production-audit.sql`:

- Count of `companies.onboarding_step <> 'done'`
- Breakdown by step
- Active `company_members` without any `warehouse_members`

**Remediation after app fix `88c3078`:** users retry onboarding; DB reconciliation runs only after ambiguity report is empty or mappings file approved.

## Owner mapping artifact (template)

Store **outside git** as `warehouse-company-mappings.json`:

```json
{
  "mappings": [
    { "warehouse_id": "uuid", "company_id": "uuid", "approved_by": "owner", "reason": "single active membership verified" }
  ]
}
```

Migration batch 1b applies only listed pairs; abort if any ambiguous warehouse remains unlisted.