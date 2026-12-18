-- Post-migration validation — single JSON export (read-only)
BEGIN READ ONLY;

SELECT jsonb_pretty(jsonb_build_object(
  'post_migration', true,
  'generated_at', now(),
  'schema_version_registry', (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('version', version, 'applied_at', applied_at) ORDER BY applied_at), '[]'::jsonb)
    FROM atd_schema_version
    WHERE EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'atd_schema_version')
  ),
  'company_id_null_counts', (
    SELECT jsonb_object_agg(tbl, null_cnt)
    FROM (
      SELECT 'warehouses' AS tbl, count(*) FILTER (WHERE company_id IS NULL) AS null_cnt FROM warehouses
      WHERE EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'warehouses' AND column_name = 'company_id')
      UNION ALL
      SELECT 'employees', count(*) FILTER (WHERE company_id IS NULL) FROM employees
      WHERE EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'employees' AND column_name = 'company_id')
      UNION ALL
      SELECT 'monthly_salary', count(*) FILTER (WHERE company_id IS NULL) FROM monthly_salary
      WHERE EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'monthly_salary' AND column_name = 'company_id')
    ) c
  ),
  'duplicate_company_warehouse_codes', (
    SELECT COALESCE(jsonb_agg(jsonb_build_object('company_id', company_id, 'code', code, 'n', n)), '[]'::jsonb)
    FROM (
      SELECT company_id, code, count(*) AS n
      FROM warehouses
      WHERE company_id IS NOT NULL
      GROUP BY company_id, code
      HAVING count(*) > 1
    ) d
  ),
  'warehouse_ambiguity_remaining', (
    SELECT count(*) FROM (
      SELECT w.id FROM warehouses w
      JOIN warehouse_members wm ON wm.warehouse_id = w.id
      JOIN company_members cm ON cm.user_id = wm.user_id AND cm.is_active IS TRUE
      GROUP BY w.id
      HAVING count(DISTINCT cm.company_id) > 1
    ) a
  )
)) AS post_migration_validation_json;

COMMIT;