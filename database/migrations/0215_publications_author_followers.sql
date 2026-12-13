-- 与 articles.author_followers 同步的投影列（publications 是席位排序的读取面），
-- 量纲随渠道（X 粉丝数 / 微博认证档位），可空。
ALTER TABLE publications ADD COLUMN author_followers integer;
