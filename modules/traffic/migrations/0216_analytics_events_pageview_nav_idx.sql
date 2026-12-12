-- One page view counts once however often its report arrives: a page view's own id is unique.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS analytics_events_pageview_nav_idx ON analytics_events (nav) WHERE kind = 1
