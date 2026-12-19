-- 同一逻辑回执重购时调用方可能已经变化。旧流水不回填，仍按原回执的 subject 统计。
ALTER TABLE receipt_attempts ADD COLUMN subject text;
