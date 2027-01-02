import { currencyCopy, measures, needsOfferReview, offerScope, offerDeadlines } from "@aihot/industry/quantity-evidence";
// The judging and writing steps (editorial/analyze.ts): the prefilter decides relevance, two scores
// against the source's threshold (its tier's, raised by its class) decide 精选, selected and near-selected items are written by the content
// understanding and the rest by the title/summary translation, a structure step gives the category,
// subjects and fact. Material with only a feed summary has its page fetched first.
import { gate, pointModels, Reply, stub, tag } from "./setup.ts";
import { analysisStep, SELECTING_SCORE, type AnalysisStep } from "./analysis-steps.ts";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { analyzeArticle, buildMaterial, inScoreControl, loadAnalyzeInput, normalizeAnalysis, normalizeStructure, runAnalysis, scoresSelect, selectionThreshold, StructureSchema, type AnalysisRun, type AnalyzeInputArticle, UNDERSTAND_FLOOR } from "@aihot/backend/editorial/analyze";
import { createSource, updateSource } from "@aihot/backend/admin/sources";
import { groupArticle } from "@aihot/backend/events/group";
import { processArticle, queueProcessing } from "@aihot/backend/jobs/content";
import { ModelOutputError } from "@aihot/backend/providers/receipts";
import { isPoolEligible } from "@aihot/backend/publication/rules";
import { getBoss, QUEUES, stopBoss } from "@aihot/backend/jobs/queue";
import { compactAnswerFirstSummary, enforceIdentity, MAX_BODY_CHARS, parseTranslateOutput, prefilterUser, understandUser } from "@aihot/backend/editorial/writing";
import { detailFactsHash, verifiedDetailFacts, reviewLines, reviewedDetails } from "@aihot/backend/editorial/detail-facts";
import { READER_WORDING } from "@aihot/industry/wording";
import { SELECTION } from "@aihot/industry/selection";
import { ITEM_TYPES } from "@aihot/industry/taxonomy";
import { parseSelectionGoldJsonl } from "../scripts/eval-selection-core.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const T = tag();
const SOURCE = `test-analyze-${T}`;
const X_SOURCE = `test-analyze-x-${T}`;
const CLASSED_SOURCE = `test-analyze-classed-${T}`;
const FOREIGN_X_SOURCE = `test-analyze-foreign-x-${T}`;

interface Req { step: AnalysisStep; marker: string; user: string }
const requests: Req[] = [];
const invalidStructures: Record<string, object> = {
  MISSING_SCOPE: { fact: null },
  INVALID_SCOPE: { scope: "partial", fact: null },
  MISSING_FACT: { scope: "unknown" },
  INVALID_FACT: { scope: "unknown", fact: "a title" },
};
const MARKERS = ["RECHECK", "EXTRAS", "DETAIL_OK", "DETAIL_BAD", "PRICE_TRIM", "CLEAR", "RESCUE", "LOW", "ALONE", "UNDER", "DRAWN", "OFFTOPIC", "BARE", "VAGUE", "THIN", "SENSITIVE", "推文", "WORDY", "REFUSAL", "RENUMBER", "UNMENDED", "ECOSYS", "BAD_STRUCT", "INSUFFICIENT", ...Object.keys(invalidStructures)];
const delivery = { text: "四驱版计划于 9 月开始交付。", quote: "按照目前的计划，四驱版车型的交付工作将从9月开始。" };
const service = { text: "本轮全国新增38家售后服务网点。", quote: "公司本轮在全国范围增设的售后服务网点共计38家。" };
// The scores sit a few points around the pack's T1 threshold and understand floor, so each case means
// the same after a site recalibrates them: selected when the two add up to 2 × T1, written like a
// selected item when they add up to more than 2 × FLOOR, translated otherwise.
const T1 = selectionThreshold({ tier: "T1" })!;
const T2 = selectionThreshold({ tier: "T2" })!;
const FLOOR = UNDERSTAND_FLOOR;
// A pack class whose floor lies between the official and the media threshold: it raises the first, not the second.
const [CLASS, CLASS_FLOOR] = Object.entries(SELECTION.classes).map(([key, c]) => [key, c.threshold] as const).find(([, t]) => t > T1 && t < T2) ?? [undefined, NaN];
// A first score this far above the threshold, or below the floor, is clear of both lines: its second
// answer is only asked for when something else (the control group, an evaluation) calls for it.
const CLEAR_OF_LINES = SELECTION.resampleMargin + 1;
const scoreAnswers: Record<string, number[]> = {
  ALONE: [T1 + CLEAR_OF_LINES, 0], UNDER: [FLOOR - CLEAR_OF_LINES, 100], DRAWN: [T1 + CLEAR_OF_LINES, T1 + CLEAR_OF_LINES + 2],
  RECHECK: [FLOOR, FLOOR - 1], EXTRAS: [FLOOR, FLOOR - 1], CLEAR: [T1 + 3, T1 - 1], RESCUE: [FLOOR + 1, FLOOR], LOW: [FLOOR, FLOOR - 1], THIN: [T1, T1], SENSITIVE: [T1, T1], 推文: [FLOOR, FLOOR],
  BARE: [FLOOR - 2, FLOOR - 4], VAGUE: [T1, T1 + 2], WORDY: [T1, T1], REFUSAL: [T1, T1], RENUMBER: [T1, T1], UNMENDED: [T1, T1],
  ECOSYS: [CLASS_FLOOR, CLASS_FLOOR - 1],
};

const WORDY = ["WORDY", "REFUSAL", "RENUMBER", "UNMENDED"];

let prefilterHold: { entered: ReturnType<typeof gate<void>>; release: ReturnType<typeof gate<void>> } | null = null;

// One stub stands in for DashScope (prefilter, structure), Zhipu (score, understand) and DeepSeek (summarize).
const provider = await stub(async (_hit, req) => {
  const body = JSON.parse(req.body) as { messages: Array<{ role: string; content: unknown }> };
  const last = body.messages[body.messages.length - 1]!.content;
  const user = typeof last === "string" ? last : JSON.stringify(last);
  const step = analysisStep(req.body);
  const marker = MARKERS.find((m) => user.includes(m)) ?? "";
  requests.push({ step, marker, user });
  const answer = (content: unknown) => ({ id: `stub-${requests.length}`, model: "stub", choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  if (step === "prefilter" && prefilterHold) {
    const waiting = prefilterHold;
    waiting.entered.open();
    await waiting.release.promise;
  }
  if (step === "prefilter") return answer({ label: marker === "OFFTOPIC" || marker === "BARE" ? "BLOCK" : marker === "VAGUE" ? "UNKNOWN" : "PASS", reason: "测试" });
  if (step === "score" && marker === "PRICE_TRIM") return answer({ attentionScore: 46, exclusion: "minor_single_trim_raise" });
  if (step === "score") return answer({ attentionScore: scoreAnswers[marker]?.shift() ?? SELECTING_SCORE });
  // Copy with a word a site keeps from readers (added to the pack's list below), and its mended form: whole (WORDY),
  // refused by the provider, with a number changed, or with as many such words as before.
  if (step === "understand" && WORDY.includes(marker)) return answer({ itemType: ITEM_TYPES[0], authorRole: "principal", tags: [], editorialJudgment: `理由里有禁用词 ${marker}`, titleZh: `标题里有禁用词 ${marker}`, summaryZh: `${marker} 的摘要。第二句补充 3 个数字。` });
  // A refusal in a provider's own words: each provider words its own, and the same request would meet it again.
  if (step === "wording" && marker === "REFUSAL") return new Reply(400, { error: { message: "request refused", type: "invalid_request_error" } });
  if (step === "wording") {
    const unmended = marker === "UNMENDED" ? "有禁用词" : "换了说法";
    return answer({ titleZh: `标题里${unmended} ${marker}`, summaryZh: `${marker} 的摘要。第二句补充 ${marker === "RENUMBER" ? 4 : 3} 个数字。`, reasonZh: `理由里${unmended} ${marker}` });
  }
  if (step === "understand") {
    if (marker === "SENSITIVE") return new Reply(400, { contentFilter: [{ level: 1, role: "user" }], error: { code: "1301", message: "系统检测到输入或生成内容可能包含不安全或敏感内容" } });
    if (marker.startsWith("DETAIL_")) return answer({
      itemType: "new_car", authorRole: "principal", tags: [], titleZh: "新车公布销售安排", summaryZh: "新车将提供两个动力版本。", editorialJudgment: "",
      detailFacts: marker === "DETAIL_OK" ? [delivery, { text: 1 }, service] : "补充字段不合格",
    });
    return answer({ itemType: "new_car", authorRole: "principal", tags: ["新车上市", "开源", "智能驾驶", "不存在的标签"], editorialJudgment: `理由 ${marker}`, titleZh: `理解标题 ${marker}`, summaryZh: `理解摘要 ${marker}。第二句补充一个关键数字。` });
  }
  if (step === "structure") {
    if (marker === "BAD_STRUCT") return answer("invalid output");
    const invalid = invalidStructures[marker];
    if (invalid) return answer(invalid);
    if (marker === "INSUFFICIENT") return answer({ scope: "unknown", fact: null });
    return answer({ category: "new-car", tags: ["新车上市", "动力电池"], subjects: ["tesla", "unknown-co"], scope: "single", fact: { title: `事实 ${marker}`, subject: "某公司", action: "发布", object: "模型", occurredAt: null, evidence: "a lab released a model", conditions: [] } });
  }
  if (marker === "RECHECK" && step === "details") return answer({ facts: [{
    first: 1, last: 2, complete: true, text: "报告期内，雷诺贡献了富特科技几乎全部海外收入。",
    anchors: [["富特科技", "富特科技"], ["雷诺", "雷诺"]],
  }] });
  if (marker === "RECHECK") return answer(`title_zh: 富特科技披露经营数据\nsummary_zh: 公司正在拓展市场。\ndetail_facts: [{"text":"海外收入几乎全靠一家车企。","quote":"报告期内，公司海外收入几乎全部由这一客户贡献。"}]`);
  if (marker === "EXTRAS") return answer(`title_zh: 新车公布销售安排\nsummary_zh: 新车将提供两个动力版本。\ndetail_facts: ${JSON.stringify([{ text: delivery.quote, quote: delivery.quote, alternate: delivery.text }])}`);
  return answer(`title_zh: 翻译标题 ${marker}\nsummary_zh: 翻译摘要 ${marker}。第二句补充影响。`);
});
pointModels(provider.url);

const SHUTDOWN_SOURCE = `test-analyze-stop-${T}`;
let active: {
  calls: AnalysisStep[];
  scoreAsked: ReturnType<typeof gate<void>>;
  structureAsked: ReturnType<typeof gate<void>>;
  scoreAnswer: ReturnType<typeof gate<void>>;
  structureAnswer: ReturnType<typeof gate<void>>;
  writingAsked?: ReturnType<typeof gate<void>>;
  writingAnswer?: ReturnType<typeof gate<void>>;
  failScore: boolean;
};
const shutdownProvider = await stub(async (_hit, request) => {
  const step = analysisStep(request.body);
  active.calls.push(step);
  const count = active.calls.filter(s => s === step).length;
  if (step === "score" && count === 1) {
    active.scoreAsked.open(); await active.scoreAnswer.promise;
    if (active.failScore) return new Reply(503, { error: "temporary score outage" });
  }
  if (step === "structure" && count === 1) { active.structureAsked.open(); await active.structureAnswer.promise; }
  if (step === "understand" && active.writingAnswer) { active.writingAsked!.open(); await active.writingAnswer.promise; }
  const content = step === "prefilter" ? { label: "PASS", reason: "AI model release" }
    : step === "score" ? { attentionScore: SELECTING_SCORE }
      : step === "structure" ? { category: "new-car", tags: ["新车上市"], subjects: [], scope: "unknown", fact: { title: "新新车上市" } }
        : { itemType: "new_car", authorRole: "principal", tags: ["新车上市"], editorialJudgment: "模型有明确的能力提升", titleZh: `新新车上市 ${T}`, summaryZh: "新车上市并提供了评测和价格。" };
  return { id: `stub-${active.calls.length}`, choices: [{ message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } };
});
const children = new Set<ReturnType<typeof spawn>>();

before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at) VALUES
    (${SOURCE}, 'Test analyze source', 'rss', 'T1', 'editorial', '2100-01-01'),
    (${X_SOURCE}, 'Test X account', 'x_search', 'T1', 'editorial', '2100-01-01'),
    (${CLASSED_SOURCE}, 'Test official source that gets a class', 'rss', 'T1', 'editorial', '2100-01-01')`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, tags, next_fetch_at) VALUES
    (${FOREIGN_X_SOURCE}, '海外分析师 X 账号', 'x_search', 'T1', 'editorial', '{外文}', '2100-01-01')`;
  // The whole file runs against one stub in well under a minute: its services get a minute budget the file cannot meet.
  await sql`UPDATE budgets SET per_minute = 10000 WHERE service IN ('dashscope', 'zhipu', 'deepseek')`;
});
after(async () => {
  active?.scoreAnswer.open(); active?.structureAnswer.open(); active?.writingAnswer?.open();
  for (const child of children) child.kill("SIGTERM");
  await shutdownProvider.close();
  await provider.close();
  await stopBoss();
  await closeDb();
});

