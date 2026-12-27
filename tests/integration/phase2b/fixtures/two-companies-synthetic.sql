-- Synthetic tenants after the test-only v7b transition. UUIDs fixed for stable tests.
-- Companies
INSERT INTO companies (id, name, slug, status) VALUES
  ('c1111111-1111-4111-8111-111111111101', 'Synthetic Co A', 'syn-co-a', 'active'),
  ('c2222222-2222-4222-8222-222222222202', 'Synthetic Co B', 'syn-co-b', 'active')
ON CONFLICT (id) DO NOTHING;

-- Synthetic owner, memberships and entitlements for both new companies.
INSERT INTO company_members(company_id,user_id,role,is_active)
 SELECT id,'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','owner',true FROM companies WHERE slug IN ('syn-co-a','syn-co-b');
UPDATE companies SET owner_user_id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' WHERE slug IN ('syn-co-a','syn-co-b');
INSERT INTO company_entitlements(company_id,plan_code) SELECT id,'free' FROM companies WHERE slug IN ('syn-co-a','syn-co-b');

-- Warehouses (one per company + extra on A)
INSERT INTO warehouses (id, company_id, code, name) VALUES
  ('b1111111-1111-4111-8111-111111111111', 'c1111111-1111-4111-8111-111111111101', 'WH1', 'A Main'),
  ('b1111112-1111-4111-8111-111111111112', 'c1111111-1111-4111-8111-111111111101', 'WH2', 'A Second'),
  ('b2222221-2222-4222-8222-222222222221', 'c2222222-2222-4222-8222-222222222202', 'WH1', 'B Main')
ON CONFLICT (id) DO NOTHING;

-- Active codes per company (L, P minimum)
INSERT INTO attendance_settings (company_id, code, label, is_active, sort_order)
SELECT c.id, x.code, x.label, TRUE, x.ord
FROM companies c
CROSS JOIN (VALUES ('P', 'Present', 1), ('L', 'Leave', 2), ('H', 'Half', 3), ('OT', 'OT', 4)) AS x(code, label, ord)
ON CONFLICT DO NOTHING;

-- Employees: ea1/ea2 company A, eb1 company B
INSERT INTO employees (id, company_id, warehouse_id, emp_code, name, joining_date, is_active, monthly_salary) VALUES
  ('e1111111-1111-4111-8111-111111111101', 'c1111111-1111-4111-8111-111111111101', 'b1111111-1111-4111-8111-111111111111', 'EA1', 'Employee A1', '2020-01-01', TRUE, 10000),
  ('e1111112-1111-4111-8111-111111111112', 'c1111111-1111-4111-8111-111111111101', 'b1111112-1111-4111-8111-111111111112', 'EA2', 'Employee A2', '2020-01-01', TRUE, 10000),
  ('e2222221-2222-4222-8222-222222222221', 'c2222222-2222-4222-8222-222222222202', 'b2222221-2222-4222-8222-222222222221', 'EB1', 'Employee B1', '2020-01-01', TRUE, 10000)
ON CONFLICT (id) DO NOTHING;
