-- Practical local QA identities (two companies, three admin roles + employees).
-- Passwords are validated by LOCAL_QA HTTP login — not stored here.

INSERT INTO auth.users (id, email) VALUES
  ('f0000000-0000-4000-8000-000000000001', 'admin@qa.local'),
  ('f0000000-0000-4000-8000-000000000002', 'manager-a@qa.local')
ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email;

INSERT INTO user_profiles (id, role, display_name, email, is_active) VALUES
  ('f0000000-0000-4000-8000-000000000001', 'admin', 'QA Admin', 'admin@qa.local', true),
  ('f0000000-0000-4000-8000-000000000002', 'manager', 'QA Manager A', 'manager-a@qa.local', true)
ON CONFLICT (id) DO UPDATE SET
  role = EXCLUDED.role, display_name = EXCLUDED.display_name, email = EXCLUDED.email, is_active = true;

INSERT INTO company_members (company_id, user_id, role, is_active) VALUES
  ('c1111111-1111-4111-8111-111111111101', 'f0000000-0000-4000-8000-000000000001', 'admin', true),
  ('c2222222-2222-4222-8222-222222222202', 'f0000000-0000-4000-8000-000000000001', 'admin', true),
  ('c1111111-1111-4111-8111-111111111101', 'f0000000-0000-4000-8000-000000000002', 'manager', true)
ON CONFLICT (company_id, user_id) DO UPDATE SET role = EXCLUDED.role, is_active = true;

INSERT INTO warehouse_members (user_id, warehouse_id, role) VALUES
  ('f0000000-0000-4000-8000-000000000001', 'b1111111-1111-4111-8111-111111111111', 'admin'),
  ('f0000000-0000-4000-8000-000000000001', 'b2222221-2222-4222-8222-222222222221', 'admin'),
  ('f0000000-0000-4000-8000-000000000002', 'b1111111-1111-4111-8111-111111111111', 'manager')
ON CONFLICT DO NOTHING;

UPDATE employees SET
  login_pin = '$2b$10$HwCvnAtLmet9OJa3mpY0q.53aDHdgka53HyY43kMnLfU6ZuJH8nza'
WHERE emp_code = 'EA1' AND company_id = 'c1111111-1111-4111-8111-111111111101';

UPDATE employees SET
  login_pin = '$2b$10$FvpqO9V82sDqDEwl/zycl.uI9403nHXqLcegFzon4NA9AEuPFEf9y'
WHERE emp_code = 'EB1' AND company_id = 'c2222222-2222-4222-8222-222222222202';

INSERT INTO atd_schema_version (version, applied_at) VALUES
  ('v7c-payroll-divisor', now()),
  ('local-qa-practical', now())
ON CONFLICT (version) DO NOTHING;