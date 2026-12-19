// 这个站用哪些模型。框架自带一个 `default`：环境变量 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL 指定的模型。
// 这里再列出具名的模型（每个用自己的地址和密钥环境变量），以及每一步默认用哪个；没写的步骤用 default。
// 部署时还可以用环境变量（PREFILTER_MODEL、SCORE_MODEL……）或后台的“模型与评测”页逐步改选。

import type { ModelPreset } from "@aihot/contracts/site-config";
export type { ModelPreset } from "@aihot/contracts/site-config";

// 人民币。站点的日常控制目标和月末任务优先级，付费请求始终还受后台更严格的硬上限约束。
export const SPEND_PLAN = { daily: 60, monthly: 1860, coreOnly: 1900, emergency: 1950, minCorePercent: 2.5 };

/** 付费查新只能使用扣除最低核心预留后的额度，原有两条固定保护线仍取更严者。 */
export function spendLimits(cap: number) {
  // 账本精确到百万分之一元。反算核对后向下取整，避免浮点乘法把恰好够的一笔误拦。
  const microsPerYuan = (100 - SPEND_PLAN.minCorePercent) * 10_000;
  const nearest = Math.round(cap * microsPerYuan);
  const micros = nearest / microsPerYuan > cap ? nearest - 1 : nearest;
  const collection = Math.min(SPEND_PLAN.emergency, micros / 1_000_000);
  const auxiliary = Math.min(SPEND_PLAN.coreOnly, collection);
  return { auxiliary, collection, coreReserve: cap - collection };
}

/** 具名的模型示例（每个要配自己的密钥）。用不上可以删掉。 */
export const PRESETS: Record<string, ModelPreset> = {
  // GLM 5.3 Flash always reasons; the lowest effort keeps short structured tasks fast.
  "glm-5.3-flash": {
    service: "zhipu", model: "glm-5.3-flash", baseUrlEnv: "ZHIPU_BASE_URL", apiKeyEnv: "ZHIPU_API_KEY",
    extra: { thinking: { type: "enabled" }, reasoning_effort: "low" }, jsonMode: true, vision: true,
  },
  // The scorer's parameters for glm-5.3-flash: temperature 1 with high reasoning, up to 180 s per call.
  "glm-5.3-flash-selection": {
    service: "zhipu", model: "glm-5.3-flash", baseUrlEnv: "ZHIPU_BASE_URL", apiKeyEnv: "ZHIPU_API_KEY",
    extra: { thinking: { type: "enabled", clear_thinking: false }, reasoning_effort: "high", top_p: 0.95 }, jsonMode: true, vision: true,
    scoreCall: { temperature: 1, maxTokens: 65_536, timeoutMs: 180_000 },
  },
  // DeepSeek Flash reasons by default; structured tasks switch it off. deepseek-flash-think keeps it on,
  // with room in the output for the reasoning.
  "deepseek-flash": {
    service: "deepseek", model: "deepseek-flash", baseUrlEnv: "DEEPSEEK_BASE_URL", apiKeyEnv: "DEEPSEEK_API_KEY",
    extra: { thinking: { type: "disabled" } }, jsonMode: true,
  },
  "deepseek-flash-think": {
    service: "deepseek", model: "deepseek-flash", baseUrlEnv: "DEEPSEEK_BASE_URL", apiKeyEnv: "DEEPSEEK_API_KEY", reasoningTokens: 4000, jsonMode: true,
    // 评分要带思考，默认 120 秒超时不够用，给到 240 秒。
    scoreCall: { temperature: 0.2, maxTokens: 1024, timeoutMs: 240_000 },
  },
  // DeepSeek V4 Pro 用 .env 里默认的那把 DeepSeek 密钥（LLM_API_KEY）。它默认先思考再回答：
  // 结构化的短任务关掉思考；评分保留思考，并给思考留出输出额度。
  "deepseek-v4-pro": {
    service: "deepseek", model: "deepseek-v4-pro", baseUrlEnv: "LLM_BASE_URL", apiKeyEnv: "LLM_API_KEY",
    extra: { thinking: { type: "disabled" } }, jsonMode: true,
  },
  "deepseek-v4-pro-think": {
    service: "deepseek", model: "deepseek-v4-pro", baseUrlEnv: "LLM_BASE_URL", apiKeyEnv: "LLM_API_KEY", reasoningTokens: 4000, jsonMode: true,
    // 实测带思考的评分一次 80–110 秒，默认 120 秒的超时太紧。
    scoreCall: { temperature: 0.2, maxTokens: 1024, timeoutMs: 240_000 },
  },
  "mimo-v2.6-pro": {
    service: "mimo", model: "mimo-v2.6-pro", baseUrlEnv: "XIAOMI_MIMO_BASE_URL", apiKeyEnv: "XIAOMI_MIMO_API_KEY",
    extra: { thinking: { type: "disabled" } }, jsonMode: true,
  },
  "qwen3.7-flash": {
    service: "dashscope", model: "qwen3.7-flash", baseUrlEnv: "DASHSCOPE_BASE_URL", apiKeyEnv: "DASHSCOPE_API_KEY",
    extra: { enable_thinking: false }, jsonMode: true,
  },
  "qwen3.8-flash": {
    service: "dashscope", model: "qwen3.8-flash", baseUrlEnv: "DASHSCOPE_BASE_URL", apiKeyEnv: "DASHSCOPE_API_KEY",
    extra: { enable_thinking: false }, jsonMode: true,
  },
  "mimo-v2.6-flash": {
    service: "mimo", model: "mimo-v2.6-flash", baseUrlEnv: "XIAOMI_MIMO_BASE_URL", apiKeyEnv: "XIAOMI_MIMO_API_KEY",
    extra: { thinking: { type: "disabled" } }, jsonMode: true,
  },
  "qwen3-vl-flash": {
    service: "dashscope", model: "qwen3-vl-flash", baseUrlEnv: "DASHSCOPE_BASE_URL", apiKeyEnv: "DASHSCOPE_API_KEY",
    extra: { enable_thinking: false }, jsonMode: false, vision: true,
  },
};

/**
 * 每一步默认用的模型（步骤见后台“模型与评测”页），值是上面的名字或 default。没写的步骤用 default。
 * 例：{ score: "glm-5.3-flash-selection", groupReview: "mimo-v2.6-flash" }
 */
// autohot 的分工（照 AIHOT 公开的流程：判断类步骤用 DeepSeek V4 Pro，其余用默认的 deepseek-flash，归组由小米 MiMo 复核）
// 写在 .env 的 PREFILTER_MODEL、SCORE_MODEL 等环境变量里，这里保持空：测试按“每一步都用默认模型”来跑。
export const DEFAULTS: Record<string, string> = {};
