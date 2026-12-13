-- 发布账号的分量（采集时从载荷快照的整数），「非权威个人」条目里大V与
-- 小卡拉米的席位排序依据（publication/seats.ts 兜底轨）。量纲随渠道：X 存真实粉丝数
-- （socialdata 响应自带），微博列表载荷没有粉丝数、只有认证布尔，存档位 1（认证）/
-- 0（未认证）。可空、不回填：历史条目与普通媒体没有这个数，保持空，排序时垫底
-- （ NULLS LAST 由排序处决定）。
ALTER TABLE articles ADD COLUMN author_followers integer;
