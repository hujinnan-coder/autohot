-- Include a committed judgement awaiting publication, outside the new/failed retry index.
CREATE INDEX CONCURRENTLY IF NOT EXISTS articles_processing_wait_idx ON articles (processing_retry_at) WHERE processing_wait IS NOT NULL;
