-- Preconditions before ANY migration batch (read-only). Export JSON optional.
BEGIN READ ONLY;

SELECT jsonb_pretty(jsonb_build_object(
  'pre_migration', true,
  'generated_at', now(),
  'abort_if', jsonb_build_array(
    'backup_not_verified',
    'write_freeze_not_active',
    'warehouse_company_ambiguity_unresolved',
    'active_users_connected_without_approval'
  ),
  'warehouse_ambiguity_unresolved', (
    SELECT CASE
      WHEN NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'warehouses')
      THEN false
      ELSE EXISTS (
        SELECT 1
        FROM warehouses w
        JOIN warehouse_members wm ON wm.warehouse_id = w.id
        JOIN company_members cm ON cm.user_id = wm.user_id AND cm.is_active IS TRUE
        GROUP BY w.id
        HAVING count(DISTINCT cm.company_id) > 1
      )
    END
  ),
  'schema_version', (
    SELECT COALESCE(jsonb_agg(version), '[]'::jsonb)
    FROM atd_schema_version
    WHERE EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'atd_schema_version')
  )
)) AS pre_migration_check;

COMMIT;