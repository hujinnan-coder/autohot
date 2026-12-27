-- The evidence rule of grouping screens withdrawn reports out by article id (publication/scope.ts
-- groupingEvidenceCondition). Two publications in five are withdrawn, so the planner read the whole table
-- (184 MB) to hash them for every screened set. The partial index holds the withdrawn rows alone.
CREATE INDEX CONCURRENTLY IF NOT EXISTS publications_withdrawn_idx ON publications (article_id) WHERE visibility = 'withdrawn';
