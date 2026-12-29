// 新稿归组与主题历史纠偏使用同一套事实证据。
import { beijingDate } from "@aihot/contracts/time";
import { ENTITIES } from "./taxonomy.ts";
import { namedModels, structuredEvidence, type Hint } from "./occurrence-evidence.ts";
import { launchOffer, reportFocus } from "./report-focus.ts";

export interface OccurrenceReport {
  id: string;
  fact: number | null;
  revision: number;
  at: Date;
  title: string;
  model: string;
  brand: string;
  modelName: string;
  summary?: string | null;
  multiple?: boolean;
  legacyAnalysis?: number | null;
}

const DAY = 86_400_000;
const issuers = Object.values(ENTITIES).map(e => e.name).filter(n => n.length >= 2);
const num = (n: string) => n === "首" || n === "一" ? 1 : n === "两" ? 2 : Number(n);
const count = (n: string, unit?: string) => Math.round(num(n) * (unit === "万" ? 10000 : 1));

/** 一稿只给一个具体动作。结果优先于同标题里作为背景的发布、价格和配置。 */
type Headline = Omit<OccurrenceReport, "id" | "fact" | "revision">;
function signal(r: Headline, named = namedModels(r.title)): Hint | null {
  const evidence = structuredEvidence(r.title, r.summary, !!r.multiple, named);
  if (evidence || r.multiple) return evidence;
  const t = r.title.normalize("NFKC").replace(/(?<=\d)\s+(?=\d)/g, "·").replace(/\s+|,(?=\d{3}(?:\D|$))/g, "");
  if (/全系亮相|探馆|车展巡礼|对比评测|复盘|选购|怎么选|值得买|谍照|疑似|辟谣|传闻|有望|或将|预测|预计|否认|澄清|回应|未达|并未|能否|盘点|汇总|[?]|海外|国外|美国|日本|欧洲|美元|欧元|港元|泰国|印尼|澳洲|马来西亚/.test(t)) return null;
  const version = t.match(/20\d\d款|第[一二三四五六七八九\d]+代|长轴(?:距)?版|限量版|纪念版|增程版|纯电版/)?.[0] ?? "";
  const hit = (action: string, detail: string, days = 3) =>
    ({ key: [action, detail, r.model, version].join("/"), action, days, detail });

  // 不把“开启大定”当成订单成绩。量、指标、窗口必须同时匹配。
  const normalized = t.replace(/(首|一|两|\d+)(分钟|小时|天)(?:内)?(?:获|获得)?(?:超|超过|突破)?(\d+(?:\.\d+)?万?)(?:张|辆|台|个)?(大定|锁单|订单|小订|预订)/, "$1$2$4$3");
  const orders = normalized.match(/(首|一|两|\d+)(分钟|小时|天)(?:内)?(?:获|获得)?(大定|锁单|订单|小订|预订)(?:量|数)?(?:突破|超过|达到|达|超|破|为)?(\d+(?:\.\d+)?)(万)?/);
  if (orders && !/预计|预告|明日|有望|目标|预测|拟于/.test(t)) {
    const [, span, unit, metric, n, scale] = orders;
    const minutes = num(span!) * (unit === "天" ? 1440 : unit === "小时" ? 60 : 1);
    const phase = /预售|预订开启/.test(t) ? "预售" : "上市";
    const trim = t.match(/(?:ultra|pro(?:max)?|max|plus|gt)(?=上市|预售|首|\d+小时)/i)?.[0].toLowerCase() ?? "";
    return { ...hit("订单", `${phase}:${trim}:${metric}:${minutes}:${count(n!, scale)}`, 10), exact: true };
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
  const offer = launchOffer(t);
  if (offer) return hit("上市", offer, 3);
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

type Report = { title: string; summary: string | null; at: Date | null };
function observation(report: Report) {
  const named = namedModels(report.title);
  if (!report.at || !named.length) return null;
  const hint = signal({ ...named[0]!, ...report, at: report.at, multiple: named.length > 1 }, named);
  return hint && { hint, at: report.at, model: named[0]!.model };
}

// 不以不相似推断不同。只有明确的进度或统计口径冲突才否决合并。
const stages = [
  ["预告预售", "预售", "上市", "订单", "首交"],
  ["新车申报", "减税目录", "续航披露"],
  ["下线", "首月交付", "月销量", "累计"],
];
// 未建车型主题也能比对的短期公告。主体必须直接修饰动作，摘要只补标题里缺少的同一组数字。
function notice(r: Report) {
  if (!r.at || r.title.length > 180) return;
  const t = r.title.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
  if (/回应|否认|澄清|投诉|维权|事故|试驾体验|测评|实测|实拍|盘点|对比|汇总|延期|调整|追加|新增|再次|提价|降价|涨价|取消|传闻|预计|猜测|或将|[?]/.test(t)) return;
  const model = t.match(/^([\p{Script=Han}]{2,8}[a-z]{1,6}\d{1,4}[a-z]{0,6})/u);
  if (!model) return;
  const tail = t.slice(model[0].length);
  const key = (action: string, detail: string) => [model[1], action, detail].join("/");
  if (/^(?:纯电)?续航首测直播/.test(tail) && !/正在|开播中|结束|实况|完成|成绩|达成|途中|结果|实绩|已开播/.test(t)) {
    const route = tail.match(/(?:挑战|:)([\p{Script=Han}]{2,5}?)[-–—至]([\p{Script=Han}]{2,5})全程0补能/u);
    const s = (r.summary ?? "").slice(0, 110).normalize("NFKC").replace(/\s+/g, "");
    const when = s.match(/(?:定档|定于|将于)(\d{1,2}月\d{1,2}日\d{1,2}:\d{2})/);
    const date = t.match(/\d{1,2}月\d{1,2}日/);
    if (route && when && (!date || when[1]!.startsWith(date[0])) && !/取消|延期|改期|结束|已完成|已开播/.test(s)) {
      return key(tail.split("直播")[0]!, route[1] + "/" + route[2] + "/" + when[1]);
    }
  }
  const orders = tail.match(/^上市首月(大定|锁单|订单)(?:量)?(?:突破|超过|达到|达|超|破|为)?(\d+(?:\.\d+)?)(万)?(?:辆|台|张|个)(?:[,。:]|$)/);
  if (orders && !/预售|交付|退订|退单|转化|累计|\d+天|售罄|售空|同步|开启|另行|下线|\d+小时|首批/.test(t)) {
    return key("上市首月" + orders[1], String(count(orders[2]!, orders[3])));
  }
  const price = tail.match(/^(?:正式|全球)?上市[,：:]?(限时先享价|限时售价|官方指导价|售价)(?:为|区间为)?(\d+\.\d{1,2})万?元?(?:至|-|~|—)(\d+\.\d{1,2})万元?$/);
  if (price && Number(price[2]) < Number(price[3])) return key(price[1]!, price[2] + "-" + price[3]);
  const arrival = tail.match(/^(纯电版|增程版)?首批(纯电版|增程版)?试驾车(?:已)?到店/);
  if (arrival && !/交付|将于|即将|计划|明日|开启预售/.test(t)) {
    const coverage = (s: string) => s.match(/(\d+)城[,、]?(\d+)家(?:门店|店)/);
    const area = coverage(t) ?? coverage((r.summary ?? "").slice(0, 100).normalize("NFKC").replace(/\s+/g, ""));
    if (area && t.match(/(\d+)家/)?.[1] === area[2]) return key("首批试驾车" + (arrival[1] ?? arrival[2] ?? ""), area[1] + "/" + area[2]);
  }
}

// 同日披露的战略合作与股权认购可属同一事件，但签约本身不能代表一笔交易。
function agreement(r: Report) {
  if (!/认购|投资|入股|增持|战略合作/.test(r.title)) return;
  const t = r.title.replace(/\s+/g, "");
  const text = t + "。" + (r.summary ?? "").replace(/\s+/g, "");
  if (/传闻|辟谣|否认|澄清|回应|解读/.test(t)) return;
  if (/认购|投资|入股|增持/.test(t) && /认购|配发|认股权证/.test(text)
      && /每股\d|\d(?:万|亿)?股|\d(?:万|亿)(?:港元|美元|元)/.test(text)) return "股权认购";
  if (!/投资|出资|融资/.test(t) && /战略合作(?:框架)?协议/.test(t) && /签订|签署|订立|达成/.test(t)
      && !/认购|配发|认股权证|入股|增持|股权投资/.test(text)) return "合作签约";
}

// 比价稿里的参照车型不是被报道的车型。缺少共同型号和上市动作时，不能据此认定是一场发布。
function priceComparison(r: Report) {
  if (!/售价|价格|起价|便宜|低于/.test(r.title)) return;
  const text = (r.title + "。" + (r.summary ?? "")).normalize("NFKC").toLowerCase().replace(/\s+/g, "");
  if (/上市|推出|发布|开售/.test(text)) {
    const model = text.match(/(?:上市|推出|发布|开售)[^。]{0,12}?([a-z]{1,8}-?\d{2,4}[a-z]*)(?!\d)/);
    if (model && /(?:起售|售价|定价|起价)[^。]{0,6}\d/.test(text)) return { model: model[1]!, text };
  } else if (/(?:不到|低于|不及|仅为).{1,32}(?:一半|[一二三四五六七八九]成)/.test(text)) {
    return { model: null, text };
  }
}

// 预告中也会出现“发布”“开启”。仅当主标题明确指向升级，才用首句核实是否已实施。
function rollout(r: Report) {
  if (!/(?<![a-z])OTA(?![a-z])|推送|软件升级|版本更新/i.test(r.title)) return;
  const title = r.title.replace(/\s+/g, "");
  const lead = (r.summary ?? "").split(/[。！？]/, 1)[0]!.replace(/\s+/g, "");
  if (/辟谣|否认|澄清|暂停|延期|取消|回滚|此前|曾经/.test(title)) return;
  const future = /(?:将于|将在|将迎|将发布|将推送|即将|预计|有望|计划|拟于|定档|预告|将开启|将开始)/;
  const live = /正式发布|已(?:于.{0,10})?(?:开启|推送|发布|上线)|现已|今日起|开始向.{0,12}推送/;
  if (future.test(title) && !live.test(title) && !live.test(lead)) return "预告";
  if (!future.test(title) && !future.test(lead) && !/消息称|据悉|爆料|传闻/.test(title)
      && (live.test(title) || live.test(lead)) && /开启OTA|开始推送|已推送|启动推送|正式推送|已上线|已开启/i.test(title + "。" + lead)) return "实发";
}

export function compareOccurrence(query: Report) {
  const a = observation(query);
  const announcement = notice(query);
  const deal = agreement(query);
  const price = priceComparison(query);
  const phase = rollout(query);
  return (candidate: Report): "same" | "different" | undefined => {
    const otherPhase = phase && rollout(candidate);
    if (otherPhase && otherPhase !== phase) return "different";
    const peer = price && priceComparison(candidate);
    if (price?.model && peer?.model === null && !peer.text.includes(price.model)) return "different";
    if (peer?.model && price?.model === null && !price.text.includes(peer.model)) return "different";
    const other = deal && agreement(candidate);
    if (other && other !== deal) return "different";
    if (announcement && candidate.at && Math.abs(+query.at! - +candidate.at) <= 2 * DAY && notice(candidate) === announcement) return "same";
    const b = a && observation(candidate);
    if (!a || !b || a.model !== b.model) return;
    const x = a.hint, y = b.hint;
    if (x.year && y.year && x.year !== y.year) return "different";
    if (x.key === y.key) {
      if (x.exact && y.exact && Math.abs(+a.at - +b.at) <= x.days * DAY) return "same";
      return;
    }
    if (x.action === y.action) {
      if (x.action === "新车申报" && (!x.issue || !y.issue || x.issue === y.issue)) return;
      if (["订单", "累计"].includes(x.action) && x.detail === y.detail) return;
      if (["订单", "累计", "下线", "首月交付", "月销量", "夺冠范围", "交期", "年检报告", "新车申报", "减税目录", "续航披露"].includes(x.action)) return "different";
    } else if (stages.some(group => group.includes(x.action) && group.includes(y.action))) {
      if ([x.action, y.action].every(k => k === "减税目录" || k === "续航披露")) return;
      return "different";
    }
  };
}

// 每个动作按首篇划定窗口，不允许连续转载把时间无限延长。原事实里证据最多的
// 动作保留原键；只移动有直接证据的稿件，混合稿不能把两组的其他稿件连在一起。
export function occurrenceChanges(reports: OccurrenceReport[]) {
  interface Cluster { start: number; years: Set<string>; hint: NonNullable<ReturnType<typeof signal>>; reports: OccurrenceReport[] }
  const clusters = new Map<string, Cluster>();
  const groups: Cluster[] = [];
  const votes = new Map<number, Map<string, number>>();
  const batches = new Map<number, Set<string>>();
  const legacy: { r: OccurrenceReport; hint: Hint }[] = [];
  const fallingObjectTests = new Map<number, Cluster["hint"]>();
  const classified = reports.map(r => {
    const hint = signal(r);
    // Old composite labels cannot found, enlarge or decide a cluster.
    if (r.legacyAnalysis) {
      if (!r.multiple && hint && r.fact === null && reportFocus(r.title, r.summary ?? "") === hint.action) {
        legacy.push({ r, hint });
      }
      return { r, hint: null };
    }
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
      group = { start: r.at.getTime(), hint, reports: [], years: new Set() };
      groups.push(group);
      clusters.set(hint.key, group);
    }
    group.reports.push(r);
    if (hint.year) group.years.add(hint.year);
    if (r.fact !== null) {
      if (hint.issue) {
        const issues = batches.get(r.fact) ?? new Set();
        issues.add(hint.issue);
        batches.set(r.fact, issues);
      }
      const choices = votes.get(r.fact) ?? new Map<string, number>();
      choices.set(hint.key, (choices.get(hint.key) ?? 0) + 1);
      votes.set(r.fact, choices);
    }
  }
  const main = new Map([...votes].map(([fact, choices]) => [fact, [...choices].sort((a, b) => b[1] - a[1])[0]![0]]));
  type Change = Pick<OccurrenceReport, "id" | "revision" | "fact" | "legacyAnalysis"> & {
    target: string; witness?: string; witnessRevision?: number; witnessFact?: number;
  };
  const changes: Change[] = [];
  const pending = new Set(legacy.map(({ hint }) => hint.key));
  type Anchor = { start: number; end: number; years: Set<string>; witness: OccurrenceReport; target: string };
  const anchors = new Map<string, Anchor[]>();
  for (const group of groups) {
    const rows = group.reports;
    const { hint } = group;
    if (group.years.size > 1) continue;
    const owners = new Map<number, number>();
    for (const { fact } of rows) {
      if (fact === null) continue;
      const primary = main.get(fact)!;
      // 同一份减税目录也会被写成续航披露。只让已经刊出同一组电量和里程的事实接收补充。
      if (primary === hint.key || (hint.action === "续航披露" && primary.startsWith("减税目录/"))) {
        owners.set(fact, (owners.get(fact) ?? 0) + 1);
      }
    }
    if (hint.action === "新车申报" && !hint.issue && (owners.size !== 1 || [...owners.keys()].some(id => (batches.get(id)?.size ?? 0) > 1))) continue;
    if (hint.action === "续航披露" && owners.size > 1) continue;
    const owner = [...owners].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
    const target = owner === undefined ? `t:${rows[0]!.id}` : `f:${owner}`;
    const begin = changes.length;
    for (const { id, fact, revision } of rows) {
      if (owner === fact || (owner === undefined && rows.length === 1 && fact === null)) continue;
      // 同一发布可能有多档价格。一篇报道引用另一档价格不足以拆开同一次发布。
      const primary = fact !== null && main.get(fact);
      // 缺少批次的申报仍服从已有归属。续航与购置税可能同源，不能仅凭措辞拆开。
      if (primary && hint.action === "新车申报" && primary.startsWith("新车申报/") &&
          (!hint.issue || (batches.get(fact!)?.size ?? 0) <= 1)) continue;
      if (primary && ((hint.action === "减税目录" && primary.startsWith("续航披露/")) ||
          (hint.action === "续航披露" && primary.startsWith("减税目录/"))) && owner === undefined) continue;
      if (primary && primary !== hint.key && ["预售", "上市"].includes(hint.action) && primary.startsWith(hint.action + "/")) continue;
      changes.push({ id, revision, fact, target });
    }
    if (!pending.has(hint.key)) continue;
    // 先结算普通稿。若同一结果仍落在不同卡，或只有无归属的稿件，就不补入。
    const moved = new Set(changes.slice(begin).map(c => c.id));
    if (rows.some(r => r.fact !== owner && !moved.has(r.id))) continue;
    const witness = owner === undefined ? rows[0]! : rows.find(r => r.fact === owner)!;
    if (witness.fact === null || (owner === undefined && rows.length < 2)) continue;
    const list = anchors.get(hint.key) ?? [];
    list.push({ start: group.start, end: +rows.at(-1)!.at, years: group.years, witness, target });
    anchors.set(hint.key, list);
  }
  // 两个列表都按时间递增，游标只往前走。旧稿不能把两个窗口串起来。
  const cursors = new Map<string, number>();
  for (const { r, hint } of legacy) {
    const list = anchors.get(hint.key);
    if (!list) continue;
    let i = cursors.get(hint.key) ?? 0;
    const window = hint.days * DAY;
    while (i < list.length && +r.at - list[i]!.start > window) i++;
    cursors.set(hint.key, i);
    const anchor = list[i];
    if (!anchor || anchor.end - +r.at > window || (list[i + 1] && list[i + 1]!.end - +r.at <= window)) continue;
    if (hint.year && anchor.years.size && !anchor.years.has(hint.year)) continue;
    const { witness, target } = anchor;
    changes.push({ id: r.id, revision: r.revision, fact: null, target, legacyAnalysis: r.legacyAnalysis,
      witness: witness.id, witnessRevision: witness.revision, witnessFact: witness.fact! });
  }
  return changes;
}
