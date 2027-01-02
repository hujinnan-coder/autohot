-- The monthly per-service cost sums (alerts' Jina check every half hour, the balances view) read cost
-- with the service and time range; the plain time index sent every row to the table for it, about 22 s
-- and 260 MB a call across the two tables. With cost in the index they read the index alone.
CREATE INDEX CONCURRENTLY IF NOT EXISTS receipts_service_cost_idx
ON receipts (service, created_at) INCLUDE (cost);
