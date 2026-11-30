// 入选与保席的“当事人/权威媒体”清单（站长 2026-11-29 定的三标准在这里落地到压制层）：
//   当事人 = 车企高管与品牌官方号的微博（industry/sources.json 里 tags 含“高管”或“官方号”的 weibo 源）
//   权威媒体 = industry/selection.ts 的 authoritySources（站长圈定的 6 家，转述号不进）
// 这些源的报道一旦过评审线成卡，后到的聚合帖压不掉它（events/cards.ts 的 seenOnCard 跳过它们），
// 它们后到过线时反过来撤下先上的同新闻博主帖（echoesOnCard）。
// 新增高管/官方号批次后重跑 scripts/gen-independent-sources.ts 刷新本清单。
import { SELECTION } from "@aihot/industry/selection";
import sourcesJson from "@aihot/industry/sources.json" with { type: "json" };

const partyWeibo = (sourcesJson.sources as Array<{ id: string; tags?: readonly string[] }>)
  .filter((s) => s.id.startsWith("weibo-") && (s.tags?.includes("高管") || s.tags?.includes("官方号")))
  .map((s) => s.id);

export const INDEPENDENT_SELECTED_SOURCES: readonly string[] = [
  ...(SELECTION.authoritySources as readonly string[]),
  ...partyWeibo,
];
