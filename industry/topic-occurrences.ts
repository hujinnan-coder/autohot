// 仅供主题展示。用标题里可核对的动作、数值和时间补足已有归组，不推断隐藏的事实关系。
import { beijingDate } from "@aihot/contracts/time";
import { ENTITIES } from "./taxonomy.ts";

export interface OccurrenceReport {
  id: string;
  fact: number | null;
  revision: number;
  at: Date;
  title: string;
  model: string;
  brand: string;
  modelName: string;
}

const DAY = 86_400_000;
const issuers = Object.values(ENTITIES).map(e => e.name).filter(n => n.length >= 2);
const num = (n: string) => n === "首" || n === "一" ? 1 : n === "两" ? 2 : Number(n);
const count = (n: string, unit?: string) => Math.round(num(n) * (unit === "万" ? 10000 : 1));

/** 一稿只给一个具体动作。结果优先于同标题里作为背景的发布、价格和配置。 */
function signal(r: OccurrenceReport) {
  const t = r.title.normalize("NFKC").replace(/(?<=\d)\s+(?=\d)/g, "·").replace(/\s+|,(?=\d{3}(?:\D|$))/g, "");
  if (/全系亮相|探馆|车展巡礼|对比评测|复盘|选购|怎么选|值得买|谍照|疑似|辟谣|传闻|有望|或将|预测|预计|否认|澄清|回应|未达|并未|能否|盘点|汇总|[?]|海外|国外|美国|日本|欧洲|美元|欧元|港元|泰国|印尼|澳洲|马来西亚/.test(t)) return null;
  const version = t.match(/20\d\d款|第[一二三四五六七八九\d]+代|长轴(?:距)?版|限量版|纪念版|增程版|纯电版/)?.[0] ?? "";
  const hit = (action: string, detail: string, days = 3) =>
    ({ key: [action, detail, r.model, version].join("/"), action, days });

  // 不把“开启大定”当成订单成绩。量、指标、窗口必须同时匹配。
  const normalized = t.replace(/(首|一|两|\d+)(分钟|小时|天)(?:内)?(?:获|获得)?(?:超|超过|突破)?(\d+(?:\.\d+)?万?)(?:张|辆|台|个)?(大定|锁单|订单|小订|预订)/, "$1$2$4$3");
  const orders = normalized.match(/(首|一|两|\d+)(分钟|小时|天)(?:内)?(?:获|获得)?(大定|锁单|订单|小订|预订)(?:量|数)?(?:突破|超过|达到|达|超|破|为)?(\d+(?:\.\d+)?)(万)?/);
  if (orders) {
    const [, span, unit, metric, n, scale] = orders;
    const minutes = num(span!) * (unit === "天" ? 1440 : unit === "小时" ? 60 : 1);
    const phase = /预售|预订开启/.test(t) ? "预售" : "上市";
    return hit("订单", `${phase}:${metric}:${minutes}:${count(n!, scale)}`, 10);
  }
  const event = t.match(/(\d+月\d+日).{0,24}(?:试驾品鉴会|试驾活动)/);
  if (event) return hit("试驾活动", event[1]!);
  if (/试驾|测评|实测|实拍|探店|车主体验|静态体验/.test(t)) return null;
  if (/涨停|跌停/.test(t)) {
    const movement = t.match(/涨停|跌停/)![0];
    const names = issuers.filter(name => t.slice(0, t.indexOf(movement)).slice(-10).includes(name) && name !== r.brand);
    return names.length === 1 ? hit(movement, `${names[0]}:${beijingDate(r.at)}`) : null;
  }
  if (/高速|紧急避障/.test(t) && /高空落物|空投障碍|无人机.{0,5}(?:抛|投)/.test(t) && /避障|避让|躲避/.test(t)) {
    return hit("高速落物避障", "", 2);
  }
  if (/首批车主.{0,4}交[付车]|首批交付|开启(?:全国)?(?:大规模|规模|批量)交付|(?:今天|今日)交车|上市(?:次日|即).{0,3}交付/.test(t)
      && !/将|计划|预告|下月|首批交付时间/.test(t)) return hit("首交", "", 2);
  const benefit = t.match(/老车主.{0,8}(?:减|便宜)(两|\d+(?:\.\d+)?)万元?/);
  if (benefit) return hit("老车主减免", String(num(benefit[1]!)));

  // 品牌与单车、销量与交付各自计数。多组统计优先取明确指出单车的那组。
  const totals = [...t.matchAll(/累计(交付|销量|销售|卖出)(?:量)?(?:突破|超过|已超|达|超|破|约)?(\d+(?:\.\d+)?)(万|辆|台)/g)];
  if (totals.length && !/开启预售/.test(t)) {
    const name = r.modelName.split(/\s+/).at(-1)!.toLowerCase();
    const model = totals.find(x => {
      const before = t.slice(0, x.index).toLowerCase();
      return before.endsWith(name) || (before.includes(name) && /前[两三\d]代$/.test(before));
    });
    const total = model ?? totals.find(x => t.slice(0, x.index).replace(/(?:品牌|全系|汽车|上市|公布)$/, "").endsWith(r.brand));
    if (!total) return null;
    return hit("累计", `${model ? "车型" : "品牌"}:${total[1] === "交付" ? "交付" : "销售"}:${count(total[2]!, total[3])}`);
  }
  const teaser = t.match(/将于(\d+月\d+日)(?:正式)?开启预售/);
  if (teaser) return hit("预告预售", teaser[1]!, 7);
  if (/将于|即将|明日|明天|预告|下周|有望|开启小[订定]|交付|大定.{0,5}\d+台/.test(t)) return null;
  const price = t.match(/(?:起售(?:价格?)?|(?:预)?售价|售|定价|报)?(\d+\.\d{1,2})万元?(?:起|至|-|~|—)/)
    ?? t.match(/起售价(?:为)?(\d+\.\d{1,2})万元?/);
  if (price && /开启预售|正式预售/.test(t)) return hit("预售", String(num(price[1]!)), 7);
  if (price && /上市/.test(t) && !/预售|\d+月\d+日上市|降至|上调|下调至|限时|优惠|补贴|调价/.test(t)) {
    return hit("上市", String(num(price[1]!)), 7);
  }
  const show = t.match(/([\p{Script=Han}]{2})(?:国际)?(?:车展|汽车展览会)/u);
  if (show && /首秀|亮相/.test(t) && !/体验|开启预售|预售\d|上市发售|上市,售价|排队|人气/.test(t)) return hit("车展亮相", show[1]!, 10);
  return null;
}

