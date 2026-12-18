-- =============================================================================
-- Attivro - READ-ONLY production audit - single JSON export (v2026-12-18.3)
-- Run in Supabase SQL Editor (postgres role). No DDL/DML. No persistent objects.
-- Optional tables/columns: dynamic EXECUTE only (CASE/EXISTS does NOT shield static SQL).
-- =============================================================================
-- Output: attivro_audit_json, transaction_read_only_actual, statement_timeout_actual
-- =============================================================================

BEGIN READ ONLY;
SET LOCAL statement_timeout = '300s';

DO $attivro_audit$
DECLARE
  result jsonb := '{}'::jsonb;
  part jsonb;
  onboarding_part jsonb := '{}'::jsonb;
  reg_part jsonb;
  has_reg boolean;
  has_storage boolean;
  has_supabase_roles boolean;
BEGIN
  -- ##Pure catalog: tenant table inventory 
  EXECUTE $q$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'table_name', expected.t,
      'exists', (t.table_name IS NOT NULL),
      'has_company_id_column', (
        EXISTS (
          SELECT 1 FROM information_schema.columns c
          WHERE c.table_schema = 'public' AND c.table_name = expected.t AND c.column_name = 'company_id'
        ) AND t.table_name IS NOT NULL
      ),
      'rls_enabled', COALESCE(crel.relrowsecurity, false),
      'rls_forced', COALESCE(crel.relforcerowsecurity, false)
    ) ORDER BY expected.t), '[]'::jsonb)
    FROM (VALUES
      ('companies'), ('company_members'), ('company_invites'), ('company_entitlements'),
      ('audit_logs'), ('plans'), ('atd_migration_control'), ('atd_migration_role_review'),
      ('warehouses'), ('warehouse_members'), ('employees'), ('employee_type_overrides'),
      ('attendance_settings'), ('attendance_records'), ('attendance_requests'),
      ('advance_payments'), ('monthly_salary'), ('leave_bonus_rules'),
      ('employee_period_bonuses'), ('employee_bank_details'),
      ('expense_trips'), ('expense_funds'), ('expense_lines'),
      ('user_profiles'), ('user_preferences'), ('atd_schema_version')
    ) AS expected(t)
    LEFT JOIN information_schema.tables t
      ON t.table_schema = 'public' AND t.table_name = expected.t
    LEFT JOIN pg_namespace n ON n.nspname = 'public'
    LEFT JOIN pg_class crel ON crel.relnamespace = n.oid AND crel.relname = expected.t AND crel.relkind = 'r'
  $q$ INTO part;
  result := result || jsonb_build_object('tenant_table_inventory', part);

  -- ##RLS status: ALL public heap tables 
  EXECUTE $q$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'table', c.relname,
      'rls_enabled', c.relrowsecurity,
      'rls_forced', c.relforcerowsecurity,
      'policy_count', (
        SELECT count(*)::int FROM pg_policies pol
        WHERE pol.schemaname = 'public' AND pol.tablename = c.relname
      )
    ) ORDER BY c.relname), '[]'::jsonb)
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relispartition
  $q$ INTO part;
  result := result || jsonb_build_object('public_table_rls_status', part);

  -- ##schema_version_registry (dynamic  table may be absent) 
  SELECT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'atd_schema_version'
  ) INTO has_reg;

  IF has_reg THEN
    EXECUTE $q$
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'version', v.version,
        'applied_at', v.applied_at,
        'notes', v.notes
      ) ORDER BY v.applied_at), '[]'::jsonb)
      FROM atd_schema_version v
    $q$ INTO part;
  ELSE
    part := jsonb_build_array(jsonb_build_object('status', 'table_missing', 'table', 'atd_schema_version'));
  END IF;
  result := result || jsonb_build_object('schema_version_registry', part);

  -- ##Catalog-only schema mode hints 
  EXECUTE $q$
    SELECT jsonb_build_object(
      'companies_catalog_present', EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'companies'
      ),
      'warehouses_company_id_present', EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'warehouses' AND column_name = 'company_id'
      ),
      'employees_company_id_present', EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'employees' AND column_name = 'company_id'
      ),
      'inferred_profile',
        CASE
          WHEN NOT EXISTS (
            SELECT 1 FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = 'companies'
          ) THEN 'legacy_p0'
          WHEN EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'warehouses' AND column_name = 'company_id'
          ) THEN 'v7_tenant_wired'
          ELSE 'hybrid_v7_catalog_without_company_id_columns'
        END
    )
  $q$ INTO part;
  result := result || jsonb_build_object('schema_mode_inferred', part);

  -- ##columns (no default values  secrets may live in defaults) 
  EXECUTE $q$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'table', table_name,
      'column', column_name,
      'data_type', data_type,
      'nullable', is_nullable,
      'default_present', (column_default IS NOT NULL)
    ) ORDER BY table_name, ordinal_position), '[]'::jsonb)
    FROM information_schema.columns
    WHERE table_schema = 'public'
  $q$ INTO part;
  result := result || jsonb_build_object('columns_public', part);

  EXECUTE $q$
    SELECT COALESCE(jsonb_agg(table_name ORDER BY table_name), '[]'::jsonb)
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
  $q$ INTO part;
  result := result || jsonb_build_object('all_public_tables', part);

  -- ##constraints + composite FK pairing 
  EXECUTE $q$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'name', con.conname,
      'type', con.contype::text,
      'table', con.conrelid::regclass::text,
      'definition', pg_get_constraintdef(con.oid, true)
    ) ORDER BY con.conrelid::regclass::text, con.conname), '[]'::jsonb)
    FROM pg_constraint con
    JOIN pg_namespace ns ON ns.oid = con.connamespace
    WHERE ns.nspname = 'public' AND con.contype IN ('p', 'u', 'f', 'c')
  $q$ INTO part;
  result := result || jsonb_build_object('constraints_public', part);

  EXECUTE $q$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'name', con.conname,
      'source_table', con.conrelid::regclass::text,
      'target_table', con.confrelid::regclass::text,
      'source_columns', (
        SELECT jsonb_agg(a.attname ORDER BY u.ord)
        FROM unnest(con.conkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = u.attnum
      ),
      'target_columns', (
        SELECT jsonb_agg(a.attname ORDER BY u.ord)
        FROM unnest(con.confkey) WITH ORDINALITY AS u(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = u.attnum
      ),
      'definition', pg_get_constraintdef(con.oid, true)
    ) ORDER BY con.conrelid::regclass::text, con.conname), '[]'::jsonb)
    FROM pg_constraint con
    JOIN pg_namespace ns ON ns.oid = con.connamespace
    WHERE ns.nspname = 'public' AND con.contype = 'f'
  $q$ INTO part;
  result := result || jsonb_build_object('foreign_keys_composite_safe', part);

  EXECUTE $q$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'table', tablename, 'index', indexname, 'definition', indexdef
    ) ORDER BY tablename, indexname), '[]'::jsonb)
    FROM pg_indexes WHERE schemaname = 'public'
  $q$ INTO part;
  result := result || jsonb_build_object('indexes_public', part);

  EXECUTE $q$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'table', c.relname, 'name', t.tgname,
      'definition', pg_get_triggerdef(t.oid, true)
    ) ORDER BY c.relname, t.tgname), '[]'::jsonb)
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND NOT t.tgisinternal
  $q$ INTO part;
  result := result || jsonb_build_object('triggers_public', part);

  -- ##Functions: signatures only (no bodies / no pg_get_functiondef) 
  EXECUTE $q$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'oid', p.oid,
      'name', p.proname,
      'identity_args', pg_get_function_identity_arguments(p.oid),
      'result_type', pg_get_function_result(p.oid),
      'security_definer', p.prosecdef,
      'search_path_config', (
        SELECT string_agg(opt, ', ')
        FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS opt
        WHERE opt LIKE 'search_path=%'
      ),
      'source_bytes', length(COALESCE(p.prosrc, '')),
      'definition_exported', false
    ) ORDER BY p.proname, pg_get_function_identity_arguments(p.oid)), '[]'::jsonb)
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
  $q$ INTO part;
  result := result || jsonb_build_object('functions_public', part);

  EXECUTE $q$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'table', tablename, 'policy', policyname,
      'permissive', permissive, 'roles', roles,
      'cmd', cmd, 'qual', qual, 'with_check', with_check
    ) ORDER BY tablename, policyname), '[]'::jsonb)
    FROM pg_policies WHERE schemaname = 'public'
  $q$ INTO part;
  result := result || jsonb_build_object('rls_policies_public', part);

  -- ##Grants (incl. PUBLIC) + effective ACL strings on public tables 
  EXECUTE $q$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'grantee', grantee, 'table', table_name, 'privilege', privilege_type
    ) ORDER BY table_name, grantee, privilege_type), '[]'::jsonb)
    FROM information_schema.role_table_grants
    WHERE table_schema = 'public'
  $q$ INTO part;
  result := result || jsonb_build_object('table_grants', part);

  EXECUTE $q$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'grantee', grantee, 'routine', routine_name, 'privilege', privilege_type
    ) ORDER BY routine_name, grantee, privilege_type), '[]'::jsonb)
    FROM information_schema.role_routine_grants
    WHERE routine_schema = 'public'
  $q$ INTO part;
  result := result || jsonb_build_object('routine_grants', part);

  SELECT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname IN ('anon', 'authenticated', 'service_role')
  ) INTO has_supabase_roles;

  IF has_supabase_roles THEN
    EXECUTE $q$
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'table', c.relname,
        'relacl', c.relacl::text,
        'anon_select', has_table_privilege('anon', c.oid, 'SELECT'),
        'authenticated_select', has_table_privilege('authenticated', c.oid, 'SELECT'),
        'service_role_select', has_table_privilege('service_role', c.oid, 'SELECT')
      ) ORDER BY c.relname), '[]'::jsonb)
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relispartition
    $q$ INTO part;
  ELSE
    EXECUTE $q$
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'table', c.relname,
        'relacl', c.relacl::text
      ) ORDER BY c.relname), '[]'::jsonb)
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relispartition
    $q$ INTO part;
    part := jsonb_build_object(
      'probe_status', 'supabase_roles_missing',
      'tables', part
    );
  END IF;
  result := result || jsonb_build_object('effective_table_privileges_probe', part);

  -- ##Storage (schema may be absent in disposable tests) 
  SELECT EXISTS (
    SELECT 1 FROM information_schema.schemata WHERE schema_name = 'storage'
  ) INTO has_storage;

  IF has_storage THEN
  EXECUTE $q$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', id, 'name', name, 'public', public,
      'file_size_limit', file_size_limit,
      'allowed_mime_types', allowed_mime_types
    ) ORDER BY id), '[]'::jsonb)
    FROM storage.buckets
  $q$ INTO part;
    result := result || jsonb_build_object('storage_buckets', part);

  EXECUTE $q$
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'policy', policyname, 'roles', roles, 'cmd', cmd, 'qual', qual, 'with_check', with_check
    ) ORDER BY policyname), '[]'::jsonb)
    FROM pg_policies
    WHERE schemaname = 'storage' AND tablename = 'objects'
  $q$ INTO part;
    result := result || jsonb_build_object('storage_object_policies', part);
  ELSE
    result := result || jsonb_build_object(
      'storage_buckets', jsonb_build_array(jsonb_build_object('status', 'storage_schema_missing')),
      'storage_object_policies', '[]'::jsonb
    );
  END IF;

  -- ##partial_onboarding_audit (all dynamic) 
  onboarding_part := jsonb_build_object('companies_table_exists', EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'companies'
  ));

  IF EXISTS (
    SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'companies'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'companies' AND column_name = 'onboarding_step'
  ) THEN
    EXECUTE $q$
      SELECT jsonb_build_object(
        'companies_onboarding_not_done_count', (
          SELECT count(*)::bigint FROM companies WHERE onboarding_step IS DISTINCT FROM 'done'
        ),
        'onboarding_step_breakdown', COALESCE((
          SELECT jsonb_object_agg(step_key, cnt)
          FROM (
            SELECT COALESCE(onboarding_step, '__NULL__') AS step_key, count(*)::bigint AS cnt
            FROM companies
            GROUP BY COALESCE(onboarding_step, '__NULL__')
          ) s
        ), '{}'::jsonb)
      )
    $q$ INTO part;
    onboarding_part := onboarding_part || part;
  ELSE
    onboarding_part := onboarding_part || jsonb_build_object(
      'onboarding_audit_status', 'skipped_missing_table_or_column'
    );
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'company_members')
     AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'warehouse_members')
  THEN
    EXECUTE $q$
      SELECT jsonb_build_object(
        'active_company_members_without_any_warehouse_member', (
          SELECT count(*)::bigint FROM company_members cm
          WHERE cm.is_active IS TRUE
            AND NOT EXISTS (SELECT 1 FROM warehouse_members wm WHERE wm.user_id = cm.user_id)
        )
      )
    $q$ INTO part;
    onboarding_part := onboarding_part || part;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'warehouses' AND column_name = 'company_id'
  ) THEN
    EXECUTE 'SELECT jsonb_build_object(''null_count'', (SELECT count(*)::bigint FROM warehouses WHERE company_id IS NULL))' INTO part;
    onboarding_part := onboarding_part || jsonb_build_object('warehouses_without_company_id', part);
  ELSE
    onboarding_part := onboarding_part || jsonb_build_object(
      'warehouses_without_company_id', jsonb_build_object('status', 'column_not_present')
    );
  END IF;

  result := result || jsonb_build_object('partial_onboarding_audit', onboarding_part);

  -- ##Warehouse  company mapping (dynamic; candidate IDs only) 
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'warehouses')
     AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'warehouse_members')
     AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'company_members')
  THEN
    EXECUTE $q$
      SELECT jsonb_build_object(
        'policy_note',
          'Candidate companies are derived from active company_members of warehouse_members; never auto-verified as ownership.',
        'summary', (
          SELECT jsonb_build_object(
            'warehouses_zero_candidate_companies', count(*) FILTER (WHERE candidate_company_count = 0),
            'warehouses_one_candidate_company', count(*) FILTER (WHERE candidate_company_count = 1),
            'warehouses_multiple_candidate_companies', count(*) FILTER (WHERE candidate_company_count > 1)
          )
          FROM (
            SELECT w.id, count(DISTINCT cm.company_id) FILTER (WHERE cm.is_active IS TRUE) AS candidate_company_count
            FROM warehouses w
            LEFT JOIN warehouse_members wm ON wm.warehouse_id = w.id
            LEFT JOIN company_members cm ON cm.user_id = wm.user_id
            GROUP BY w.id
          ) agg
        ),
        'ambiguous_warehouses', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'warehouse_id', warehouse_id,
            'warehouse_code', warehouse_code,
            'candidate_company_count', candidate_company_count,
            'candidate_company_ids', candidate_company_ids,
            'ownership_verified', false
          ) ORDER BY warehouse_code)
          FROM (
            SELECT
              w.id AS warehouse_id,
              w.code AS warehouse_code,
              count(DISTINCT cm.company_id) FILTER (WHERE cm.is_active IS TRUE) AS candidate_company_count,
              COALESCE(jsonb_agg(DISTINCT cm.company_id) FILTER (WHERE cm.is_active IS TRUE), '[]'::jsonb) AS candidate_company_ids
            FROM warehouses w
            LEFT JOIN warehouse_members wm ON wm.warehouse_id = w.id
            LEFT JOIN company_members cm ON cm.user_id = wm.user_id
            GROUP BY w.id, w.code
            HAVING count(DISTINCT cm.company_id) FILTER (WHERE cm.is_active IS TRUE) > 1
          ) amb
        ), '[]'::jsonb),
        'single_candidate_unverified', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'warehouse_id', warehouse_id,
            'warehouse_code', warehouse_code,
            'candidate_company_ids', candidate_company_ids,
            'ownership_verified', false,
            'note', 'exactly_one_candidate_still_requires_owner_approved_mapping'
          ) ORDER BY warehouse_code)
          FROM (
            SELECT
              w.id AS warehouse_id,
              w.code AS warehouse_code,
              COALESCE(jsonb_agg(DISTINCT cm.company_id) FILTER (WHERE cm.is_active IS TRUE), '[]'::jsonb) AS candidate_company_ids
            FROM warehouses w
            LEFT JOIN warehouse_members wm ON wm.warehouse_id = w.id
            LEFT JOIN company_members cm ON cm.user_id = wm.user_id
            GROUP BY w.id, w.code
            HAVING count(DISTINCT cm.company_id) FILTER (WHERE cm.is_active IS TRUE) = 1
          ) one_c
        ), '[]'::jsonb),
        'warehouses_with_no_candidate_company', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'warehouse_id', warehouse_id,
            'warehouse_code', warehouse_code
          ) ORDER BY warehouse_code)
          FROM (
            SELECT w.id AS warehouse_id, w.code AS warehouse_code
            FROM warehouses w
            LEFT JOIN warehouse_members wm ON wm.warehouse_id = w.id
            LEFT JOIN company_members cm ON cm.user_id = wm.user_id AND cm.is_active IS TRUE
            GROUP BY w.id, w.code
            HAVING count(DISTINCT cm.company_id) = 0
          ) z
        ), '[]'::jsonb)
      )
    $q$ INTO part;
    result := result || jsonb_build_object('warehouse_company_mapping_ambiguity', part);
  ELSE
    result := result || jsonb_build_object(
      'warehouse_company_mapping_ambiguity',
      jsonb_build_object('status', 'skipped', 'reason', 'required_tables_missing')
    );
  END IF;

  -- ##v7 / v7b readiness (catalog + optional dynamic counts) 
  EXECUTE $q$
    WITH expected_company_id_tables(tbl) AS (VALUES
      ('warehouses'), ('employees'), ('attendance_settings'), ('leave_bonus_rules'),
      ('expense_trips'), ('attendance_records'), ('advance_payments'), ('monthly_salary'),
      ('attendance_requests'), ('employee_period_bonuses'), ('employee_bank_details')
    ),
    missing_cols AS (
      SELECT e.tbl AS table_name
      FROM expected_company_id_tables e
      WHERE EXISTS (
        SELECT 1 FROM information_schema.tables t
        WHERE t.table_schema = 'public' AND t.table_name = e.tbl
      )
      AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns c
        WHERE c.table_schema = 'public' AND c.table_name = e.tbl AND c.column_name = 'company_id'
      )
    ),
    expected_v7_tables(tbl) AS (VALUES
      ('companies'), ('company_members'), ('company_entitlements'),
      ('plans'), ('audit_logs'), ('company_invites')
    ),
    missing_v7_tables AS (
      SELECT e.tbl FROM expected_v7_tables e
      WHERE NOT EXISTS (
        SELECT 1 FROM information_schema.tables t
        WHERE t.table_schema = 'public' AND t.table_name = e.tbl
      )
    ),
    expected_funcs(fn) AS (VALUES
      ('atd_role_rank'), ('atd_map_warehouse_role'), ('atd_map_profile_role'), ('atd_least_role'),
      ('enforce_company_id_immutable'), ('enforce_employee_warehouse_same_company'),
      ('enforce_child_employee_same_company'), ('enforce_invite_warehouse_same_company'),
      ('enforce_warehouse_member_same_company'), ('enforce_company_owner_consistency'),
      ('auth_is_platform_admin'), ('auth_company_ids')
    ),
    missing_funcs AS (
      SELECT e.fn FROM expected_funcs e
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = e.fn
      )
    ),
    expected_triggers(trg) AS (VALUES
      ('trg_employees_same_company'), ('trg_employees_company_immutable'),
      ('trg_warehouses_company_immutable'), ('trg_warehouse_members_company')
    ),
    missing_triggers AS (
      SELECT e.trg FROM expected_triggers e
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT t.tgisinternal AND t.tgname = e.trg
      )
    )
    SELECT jsonb_build_object(
      'missing_company_id_columns', COALESCE((SELECT jsonb_agg(table_name ORDER BY table_name) FROM missing_cols), '[]'::jsonb),
      'missing_v7_catalog_tables', COALESCE((SELECT jsonb_agg(tbl ORDER BY tbl) FROM missing_v7_tables), '[]'::jsonb),
      'missing_v7_functions', COALESCE((SELECT jsonb_agg(fn ORDER BY fn) FROM missing_funcs), '[]'::jsonb),
      'missing_sample_v7_triggers', COALESCE((SELECT jsonb_agg(trg ORDER BY trg) FROM missing_triggers), '[]'::jsonb),
      'fk_warehouses_company_id_present', EXISTS (
        SELECT 1 FROM pg_constraint con
        JOIN pg_class rel ON rel.oid = con.conrelid
        JOIN pg_namespace ns ON ns.oid = rel.relnamespace
        WHERE ns.nspname = 'public' AND rel.relname = 'warehouses' AND con.contype = 'f'
          AND pg_get_constraintdef(con.oid) LIKE '%company_id%'
      ),
      'migration_version_rows_expected', jsonb_build_array('v7', 'v7b', 'v7-storage'),
      'atd_migration_control_present', EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'atd_migration_control'
      )
    )
  $q$ INTO part;

  IF has_reg THEN
    EXECUTE $q$
      SELECT jsonb_build_object(
        'registered_versions', COALESCE((SELECT jsonb_agg(version ORDER BY version) FROM atd_schema_version), '[]'::jsonb),
        'registered_versions_missing_expected', (
          SELECT COALESCE(jsonb_agg(ev ORDER BY ev), '[]'::jsonb)
          FROM (VALUES ('v7'), ('v7b'), ('v7-storage')) AS expected(ev)
          WHERE NOT EXISTS (SELECT 1 FROM atd_schema_version r WHERE r.version = expected.ev)
        )
      )
    $q$ INTO reg_part;
    part := part || reg_part;
  ELSE
    part := part || jsonb_build_object(
      'registered_versions', '[]'::jsonb,
      'registered_versions_missing_expected', jsonb_build_array('v7', 'v7b', 'v7-storage')
    );
  END IF;

  result := result || jsonb_build_object('v7_readiness_signals', part);

  -- ##audit_meta (last merge) 
  result := jsonb_build_object('audit_meta', jsonb_build_object(
    'product', 'Attivro',
    'audit_version', '2026-12-18.3',
    'generated_at', now(),
    'database', current_database(),
    'db_user', current_user,
    'transaction_read_only_setting', current_setting('transaction_read_only'),
    'statement_timeout_setting', current_setting('statement_timeout'),
    'notes', 'Schema/catalog + aggregate counts only; no credentials, PINs, emails, names, or function bodies'
  )) || (result - 'audit_meta');

  PERFORM set_config('attivro.audit_json', result::text, false);
END;
$attivro_audit$;

COMMIT;

-- Export (session GUC; audit_meta includes transaction_read_only from inside the read-only xact)
SELECT
  jsonb_pretty(current_setting('attivro.audit_json', false)::jsonb) AS attivro_audit_json,
  current_setting('attivro.audit_json', false)::jsonb #>> '{audit_meta,transaction_read_only_setting}' AS transaction_read_only_actual,
  current_setting('attivro.audit_json', false)::jsonb #>> '{audit_meta,statement_timeout_setting}' AS statement_timeout_actual;