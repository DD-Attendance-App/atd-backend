-- Role-mapping helpers required by v7 deny/grant section (from batch-1legacy §3)

CREATE OR REPLACE FUNCTION atd_role_rank(role TEXT)
RETURNS INT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE lower(COALESCE(role, ''))
    WHEN 'viewer' THEN 1
    WHEN 'employee' THEN 2
    WHEN 'manager' THEN 3
    WHEN 'hr_manager' THEN 4
    WHEN 'admin' THEN 5
    WHEN 'owner' THEN 6
    ELSE 0
  END;
$$;

CREATE OR REPLACE FUNCTION atd_map_warehouse_role(wh_role TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE lower(COALESCE(wh_role, ''))
    WHEN 'owner' THEN 'admin'
    WHEN 'admin' THEN 'admin'
    WHEN 'manager' THEN 'manager'
    WHEN 'viewer' THEN 'viewer'
    ELSE 'viewer'
  END;
$$;

CREATE OR REPLACE FUNCTION atd_map_profile_role(profile_role TEXT, is_platform BOOLEAN)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN is_platform THEN 'admin'
    WHEN lower(COALESCE(profile_role, '')) = 'super_admin' THEN 'admin'
    WHEN lower(COALESCE(profile_role, '')) = 'admin' THEN 'admin'
    WHEN lower(COALESCE(profile_role, '')) = 'manager' THEN 'manager'
    WHEN lower(COALESCE(profile_role, '')) = 'viewer' THEN 'viewer'
    WHEN lower(COALESCE(profile_role, '')) = 'employee' THEN 'employee'
    ELSE 'viewer'
  END;
$$;

CREATE OR REPLACE FUNCTION atd_least_role(a TEXT, b TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN atd_role_rank(a) <= atd_role_rank(b) THEN a ELSE b END;
$$;