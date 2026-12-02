-- 这篇报道的信源是否全是别人的、自己没有求证。权威媒体转述自媒体爆料时，权威性随信源走，
-- 不随转载方：转述者不享权威媒体档。
ALTER TABLE fact_articles ADD COLUMN restates_others boolean NOT NULL DEFAULT false;
