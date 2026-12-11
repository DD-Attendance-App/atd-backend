-- Soft-archive employees (long leave / exited / archived) while keeping history.
-- Run in Supabase → SQL Editor. Idempotent.

ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS archive_reason TEXT
    CHECK (archive_reason IS NULL OR archive_reason IN ('long_leave', 'exited', 'archived')),
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

-- Legacy DBs sometimes had login_pin NOT NULL; allow null for future cleanup.
ALTER TABLE employees
  ALTER COLUMN login_pin DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_employees_archive_reason ON employees(archive_reason)
  WHERE archive_reason IS NOT NULL;
