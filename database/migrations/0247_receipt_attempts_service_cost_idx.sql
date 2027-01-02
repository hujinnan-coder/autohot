-- The covering form of receipt_attempts_service_time_idx for the same reason as 0245: the per-service
-- sums read cost, not the whole row.
CREATE INDEX CONCURRENTLY IF NOT EXISTS receipt_attempts_service_cost_idx
ON receipt_attempts (service, origin, started_at) INCLUDE (cost);
