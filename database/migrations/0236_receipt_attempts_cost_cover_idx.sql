-- The month's spend (costCapMonthSpend: the cost alerts every half hour, spend pace, the costs page)
-- sums three columns over every priced attempt of the month, 676,000 rows in December 2026. The time
-- index sends each of them to the table: 21 seconds and 252 MB a call, a quarter of the database cache.
-- With the three columns in the index the sum reads the index alone. 0230 dropped the INCLUDE columns
-- because they could not supply origin; these do.
CREATE INDEX CONCURRENTLY IF NOT EXISTS receipt_attempts_cost_cover_idx
ON receipt_attempts (started_at) INCLUDE (origin, reserved_cny, settled_cny) WHERE reserved_cny IS NOT NULL;
