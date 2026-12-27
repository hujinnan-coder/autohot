-- The evidence rule of grouping asks of each report it screens whether a composite analysis of it is the
-- newest one (publication/scope.ts latestCompositeCondition). analyses_composite_id_idx lists composite
-- analyses by id, so by article the lookup still read every analysis row to see its scope. This index
-- holds a report's composite analyses with the two values the newer-one check compares.
CREATE INDEX CONCURRENTLY IF NOT EXISTS analyses_composite_article_idx
ON analyses (article_id, input_revision, id) WHERE output->>'scope' = 'composite';