// The tag keeps each material unique: identical input would reuse an earlier run's paid answers.
const LONG = "a lab released a model with a benchmark table and pricing details. ".repeat(8);
const article = async (marker: string, extra: Record<string, unknown> = {}) =>
  (await upsertMaterial({
    sourceId: SOURCE, url: `https://example.com/${marker}-${T}`, title: `${marker} model release ${T}`, bodyText: `${marker}: ${LONG} (${T})`,
    bodyStatus: "ok", via: "fetch", publishedAt: new Date("2026-09-28T01:02:03Z"), ...extra,
  } as never)).articleId;
const calls = (marker: string) => requests.filter((r) => r.marker === marker).map((r) => r.step);
const row = async (id: string) =>
  (await sql<{ selected: boolean; relevance: string; score: string | null; title_zh: string; reason_zh: string | null; category: string | null; tags: string[]; subjects: string[]; receipt_ids: string[]; output: Record<string, any> }[]>`
    SELECT selected, relevance, score, title_zh, reason_zh, category, tags, subjects, receipt_ids, output FROM analyses WHERE article_id = ${id} ORDER BY id DESC LIMIT 1`)[0]!;

test("a selected item: prefilter, two scores, the content understanding and the structure", async () => {
  assert.ok(FLOOR >= 4 && FLOOR < T1 && T1 <= 97, "the cases need the understand floor below the T1 threshold, and a few points either side");
  const id = await article("CLEAR");
  const res = await analyzeArticle(id);
  assert.deepEqual([res!.output!.selected, res!.output!.score], [true, T1 + 1], `${T1 + 3} + ${T1 - 1} >= 2 × ${T1}; the mean is shown`);
  assert.deepEqual(calls("CLEAR").sort(), ["prefilter", "score", "score", "structure", "understand"]);
  const r = await row(id);
  assert.deepEqual([r.title_zh, r.reason_zh, r.category, r.receipt_ids.length], ["理解标题 CLEAR", "理由 CLEAR", "new-car", 5]);
  // Failure case: the writer's independent labels contradict the structural category.
  assert.deepEqual(r.tags, ["新车上市", "动力电池", "特斯拉"], "category and tags come from the same structural judgement, plus the verified subject tag");
  assert.deepEqual(r.subjects, ["tesla"]);
  assert.deepEqual([r.output.writer, r.output.itemType, r.output.prefilter.label, r.output.fact.title], ["understand", "new_car", "PASS", "事实 CLEAR"]);
  assert.equal(r.output.scope, "single");
  assert.equal(r.output.fact.evidence, "a lab released a model");
  assert.equal(r.output.detailFacts, undefined);
  assert.equal(r.output.detailFactsHash, undefined);
  const score = requests.find((q) => q.marker === "CLEAR" && q.step === "score")!;
  assert.match(score.user, /【标题】\nCLEAR model release/, "the score reads the original title, before any writing");
});

test("the existing writing call supplies extra facts without publishing quotes or requiring a new answer", async () => {
  for (const marker of ["DETAIL_OK", "DETAIL_BAD"]) {
    const id = await article(marker, { bodyText: [delivery.quote, service.quote, LONG, LONG, marker].join("\n") });
    const input = (await loadAnalyzeInput(id))!;
    const result = await analyzeArticle(id);
    const { output, title_zh } = await row(id);
    assert.equal(title_zh, "新车公布销售安排");
    assert.deepEqual(calls(marker).sort(), ["prefilter", "score", "score", "structure", "understand"]);
    assert.equal(result!.output!.summaryZh, "新车将提供两个动力版本。");
    if (marker === "DETAIL_OK") {
      assert.deepEqual(output.detailFacts, [delivery.text, service.text]);
      assert.equal(output.detailFactsHash, detailFactsHash(input, output.detailFacts));
      assert.notEqual(output.detailFactsHash, detailFactsHash({ ...input, publishedAt: null }, output.detailFacts));
      assert.notEqual(output.detailFactsHash, detailFactsHash(input, [service.text]));
      assert.doesNotMatch(JSON.stringify(output), /按照目前的计划|全国范围增设/);
    } else {
      assert.equal(output.detailFacts, undefined);
      assert.equal(output.detailFactsHash, undefined);
    }
  }
});

test("ordinary news also verifies a second wording without leaking the rejected first draft", async () => {
  const id = await article("EXTRAS", { bodyText: [delivery.quote, LONG, "EXTRAS"].join("\n") });
  await analyzeArticle(id);
  const { output } = await row(id);
  assert.equal(output.writer, "summarize");
  assert.deepEqual(output.detailFacts, [delivery.text]);
  assert.doesNotMatch(JSON.stringify(output), /detail_facts|按照目前的计划/);
});

test("linked evidence retains the named customer, reporting scope and qualifications", async () => {
  const bodyText = ["富特科技开始向雷诺供货。", "报告期内，公司海外收入几乎全部由这一客户贡献。", LONG].join("\n");
  const id = await article("RECHECK", { bodyText: bodyText + "\nRECHECK" });
  await analyzeArticle(id);
  const { output } = await row(id);
  assert.deepEqual(output.detailFacts, ["报告期内，雷诺贡献了富特科技几乎全部海外收入。"]);
  assert.equal(calls("RECHECK").filter(step => step === "details").length, 1);
  assert.doesNotMatch(JSON.stringify(output), /这一客户贡献|anchors|一家车企/);
  const input = (await loadAnalyzeInput(id))!;
  const lines = reviewLines(input);
  const copy = { titleZh: "富特科技披露经营数据", summaryZh: "公司正在拓展市场。", reasonZh: null };
  const text = "报告期内，雷诺贡献了富特科技几乎全部海外收入。";
  const anchors: [string, string][] = [["富特科技", "富特科技"], ["雷诺", "雷诺"]];
  const fact = { first: 1, last: 2, complete: true, text, anchors };
  assert.deepEqual(reviewedDetails(input, copy, lines, [fact]), [text]);
  for (const bad of [
    { ...fact, first: 2 }, { ...fact, last: 1 }, { ...fact, complete: false },
    ...["报告期内", "几乎", "雷诺", "海外"].map(word => ({ ...fact, text: text.replace(word, "") })),
    { ...fact, text: text.replace("雷诺", "一家欧洲整车厂") }, { ...fact, text: text.replace("几乎全部", "99%的") },
  ]) assert.deepEqual(reviewedDetails(input, copy, lines, [bad]), []);
  assert.deepEqual(reviewedDetails(input, copy, [...lines.slice(0, 2), "但不含售后零件。"], [fact]), []);
  const foreign = { ...fact, last: 1, text: "Bosch 为 Renault 供应转向系统。",
    anchors: [["Bosch", "Bosch"], ["Renault", "Renault"]] as [string, string][] };
  assert.deepEqual(reviewedDetails(input, copy, ["Bosch supplies steering systems to Renault."], [foreign]), [foreign.text]);
});

