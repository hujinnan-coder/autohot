// 只给编辑提示，不改稿、不参与选稿。比较带单位的数，避免把年款、型号或百分比当成车价。
import topicFile from "./topics.json" with { type: "json" };
import { MODEL_SEARCH_TRIMS } from "./search.ts";

const models = topicFile.topics.flatMap(t => {
  if (!t.modelOf || !t.modelNames) return [];
  const names = t.modelNames.map(n => n.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s*"));
  const pattern = new RegExp("(?<![a-z0-9])(" + names.join("|") + ")(?![a-z0-9])", "i");
  return [{ modelName: t.name, pattern }];
});

type Kind = "车价" | "数量" | "续航";
type Context = Partial<Record<"车型" | "版本" | "金额用途" | "价格类型" | "统计口径" | "销售口径" | "年份" | "月份" | "统计周期" | "市场" | "工况" | "动力", string>>;
interface Figure {
  kind: Kind;
  value: number;
  tolerance: number;
  text: string;
  context: Context;
}

const quantity = /(?<![\d.])(?:(?:RMB|CNY|人民币|[¥￥])\s*)?(\d{1,10}(?:\.\d{1,5})?)(?:\s*[-~–—至到]\s*(\d{1,10}(?:\.\d{1,5})?))?\s*(万)?\s*(元|辆|台|公里|千米|km(?![a-z])|yuan\b|vehicles?\b|cars?\b|units?\b|起(?=售|步|[,。;\s]|$)|(?<=万)(?![亿人次家套个]))|(?:RMB|CNY|人民币|[¥￥])\s*(\d{1,10}(?:\.\d{1,5})?)(?![\d.万])/gi;
const joinedTrim = new RegExp([...MODEL_SEARCH_TRIMS].map(([base, trims]) => base + "(?=(?:" + trims.join("|") + ")(?![a-z0-9]))").join("|"), "gi");

function contextOf(kind: Kind, left: string, right: string): Context {
  // 括号常列出市场成员或排除项，例如“欧洲（含英国）”“销量（不含出口）”。
  left = left.replace(/\([^()]*(?:包括|含|除外)[^()]*\)/g, "");
  const expanded = left.replace(joinedTrim, "$& ");
  const named = models.filter(m => m.pattern.test(expanded));
  const context: Context = {};
  if (named.length === 1) context.车型 = named[0].modelName;
  const trim = left.match(/(?:标准版|长续航版|性能版|四驱版|两驱版|旗舰版|豪华版|(?<![a-z])(?:pro\s*max|ultra|max|plus|pro|gt)(?![a-z]))/gi)?.at(-1);
  if (trim) context.版本 = trim.toUpperCase().replace(/\s/g, "");
  if (kind === "车价") {
    const local = left.split(/[,、]/).at(-1)!;
    const label = local.match(/预售价?|指导价|权益价|补贴后(?:售价)?|优惠后(?:售价)?|限时(?:售价|价)|到手价|上市价|正式售价|pre[- ]?sale|msrp|首付|月供|定金|优惠价|优惠|降价|直降|售价|定价|车价|价格/gi)?.at(-1);
    if (/(?:降(?:价|低)?|下调|下降|低|便宜|优惠)(?:了|约|近|达)?\s*$/.test(local)) {
      context.金额用途 = "优惠金额";
      return context;
    }
    if (label) {
      context.金额用途 = /首付|月供|定金/.test(label) ? label : /^(优惠|降价|直降)$/.test(label) ? "优惠金额" : "车价";
      if (/预售|pre/i.test(label)) context.价格类型 = "预售";
      else if (/指导|msrp/i.test(label)) context.价格类型 = "指导价";
      else if (/上市|正式/.test(label)) context.价格类型 = "上市价";
      else if (/权益|补贴后|优惠后|限时|到手|优惠价/.test(label)) context.价格类型 = "优惠价";
    }
  } else if (kind === "数量") {
    const label = left.match(/(?:零售|批发|出口)(?:(?:汽车)?销量)?|交付|生产|产量|下线|召回|订单|销量|销售|售出|sales|sold|deliver(?:ed|ies|y)|retail|wholesale/gi)?.at(-1);
    if (label && /零售|批发|retail|wholesale/i.test(label)) {
      context.销售口径 = /零售|retail/i.test(label) ? "零售" : "批发";
      context.统计口径 = "销量";
    } else if (label) {
      context.统计口径 = /deliver/i.test(label) ? "交付" : /出口/.test(label) ? "出口"
        : /销量|销售|售出|sales|sold/i.test(label) ? "销量" : label === "产量" ? "生产" : label;
    }
    const year = left.match(/20\d\d年(?!款)/g)?.at(-1);
    if (year) context.年份 = year;
    const month = left.match(/(?<!\d)(1[0-2]|0?[1-9])月(?!度)/g)?.at(-1);
    if (month) context.月份 = month.replace(/^0/, "");
    if (/累计|年内|年初至今|前\s*\d+\s*个月|\d\s*[-~至]\s*\d+\s*月/.test(left)) context.统计周期 = "累计";
    else if (month || /单月|月销量|月交付/.test(left)) context.统计周期 = "单月";
    const market = left.match(/国内|中国|全球|海外|欧洲|美国|日本|英国|德国|澳大利亚/g)?.at(-1);
    if (market) context.市场 = market === "国内" ? "中国" : market;
  } else {
    const cycle = left.match(/CLTC|WLTP|WLTC|NEDC|EPA/gi)?.at(-1) ?? right.match(/^\s*[(\[]?\s*(CLTC|WLTP|WLTC|NEDC|EPA)/i)?.[1];
    if (cycle) context.工况 = cycle.toUpperCase();
    const power = left.match(/纯电|综合|满油满电/g)?.at(-1);
    if (power) context.动力 = power === "纯电" ? power : "综合";
  }
  return context;
}

function figures(text: string): Figure[] {
  const out: Figure[] = [];
  // 先合并合法的千分位，再按分句取证。同一句不同配置或月份的数字不能互相作证。
  const normalized = text.normalize("NFKC").replace(/(?<=\d),(?=\d{3}(?!\d))/g, "");
  for (const clause of normalized.split(/[;。!?\n]/)) {
    let previousEnd = 0;
    let start = 0;
    for (const m of clause.matchAll(quantity)) {
      const [, first, last, wan, unit, prefixPrice] = m;
      if (unit === "起" && !wan) continue;
      // “SU7 Max，售价…”保留前面的车型。已出现带单位的数后，下一款车从分隔符重新计。
      const boundary = clause.slice(previousEnd, m.index).search(/[,、/]/);
      if (previousEnd && boundary >= 0) start = previousEnd + boundary + 1;
      const left = clause.slice(Math.max(start, m.index - 48), m.index);
      previousEnd = m.index + m[0].length;
      const right = clause.slice(previousEnd, previousEnd + 20).split(",")[0]!;
      const kind = /^(?:公里|千米|km)$/i.test(unit) ? "续航" : !unit || /元|yuan|起/i.test(unit) ? "车价" : "数量";
      if (kind === "续航" && (!/续航|里程|满电|CLTC|WLTP|WLTC|NEDC|EPA|range/i.test(left + right)
        || /^\s*(?:\/\s*(?:h\b|小时|时)|每小时|时速)/i.test(right) || /时速|车速|速度|每小时/.test(left.slice(-7)))) continue;
      const context = contextOf(kind, left, right);
      // 省略“元”时需要明确的价格提示，防止把销量、粉丝或浏览次数当成车价。
      if (unit === "" && !context.金额用途 && !/RMB|CNY|人民币|¥/i.test(m[0]) &&
          !/^\s*[-~–—至到]\s*\d+(?:\.\d+)?\s*万元/.test(right)) continue;
      for (const digits of [first ?? prefixPrice, last]) {
        if (!digits) continue;
        const scale = wan ? 10_000 : 1;
        const value = Math.round(Number(digits) * scale * 100) / 100;
        const approx = /(?:约|近|大概|大约为|about|around)\s*$/i.test(left);
        const tolerance = approx ? Math.min(value * 0.02, scale * 0.5 * 10 ** -(digits.split(".")[1]?.length ?? 0)) : 0;
        out.push({ kind, value, tolerance, context, text: (left + m[0] + right).trim() });
      }
    }
  }
  return out;
}

export interface FigureIssue {
  field: string;
  kind: Kind;
  reason: string;
  copy: string;
  original: string | null;
}

export function checkFigures(copy: { title: string; summary: string | null; reason: string | null }, original: string): FigureIssue[] {
  const claims = Object.entries({ 标题: copy.title, 摘要: copy.summary, 推荐理由: copy.reason })
    .flatMap(([field, text]) => text ? figures(text).map(item => ({ field, ...item })) : []);
  if (!claims.length) return [];
  const source = figures(original);
  const issues: FigureIssue[] = [];
  for (const claim of claims) {
    const candidates = source.filter(f => f.kind === claim.kind);
    const matching = candidates.filter(f => Math.abs(f.value - claim.value) <= Math.max(f.tolerance, claim.tolerance));
    // 只在两边都明确给出口径时判冲突。对多车型、多版本对比，任一完整匹配即可。
    const conflict = (f: Figure) => (Object.keys(claim.context) as (keyof Context)[]).find(key =>
      f.context[key] && f.context[key] !== claim.context[key]);
    if (matching.some(f => !conflict(f))) continue;
    const closest = matching[0] ?? candidates.find(f => !conflict(f)) ?? candidates[0];
    const key = matching.length ? conflict(closest) : null;
    const reason = key ? key + "不一致" : !closest ? "文字材料不足，请核对原文或配图" : "原文未找到相同数值";
    if (!issues.some(i => i.field === claim.field && i.copy === claim.text && i.reason === reason)) {
      issues.push({ field: claim.field, kind: claim.kind, reason, copy: claim.text, original: closest?.text ?? null });
    }
  }
  return issues;
}
