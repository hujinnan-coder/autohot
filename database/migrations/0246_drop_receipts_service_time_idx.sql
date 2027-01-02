-- The same key as receipts_service_cost_idx (0245), which also carries cost: the narrower index serves
-- nothing the covering one does not.
DROP INDEX CONCURRENTLY IF EXISTS receipts_service_time_idx;
