-- Two users: verified owner (admin) + manager + viewer. Must not all become company admin.
INSERT INTO auth.users (id, email) VALUES
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'owner@example.com'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'manager@example.com'),
  ('cccccccc-cccc-cccc-cccc-cccccccccccc', 'viewer@example.com'),
  ('dddddddd-dddd-dddd-dddd-dddddddddddd', 'platform@example.com')
ON CONFLICT (id) DO NOTHING;

INSERT INTO user_profiles (id, role, email, is_super_admin) VALUES
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'admin', 'owner@example.com', false),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'manager', 'manager@example.com', false),
  ('cccccccc-cccc-cccc-cccc-cccccccccccc', 'viewer', 'viewer@example.com', false),
  ('dddddddd-dddd-dddd-dddd-dddddddddddd', 'super_admin', 'platform@example.com', true)
ON CONFLICT (id) DO NOTHING;

INSERT INTO warehouses (id, code, name) VALUES
  ('11111111-1111-1111-1111-111111111111', 'HQ', 'Head Office')
ON CONFLICT (code) DO NOTHING;

INSERT INTO warehouse_members (warehouse_id, user_id, role) VALUES
  ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'owner'),
  ('11111111-1111-1111-1111-111111111111', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'manager'),
  ('11111111-1111-1111-1111-111111111111', 'cccccccc-cccc-cccc-cccc-cccccccccccc', 'viewer')
ON CONFLICT DO NOTHING;

INSERT INTO employees (id, emp_code, name, monthly_salary, warehouse_id) VALUES
  ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 'E001', 'Alice', 20000, '11111111-1111-1111-1111-111111111111')
ON CONFLICT (emp_code) DO NOTHING;

INSERT INTO attendance_settings (code, label) VALUES ('P', 'Present')
ON CONFLICT (code) DO NOTHING;

INSERT INTO leave_bonus_rules (code, label, period_type, period_start, period_end)
VALUES ('YEARLY_2026', 'Yearly', 'yearly', '2026-01-01', '2026-12-31')
ON CONFLICT (code) DO NOTHING;
