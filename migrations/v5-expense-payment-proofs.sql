-- v5: Expense payment methods + proof attachments (admin Given / emp spends)
-- Safe / idempotent. Run in Supabase → SQL Editor after v4.

-- Given (admin): cash / UPI / online + screenshot
ALTER TABLE expense_funds
  ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'cash';

ALTER TABLE expense_funds
  DROP CONSTRAINT IF EXISTS expense_funds_payment_method_check;

ALTER TABLE expense_funds
  ADD CONSTRAINT expense_funds_payment_method_check
  CHECK (payment_method IN ('cash', 'upi', 'online'));

ALTER TABLE expense_funds
  ADD COLUMN IF NOT EXISTS proof_url TEXT;

ALTER TABLE expense_funds
  ADD COLUMN IF NOT EXISTS proof_name TEXT;

-- Daily spends (employee / admin): optional method + slip/screenshot
ALTER TABLE expense_lines
  ADD COLUMN IF NOT EXISTS payment_method TEXT;

ALTER TABLE expense_lines
  DROP CONSTRAINT IF EXISTS expense_lines_payment_method_check;

ALTER TABLE expense_lines
  ADD CONSTRAINT expense_lines_payment_method_check
  CHECK (payment_method IS NULL OR payment_method IN ('cash', 'upi', 'online', 'other'));

ALTER TABLE expense_lines
  ADD COLUMN IF NOT EXISTS proof_url TEXT;

ALTER TABLE expense_lines
  ADD COLUMN IF NOT EXISTS proof_name TEXT;

ALTER TABLE expense_lines
  ADD COLUMN IF NOT EXISTS spend_location TEXT;

ALTER TABLE expense_lines
  ADD COLUMN IF NOT EXISTS notes TEXT;

COMMENT ON COLUMN expense_funds.payment_method IS 'How admin gave money: cash | upi | online';
COMMENT ON COLUMN expense_funds.proof_url IS 'Payment screenshot / transfer proof URL';
COMMENT ON COLUMN expense_lines.proof_url IS 'Slip / bill / screenshot URL for the spend';
COMMENT ON COLUMN expense_lines.spend_location IS 'Where the money was spent';
