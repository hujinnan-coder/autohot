-- Keep the same time ranges and predicate. The old INCLUDE columns cannot
-- supply origin, so reading the ledger still requires the heap.
CREATE INDEX CONCURRENTLY IF NOT EXISTS receipt_attempts_cost_time_idx
ON receipt_attempts (started_at) WHERE reserved_cny IS NOT NULL;
