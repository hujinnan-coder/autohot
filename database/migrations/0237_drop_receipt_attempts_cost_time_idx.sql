-- The same key and predicate as receipt_attempts_cost_cover_idx (0236), which also carries the three
-- columns every cost sum reads: the narrower index serves nothing the covering one does not.
DROP INDEX CONCURRENTLY IF EXISTS receipt_attempts_cost_time_idx;
