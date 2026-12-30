import { measures } from "./quantity-evidence.ts";
// 将可逐项核对的外文指标映射到同一口径。没有足够锚点的句子不公开。
const anchors: [RegExp, RegExp][] = [
  [/\b(?:battery|batteries|batería)\b/i, /电池/],
  [/\b(?:charging|charger[s]?|recarga|cargadores?)\b/i, /充电/],
  [/\b(?:sales|sold|ventas)\b/i, /销量|销售|售出/],
  [/\bdeliver(?:y|ies|ed)\b/i, /交付/],
  [/\b(?:range|autonomía)\b/i, /续航/],
  [/\b(?:production|produced|manufactur\w+)\b/i, /生产|产量|制造/],
  [/\b(?:motor|engine)\b/i, /电机|发动机/],
  [/\b(?:power|potencia)\b/i, /功率/],
  [/\b(?:torque|drehmoment)\b/i, /扭矩/],
  [/\b(?:pay(?:ment)?|pago)\b/i, /支付|付款/],
  [/\b(?:export\w*)\b/i, /出口/],
  [/\b(?:recall\w*)\b/i, /召回/],
];
const qualifiers: [RegExp, RegExp][] = [
  [/\b(?:not|no|never|without|sin|nicht|kein)\b/i, /不|无|未/],
  [/\b(?:only|sole|único|solo|nur)\b/i, /仅|唯一|只/],
  [/\b(?:under|below|less than|menos de|unter)\b/i, /低于|不足|小于|少于/],
  [/\b(?:at least|or more|o más)\b/i, /至少|及以上|不低于/],
  [/\b(?:above|more than|over|más de)\b/i, /超过|高于/],
  [/\b(?:up to|at most|maximum of|hasta)\b/i, /最高|最多|上限/],
  [/\b(?:approx\w*|about|around|roughly|unos|rund|etwa|khoảng)\b/i, /约|大约/],
  [/\b(?:must|required|deberá\w*)\b/i, /须|必须|应当/],
  [/\b(?:plan\w*|expect\w*|scheduled|will|previsto)\b/i, /计划|拟|预计|将/],
  [/\b(?:fell|down|declin\w*|decreas\w*)\b/i, /降|下滑/],
  [/\b(?:rose|up by|grew|increas\w*)\b/i, /增长|上升|增加/],
  [/\b(?:year.on.year|year.over.year|yoy)\b/i, /同比/],
];
export function foreignMetric(text: string, quote: string) {
  if (/\b(?:unless|except|if|excluding|subject to|might|could|allegedly|million|billion|trillion|may|would|but|however)\b|[$€£¥]|\d,\d/i.test(quote)) return false;
  const amounts = (s: string) => (s.toLowerCase().match(/[+-]?\d+(?:\.\d+)?\s*(?:kwh|kw|km|nm|mm|mph|hp|%|万|亿|美元|元|公里|千瓦|吨|年|月|日)?/g) ?? []).map(x => x.replace(/\s/g, "")).join("|");
  if (!amounts(text) || amounts(text) !== amounts(quote)) return false;
  if (qualifiers.some(([raw, zh]) => raw.test(quote) !== zh.test(text))) return false;
  if (anchors.some(([raw, zh]) => zh.test(text) && !raw.test(quote))) return false;
  if (/(?:补贴|关税|免费|互斥|同享|截止|仅限|据称|取消|停止|未获|禁用|四驱|两驱|中国|国内|美国|欧洲|翻倍)/.test(text)) return false;
  if (/\b(?:free|excluding|exempt|until|before|after|requires?|limited to (?!a maximum)|optional|estimat\w*|reported\w*)\b/i.test(quote)) return false;
  const matches = anchors.filter(([raw, zh]) => raw.test(quote) && zh.test(text)).length;
  return matches >= 2 || (matches === 1 && /\d\s*(?:kwh|kw|km|nm|mm|mph|hp|%)/i.test(text));
}

// 只生成自有格式的事实，严限句式，不转发报道原句或拼接不同段落。
export function conditionFacts(line: string): string[] {
  const s = line.replace(/\s+/g, "");
  const procurement = /^(?:一家|某)头部车企(?:公开的信息显示|披露|表示)，(?:其)?采购数字化(?:转型)?后，采购周期平均缩短(\d+(?:\.\d+)?)%，竞价采购(?:整体)?效率提升(\d+(?:\.\d+)?)%以上$/.exec(s);
  if (procurement) return ["某头部车企披露数字化采购效果，平均周期缩短" + procurement[1] + "%，竞价效率提升至少" + procurement[2] + "%。"];
  const route = /^(?:El reglamento incluye|La obligación alcanza(?: incluso)? a) las estaciones situadas a menos de (tres|[1-9]) kilómetros por carretera (?:desde|de) (?:la salida más cercana de la red|una salida)$/i.exec(line);
  if (route) return ["报道所指沿线站点还包括距最近出口实际行车路程不足" + (route[1]!.toLowerCase() === "tres" ? "3" : route[1]) + "公里的站点。"];
  const isolation = !/未证实|并非|取消|不适用|仅限|已废止/.test(s) && /^(?:不过|但|然而)?，?若经风险评估认定残留(?:碰撞、倾倒等)?较高风险，仍须配套物理隔离或出入管制等额外防护措施$/.test(s.split("；").at(-1)!);
  if (isolation) return ["风险评估后若仍属高风险，现场仍须加设防护，可采取隔离或限制人员进出等措施。"];
  const cost = /^(?:据[^，。]{1,16}统计，)?(\d+)家A股汽车零部件公司(上半年|前三季度|一季度)合计营业收入约([\d.]+)亿元，同比增长约([\d.]+)%，合计归母净利润([\d.]+)亿元，同比下降约([\d.]+)%$/.exec(s);
  if (cost) return [cost[2] + "，" + cost[1] + "家A股汽车零部件企业合计营收同比约增" + cost[4] + "%，归母净利润同比约降" + cost[6] + "%。"];
  return [];
}

// 跨语种的二审仍单独比对含单位的完整数字序列、方向与限定。金额不作汇率或数量级换算。
export function reviewedForeignMeasures(text: string, quote: string) {
  if ((/\bbut\b/i.test(quote) && !/但|然而|不过/.test(text)) ||
      (/\bafter\b/i.test(quote) && (!/\bbut\b/i.test(quote) || !/但.{2,18}后(?!驱|排|轮|桥|轴)/u.test(text) || /\d/.test(quote)))) return false;
  if (/\b(?:unless|except|if|excluding|subject to|might|could|allegedly|million|billion|trillion|may|would|however|optional|until|before|estimated|reported)\b|[$€£¥]|\d,\d{3}\b/i.test(quote)) return false;
  const context = quote.replace(/\bunter (?:anderem|der Haube)\b/gi, "");
  const source = /[ơưđ]|\bkích thước\b/iu.test(quote) && /\bmm\b/i.test(quote)
    ? quote.replace(/(\d)\.(?=\d{3}\s*(?:mm|x|×))/gi, "$1") : quote;
  if (measures(text) !== measures(source) || qualifiers.some(([raw, zh]) => raw.test(context) !== zh.test(text))) return false;
  if (/补贴|免费|互斥|同享|截止|仅限|据称|取消|停止|未获|禁用|四驱|两驱|翻倍/.test(text)) return false;
  return !anchors.some(([raw, zh]) => zh.test(text) && !raw.test(quote) && /[a-z]{3,}\s+[a-z]{3,}/i.test(quote));
}
