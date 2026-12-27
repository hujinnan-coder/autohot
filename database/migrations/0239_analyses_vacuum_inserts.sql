-- An index-only scan still visits the row while its page is not all-visible, and a report is screened
-- most in its first hours. analyses was last vacuumed on 12-24 with 14,000 rows added since (the default
-- waits for a fifth of the table): vacuum it after about a thousand new rows instead.
ALTER TABLE analyses SET (autovacuum_vacuum_insert_scale_factor = 0.005);
