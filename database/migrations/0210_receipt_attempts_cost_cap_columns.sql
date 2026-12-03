-- 月度金额硬上限（settings 的 cost.hardCap，后台成本页设置）开启时，每次付费请求发送前按可核实的费用上界
-- 预留人民币金额 reserved_cny（providers/receipts.ts）；回执返回后写入结算金额 settled_cny：成功的调用按用量与
-- service_prices 单价或调用方记录的费用，供应商没收的为 0，结果未知的保持为空、按预留额计入当月。
-- 未开启硬上限时的调用两列都是空。两列都可空、无默认值，只改目录，不回填历史，不影响现有查询。
ALTER TABLE receipt_attempts ADD COLUMN reserved_cny numeric(14, 6), ADD COLUMN settled_cny numeric(14, 6);