test("reviewed component data keeps the model version, power unit and restrictions", async () => {
  const line = "现款X6增程版有两种电池，最高续航800公里；动力采用1.5T增程器搭配230kW后驱电机。";
  const input = (await loadAnalyzeInput(await article("COMPONENT", { bodyText: line + "\n" + LONG })))!;
  const copy = { titleZh: "车型换代", summaryZh: "现款X6增程版有两种电池。", reasonZh: null };
  const text = "现款X6增程版动力为1.5T增程器配230kW后驱电机。";
  const anchors: [string,string][] = [["1.5T增程器","1.5T增程器"],["230kW后驱电机","230kW后驱电机"]];
  const check = (raw: string, alternate: string) => {
    const a = { ...input, bodyText: raw + "\n" + LONG };
    return reviewedDetails(a, copy, reviewLines(a), [{ first: 1, last: 1, complete: true, text: "", alternate, anchors }]);
  };
  assert.deepEqual(check(line, text), [text]);
  assert.deepEqual(check(line, text.replace("现款", "新款")), []);
  assert.deepEqual(check(line, text.replace("230kW", "230kWh")), []);
  assert.deepEqual(check(line.replace("有两种", "仅限两种"), text), []);
});

test("foreign measurements require matching subjects, thresholds and units", async () => {
  const quote = "The charging power is limited to a maximum of 160 kW.";
  const a = (await loadAnalyzeInput(await article("VERIFY_FOREIGN", { bodyText: [quote, LONG].join("\n") })))!;
  const copy = { titleZh: "充电设备亮相", summaryZh: "产品将在展会展示。", reasonZh: null };
  const valid = "充电功率上限为160 kW。";
  const candidates = ["电机功率为160 kW。", "充电功率上限为160 kWh。", "充电功率上限为180 kW。", "充电功率为160 kW。", valid];
  assert.deepEqual(verifiedDetailFacts(a, copy, candidates.map(text => ({ text, quote }))), [valid]);
  const metric = "某头部车企表示，其采购数字化后，采购周期平均缩短20%，竞价采购效率提升30%以上。";
  const check = (line: string) => verifiedDetailFacts({ ...a, bodyText: line + "\n" + LONG }, copy, []);
  assert.match(check(metric)[0]!, /缩短20%.*至少30%/);
  assert.deepEqual(check("未证实：" + metric), []);
  assert.deepEqual(check(metric + "但未包括特定业务。"), []);
  const risk = "“数据工厂”在落实措施后可以进行测试；不过，若经风险评估认定残留碰撞、倾倒等较高风险，仍须配套物理隔离或出入管制等额外防护措施。";
  assert.match(check(risk)[0]!, /高风险.*仍须/);
});

test("a detail must add information from its own complete sentence without copying it or losing conditions", async () => {
  const input = (await loadAnalyzeInput(await article("VERIFY_DETAIL", {
    bodyText: [delivery.quote, service.quote, LONG, LONG, "仅部分车主可用的置换补贴金额为6000元。"].join("\n"),
  })))!;
  const copy = { titleZh: "新车公布销售安排", summaryZh: service.text, reasonZh: null };
  const bad = (text: string) => ({ text, quote: delivery.quote });
  assert.deepEqual(verifiedDetailFacts(input, copy, [
    bad(delivery.quote), bad("四驱版计划于 10 月开始交付。"), bad("四驱版已于9月交付。"),
    bad("两驱版计划于9月开始交付。"), bad("四驱版计划于9月交付，重磅消息。"),
    bad("特斯拉四驱版计划于9月开始交付。"), bad("网传四驱版计划于9月开始交付。"),
    { text: "置换补贴按6000元发放。", quote: "置换补贴金额为6000元。" },
    { text: delivery.text, quote: "四驱版本计划于9月开始交付。" }, service,
  ]), []);
  assert.deepEqual(verifiedDetailFacts(input, copy, [delivery, delivery]), [delivery.text]);
  for (const article of [
    { ...input, bodyStatus: "unconfirmed" }, { ...input, bodyText: null, excerpt: input.bodyText },
    { ...input, xPost: { text: input.bodyText } }, { ...input, bodyText: delivery.quote },
    { ...input, bodyText: "字".repeat(MAX_BODY_CHARS) + "\n" + delivery.quote },
  ]) assert.deepEqual(verifiedDetailFacts(article, copy, [delivery]), []);
});

test("a word the site keeps from readers goes back once to be changed; copy without one is not sent", async () => {
  // A word only this test bans: the pack's list is the site's own (empty in the template).
  (READER_WORDING as Array<readonly [RegExp, string]>).push([/禁用词/u, "换一个说法"]);
  try {
    const id = await article("WORDY");
    await analyzeArticle(id);
    assert.equal(calls("WORDY").filter((s) => s === "wording").length, 1);
    const r = await row(id);
    assert.deepEqual([r.title_zh, r.reason_zh], ["标题里换了说法 WORDY", "理由里换了说法 WORDY"], "the mended copy is stored");
    const sent = requests.find((q) => q.marker === "WORDY" && q.step === "wording")!;
    assert.ok(sent.user.includes("标题用了“禁用词”") && sent.user.includes("推荐理由用了“禁用词”"), "each use named");
    assert.ok(!requests.some((q) => q.step === "wording" && q.marker !== "WORDY"), "the other items' copy uses none");
  } finally {
    (READER_WORDING as Array<readonly [RegExp, string]>).pop();
  }
});

test("the first copy stands when the provider refuses the mend, the mend changes a number or leaves as many such words", async () => {
  (READER_WORDING as Array<readonly [RegExp, string]>).push([/禁用词/u, "换一个说法"]);
  try {
    for (const marker of ["REFUSAL", "RENUMBER", "UNMENDED"]) {
      const id = await article(marker);
      await analyzeArticle(id);
      const r = await row(id);
      assert.deepEqual([r.title_zh, r.reason_zh], [`标题里有禁用词 ${marker}`, `理由里有禁用词 ${marker}`], `${marker}: the first copy is stored`);
      assert.equal(calls(marker).filter((s) => s === "wording").length, 1, `${marker}: mended once`);
      const [receipt] = await sql<{ status: string }[]>`SELECT status FROM receipts WHERE purpose = 'mend_wording' AND subject LIKE ${`article:${id}@%`}`;
      assert.equal(receipt!.status, marker === "REFUSAL" ? "failed" : "completed", `${marker}: the mend's receipt`);
    }
  } finally {
    (READER_WORDING as Array<readonly [RegExp, string]>).pop();
  }
});

test("synthetic post headings can share their text with the complete body, never another title or quotation", async () => {
  const a = (await loadAnalyzeInput(await article("WEIBOTITLE")))!;
  a.source.kind = "external";
  a.url = "https://m.weibo.cn/status/100";
  const lead = "车主实测".repeat(34) + "🚗";
  a.bodyText = lead + "高速续航，结论与预告不一致。";
  const outputs = () => [buildMaterial(a), JSON.parse(prefilterUser(a)) as string, understandUser(a)];
  for (const title of [lead + "...", a.bodyText]) {
    a.title = title;
    for (const text of outputs()) {
      assert.ok(text.includes(a.bodyText));
      assert.equal(text.split(lead).length, 2);
    }
  }
  a.title = lead + "不同的独立结论";
  for (const text of outputs()) assert.ok(text.includes(a.title) && text.includes(a.bodyText));
  a.bodyText = null;
  for (const text of outputs()) assert.ok(text.includes(a.title));
});

test("structure retains grounded conditions and rejects invented or unseen quotes", async () => {
  const input = (await loadAnalyzeInput(await article("CONDITIONS", {
    bodyText: "Preview is free for Pro users until October 10.\n" + "x".repeat(11000) + "\nOnly available in the US. " + "x".repeat(MAX_BODY_CHARS) + "This late detail was not sent.",
  })))!;
  input.translationZh = "仅中文译文中出现的限制";
  const frame = { title: "预览上线", evidence: "Preview is free for Pro users until October 10.", conditions: [
    { text: "仅Pro用户，免费至10月10日", quote: "Preview is free for Pro users until October 10." },
    { text: "仅限美国", quote: "Only available in the US." },
    { text: "无限免费", quote: "Unlimited free access for everyone." },
    { text: "不在模型输入里的句子", quote: "This late detail was not sent." },
  ] };
  const base = { category: "new-car", tags: [], subjects: [], scope: "single", fact: frame };
  const out = normalizeStructure(StructureSchema.parse(base), input);
  assert.ok(buildMaterial(input).includes("Only available in the US."), "a condition after the old 7000-character cutoff reaches the model");
  assert.ok(buildMaterial(input).includes("后文未提供"));
  assert.deepEqual(out.fact?.conditions, frame.conditions.slice(0, 2));
  assert.equal(out.fact?.evidence, frame.evidence);
  const partial = normalizeStructure(StructureSchema.parse({ ...base, fact: { ...frame, conditions: [
    { quote: "x".repeat(401) },
    { quote: "Preview is free... until October 10." },
    { quote: "Only available in the US." },
  ] } }), input);
  assert.deepEqual(partial.fact?.conditions, [{ text: "Only available in the US.", quote: "Only available in the US." }],
    "an invalid sibling cannot discard a valid original condition; spliced quotes remain rejected");
  const invented = normalizeStructure(StructureSchema.parse({ ...base, fact: { ...frame, evidence: input.source.name, conditions: [{ text: "翻译限制", quote: input.translationZh }] } }), input);
  assert.equal(invented.fact?.evidence, null, "source metadata is not original evidence");
  assert.deepEqual(invented.fact?.conditions, [], "a translation does not count as an original quote");
  assert.equal(normalizeStructure(StructureSchema.parse({ ...base, scope: "composite" }), input).fact, null, "composite output cannot also claim one fact");
  const titleOnly = normalizeStructure(StructureSchema.parse(base), { ...input, bodyText: null, excerpt: null });
  assert.equal(titleOnly.scope, "unknown", "a confident model cannot supply the missing original material");
  assert.equal(titleOnly.fact, null);
});

