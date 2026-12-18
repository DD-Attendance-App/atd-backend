-- Run AFTER any approved migration batch (staging first, then production)

SELECT * FROM atd_schema_version ORDER BY applied_at;

-- Tenant columns present
SELECT table_name, column_name
FROM information_schema.columns
WHERE table_schema = 'public' AND column_name = 'company_id'
ORDER BY table_name;

-- No NULL company_id on core tables (post-v7b)
SELECT 'warehouses' AS t, count(*) FILTER (WHERE company_id IS NULL) AS nulls FROM warehouses
UNION ALL SELECT 'employees', count(*) FILTER (WHERE company_id IS NULL) FROM employees
UNION ALL SELECT 'attendance_records', count(*) FILTER (WHERE company_id IS NULL) FROM attendance_records
UNION ALL SELECT 'monthly_salary', count(*) FILTER (WHERE company_id IS NULL) FROM monthly_salary;

-- Per-company warehouse code uniqueness (v7b)
SELECT company_id, code, count(*) AS n
FROM warehouses
GROUP BY company_id, code
HAVING count(*) > 1;

-- Orphan checks
SELECT count(*) AS employees_missing_warehouse FROM employees WHERE warehouse_id IS NULL AND is_active;
SELECT count(*) AS active_company_members_without_warehouse FROM company_members cm
WHERE cm.is_active AND NOT EXISTS (SELECT 1 FROM warehouse_members wm WHERE wm.user_id = cm.user_id);

-- RLS deny policies on tenant tables (sample)
SELECT tablename, count(*) AS policies
FROM pg_policies
WHERE schemaname = 'public' AND tablename IN ('employees', 'companies', 'warehouses')
GROUP BY tablename;

-- Storage
SELECT id, public FROM storage.buckets WHERE id IN ('expense-proofs', 'app-releases');