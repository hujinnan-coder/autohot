-- 首屏很快会翻走。保留已核对的身份，直到条目、发布投影和后续任务一起提交。
CREATE TABLE IF NOT EXISTS weibo_link_pending (
  article_id text PRIMARY KEY REFERENCES articles (id) ON DELETE CASCADE,
  revision integer NOT NULL,
  source_id text NOT NULL,
  mid text UNIQUE NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
