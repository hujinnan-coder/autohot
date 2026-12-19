-- Check only the days with search details during daily expiry, not every dimension ever counted.
CREATE INDEX CONCURRENTLY IF NOT EXISTS analytics_daily_search_expiry_idx ON analytics_daily (day) WHERE dim = 'search'