test("structure JSON with missing or invalid scope or fact is rejected", async () => {
  for (const marker of Object.keys(invalidStructures)) {
    const id = await article(marker);
    // Failed articles are grouped by the first 120 characters of the message: the step's purpose leads,
    // so a structure degradation can be told from unusable output of any other step.
    await assert.rejects(analyzeArticle(id), (error: unknown) => error instanceof ModelOutputError && /^\[structure_article\] unusable output/.test(error.message), marker);
    const [receipt] = await sql`SELECT status FROM receipts WHERE purpose = 'structure_article' AND subject LIKE ${`article:${id}@%`}`;
    assert.equal(receipt?.status, "failed", marker);
    assert.equal((await sql`SELECT 1 FROM analyses WHERE article_id = ${id}`).length, 0, marker);
  }
});

test("structure can explicitly report insufficient material for grouping", async () => {
  const id = await article("INSUFFICIENT", { publishedAt: new Date() });
  await analyzeArticle(id);
  const { scope, fact } = (await row(id)).output;
  assert.deepEqual({ scope, fact }, { scope: "unknown", fact: null });
  assert.deepEqual(await groupArticle(id), { verdict: "standalone" });
});

test("a near-selected item is written like a selected one; below the floor it is translated", async () => {
  const near = await analyzeArticle(await article("RESCUE"));
  assert.deepEqual([near!.output!.selected, near!.output!.reasonZh], [false, "理由 RESCUE"], `${FLOOR + 1} + ${FLOOR} > 2 × ${FLOOR}`);
  const lowId = await article("LOW");
  const low = await analyzeArticle(lowId);
  assert.deepEqual([low!.output!.selected, low!.output!.titleZh, low!.output!.reasonZh], [false, "翻译标题 LOW", null]);
  assert.deepEqual(calls("LOW").sort(), ["prefilter", "score", "score", "structure", "summarize"]);
  assert.deepEqual((await row(lowId)).tags, ["新车上市", "动力电池", "特斯拉"], "structure tags");
});

test("a first score clear of both lines decides alone, above the threshold and below the floor: one paid score, then the selected one is queued for grouping first", async () => {
  // One article in resampleControl is scored twice wherever its first score lands; these cases are not of that group.
  let n = 0;
  const outside = async (marker: string) => {
    let id: string;
    // Published now: history (the helper's own date) is queued for grouping behind everything whatever its score.
    do id = await article(marker, { url: `https://example.com/${marker.toLowerCase()}-${T}/${n++}`, publishedAt: new Date() }); while (inScoreControl(id));
    return id;
  };
  const highId = await outside("ALONE");
  const high = await processArticle(highId);
  // A second score of 0 would have pulled the mean far below the threshold.
  assert.deepEqual([high.state, (await row(highId)).selected, (await row(highId)).score], ["pass", true, T1 + CLEAR_OF_LINES]);
  assert.deepEqual(calls("ALONE").sort(), ["prefilter", "score", "structure", "understand"]);
  assert.equal((await row(highId)).receipt_ids.length, 4);
  const lowId = await outside("UNDER");
  const low = await processArticle(lowId);
  // A second score of 100 would have selected it.
  assert.deepEqual([low.state, (await row(lowId)).selected, (await row(lowId)).score, (await row(lowId)).title_zh], ["pass", false, FLOOR - CLEAR_OF_LINES, "翻译标题 UNDER"]);
  assert.deepEqual(calls("UNDER").sort(), ["prefilter", "score", "structure", "summarize"]);
  // Both go on to grouping; the one that can reach the front page is queued ahead of the other.
  const queued = await sql`SELECT data->>'articleId' AS article, priority FROM pgboss.job WHERE name=${QUEUES.group} AND data->>'articleId' IN (${highId},${lowId})`;
  assert.deepEqual(Object.fromEntries(queued.map((j) => [j.article, j.priority])), { [highId]: 1, [lowId]: 0 });
  await sql`DELETE FROM pgboss.job WHERE name=${QUEUES.group} AND data->>'articleId' IN (${highId},${lowId})`;
  await sql`UPDATE articles SET grouping_status='complete',grouped_at=now() WHERE id IN (${highId},${lowId})`;
  // An evaluation sweeps other thresholds over the same scores: it gets both, clear or not.
  const pair = await runAnalysis((await loadAnalyzeInput(highId))!, { scorePair: true });
  assert.deepEqual(pair.scores!.values, [T1 + CLEAR_OF_LINES, 0]);
});

test("the control group is scored twice wherever its first score lands, and the mean decides", async () => {
  let drawn = "";
  for (let n = 0; !inScoreControl(drawn) && n < 5000; n++) drawn = await article("DRAWN", { url: `https://example.com/drawn-${T}/${n}` });
  assert.ok(inScoreControl(drawn), `none of the articles taken was drawn`);
  const res = await analyzeArticle(drawn);
  assert.deepEqual([res!.output!.selected, res!.output!.score], [true, T1 + CLEAR_OF_LINES + 1], `${T1 + CLEAR_OF_LINES} + ${T1 + CLEAR_OF_LINES + 2}: the mean is shown`);
  assert.deepEqual(calls("DRAWN").sort(), ["prefilter", "score", "score", "structure", "understand"]);
});

test("the prefilter's BLOCK stops everything; UNKNOWN with material goes on like PASS", async () => {
  const off = await analyzeArticle(await article("OFFTOPIC"));
  assert.deepEqual([off!.output!.relevance, off!.output!.selected], ["block", false]);
  assert.deepEqual(calls("OFFTOPIC"), ["prefilter"]);
  // An UNKNOWN with material is judged and written like a PASS, up to 精选 (T1 + T1 + 2 ≥ 2 × T1).
  const vagueId = await article("VAGUE");
  const vague = await analyzeArticle(vagueId);
  assert.deepEqual([vague!.output!.relevance, vague!.output!.selected, vague!.output!.titleZh], ["pass", true, "理解标题 VAGUE"]);
  assert.equal((await row(vagueId)).output.prefilter.label, "UNKNOWN", "the prefilter's own answer stays on record");
  // Nothing but a title and no page to fetch: it waits for material without a model call.
  const bare = await analyzeArticle(await article("BARE", { bodyText: null, excerpt: null, bodyStatus: "none" }));
  assert.deepEqual([bare!.output!.relevance, bare!.output!.selected, bare!.output!.score], ["unknown", false, null]);
  assert.deepEqual(calls("BARE"), []);
});

test("placeholder and resolved Weibo links keep the same analysis judgement", async () => {
  // Publication decides selection using the article's current link.
  const pendingId = await article("PENDINGW", { url: `https://m.weibo.cn/u/1744309167?weibo_post=abc${T}#` });
  const resolvedId = await article("RESOLVEDW", { url: "https://m.weibo.cn/status/5374938321257005" });
  const pending = (await analyzeArticle(pendingId))!.output!;
  const resolved = (await analyzeArticle(resolvedId))!.output!;
  assert.equal(pending.selected, true);
  assert.equal(resolved.selected, true);
  assert.notEqual(pending.score, null);
  assert.equal(resolved.score, pending.score);
});

test("a feed summary alone: the article page is fetched first, then the whole article is judged", async () => {
  const id = await article("THIN", { bodyText: null, bodyStatus: "pending", excerpt: `THIN: a short feed summary (${T}).` });
  // The queue sends it to extraction although its source does not ask for full text (the sweep does
  // the same after a failed fetch, so extraction failures add up to "unconfirmed" and end).
  await queueProcessing(id);
  const [job] = await sql<{ name: string }[]>`SELECT name FROM pgboss.job WHERE data->>'articleId' = ${id}`;
  assert.equal(job?.name, QUEUES.extractBody);
  const first = await analyzeArticle(id);
  assert.deepEqual([first!.needsBody, first!.output], [true, null]);
  assert.deepEqual(calls("THIN"), [], "no model call before the page");
  assert.equal((await sql`SELECT 1 FROM analyses WHERE article_id = ${id}`).length, 0, "nothing committed");
  // What extraction does: the body lands as a new revision.
  await sql`UPDATE articles SET body_text = ${`THIN: ${LONG} (${T}) full page`}, body_status = 'ok', revision = revision + 1 WHERE id = ${id}`;
  const second = await analyzeArticle(id);
  assert.deepEqual([second!.needsBody ?? false, second!.output!.selected], [false, true]);
});

