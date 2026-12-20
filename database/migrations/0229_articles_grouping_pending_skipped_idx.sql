-- The grouping repair sweep's candidate query ORs an analyzed branch (covered by
-- articles_grouping_pending_idx) with a skipped branch that had no index: with thousands of old
-- pending rows the planner fell back to a sequential scan of articles, ran for 11+ minutes while
-- holding row locks, and stalled grouping for hours (2026-12-20). Index the other branch too.
CREATE INDEX CONCURRENTLY IF NOT EXISTS articles_grouping_pending_skipped_idx
  ON articles (created_at) WHERE (grouping_status = 'pending' AND processing_state = 'skipped');
