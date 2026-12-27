// Shared admin vocabulary.
import { SELECTION } from "@aihot/industry/selection";

export const KIND_LABEL: Record<string, string> = { rss: "RSS", web_list: "网页列表", json_list: "JSON", x_search: "X", mp_account: "公众号", external: "外部上报" };
export const MODE_LABEL: Record<string, string> = { editorial: "精选", hot_signal: "氛围", isolated: "不进新闻" };
export const HEALTH_LABEL: Record<string, string> = { ok: "正常", degraded: "不稳定", failing: "失败", paused: "已暂停", unknown: "未检查" };
export const VISIBILITY_LABEL: Record<string, string> = { public: "公开", "summary-only": "仅摘要", withdrawn: "已下架" };
export const FEEDBACK_STATUS: Record<string, string> = { new: "新反馈", triaged: "处理中", replied: "已回复", resolved: "已解决", spam: "垃圾信息" };
export const FEEDBACK_KIND: Record<string, string> = { bug: "BUG", suggestion: "建议", question: "提问", other: "其他" };
export const TIER_LABEL: Record<string, string> = { T1: "T1", T1_5: "T1.5", T2: "T2", EXCLUDE_MP: "排除公众号" };
/** The industry pack's source classes, each with the threshold floor it sets. */
export const SELECTION_CLASS_LABEL: Record<string, string> = Object.fromEntries(
  Object.entries(SELECTION.classes).map(([k, c]) => [k, `${c.label}（门槛不低于 ${c.threshold}）`]),
);

export const TIER_HINT: Record<string, string> = {
  T1: "官方一手信源，例如官网、官方博客和机构",
  T1_5: "官方账号与准官方创作者",
  T2: "媒体与个人",
  EXCLUDE_MP: "不参与精选",
};

const JOB_LABEL: Record<string, string> = {
  "content.sweep": "补扫待处理内容", "content.translate": "翻译精选正文",
  "hot.rank": "更新热点榜", "hot.snapshot": "记录热度快照",
  "stories.links": "关联相关事件", "stories.key-consolidate": "合并同车型重复事件",
  "cards.sweep": "检查重复精选", "reports.compose": "生成日报、周报和月报",
  "ops.retention": "清理到期数据", "seo.indexnow": "推送到 IndexNow", "seo.baidu-push": "推送到百度",
  "ops.balances": "检查服务余额", "ops.recover": "恢复中断任务", "ops.alerts": "运行巡检",
  "ops.digest": "汇总待跟进事项", "ops.selection-health": "检查精选质量", "ops.source-drift": "核对信源清单",
  "feedback.forward": "补发反馈通知", "ops.backup": "备份数据", "reports.source-health": "生成信源周报",
  "sources.schedule": "安排信源采集", "sources.adapt-intervals": "调整采集频率",
  "sources.x-renames": "检查 X 账号改名", "sources.icons": "更新信源图标", "sources.mp-reconcile": "补查公众号更新",
  "traffic.rollup": "汇总访问流量",
};

export function jobLabel(name: string): string {
  const job = name.startsWith("cron.") ? name.slice(5) : name;
  return Object.hasOwn(JOB_LABEL, job) ? JOB_LABEL[job]! : name;
}

export const PROCESSING_LABEL: Record<string, string> = {
  new: "待处理", analyzed: "已分析", skipped: "已跳过", failed: "处理失败", blocked: "已拦截",
};

export const BODY_STATUS_LABEL: Record<string, string> = {
  pending: "待抽取", ok: "已取得", unconfirmed: "待确认", none: "无正文",
};

export const RELEVANCE_LABEL: Record<string, string> = { pass: "相关", block: "不相关", unknown: "未确认" };

export const RUN_STATUS_LABEL: Record<string, string> = {
  running: "运行中", ok: "成功", failed: "失败", skipped: "已跳过", error: "失败",
  created: "排队", retry: "等待重试", active: "执行中",
};

export const DELIVERY_STATUS_LABEL: Record<string, string> = {
  pending: "待发送", sending: "发送中", sent: "已送达", failed: "发送失败", unknown: "待核实", skipped: "已跳过",
};

export const RECEIPT_STATUS_LABEL: Record<string, string> = {
  pending: "等待响应", received: "已收到响应", completed: "已完成", failed: "失败", unknown: "结果未知",
};