test("a short post in Chinese is its own copy; a content-filter refusal is translated instead", async () => {
  // The tag rides as a hashtag, which the language check strips.
  const text = `推文：今天把智能体接进了工作流，效果不错。#t${T}`;
  const { articleId } = await upsertMaterial({
    sourceId: X_SOURCE, url: `https://x.com/test/status/1${Date.now()}`, title: text, via: "fetch", publishedAt: new Date(),
    xPost: { tweetId: `1${Date.now()}`, authorName: "测试", handle: "test", text },
  });
  const post = await analyzeArticle(articleId);
  assert.deepEqual([post!.output!.titleZh, post!.output!.summaryZh], [text, text]);
  assert.ok(!calls("推文").includes("summarize"), "no translation call");
  const sensitive = await analyzeArticle(await article("SENSITIVE"));
  assert.deepEqual([sensitive!.output!.selected, sensitive!.output!.titleZh], [true, "翻译标题 SENSITIVE"]);
  assert.deepEqual(calls("SENSITIVE").filter((s) => s === "understand" || s === "summarize"), ["understand", "summarize"]);
});

test("guards: a company the input does not name is not written in; long summaries are cut at sentences", () => {
  const input = { title: "某实验室发布新模型", text: "某实验室发布了一个新模型，参数规模和价格都有说明。", sourceKind: "rss" };
  const guarded = enforceIdentity(input, { titleZh: "比亚迪发布新模型", summaryZh: "某实验室发布新模型。" });
  assert.deepEqual([guarded.titleZh, guarded.summaryZh, guarded.identityGuard.outcome], ["某实验室发布新模型", "某实验室发布新模型。", "fallback"]);
  // The identity lexicon: a Chinese rendering of a company the input names in English is no invention.
  const alibaba = { title: "Alibaba ships a new coding model", text: "Alibaba released a coding model with pricing details.", sourceKind: "rss" };
  assert.equal(enforceIdentity(alibaba, { titleZh: "阿里巴巴发布编程模型", summaryZh: "阿里巴巴发布了编程模型并公布价格。" }).identityGuard.outcome, "pass");
  const mirror = { title: "ワイドリアビューミラー", text: "トヨタ・ホンダ車の自動防眩ミラー装着車", sourceKind: "rss" };
  const copy = { titleZh: "宽幅后视镜", summaryZh: "适用于丰田和本田的部分车型。" };
  assert.equal(enforceIdentity(mirror, copy).summaryZh, copy.summaryZh);
  assert.deepEqual(enforceIdentity({ ...mirror, text: "トヨタ車" }, copy).identityGuard.unsupportedSummaryEntityIds, ["honda"]);
  const long = "第一句交代了谁做了什么以及关键结果，这一句本身已经足够说明核心事件的来龙去脉。".repeat(3) + "第二句补充数字。".repeat(20);
  assert.ok(compactAnswerFirstSummary(long).length <= 190);
  // A short first sentence and a long second one: the card once ended "…可连接 Google Ads 和 Meta 账号在 Google。".
  const lovable = "Lovable 推出增长工具，在原有建应用聊天窗口中提供增长计划、广告投放和 SEO 能力。用户设定目标后，Lovable 依据应用上下文生成可执行计划；可连接 Google Ads 和 Meta 账号在 Google、YouTube、Facebook、Instagram 投放广告，广告上线前需用户审批，计费直接走 Google Ads 和 Meta 账号，Lovable 不加收服务费；SEO 方面覆盖索引基础、内置 Semrush 关键词机会分析和站外社区推广建议。功能现已在 Free、Pro 和 Business 计划可用。";
  assert.equal(compactAnswerFirstSummary(lovable), "Lovable 推出增长工具，在原有建应用聊天窗口中提供增长计划、广告投放和 SEO 能力。", "whole sentences, never half of one");
  // Only a first sentence longer than the limit is cut, at a clause, never inside an enumeration.
  const runOn = "某实验室发布新模型，支持" + "甲乙丙、".repeat(39) + "甲乙丙，" + "补充说明".repeat(20) + "。";
  const head = compactAnswerFirstSummary(runOn).slice(0, -1);
  assert.ok(runOn.startsWith(head) && "，；".includes(runOn[head.length]!), head);
  assert.deepEqual(parseTranslateOutput("title_zh: 标题\nsummary_zh: 第一句。\n第二句。"), { titleZh: "标题", summaryZh: "第一句。\n第二句。", bodyZh: "" });
  assert.equal(parseTranslateOutput("title_zh: 标题\nbody_zh: 我们懂你。\n\n来源：X：PixVerse (@PixVerse)").bodyZh, "我们懂你。", "a repeated prompt line is dropped");
});

test("the pack's thresholds stay in the order the scoring and writing steps assume", () => {
  const t = SELECTION.thresholds;
  const classes = Object.values(SELECTION.classes).map((c) => c.threshold);
  assert.ok(SELECTION.browseFloor < SELECTION.understandFloor, "browseFloor must sit below understandFloor");
  assert.ok(SELECTION.understandFloor < t.T1, "understandFloor must sit below every selecting threshold");
  for (const [tier, v] of Object.entries(t)) assert.ok(v < t.T2 || tier === "T2", `${tier} must not exceed the media threshold`);
  for (const v of classes) assert.ok(v >= t.T1, "a class floor raises the tiers it names, never lowers one");
});

test("scoresSelect holds the scores' mean to the threshold: one score, or both", () => {
  const scores = (values: number[], threshold: number | null) =>
    ({ model: "stub", threshold, values, receiptIds: [], reused: false }) as NonNullable<AnalysisRun["scores"]>;
  assert.equal(scoresSelect(scores([58, 58], 58)), true);
  assert.equal(scoresSelect(scores([57, 57], 58)), false);
  assert.equal(scoresSelect(scores([58], 58)), true, "one score at the threshold selects");
  assert.equal(scoresSelect(scores([59, 57], 58)), true);
  assert.equal(scoresSelect(scores([90, 90], null)), false);
  assert.equal(scoresSelect({ ...scores([90, 90], 58), refused: true }), false);
  assert.equal(scoresSelect(null), false);
});

test("the gold sets parse and have no duplicate case ids", () => {
  const readGold = (file: string) => {
    const rows = parseSelectionGoldJsonl(readFileSync(file, "utf8"));
    assert.ok(rows.length >= 3, file);
    assert.equal(new Set(rows.map((r) => r.caseId)).size, rows.length, file);
    return rows;
  };
  const smoke = readGold(path.resolve(REPO_ROOT, "tests/fixtures/gold-smoke.jsonl"));
  assert.deepEqual([...new Set(smoke.map((r) => r.gold.decision))].sort(), ["either", "reject", "select"]);
  const full = path.resolve(REPO_ROOT, ".data/gold.jsonl");
  if (existsSync(full)) readGold(full);
});

test("a source class raises its tier's threshold to the class floor and never lowers one", () => {
  assert.ok(CLASS && CLASS_FLOOR - 1 >= T1, "the cases need a pack class whose floor lies above the official threshold and below the media one");
  assert.equal(selectionThreshold({ tier: "T1", selectionClass: null }), T1);
  assert.equal(selectionThreshold({ tier: "T1", selectionClass: CLASS }), CLASS_FLOOR);
  assert.equal(selectionThreshold({ tier: "T2", selectionClass: CLASS }), T2, "a media source keeps its own, higher threshold");
  assert.equal(selectionThreshold({ tier: "EXCLUDE_MP", selectionClass: CLASS }), null, "a tier without a threshold stays out of 精选");
});

test("an 外文-tagged X account's take on a domestic matter scores but does not enter 精选; the same material from a domestic source does", async () => {
  // 海外 X 账号先发的国内事项照常评分、进事件页，但精选由国内权威媒体的版本承载（站长 2026-12-13）。
  const foreignId = await article("FOREIGNX", { sourceId: FOREIGN_X_SOURCE });
  const foreign = await analyzeArticle(foreignId);
  assert.deepEqual([foreign!.output!.selected, foreign!.output!.score], [false, T1], "分数照打，外文X 不占精选");
  const domesticId = await article("DOMESTICM", { sourceId: SOURCE });
  const domestic = await analyzeArticle(domesticId);
  assert.deepEqual([domestic!.output!.selected, domestic!.output!.score], [true, T1], "国内媒体的同样材料照常精选");
});

test("selection eval uses the current foreign X policy for local and overseas stories, including the sweep", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gold-"));
  const gold = path.join(dir, "samples.jsonl");
  const model = "glm-5.3-flash-selection";
  const cases = ["中国工厂投产", "欧洲工厂投产", "欧洲工厂投产"].map((title, index) => ({
    caseId: String(index), material: { title, sourceName: index === 2 ? "国内号" : "外文号", bodyOriginal: title + LONG },
    sourceFacts: { sourceKind: "x_search", sourceTier: "T1", tags: index === 2 ? [] : ["外文"] },
    samplingContext: { contentType: "company", eventType: "产能" },
    gold: { decision: index ? "select" : "reject" },
  }));
  writeFileSync(gold, cases.map(r => JSON.stringify(r)).join("\n"));
  const { stdout } = await promisify(execFile)(process.execPath, [
    path.join(REPO_ROOT, "scripts/eval-selection.ts"), "--gold", gold, "--no-import", "--split", "all", "--models", model,
  ], { env: { ...process.env, AIHOT_DATA_DIR: dir } });
  const out = stdout.match(/^report: (.+)$/m)?.[1];
  assert.ok(out && path.dirname(out) === path.join(dir, "eval"));
  const { summary, cases: evaluated, sweep, breakdown } = JSON.parse(readFileSync(out, "utf8")).models[model];
  assert.deepEqual(evaluated.map((c: { caseId: string; score: number; decision: string }) =>
    [c.caseId, c.score, c.decision]).sort(), [["0", T1, "reject"], ["1", T1, "reject"], ["2", T1, "select"]]);
  assert.deepEqual([summary.coverage, summary.precision, summary.recall, summary.falseNegativeRate], [1, 1, 0.5, 0.5]);
  assert.equal(sweep.find((s: { t: number }) => s.t === T1).R, 0.5);
  assert.deepEqual([breakdown.source.外文号.fn, breakdown.contentType.company.tn, breakdown.eventType.产能.tp], [1, 1, 1]);
});

