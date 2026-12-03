-- 按次计费的服务（Jina、SocialData、大家拉）单次费用的上界，由站长在后台成本页录入；月度金额硬上限开启时，
-- 每次请求发送前按它预留（providers/receipts.ts）。0051 删掉的同名列当时没有代码读写；现在它是硬上限的依据。
-- 可空列，不回填：没有录入的服务在硬上限下不会被发送，直到填上。
ALTER TABLE service_prices ADD COLUMN per_request numeric(14, 6);
