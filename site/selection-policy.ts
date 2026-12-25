import sourcesJson from "@aihot/industry/sources.json" with { type: "json" };

// 启动时按信源标签生成当事人候选清单。同一账号的新浪流和主页扫描共用身份。
// 选代表时还要核对事件主体。权威媒体另按 industry/selection.ts 的 authoritySources 参与竞争。
export const INDEPENDENT_SELECTED_SOURCES: readonly string[] = (sourcesJson.sources as Array<{ id: string; tags?: readonly string[] }>)
  .filter((s) => (s.id.startsWith("weibo-") || s.id.startsWith("weibopage-")) && (s.tags?.includes("高管") || s.tags?.includes("官方号")))
  .flatMap((s) => {
    const uid = s.id.replace(/^weibo(page)?-/, "");
    return [`weibo-${uid}`, `weibopage-${uid}`];
  });