test("after the admin gives a source a class, analysing again holds the paid scores against the class floor", async () => {
  // Scores that select from an ordinary official source and stay under the class floor.
  const id = await article("ECOSYS", { sourceId: CLASSED_SOURCE });
  const first = await analyzeArticle(id);
  assert.deepEqual([first!.output!.selected, (await row(id)).output.threshold], [true, T1]);
  const version = async () => (await sql<{ updated_at: Date }[]>`SELECT updated_at FROM sources WHERE id = ${CLASSED_SOURCE}`)[0]!.updated_at.toISOString();
  await assert.rejects(updateSource(CLASSED_SOURCE, { patch: { selection_class: "not-a-class" }, version: await version() }, "test"), "only the pack's classes");
  await updateSource(CLASSED_SOURCE, { patch: { selection_class: CLASS }, version: await version(), reason: "test" }, "test");
  const hits = provider.hits();
  const again = await analyzeArticle(id);
  assert.equal(provider.hits(), hits, "the same paid answers: the class is not part of any model input");
  assert.deepEqual([again!.output!.selected, again!.output!.score, (await row(id)).output.threshold], [false, CLASS_FLOOR - 1, CLASS_FLOOR]);
  const created = await createSource({ id: `test-classed-new-${T}`, name: "Created with a class", kind: "rss", config: { feedUrl: `https://example.com/feed-${T}.xml` }, tier: "T1", selection_class: CLASS }, "test");
  assert.equal(created.created && created.source.selection_class, CLASS, "a new source can start with a class");
});

test("analysing the same revision again reuses every paid answer", async () => {
  scoreAnswers.CLEAR = [T1 + 2, T1];
  const id = await article("CLEAR", { url: `https://example.com/CLEAR-again-${T}`, title: `CLEAR model release again ${T}` });
  const first = await analyzeArticle(id);
  assert.equal(first!.reused, false);
  const hits = provider.hits();
  const again = await analyzeArticle(id);
  assert.equal(provider.hits(), hits, "no new requests");
  assert.deepEqual([again!.reused, again!.receiptIds], [true, first!.receiptIds]);
});

// Exercise the real queue callback and process shutdown: already sent model answers must settle
// before the DB closes, and the next process must recover using those receipts.

function worker(queue: string) {
  const script = `
    import { getBoss, stopBoss, shutdownSignal, QUEUES } from '@aihot/backend/jobs/queue';
    import { registerContentJobs } from '@aihot/backend/jobs/content';
    import { closeDb } from '@aihot/backend/db';
    QUEUES.analyze = process.env.TEST_ANALYZE_QUEUE;
    let stopping = false;
    process.on('SIGTERM', async () => {
      if (stopping) return;
      stopping = true;
      shutdownSignal.abort();
      process.send({ stopping: true });
      await stopBoss();
      await closeDb();
      process.disconnect();
    });
    await registerContentJobs(await getBoss());
    process.send({ ready: true });
  `;
  const env = { ...process.env, TEST_ANALYZE_QUEUE: queue, MODEL_CALLS_ENABLED: "true", AIHOT_CREDENTIALS_DIR: "/nonexistent-test-credentials" };
  pointModels(shutdownProvider.url, undefined, env);
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  children.add(child);
  const ready = gate();
  const stopping = gate();
  let stderr = "";
  child.stderr!.on("data", chunk => { stderr += chunk.toString(); });
  child.on("message", (message: any) => { if (message.ready) ready.open(); if (message.stopping) stopping.open(); });
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => { children.delete(child); code === 0 ? resolve() : reject(new Error(`analysis worker exited ${code}: ${stderr}`)); });
  });
  return { child, ready: ready.promise, stopping: stopping.promise, done };
}
async function until(check: () => Promise<boolean>, label: string) {
  const deadline = Date.now() + 12_000;
  while (!(await check())) { if (Date.now() > deadline) assert.fail(`timeout waiting for ${label}`); await delay(20); }
}

before(async () => {
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,next_fetch_at)
    VALUES (${SHUTDOWN_SOURCE},'Analysis shutdown','rss','T1','editorial','2100-01-01')`;
});

test("SIGTERM during the final paid writing call still commits the complete analysis and publication", async () => {
  active = { calls: [], scoreAsked: gate(), structureAsked: gate(), scoreAnswer: gate(), structureAnswer: gate(), writingAsked: gate(), writingAnswer: gate(), failScore: false };
  active.scoreAnswer.open(); active.structureAnswer.open();
  const queue = `test.analyze-stop-${T}-final`;
  const boss = await getBoss();
  await boss.createQueue(queue, { policy: "short", retryLimit: 4, retryDelay: 1, expireInSeconds: 120 });
  const { articleId } = await upsertMaterial({ sourceId: SHUTDOWN_SOURCE, url: `https://example.org/analyze-stop-${T}/final`, title: `Final model release ${T}`,
    bodyText: `A lab released a new AI model with benchmarks and prices. ${T} ` + "The release explains model capabilities and evaluation results. ".repeat(10),
    bodyStatus: "ok", language: "en", via: "fetch", publishedAt: new Date() });
  const jobId = await boss.send(queue, { articleId }, { singletonKey: articleId });
  const running = worker(queue);
  await Promise.race([Promise.all([running.ready, active.writingAsked!.promise]), running.done.then(() => assert.fail("worker exited before writing"))]);
  running.child.kill("SIGTERM"); await running.stopping;
  active.writingAnswer!.open(); await running.done;
  assert.deepEqual(active.calls.slice().sort(), ["prefilter", "score", "score", "structure", "understand"]);
  assert.equal((await sql`SELECT state FROM pgboss.job WHERE id=${jobId}`)[0]!.state, "completed");
  assert.equal((await sql`SELECT processing_state FROM articles WHERE id=${articleId}`)[0]!.processing_state, "analyzed");
  const [analysis] = await sql`SELECT selected,score,receipt_ids FROM analyses WHERE article_id=${articleId}`;
  assert.equal(analysis!.selected, true); assert.equal(analysis!.score, SELECTING_SCORE); assert.equal(analysis!.receipt_ids.length, 5);
  assert.deepEqual({ ...(await sql`SELECT selected, selection_candidate FROM publications WHERE article_id=${articleId}`)[0] },
    { selected: false, selection_candidate: true }, "saved analysis nominates a candidate while news identity is pending");
  assert.equal((await sql`SELECT 1 FROM receipts WHERE subject=${`article:${articleId}@1`} AND status='completed'`).length, 5);
});

for (const failScore of [false, true]) test(`SIGTERM during ${failScore ? "failed" : "successful"} first score drains slower structure and leaves a retryable job`, async () => {
  active = { calls: [], scoreAsked: gate(), structureAsked: gate(), scoreAnswer: gate(), structureAnswer: gate(), failScore };
  const queue = `test.analyze-stop-${T}-${failScore}`;
  const boss = await getBoss();
  // Isolate this real pg-boss worker from articles queued by the other invariant tests. No retry delay:
  // the restarted worker's first poll takes the retry instead of waiting out a polling interval.
  await boss.createQueue(queue, { policy: "short", retryLimit: 4, retryDelay: 0, expireInSeconds: 120 });
  const { articleId } = await upsertMaterial({ sourceId: SHUTDOWN_SOURCE, url: `https://example.org/analyze-stop-${T}/${failScore}`, title: `A new model released ${T} ${failScore}`,
    bodyText: `A lab released a new AI model with benchmarks and prices. ${T} ${failScore} ` + "The release explains model capabilities and evaluation results. ".repeat(10),
    bodyStatus: "ok", language: "en", via: "fetch", publishedAt: new Date() });
  await sql`UPDATE articles SET processing_attempts=2,processing_error='prior temporary failure',processing_queued_at=now() WHERE id=${articleId}`;
  const jobId = await boss.send(queue, { articleId }, { singletonKey: articleId });
  const first = worker(queue);
  await Promise.race([Promise.all([first.ready, active.scoreAsked.promise, active.structureAsked.promise]), first.done.then(() => assert.fail("worker exited before both requests"))]);
  first.child.kill("SIGTERM"); await first.stopping;
  active.scoreAnswer.open();
  await until(async () => !!(await sql`SELECT 1 FROM receipts WHERE subject=${`article:${articleId}@1`} AND purpose='score_article' AND status IN ('received','failed')`)[0], "score receipt");
  assert.equal(first.child.exitCode, null, "the process stays alive while structure owns a paid response");
  assert.equal((await sql`SELECT state FROM pgboss.job WHERE id=${jobId}`)[0]!.state, "active");
  assert.deepEqual(active.calls.filter(s => s !== "prefilter").sort(), ["score", "structure"], "no second score or writing starts during shutdown");
  active.structureAnswer.open(); await first.done;
  const [article] = await sql`SELECT processing_state,processing_attempts,processing_error FROM articles WHERE id=${articleId}`;
  assert.deepEqual({ ...article }, { processing_state: "new", processing_attempts: 2, processing_error: "prior temporary failure" });
  assert.equal((await sql`SELECT 1 FROM analyses WHERE article_id=${articleId}`).length, 0, "an interrupted chain commits no terminal judgement");
  assert.equal((await sql`SELECT 1 FROM publications WHERE article_id=${articleId}`).length, 0);
  const receipts = await sql`SELECT purpose,status FROM receipts WHERE subject=${`article:${articleId}@1`} ORDER BY purpose`;
  assert.deepEqual(receipts.map(r => [r.purpose,r.status]), [["prefilter_article","received"],["score_article",failScore ? "failed" : "received"],["structure_article","received"]]);
  assert.equal((await sql`SELECT state FROM pgboss.job WHERE id=${jobId}`)[0]!.state, "retry", "pg-boss owns restart recovery");
  const restarted = worker(queue); await restarted.ready;
  await until(async () => (await sql`SELECT state FROM pgboss.job WHERE id=${jobId}`)[0]?.state === "completed", "completed retry");
  restarted.child.kill("SIGTERM"); await restarted.done;
  assert.equal(active.calls.filter(s => s === "prefilter").length, 1);
  assert.equal(active.calls.filter(s => s === "structure").length, 1, "the slow structure answer was saved and reused");
  assert.equal(active.calls.filter(s => s === "score").length, failScore ? 3 : 2, "two ordered successful scores, only a rejected request repeats");
  assert.equal(active.calls.filter(s => s === "understand").length, 1);
  const [result] = await sql`SELECT selected,score,receipt_ids FROM analyses WHERE article_id=${articleId}`;
  assert.equal(result!.selected, true); assert.equal(result!.score, SELECTING_SCORE); assert.equal(result!.receipt_ids.length, 5);
  assert.equal((await sql`SELECT processing_attempts FROM articles WHERE id=${articleId}`)[0]!.processing_attempts, 0);
});

