-- Billing review is independent of both the provider outcome and permission to retry.
ALTER TABLE receipts ADD COLUMN billing_archived_at timestamptz;
