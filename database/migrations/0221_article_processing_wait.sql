-- 暂缓的正文或分析任务，保留任务阶段、版本、原因和本轮暂停的起点。
ALTER TABLE articles ADD COLUMN processing_wait jsonb;
