-- 这篇报道是否掌握了该事实此前报道没有的信源（多方求证、拿到文件等）。同一事实只出一张卡，
-- 更全的那篇代表这条新闻，先前的爆料卡让位（站长 2026-12-02 定）。
ALTER TABLE fact_articles ADD COLUMN fuller_source boolean NOT NULL DEFAULT false;