test("an unresolved current identity does not start a separate writing request", async () => {
  const beforeLen = requests.length;
  const text = "BAD_STRUCT: We released Manus 2.0 on September 28. Today we explain Game Dev's editing workflow.";
  await assert.rejects(runAnalysis({ id: `identity-${tag()}`, revision: 1, title: "BAD_STRUCT Manus Game Dev", url: "https://example.org/news", author: null,
    publishedAt: new Date("2026-10-02T00:00:00Z"), bodyStatus: "ok", bodyText: text, excerpt: null, media: [], xPost: null,
    source: { name: "Fixture", kind: "rss", tier: "T1", firstParty: true } }));
  const seen = requests.slice(beforeLen).map((r) => r.step);
  assert.ok(seen.includes("structure"));
  assert.equal(seen.filter((s) => s === "understand" || s === "summarize").length, 0);
});

const missingArticle = (changes: Partial<AnalyzeInputArticle> = {}): AnalyzeInputArticle => ({
  id: `missing-${tag()}`, revision: 1, title: "新车上市", url: "https://example.org/news", author: null,
  publishedAt: new Date("2026-10-02T00:00:00Z"), bodyStatus: "unconfirmed", bodyText: null,
  excerpt: null, media: [], xPost: null,
  source: { name: "Fixture", kind: "rss", tier: "T1", firstParty: true }, ...changes,
});
const runFresh = (input: AnalyzeInputArticle) => runAnalysis(input, { attemptTag: tag() });

test("title-only articles wait for evidence without a model call (no prefilter label could count)", async () => {
  const beforeLen = requests.length;
  const run = await runFresh(missingArticle({ bodyText: " \n", excerpt: " " }));
  const out = normalizeAnalysis(run);
  assert.deepEqual(requests.slice(beforeLen), []);
  assert.equal(out.relevance, "unknown");
  assert.equal(out.score, null);
  assert.equal(out.selected, false);
  assert.equal(out.titleZh, "");
  assert.equal(out.summaryZh, "");
  assert.equal(isPoolEligible({ participationMode: "editorial", relevance: out.relevance, title: out.titleZh, summary: out.summaryZh }), false);
});

test("real body, feed excerpt and quoted text still receive both scores and writing", async (t) => {
  for (const changes of [{ bodyText: "来源确认新车上市。" }, { excerpt: "来源确认新车上市。" },
    { xPost: { text: "支持", quoted: { text: "来源确认新车上市。" } } }]) await t.test(JSON.stringify(changes), async () => {
    const beforeLen = requests.length;
    const out = normalizeAnalysis(await runFresh(missingArticle(changes)));
    const seen = requests.slice(beforeLen).map((r) => r.step);
    assert.equal(seen.filter((step) => step === "score").length, 2);
    assert.ok(seen.includes("understand"));
    assert.equal(out.relevance, "pass");
    assert.equal(out.selected, true);
  });
});

test("an empty or link-only original post keeps scoring and verbatim publication", async (t) => {
  for (const text of ["", "https://example.org/launch"]) await t.test(text || "media-only", async () => {
    const beforeLen = requests.length;
    const run = await runFresh(missingArticle({ xPost: { text, media: [] } }));
    const out = normalizeAnalysis(run);
    const seen = requests.slice(beforeLen).map((r) => r.step);
    assert.equal(seen.filter((step) => step === "score").length, 2);
    assert.equal(seen.filter((step) => step === "understand" || step === "summarize").length, 0);
    assert.equal(run.writing?.kind, "verbatim");
    assert.equal(out.relevance, "pass");
    assert.equal(out.selected, true);
    assert.equal(isPoolEligible({ participationMode: "editorial", relevance: out.relevance, title: out.titleZh, summary: out.summaryZh, originalPost: true }), true);
  });
});

test("a later material revision can be scored after the title-only revision waits", async () => {
  const input = missingArticle();
  assert.equal(normalizeAnalysis(await runFresh(input)).relevance, "unknown");
  const beforeLen = requests.length;
  const out = normalizeAnalysis(await runFresh({ ...input, revision: 2, bodyStatus: "ok", bodyText: "来源确认新车上市。" }));
  assert.equal(requests.slice(beforeLen).filter((r) => r.step === "score").length, 2);
  assert.equal(out.relevance, "pass");
  assert.equal(out.selected, true);
});

const consistencyMaterial = (name: string) => ({ sourceId: SOURCE, url: `https://example.org/${SOURCE}/${name}`, title: `A lab releases a model ${name}`,
  bodyText: `A lab released a model ${name}. ` + "The release includes benchmark results and pricing details. ".repeat(12),
  bodyStatus: "ok" as const, via: "fetch" as const, publishedAt: new Date() });

test("a late successful analysis preserves newer input awaiting processing", async () => {
  const input = consistencyMaterial("stale-success");
  const { articleId } = await upsertMaterial(input);
  const waiting = { entered: gate(), release: gate() };
  prefilterHold = waiting;
  const pending = processArticle(articleId);
  await waiting.entered.promise;
  try {
    const revised = await upsertMaterial({ ...input, title: "The lab corrects the release", bodyText: "Corrected benchmark and pricing details. ".repeat(12) });
    assert.equal(revised.revised, true);
  } finally {
    prefilterHold = null;
    waiting.release.open();
  }
  const result = await pending;
  const [current] = await sql`SELECT revision,processing_state,processing_error FROM articles WHERE id=${articleId}`;
  assert.deepEqual({ ...current }, { revision: 2, processing_state: "new", processing_error: null },
    "the recovery sweep must still see the new revision as unprocessed");
  assert.equal(result.state, "stale");
  const analyses = await sql`SELECT input_revision FROM analyses WHERE article_id=${articleId}`;
  assert.deepEqual(analyses.map(r => r.input_revision), [1], "the obsolete result is retained only against its original input");
  assert.equal((await sql`SELECT 1 FROM publications WHERE article_id=${articleId}`).length, 0);
});

test("a failed analysis commit rolls back its judgement and receipt completion; retry reuses the saved responses", async () => {
  const { articleId } = await upsertMaterial(consistencyMaterial("atomic-commit"));
  const subject = `article:${articleId}@1`;
  await sql.unsafe(`CREATE FUNCTION reject_analysis_completion() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.processing_state = 'analyzed' THEN RAISE EXCEPTION 'injected analysis commit failure'; END IF; RETURN NEW; END $$`);
  await sql.unsafe("CREATE TRIGGER reject_analysis_completion BEFORE UPDATE ON articles FOR EACH ROW EXECUTE FUNCTION reject_analysis_completion()");
  try {
    assert.equal((await processArticle(articleId)).state, "retrying");
  } finally {
    await sql.unsafe("DROP TRIGGER reject_analysis_completion ON articles");
    await sql.unsafe("DROP FUNCTION reject_analysis_completion()");
  }
  assert.equal((await sql`SELECT 1 FROM analyses WHERE article_id=${articleId}`).length, 0, "a failed commit cannot leave a usable partial judgement");
  const received = await sql`SELECT id,status FROM receipts WHERE subject=${subject} ORDER BY id`;
  assert.ok(received.length > 0, "paid responses arrived before the business failure");
  assert.ok(received.every(r => r.status === "received"), "receipt completion rolls back with the judgement");
  const [failed] = await sql`SELECT processing_state,processing_error FROM articles WHERE id=${articleId}`;
  assert.equal(failed!.processing_state, "new");
  assert.match(failed!.processing_error, /injected analysis commit failure/);
  assert.equal((await sql`SELECT 1 FROM publications WHERE article_id=${articleId}`).length, 0);
  const hits = provider.hits();
  assert.equal((await processArticle(articleId)).state, "pass");
  assert.equal(provider.hits(), hits, "retry commits the persisted responses without buying them again");
  assert.equal((await sql`SELECT 1 FROM analyses WHERE article_id=${articleId}`).length, 1);
  const completed = await sql`SELECT id,status FROM receipts WHERE subject=${subject} ORDER BY id`;
  assert.deepEqual(completed.map(r => r.id), received.map(r => r.id));
  assert.ok(completed.every(r => r.status === "completed"));
  assert.deepEqual({ ...(await sql`SELECT selected, selection_candidate FROM publications WHERE article_id=${articleId}`)[0] },
    { selected: false, selection_candidate: true }, "saved analysis nominates a candidate while news identity is pending");
});

