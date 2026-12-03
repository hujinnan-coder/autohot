-- 硬上限在每次付费调用前汇总当月（北京自然月）已结算与仍预留的人民币金额，所有供应商共用一份额度；
-- 只读有预留的行。并发建索引，不锁表。
CREATE INDEX CONCURRENTLY IF NOT EXISTS receipt_attempts_cost_month_idx ON receipt_attempts (started_at) INCLUDE (reserved_cny, settled_cny) WHERE reserved_cny IS NOT NULL;
