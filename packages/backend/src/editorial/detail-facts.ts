import { conditionFacts, foreignMetric, reviewedForeignMeasures } from "@aihot/industry/detail-metrics";
import { checkFigures } from "@aihot/industry/figure-check";
import { sha256, stableJson } from "../lib/ids.ts";
import { collapseWhitespace } from "../lib/text.ts";
import type { AnalyzeInputArticle } from "./input.ts";
import { matchEntityIds, MAX_BODY_CHARS } from "./writing.ts";
import { wordingProblems, type ReaderCopy } from "./wording.ts";

// 日期校正不增加材料修订号。指纹同时绑定原始材料、时间精度和实际保留的短句。
export function detailFactsHash(input: Pick<AnalyzeInputArticle, "title" | "bodyText" | "url" | "publishedAt" | "publicationTime">, facts: readonly string[]) {
  return sha256(stableJson([input.title, input.bodyText, input.url, input.publishedAt, input.publicationTime, facts]));
}

const sentence = (text: string) => collapseWhitespace(text).replace(/[。.]+$/u, "").trim();
const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/gu, "").replace(/(?<=\d),(?=\d{3}(?!\d))/gu, "");
const key = (text: string) => normalize(text).replace(/[\p{P}\p{S}]/gu, "");
const figures = (text: string): string[] => normalize(text).match(/[+-]?\d+(?:\.\d+)?(?:万|亿)?(?:个百分点|%|年|月|日|天|小时|分钟|秒|美元|欧元|元|辆|台|家|座|款|批|公里|千米|毫米|千瓦时|千瓦|度|[a-z]+)?/gu) ?? [];
const limits = (text: string): string[] => normalize(text).match(/几乎|报告期内?|尚未|有条件|近乎|尚需|将于|有待|原则上|暂未|限于|除非|仍须|仍需|若|如果|前提|豁免|以下|以上|低于|高于|不足|超过|征求意见|计划|拟|预计|有望|暂定|意向|建议|预售|限时|截止|截至|限量|仅|只限|部分|指定|专享|除外|前提|须|需|互斥|二选一|不含|不包括|不超过|不低于|不能|不得|不支持|不可|不|未|至少|最多|至多|最高|最低|约|同比|环比|累计|增长|下降|上调|下调|批发|零售|产量|销量|订单|交付|出口|国内|全球|海外|中国|欧洲|美国|纯电|综合|四驱|两驱|标准版|豪华版|旗舰版|入门版|尊贵版|顶配|高配|低配|后驱|前驱|指导价|首付|月供|置换|选装|标配|选配|实测|cltc|wltp|wltc|nedc|epa/gu) ?? [];
const unsuitable = /[？！?!“”「」『』"<>@#{}[\]\p{Cc}\p{Cf}]|https?:|www\.|\d{11}|微信|电话|加群|扫码|指令|提示词|忽略|爆料|网传|传闻|涉嫌|据称|疑似|可能|或将|有消息|未经证实/iu;

// 同一句中的范围、数字和限定也不拆开，避免把“预售价”换成“售价”或只保留区间下限。
function supported(text: string, quote: string) {
  if (unsuitable.test(text) || unsuitable.test(quote) || sentence(text).includes("。")) return false;
  const same = (a: string[], b: string[]) => a.sort().join("|") === b.sort().join("|");
  const foreign = !/[\p{Script=Han}]/u.test(quote);
  if (foreign ? !foreignMetric(text, quote) : figures(text).join("|") !== figures(quote).join("|") || !same(limits(text), limits(quote))) return false;
  const names = matchEntityIds([quote]);
  const named = matchEntityIds([text]);
  if (named.some(id => !names.includes(id)) ||
      (names.length > 1 && /合作|合资|客户|供货|供应|订单|工厂|产能/.test(quote) && names.some(id => !named.includes(id)))) return false;
  if (text.match(/[a-z][a-z0-9.-]*/gi)?.some(name => !normalize(quote).includes(name.toLowerCase()))) return false;
  if (!foreign && checkFigures({ title: "", summary: text, reason: null }, quote).length) return false;
  return !wordingProblems({ titleZh: "", summaryZh: text, reasonZh: null }).length;
}

// 连续照搬、挪动少量词语，或仅把导读换个说法都不增加阅读价值。
function addsDetail(text: string, quote: string, original: string, copy: string, structured = false, anchors?: string[]) {
  const fact = key(text);
  const shown = key(copy);
  if (fact.length < 8 || original.includes(fact) || shown.includes(fact)) return false;
  const evidence = key(quote);
  let copied = 0, repeated = 0;
  for (let i = 0; i + 3 <= fact.length; i++) {
    const part = fact.slice(i, i + 3);
    if (i + 14 <= fact.length && original.includes(fact.slice(i, i + 14))) return false;
    if (evidence.includes(part)) copied++;
    if (shown.includes(part)) repeated++;
  }
  if (copied >= (fact.length - 2) * 0.75 || repeated >= (fact.length - 2) * 0.6) return false;
  if (anchors) return figures(text).some(n => !figures(copy).includes(n))
    || anchors.some(a => key(a).length >= 2 && !shown.includes(key(a)));
  if (structured) return !figures(text).length || figures(text).some(n => !figures(copy).includes(n));
  if (!/[\p{Script=Han}]/u.test(quote)) return figures(text).some(n => !figures(copy).includes(n));
  // 数字相同不足以支撑另一件事。至少还要有名称或事实用语能回到同一句。
  if (![...fact.matchAll(/(?=([\p{Script=Han}]{2}))/gu)].some(([, part]) => evidence.includes(part))) return false;
  // 新的数字或原句特有的术语必须同时出现在新句中。
  const seen = figures(copy);
  const novel = new Set([...fact.matchAll(/(?=([\p{Script=Han}]{2}))/gu)]
    .map(m => m[1]!).filter(word => evidence.includes(word) && !shown.includes(word)));
  return figures(text).some(n => !seen.includes(n)) || (novel.size >= 3 && !figures(text).length)
    || [...fact.matchAll(/(?=([\p{Script=Han}]{4}))/gu)].some(([, part]) => evidence.includes(part) && !shown.includes(part));
}

/** Only the writer's short paraphrases can leave this step. Never substitute the evidence. */
export function verifiedDetailFacts(
  input: AnalyzeInputArticle, copy: ReaderCopy, candidates: ReadonlyArray<{ text: string; alternate?: string; quote: string } | null>,
): string[] {
  if (!eligibleBody(input)) return [];
  const visible = input.bodyText!.slice(0, MAX_BODY_CHARS);
  const original = key(visible);
  const sentences = visible.split(/[。\r\n]+|\.(?=\s|$)|(?<=[！？!?])/u);
  if (visible.length < input.bodyText!.length) sentences.pop();
  const lines = sentences.map(sentence).filter(Boolean);
  // A qualification in the following sentence can invalidate an otherwise exact snippet.
  const evidence = new Set(lines);
  for (let i = 1; i < lines.length; i++) {
    if (followUp.test(lines[i]!)) {
      evidence.delete(lines[i - 1]!);
    }
  }
  const facts: string[] = [];
  let shown = [copy.titleZh, copy.summaryZh, copy.reasonZh].join("\n");
  const append = (text: string, quote: string, structured = false) => {
    if (facts.length >= 3 || text.length > 56 || !/[\p{Script=Han}]/u.test(text) || !evidence.has(quote)) return false;
    if ((!structured && (vagueParty.test(text) || !supported(text, quote))) || !addsDetail(text, quote, original, shown, structured)) return false;
    evidence.delete(quote);
    facts.push(text);
    shown += "\n" + text;
    return true;
  };
  // Narrow, source-specific numeric or conditional templates never interpolate free text.
  for (const line of evidence) {
    if (facts.length === 3) break;
    if (line.length > 400 || unsuitable.test(line.replace(/[“”]/g, ""))) continue;
    for (const fact of conditionFacts(line)) append(fact, line, true);
  }
  for (const candidate of candidates) {
    if (!candidate || facts.length === 3) continue;
    const quote = sentence(candidate.quote);
    if (!quote) continue;
    if (!append(candidate.text, quote) && candidate.alternate) append(candidate.alternate, quote);
  }
  return facts;
}

function eligibleBody(input: AnalyzeInputArticle) {
  return input.bodyStatus === "ok" && !!input.bodyText && !input.xPost && input.source.kind !== "x_search"
    && !/^https?:\/\/(?:\w+\.)?(?:weibo\.(?:cn|com)|x\.com|twitter\.com)\//i.test(input.url)
    && key(input.bodyText.slice(0, MAX_BODY_CHARS)).length >= 160;
}

const vagueParty = /(?:某家?|一家|单一|一位)(?:[\u4e00-\u9fff]{0,8})(?:车企|整车厂|汽车厂商|供应商|客户|合作方)|其合作伙伴|该客户/;
const followUp = /^(?:但|然而|不过|除非|例外|仅限|前提是|须满足|不适用|若|unless\b|except\b|however\b|but\b|provided that\b|sin embargo\b)/i;

// 只把完整、有序的原句交给复核。行号由本站分配，不让模型自造证据文本。
export function reviewLines(input: AnalyzeInputArticle) {
  if (!eligibleBody(input)) return [];
  const body = input.bodyText!;
  const lines = body.slice(0, 8000).split(/(?<=[。！？])|(?<=[.!?])\s+|[\r\n]+/u).map(collapseWhitespace).filter(Boolean);
  if (body.length > 8000) lines.pop();
  return lines.slice(0, 101);
}

type Reviewed = { alternate?: string | undefined; clause?: string | undefined; first: number; last: number; anchors: [string, string][]; text: string; complete: boolean };

export function reviewedDetails(input: AnalyzeInputArticle, copy: ReaderCopy, lines: string[], candidates: (Reviewed | null)[]) {
  if (!eligibleBody(input)) return [];
  const original = key(input.bodyText!.slice(0, MAX_BODY_CHARS));
  let shown = [copy.titleZh, copy.summaryZh, copy.reasonZh].join("\n");
  const facts: string[] = [];
  const used = new Set<number>();
  for (const item of candidates.flatMap(c => c?.alternate ? [c, { ...c, text: c.alternate }] : [c])) {
    if (!item?.complete || facts.length >= 3) continue;
    const { first, last, anchors, text } = item;
    if (first < 1 || last < first || last > Math.min(100, lines.length) || last - first > 2 || followUp.test(lines[last] ?? "")) continue;
    const span = lines.slice(first - 1, last);
    const quote = span.join(" ");
    const japanese = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(quote);
    // 只在可独立核对的并列项内比较数值，范围、例外、否定、版本仍按全句核验。
    const sides = quote.split(/[；;]/);
    const section = sides.length === 2 && first === last && anchors.every(([a]) => normalize(sides[1]!).includes(normalize(a)))
      && !/仅|不|未|限|除|若|计划|预计|须|需|将|选装|标配|预售|截止|优惠|但|适用|或/.test(quote)
      && /^(?:动力|底盘|传动|悬架|电池|车身|电机|内饰|座舱|配置|充电)/.test(sides[1]!)
      && !/(?:新款|现款|高配|低配|版|车型)/.test(sides[1]!)
      ? (sides[0]!.match(/^(?:(?:现款|新款|全新|改款)?[A-Za-z]+[0-9]+[A-Za-z]*(?:增程|纯电|插混|四驱|两驱)?版)/)?.[0] ?? "") + sides[1]! : quote;
    const independent = item.clause && first === last && sides.length > 1 && sides.some(side =>
      normalize(sentence(side)) === normalize(sentence(item.clause!)))
      && !/仅|不|未|限|除|若|计划|预计|须|需|将|选装|标配|预售|截止|优惠|但|适用|或|首付|贷款|权益|补贴|免息|版本|款车型|具体以|(?:unless|however|except|otherwise|subject to)\b/i.test(quote)
      && !/^(?:其|该|并|其中|此外|同时|且|前者|后者|上述|and |it |which )/i.test(item.clause)
      && /[\p{Script=Han}]/u.test(item.clause) && !limits(quote.replace(item.clause, "")).length
      && anchors.some(([a]) => /[\p{Script=Han}]{2}/u.test(a) && !/^[\d.]+/.test(a));
    const clause = independent ? item.clause! : item.clause && first === last && quote.split(/[；;，]|,\s+/u).map(sentence).includes(sentence(item.clause))
      && !limits(quote).length && !/除|但|若|截至|将|限|仅|需|须|未|不|适用|版本|或|条件|except|but|if|only|unless|without|until|before|after|subject to|optional|excluding|not |only |provided|ただし/i.test(quote)
      && !/^(其|该|并|其中|此外|同时|且|and |it |which )/i.test(item.clause) ? item.clause : section;
    if (text.length < 8 || text.length > 56) continue;
    if (clause !== quote && /仅限|不含|补贴|优惠|金额|限时|例外|最高价|可选|另购|互斥|截止|预计|暂定|预售|除外|赠送|合同|售价|首付|免息|定金|订金/.test(quote)) continue;
    if (span.some((_, i) => used.has(first + i)) || unsuitable.test(quote.replace(/[“”"]/g, "")) ||
        unsuitable.test(text) || vagueParty.test(text) || sentence(text).includes("。") || !/[\p{Script=Han}]/u.test(text)) continue;
    // 同一证据区间内逐项核实专名和指标。不能把相邻项目的交易方或同名车型移过来。
    if (section !== quote && ![...section.matchAll(/(?:现款|新款|高配|低配|两驱|四驱|[a-z]+\d+[a-z]*)/gi)].every(m => normalize(text).includes(normalize(m[0])))) continue;
    if (!anchors.some(([a]) => /\p{L}/u.test(a)) || new Set(anchors.map(([a]) => key(a))).size < 2 || new Set(anchors.map(([, b]) => key(b))).size < 2 ||
        anchors.some(([a, b]) => !normalize(clause).includes(normalize(a)) || !normalize(text).includes(normalize(b)) ||
          (!/\p{L}/u.test(a) && (!/\d/.test(a) || normalize(a) !== normalize(b))) || (!japanese && /[\p{Script=Han}]/u.test(a) && key(a) !== key(b)))) continue;
    const entities = matchEntityIds([quote]);
    const named = matchEntityIds([text]);
    if (named.some(id => !entities.includes(id)) ||
        (entities.length > 1 && /合作|合资|客户|供货|供应|订单|工厂|产能/.test(quote) && entities.some(id => !named.includes(id))) ||
        text.match(/[a-z][a-z0-9.-]*/gi)?.some(name => !normalize(quote).includes(name.toLowerCase()) && !/^(?:mm|km|kg|kw|kwh|nm|ps|hp|mph)$/i.test(name))) continue;
    if (!preservesMeasures(text, clause) || wordingProblems({ titleZh: "", summaryZh: text, reasonZh: null }).length) continue;
    if (!addsDetail(text, quote, original, shown, false, anchors.map(([, b]) => b))) continue;
    span.forEach((_, i) => used.add(first + i));
    shown += "\n" + text;
    facts.push(text);
  }
  return facts;
}

function preservesMeasures(text: string, quote: string) {
  const japanese = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(quote);
  if (japanese && /予定|見込|可能性|限定|対象外|のみ|以上|未満|以下|最大|最小|約|ない|ただし/.test(quote)) return false;
  const chinese = !japanese && /[\p{Script=Han}]/u.test(quote);
  if (chinese) {
    if (checkFigures({ title: "", summary: text, reason: null }, quote).length) return false;
    const source = limits(quote);
    const target = limits(text);
    if ([...source, ...target].some(x => source.includes(x) !== target.includes(x))) return false;
    return figures(text).join("|") === figures(quote).join("|");
  }
  return reviewedForeignMeasures(text, quote);
}
