// 入选与保席的“当事人”清单（站长 2026-11-29 定的三标准在压制层的落地）：
//   当事人 = 车企高管与品牌官方号的微博（industry/sources.json 里 tags 含“高管”或“官方号”的 weibo 源）
// 这些源的报道一旦过评审线成卡，后到的聚合帖压不掉它（events/cards.ts 的 seenOnCard 跳过它们），
// 它们后到过线时反过来撤下先上的同新闻博主帖（echoesOnCard）。
// 新增高管/官方号批次后重跑 scripts/gen-independent-sources.ts 刷新本清单。
//
// 权威媒体（industry/selection.ts 的 authoritySources，站长圈定的 6 家）**不在**本清单：
// 2026-12-01 实测它们进独立清单后每篇过线报道都独立成卡、永不折叠，与同事件的组卡
// 必然相邻出现（零跑 11 月交付：汽车之家独立卡紧挨 IT之家组卡）——同事实一卡的占位
// 由组卡代表权威档承担（pickRepresentative 的 rank 1），不需要独立卡。若要恢复，把
// SELECTION.authoritySources 展开回下面的清单即可。
import sourcesJson from "@aihot/industry/sources.json" with { type: "json" };

// 高管/官方号有 weibo-（新浪流）与 weibopage-（主页扫描）两条采集通道：清单里的 weibo- 源按 uid
// 展开出 weibopage- 兄弟 id（主页扫描源只存在于库，不在 sources.json——彭磊案 2026-12-02：
// 主页通道的原帖被增量判定当转述拒在精选外）。两通道原帖都按当事人原帖豁免。
const partyWeibo = (sourcesJson.sources as Array<{ id: string; tags?: readonly string[] }>)
  .filter((s) => (s.id.startsWith("weibo-") || s.id.startsWith("weibopage-")) && (s.tags?.includes("高管") || s.tags?.includes("官方号")))
  .flatMap((s) => {
    const uid = s.id.replace(/^weibo(page)?-/, "");
    return [`weibo-${uid}`, `weibopage-${uid}`];
  });

export const INDEPENDENT_SELECTED_SOURCES: readonly string[] = [
  ...partyWeibo,
];