// 每个动作按首篇划定窗口，不允许连续转载把时间无限延长。原事实里证据最多的
// 动作保留原键；只移动有直接证据的稿件，混合稿不能把两组的其他稿件连在一起。
export function occurrenceChanges(reports: OccurrenceReport[]) {
  interface Cluster { start: number; hint: NonNullable<ReturnType<typeof signal>>; reports: OccurrenceReport[] }
  const clusters = new Map<string, Cluster>();
  const groups: Cluster[] = [];
  const votes = new Map<number, Map<string, number>>();
  const fallingObjectTests = new Map<number, Cluster["hint"]>();
  const classified = reports.map(r => {
    const hint = signal(r);
    if (r.fact !== null && hint?.action === "高速落物避障") fallingObjectTests.set(r.fact, hint);
    return { r, hint };
  });
  for (const entry of classified) {
    const { r } = entry;
    let { hint } = entry;
    // 只有已归入同一项落物测试的简写，才允许省略场景。独立的避障演示不据此合并。
    if (!hint && r.fact !== null && /演示.{0,8}连续两次紧急避障/.test(r.title)) {
      const test = fallingObjectTests.get(r.fact);
      if (test?.key.includes("/" + r.model + "/")) hint = test;
    }
    if (!hint) continue;
    let group = clusters.get(hint.key);
    if (!group || r.at.getTime() - group.start > hint.days * DAY) {
      group = { start: r.at.getTime(), hint, reports: [] };
      groups.push(group);
      clusters.set(hint.key, group);
    }
    group.reports.push(r);
    if (r.fact !== null) {
      const choices = votes.get(r.fact) ?? new Map<string, number>();
      choices.set(hint.key, (choices.get(hint.key) ?? 0) + 1);
      votes.set(r.fact, choices);
    }
  }
  const main = new Map([...votes].map(([fact, choices]) => [fact, [...choices].sort((a, b) => b[1] - a[1])[0]![0]]));
  const changes: { id: string; revision: number; fact: number | null; target: string }[] = [];
  for (const group of groups) {
    const rows = group.reports;
    const { hint } = group;
    const owners = new Map<number, number>();
    for (const { fact } of rows) {
      if (fact !== null && main.get(fact) === hint.key) owners.set(fact, (owners.get(fact) ?? 0) + 1);
    }
    const owner = [...owners].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
    for (const { id, fact, revision } of rows) {
      if (owner === fact || (owner === undefined && rows.length === 1 && fact === null)) continue;
      // 同一发布可能有多档价格。一篇报道引用另一档价格不足以拆开同一次发布。
      const primary = fact !== null && main.get(fact);
      if (primary && primary !== hint.key && ["预售", "上市"].includes(hint.action) && primary.startsWith(hint.action + "/")) continue;
      changes.push({ id, revision, fact, target: owner === undefined ? `t:${rows[0]!.id}` : `f:${owner}` });
    }
  }
  return changes;
}