test("a source tagged 外文 while an X candidate waits for grouping cannot get an automatic seat", async () => {
  const { publishArticle } = await import("@aihot/backend/publication/publish");
  const id = await article("TAGCHANGEDX", { sourceId: X_SOURCE });
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,category,title_zh,summary_zh,score,selected,output)
    SELECT id,revision,'rule','pass','new-car','测试发布','高分待分组的报道',91,true,'{}' FROM articles WHERE id=${id}`;
  await sql`UPDATE articles SET grouping_status='complete', grouped_at=now(), selection_adds_value=true WHERE id=${id}`;
  let publishing: ReturnType<typeof publishArticle> | undefined;
  await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('report_candidates'))`;
    publishing = publishArticle(id);
    for (let attempts = 0; ; attempts++) {
      const blocked = await tx`SELECT 1 FROM pg_locks
        WHERE locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND objid=hashtext('report_candidates')::oid AND NOT granted`;
      if (blocked.length) break;
      assert.ok(attempts < 300, "publication did not reach the release lock");
      await delay(10);
    }
    const [s] = await sql`SELECT updated_at FROM sources WHERE id=${X_SOURCE}`;
    await updateSource(X_SOURCE, { version: s!.updated_at.toISOString(), patch: { tags: ["外文"] }, reason: "fixture" }, "fixture");
  });
  await publishing;
  const [out] = await sql`SELECT visibility, selected, selection_candidate FROM publications WHERE article_id=${id}`;
  assert.deepEqual([out!.visibility, out!.selected, out!.selection_candidate], ["public", false, false]);
  assert.equal((await sql`SELECT 1 FROM selected_state WHERE article_id=${id} AND in_set`).length, 0);
  const { overrideFields } = await import("@aihot/backend/admin/content");
  const adjust = (version: number, fields: Record<string, unknown>, clear?: string[]) =>
    overrideFields(id, { version, fields, clear, reason: "fixture" }, "fixture");
  await adjust(0, { selected: true });
  await adjust(1, { title: "人工调整标题" });
  assert.equal((await publishArticle(id))?.selected, true);
  await adjust(2, {}, ["selected"]);
  const [reverted] = await sql`SELECT selected,selection_candidate,visibility FROM publications WHERE article_id=${id}`;
  assert.deepEqual({ ...reverted }, { selected: false, selection_candidate: false, visibility: "public" });
  assert.equal((await sql`SELECT 1 FROM selected_state WHERE article_id=${id} AND in_set`).length, 0);
  assert.equal((await publishArticle(id))?.selected, false);
});

test("the explicit price exception keeps the weighted score but prevents automatic selection at every ordinary tier", async () => {
  const { ScoreSchema, shownScore } = await import("@aihot/backend/editorial/analyze");
  for (const attentionScore of [null, true, false, [], ["98"], "", " ", "0x60", "2e1"]) {
    assert.equal(ScoreSchema.safeParse({ attentionScore }).success, false);
  }
  assert.equal(ScoreSchema.parse({ attentionScore: " 98 " }).attentionScore, 98);
  const id = await article("PRICE_TRIM", { title: "PRICE_TRIM 单一版本从39.99万上调到40.99万，其他版本不变" });
  const result = await analyzeArticle(id);
  assert.deepEqual([result!.output!.score, (await row(id)).selected], [46, false]);
  const small = ScoreSchema.parse({ attentionScore: 46, exclusion: "minor_single_trim_raise" });
  const scores = { threshold: 40, model: "fixture", values: [46, 46], receiptIds: [], reused: false };
  for (const tier of ["T1", "T1_5", "T2"]) {
    const threshold = selectionThreshold({ tier });
    const held = { ...scores, exclusion: small.exclusion };
    assert.equal(shownScore(held), 46);
    assert.equal(scoresSelect(held, threshold), false);
    assert.equal(scoresSelect(scores, threshold), true);
  }
});

test("only a grounded single focus can overturn a composite label, without fabricating a fact", async () => {
  const titleZh = "理想i6第23万辆量产车下线，首月交付突破20000辆";
  const summaryZh = "理想i6第23万辆量产车正式下线。10月28日上市的理想i6首月交付突破20000辆。";
  const input = (await loadAnalyzeInput(await article("FOCUS", { bodyText: summaryZh })))!;
  const check = (bodyText: string, summary = summaryZh, quotes?: string[], title = titleZh) => {
    const a = { ...input, title, bodyText };
    const structure = normalizeStructure(StructureSchema.parse({
      scope: "composite", scopeQuotes: quotes, fact: null, category: "new-car", tags: [], subjects: ["li-auto"],
    }), a);
    return normalizeAnalysis({ prefilter: null, scores: null,
      structure: { ...structure, model: "fixture", receiptId: 1, reused: false },
      writing: { titleZh: title, summaryZh: summary, kind: "summarize", model: "fixture", receiptIds: [], reused: false, reasonZh: null },
    }, a);
  };
  const main = check(summaryZh);
  assert.equal(main.scope, "single");
  assert.equal(main.fact, null);
  assert.equal(check(summaryZh.replace("。10月", "。同时，10月")).scope, "single");
  assert.equal(check(summaryZh + "此外，公司发布新车，定价20万元。").scope, "composite");
  assert.equal(check(summaryZh, summaryZh, ["第23万辆量产车正式下线", "首月交付突破20000辆"]).scope, "composite");
  assert.equal(check(summaryZh.replace("23万","24万")).scope, "composite");
  assert.equal(check(summaryZh + "同时宣布新车累计订单超过5万辆。").scope, "composite");
  assert.equal(check(summaryZh + "小米SU7也在同日上市。").scope, "composite");
  assert.equal(check(summaryZh, "本周新车盘点，理想i6第23万辆量产车下线。").scope, "composite");
  assert.equal(check("", summaryZh).scope, "unknown");
  const launch = "问界新M7正式上市，售价28.98万元起，全系标配800V平台。";
  assert.equal(check(launch, launch, undefined, launch).scope, "single");
  assert.equal(check(launch + "首小时大定破5800辆。", launch, undefined, launch).scope, "composite");
  const offer = "蔚来ET5T上市，限时售价21.98万至25.98万元";
  const range = "蔚来ET5T正式上市，共4款配置，限时先享价21.98万至25.98万元。";
  assert.equal(check(range, range, undefined, offer).scope, "single");
  assert.equal(check(range.replace("25.98", "26.98"), range, undefined, offer).scope, "composite");
  assert.equal(check(range + "次月又宣布延长活动。", range, undefined, offer).scope, "composite");
  assert.equal(check(range + "品牌累计销量破300万辆。", range, undefined, offer).scope, "composite");
});

test("monetary scales stay with their source currency and ambiguous amounts are left untouched", () => {
  const correct = currencyCopy("83,8 triệu đồng. 112,5 triệu đồng. 2.3 billion USD. 4 crore rupees. 17億円。25억 원。€8.5 million.");
  assert.equal(correct("83.8 万越南盾、112.5 万越南盾"), "8380万越南盾、1.125亿越南盾");
  assert.equal(correct("2.3亿美元、4万卢比、17万日元、25万韩元、8.5万欧元"), "23亿美元、4000万卢比、17亿日元、25亿韩元、850万欧元");
  assert.equal(correct("83.8万元、8380万越南盾、1.125亿越南盾"), "83.8万元、8380万越南盾、1.125亿越南盾");
  assert.equal(currencyCopy("3 million euros, 3 billion euros")("3万欧元"), "3万欧元");
  assert.equal(measures("75 kWh, 120 kW, 35 minutes, 300 km"), measures("75千瓦时、120千瓦、35分钟、300公里"));
  assert.notEqual(measures("120 kW"), measures("120 kWh"));
  assert.notEqual(measures("50 mi"), measures("50公里"));
});

test("a campaign boundary remains separate from a second offer and unrelated exclusions", () => {
  const body = "尾款减5000元；上述优惠适用于全新车及展车，不包括试驾车、认证二手车等已上牌车辆。认证二手车另享补贴。";
  assert.equal(offerScope(body, "尾款减5000元。"), "适用车辆为全新车、展车，排除试驾车、认证二手车、已上牌车辆。");
  assert.equal(offerScope(body.replace("展车", "部分地区展车"), "尾款减5000元。"), "");
  const dates = "置换补贴有效期至2027年3月1日。免息贷款截至2027年4月30日（含）。";
  assert.deepEqual(offerDeadlines(dates, "免息贷款和置换补贴"), ["置换补贴的截止日为2027年3月1日。", "免息贷款的截止日为2027年4月30日（含当日）。"]);
  assert.deepEqual(offerDeadlines(dates + "置换补贴截至2027年4月1日。", "置换补贴"), []);
  assert.ok(needsOfferReview("置换与免息不可同时享受。", "购车有免息权益。"));
});

test("parallel evidence needs a subject and an exact percentage, preserving exceptions", async () => {
  const clause = "星河车队在北区的运营车辆占比为31%";
  const line = clause + "；南区另外部署了公交车。";
  const a = (await loadAnalyzeInput(await article("PERCENTAGE", { bodyText: line + "\n" + LONG })))!;
  const copy = { titleZh: "运营数据", summaryZh: "各区车队运营情况。", reasonZh: null };
  const anchors: [string,string][] = [["星河车队", "星河车队"], ["31%", "31%"]];
  const fact = { first: 1, last: 1, text: "北区运营车辆占星河车队的31%。", anchors, clause, complete: true };
  assert.deepEqual(reviewedDetails(a, copy, reviewLines(a), [fact]), [fact.text]);
  assert.deepEqual(reviewedDetails(a, copy, reviewLines(a), [{ ...fact, text: fact.text.replace("31%", "31万") }]), []);
  const caveat = { ...a, bodyText: clause + "；不含外包车。\n" + LONG };
  assert.deepEqual(reviewedDetails(caveat, copy, reviewLines(caveat), [fact]), []);
});