export const AUDIT_ACTION_LABEL: Record<string, string> = {
  "auth.login": "登录后台", "source.create": "新建信源", "source.update": "更新信源", "source.fetch": "手动抓取信源",
  "content.visibility": "调整公开范围", "content.seo": "调整收录设置", "content.override": "人工修正内容",
  "content.correct-publication-date": "校正发布时间", "content.rerun.extract": "重新抽取正文",
  "content.rerun.analyze": "重新评估内容", "content.rerun.group": "重新归组", "content.rerun.presentation": "刷新正文展示",
  "content.detach": "移出事件", "content.move": "手动调整归组", "content.expire-card": "撤下重复精选", "content.retire-card": "替换重复精选",
  "story.merge": "合并事件", "story.rewrite-digest": "重写事件综述", "fact.merge": "合并事实",
  "article.attribution": "校正报道归属", "processing.requeue": "重新排队处理",
  "feedback.update": "更新反馈", "feedback.ban": "封禁反馈来源", "feedback.unban": "解除反馈封禁", "feedback.erase": "清除反馈",
  "models.switch": "切换模型", "selectbench.import": "导入评测结果",
  "costs.budget": "调整费用预算", "costs.hardCap": "调整费用硬上限", "costs.price": "更新计价",
  "settings.contact_qr": "更换联系二维码", "notify.enable": "启用通知目的地", "notify.disable": "停用通知目的地",
  "budget.update": "调整请求上限", "receipt.release": "核对并放行回执", "receipt.archive": "归档回执",
  "delivery.sent": "确认已送达", "delivery.drop": "停止投递", "delivery.resend": "重新发送",
  "run.interrupted": "记录任务中断", "alert.hold": "暂缓告警",
  "followup.dismiss": "关闭待跟进事项", "followup.restore": "恢复待跟进事项",
};

export const ACTOR_LABEL: Record<string, string> = {
  system: "系统自动处理", "ops.recover": "运行巡检自动恢复", grouping: "自动归组", "feedback-auto": "反馈自动处理",
};

export const SERVICE_LABEL: Record<string, string> = {
  dajiala: "极致了（Dajiala）", dashscope: "阿里云百炼", deepseek: "深度求索", embedding: "向量服务",
  jina: "Jina 网页读取", llm: "默认大模型", mimo: "小米 MiMo", socialdata: "SocialData 社交数据", zhipu: "智谱 AI",
};

export const PURPOSE_LABEL: Record<string, string> = {
  extract: "抽取正文", analyze: "分析内容", group: "事件归组", source: "信源查新",
  body_fallback: "补抓正文", jina_read: "读取网页", source_fetch: "采集信源", source_listing: "读取信源列表", source_detail: "读取信源详情",
  x_article: "读取 X 长文", x_rename_check: "检查 X 账号改名", mp_history: "读取公众号历史", mp_article: "读取公众号文章",
  prefilter_article: "内容预筛", score_article: "内容评分", structure_article: "提取内容结构",
  understand_article: "理解内容", summarize_article: "撰写摘要", mend_wording: "修订用词",
  embedding: "生成向量", group_article: "报道归组", group_review: "复核报道归组", group_signal: "讨论归组",
  group_story: "判断事件是否重复", group_story_review: "复核事件是否重复", group_card: "检查精选是否重复", group_card_review: "复核精选是否重复",
  translate_body: "翻译正文", translate_quoted: "翻译引用内容", story_digest: "撰写事件综述",
  report_daily: "撰写日报", report_weekly: "撰写周报", report_monthly: "撰写月报", judge_feedback: "判断反馈",
};

export function sourceErrorLabel(error: string): string | undefined {
  if (/\b(?:ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT)\b|time[ -]?out|timed out/i.test(error)) return "连接或读取超时";
  if (/\b(?:ENOTFOUND|EAI_AGAIN)\b|DNS lookup failed|getaddrinfo/i.test(error)) return "域名解析失败";
  if (/\bECONNREFUSED\b|connection refused/i.test(error)) return "连接被拒绝";
  const status = /\b(?:HTTP(?:\/\d(?:\.\d)?)?|status(?: code)?)\s*[:=]?\s*(403|404|429)\b/i.exec(error)?.[1];
  return status === "403" ? "对方拒绝访问" : status === "404" ? "地址不存在" : status === "429" ? "对方限制了请求频率" : undefined;
}
