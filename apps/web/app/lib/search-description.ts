// Keep whole headlines, including any conditions or denials at the end.
export function searchDescription(intro: string, titles: string[], notes: string[] = []): string {
  let text = intro;
  const length = (s: string) => Array.from(s).length;
  const seen = new Set<string>();
  for (const raw of [...titles, ...notes]) {
    const sentence = raw.replace(/\s+/g, " ").trim().replace(/。+$/u, "");
    if (!sentence || seen.has(sentence) || intro.includes(sentence)) continue;
    seen.add(sentence);
    const separator = text && !/[。！？!?：:]$/u.test(text) ? "。" : "";
    const next = text + separator + sentence + (/[！？!?]$/u.test(sentence) ? "" : "。");
    if (length(next) <= 160) text = next;
    if (length(text) >= 150) break;
  }
  return text;
}

const categoryFocus: Record<string, string> = {
  company: "追踪车企经营业绩、战略调整、人事变动、投融资与跨国合作，了解整车厂和供应商的最新决策。",
  market: "关注新车销量、成交价格、终端优惠、出口数据和消费趋势，比较不同品牌与细分市场的表现。",
  tech: "跟踪动力电池、辅助驾驶、智能座舱、充换电和汽车芯片进展，了解技术验证、量产应用与落地条件。",
  "new-car": "汇集新车首发、预售、上市和交付信息，关注车型版本、官方价格、配置变化与购车权益。",
  industry: "梳理汽车产业政策、监管标准、供应链变化和海外市场准入要求，关注实施时间及适用范围。",
};

export function categoryDescription(key: string, label: string, titles: string[]) {
  return searchDescription(`汽车${label}动态。${categoryFocus[key] ?? ""}按时间浏览近期报道，核对消息来源和发布时间。`, titles.slice(0, 6),
    ["可按关键词查找相关报道", "附原始出处", "持续更新"]);
}

export function rankingDescription(key: string, date: string, hours: number, titles: string[]) {
  const focus: Record<string, string> = {
    all: "汽车热点榜按讨论热度排列事件，汇总多个来源对同一事件的报道，便于了解行业焦点。",
    watch: "汽车热点看点从多个来源报道的事件中，挑选近 6 小时首次报道、讨论集中或热度上升的事件。",
    rising: "汽车热点快速上升榜按近 6 小时热度涨幅排列，关注讨论加速的事件，包括再次受到关注的早期报道。",
    new: "汽车热点新事件榜聚焦近 6 小时首次报道的事件，按热度浏览新出现的行业消息，区分首次报道与旧闻升温。",
  };
  return searchDescription(`${date}${focus[key] ?? focus.all}统计窗口为过去 ${hours} 小时。`, titles.slice(0, 5),
    ["打开事件时间线，按时间核对各方报道与消息来源", "可查看各事件的相关报道", "附来源与时间", "动态更新"]);
}
