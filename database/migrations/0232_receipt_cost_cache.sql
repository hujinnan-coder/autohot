-- A disposable monthly total and the changes since it. On crash recovery PostgreSQL
-- discards both together. The authoritative amounts remain in receipt_attempts.
CREATE UNLOGGED TABLE receipt_cost_cache (
  started_at timestamptz NOT NULL,
  amount numeric NOT NULL,
  settled numeric NOT NULL,
  -- Only the total has a cutoff. Its started_at is the start of the Beijing month.
  cutoff timestamptz
);
