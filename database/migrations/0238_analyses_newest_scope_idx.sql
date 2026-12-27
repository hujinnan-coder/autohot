-- The evidence rule of grouping (publication/scope.ts latestCompositeCondition) asks, for each report it
-- screens, what the scope of its newest analysis says: recall's window of 28,000 reports a call, then each
-- candidate's members and each story's root. The lookup read the row and its JSON for every one of them,
-- about 12 pages and a decompression apiece, the largest part of the database's most expensive statement.
-- With the scope as the index's last key the lookup reads the index alone, in the order it asks for.
CREATE INDEX CONCURRENTLY IF NOT EXISTS analyses_newest_scope_idx
ON analyses (article_id, input_revision DESC, id DESC, (output->>'scope'));
