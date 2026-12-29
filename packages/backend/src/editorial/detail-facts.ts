import { conditionFacts, foreignMetric } from "@aihot/industry/detail-metrics";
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
const limits = (text: string) => normalize(text).match(/除非|仍须|仍需|若|如果|前提|豁免|以下|以上|低于|高于|不足|超过|征求意见|计划|拟|预计|有望|暂定|意向|建议|预售|限时|截止|截至|限量|仅|只限|部分|指定|专享|除外|前提|须|需|互斥|二选一|不含|不包括|不超过|不低于|不能|不得|不支持|不可|不|未|至少|最多|至多|最高|最低|约|同比|环比|累计|增长|下降|上调|下调|批发|零售|产量|销量|订单|交付|出口|国内|全球|海外|中国|欧洲|美国|纯电|综合|四驱|两驱|标准版|豪华版|旗舰版|入门版|尊贵版|顶配|高配|低配|后驱|前驱|指导价|首付|月供|置换|选装|标配|选配|实测|cltc|wltp|wltc|nedc|epa/gu) ?? [];
const unsuitable = /[？！?!“”「」『』"<>@#{}[\]\p{Cc}\p{Cf}]|https?:|www\.|\d{11}|微信|电话|加群|扫码|指令|提示词|忽略|爆料|网传|传闻|涉嫌|据称|疑似|可能|或将|有消息|未经证实/iu;

// 同一句中的范围、数字和限定也不拆开，避免把“预售价”换成“售价”或只保留区间下限。
function supported(text: string, quote: string) {
  if (unsuitable.test(text) || unsuitable.test(quote) || sentence(text).includes("。")) return false;
  const same = (a: string[], b: string[]) => a.sort().join("|") === b.sort().join("|");
  const foreign = !/[\p{Script=Han}]/u.test(quote);
  if (foreign ? !foreignMetric(text, quote) : figures(text).join("|") !== figures(quote).join("|") || !same(limits(text), limits(quote))) return false;
  const names = matchEntityIds([quote]);
  if (matchEntityIds([text]).some(id => !names.includes(id))) return false;
  if (text.match(/[a-z][a-z0-9.-]*/gi)?.some(name => !normalize(quote).includes(name.toLowerCase()))) return false;
  if (!foreign && checkFigures({ title: "", summary: text, reason: null }, quote).length) return false;
  return !wordingProblems({ titleZh: "", summaryZh: text, reasonZh: null }).length;
}

// 连续照搬、挪动少量词语，或仅把导读换个说法都不增加阅读价值。
function addsDetail(text: string, quote: string, original: string, copy: string, structured = false) {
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
  if (input.bodyStatus !== "ok" || !input.bodyText || input.xPost
      || input.source.kind === "x_search" || /^https?:\/\/(?:\w+\.)?(?:weibo\.(?:cn|com)|x\.com|twitter\.com)\//i.test(input.url)) return [];
  const visible = input.bodyText.slice(0, MAX_BODY_CHARS);
  const original = key(visible);
  if (original.length < 160) return [];
  const sentences = visible.split(/[。\r\n]+|\.(?=\s|$)|(?<=[！？!?])/u);
  if (visible.length < input.bodyText.length) sentences.pop();
  const lines = sentences.map(sentence).filter(Boolean);
  // A qualification in the following sentence can invalidate an otherwise exact snippet.
  const evidence = new Set(lines);
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:但|然而|不过|除非|例外|仅限|前提是|须满足|不适用|若|unless\b|except\b|however\b|but\b|provided that\b|sin embargo\b)/i.test(lines[i]!)) {
      evidence.delete(lines[i - 1]!);
    }
  }
  const facts: string[] = [];
  let shown = [copy.titleZh, copy.summaryZh, copy.reasonZh].join("\n");
  const append = (text: string, quote: string, structured = false) => {
    if (facts.length >= 3 || text.length > 56 || !/[\p{Script=Han}]/u.test(text) || !evidence.has(quote)) return false;
    if ((!structured && !supported(text, quote)) || !addsDetail(text, quote, original, shown, structured)) return false;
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
