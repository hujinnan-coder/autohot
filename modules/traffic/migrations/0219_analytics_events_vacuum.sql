-- Reports only ever add rows; vacuum them by inserts, not when enough of the table has changed.
ALTER TABLE analytics_events SET (autovacuum_vacuum_insert_scale_factor = 0.02)
