// Failure modes: a duplicate loses the official representative slot; an already-covered follow-up
// still takes a fresh selected slot; unseen/pending reports are treated as previously selected;
// a roundup invents a fact to suppress overlap; missing value output silently approves publication;
// a later no-op grouping erases a prior low-increment decision; a material revision silently approves
// a rejected follow-up or cannot regain its slot after adding evidence. Older confirmed identities
// must not be reevaluated merely because they predate the value field. Prompts use real samples.
// A duplicate of a fact rejected for low increment must not gain a first selected seat merely by
// sharing its identity or URL; better reporting of an unseen fact can still become its first pick.
// A launch selected before the identity window is forgotten, so an official re-introduction weeks
// later takes a fresh selected seat (and a push) as if it were new.
// One piece of news, one card (events/cards.ts): a report the judge calls a development of a fact's
// first report opens a second card for news already on screen; a report joins a fact without a card
// while another fact holds the card; history and composites, which have no fact, sit next to the card
// that told the same news; a real development, or a pair only one model calls the same, folds and
// hides news; a card out of range or a report that will not be selected costs paid calls; a failed
// call lets the duplicate out; a report an editor took out still merges facts; the owner's post and
// article show twice, or the post goes while the article is not shown; a revision brings back a report
// that stayed out.
// One happening, one card, in stages (站长 2026-12-20): a report about to open a card faces the cards of
// its own event line first, whatever their similarity; about one of them it joins that card whoever it
// comes from, the party's post as much as the press's; the next stage opens a card and retires the card
// before it, only when both models see the stage and the review is sure; a statement joins the same
// party's earlier one unless it discloses news of its own; the fourth card of a story in three days is
// kept from any source, and a fact that gains its first card later counts too; the sweep reads the cards
// already on screen and retires them report by report.
// A report the judge calls a retelling takes no card when it arrives, from its own fact's card or
// another fact's, on a revision too, whatever its outlet; judged fuller and restating it is read as
// retelling. Its findings stay on its membership row when it folds or its fact merges; a revision's
// ruling carries the retelling finding only. A report outside the selection is asked about the five
// facts most like it only, and about the fact it keeps whatever its similarity; a selected report
// and a roundup are asked about all of them.
import { embeddingsStub, stub, stubEmbedding, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { looksLikeStance, readerOf } from "@aihot/backend/events/cards";
import { sweepCards } from "@aihot/backend/events/cardSweep";
import { runCardsSettleJob } from "@aihot/backend/jobs/events";
import { ENGINE_SCHEDULES } from "../apps/worker/src/schedules.ts";
import { groupArticle } from "@aihot/backend/events/group";
import { mergeFactInto } from "@aihot/backend/events/merge";
import { candidateViews } from "@aihot/backend/events/recall";
import { BatchSchema, cardSlot, normalizeSlot, reportText } from "@aihot/backend/events/relate";
import { publishArticle } from "@aihot/backend/publication/publish";
import { SEAT_COLUMNS, seatDrift, type SeatRow } from "@aihot/backend/publication/seats";
import { loadTimeline } from "@aihot/backend/publication/timeline";
import { loadStoryDetail } from "@aihot/backend/publication/stories";
import { overrideFields, setVisibility } from "@aihot/backend/admin/content";
import { installModules } from "@aihot/backend/modules";
import { stopBoss } from "@aihot/backend/jobs/queue";

const sourceId = `news-value-${tag()}`;
const ownArticles = `${sourceId}-own-articles`, ownPosts = `${sourceId}-own-posts`;
/** What each model answers about a pair, where it differs from `relation`. */
let pairAnswers: { deepseek: string; mimo: string } | null = null;
/** Where each model puts the report toward a card (cards.ts): ABOUT_CARD, NEXT_STAGE or SEPARATE. By default the same news is about the card, anything else another piece of news. */
let slots: { deepseek: string; mimo: string } | null = null;
/** The review model's confidence on a pair. */
let reviewConfidence = 1;
/** Whether each model lets a statement join the same party's earlier card. */
let stanceFolds = { deepseek: false, mimo: false };
let pairFails = false;
let pairCalls = 0;
let relation = "SAME_STORY";
let sameOccurrenceTitle: string | null = null;
let selection: unknown = { addsValue: true, reason: "明确的新结果" };
const users: string[] = [];
const provider = await stub((_hit, req) => {
  const body = JSON.parse(req.body);
  const user = String(body.messages.at(-1).content);
  users.push(user);
  const mimo = String(body.model).includes("mimo");
  const ids = [...user.matchAll(/【候选 (C\d+)】/g)].map(m => m[1]);
  const matching = new Set([...user.matchAll(/【候选 (C\d+)】（该事实已有 \d+ 篇报道；事实标题：(.*)）/g)]
    .filter(m => m[2] === sameOccurrenceTitle).map(m => m[1]));
  if (user.includes("是否并进")) {
    return { choices: [{ message: { content: JSON.stringify({ a: "a", b: "b", fold: mimo ? stanceFolds.mimo : stanceFolds.deepseek, disclosure: "", confidence: 1 }) } }] };
  }
  if (user.includes("报道 A")) {
    pairCalls += 1;
    if (pairFails) return { choices: [{ message: { content: "不是 JSON" } }] };
  }
  const pairRelation = !pairAnswers ? relation : mimo ? pairAnswers.mimo : pairAnswers.deepseek;
  const answer = user.includes("报道 A")
    ? { a: "a", b: "b", relation: pairRelation, confidence: mimo ? reviewConfidence : 1, difference: "",
        slot: slots ? (mimo ? slots.mimo : slots.deepseek) : pairRelation === "SAME_OCCURRENCE" ? "ABOUT_CARD" : "SEPARATE" }
    : { query: "当前动作", decisions: ids.map(id => ({ id,
      relation: sameOccurrenceTitle ? matching.has(id) ? "SAME_OCCURRENCE" : "UNRELATED" : relation, confidence: 1, note: "" })), selection };
  return { choices: [{ message: { content: JSON.stringify(answer) } }] };
});
for (const name of ["DEEPSEEK", "XIAOMI_MIMO"]) {
  process.env[`${name}_BASE_URL`] = `${provider.url}/v1`;
  process.env[`${name}_API_KEY`] = "test-key";
}
const embeddings = await embeddingsStub();
before(async () => {
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES
    (${sourceId},'News value','rss','T1','editorial','2100-01-01'),
    (${ownArticles},'Owner articles','mp_account','T1_5','editorial','2100-01-01'),
    (${ownPosts},'Owner posts','x_search','T1_5','editorial','2100-01-01')`;
  // Repeated grouping and card comparisons exercise the local stubs without hitting production rate limits.
  await sql`UPDATE budgets SET per_minute = 10000, per_hour = 100000, per_day = 1000000 WHERE service IN ('dashscope', 'deepseek')`;
  installModules([{ name: "test-owner", independentSelectedSources: [ownArticles], independentSelectedEchoes: { [ownPosts]: ownArticles } }]);
});
after(async () => { installModules([]); await provider.close(); await embeddings.close(); await stopBoss(); await closeDb(); });
let familyIndex = 0;
const family = () => Array.from({ length: 24 }, (_, i) => String.fromCharCode(0x3400 + familyIndex * 30 + i)).join("") + (++familyIndex, "");
async function report(text: string, scope = "single", selected = true, from = sourceId, publishedAt = new Date()) {
  const { articleId } = await upsertMaterial({ sourceId: from, url: `https://example.org/value/${randomUUID()}`, title: text,
    bodyText: text, bodyStatus: "ok", via: "fetch", publishedAt });
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,category,score,selected,output)
    VALUES(${articleId},1,'rule','pass',${text},${text},'tech',80,${selected},${sql.json({ scope, fact: scope === "composite" ? null : { title: text, subject: text, action: "发布", object: text } })})`;
  await publishArticle(articleId);
  return articleId;
}
async function root(text: string, selected = true) {
  const id = await report(text, "single", selected);
  const before = provider.hits();
  const result = await groupArticle(id);
  assert.equal(provider.hits(), before, "no candidates need no extra judgement call");
  await releasedMinuteAgo(id);
  return { id, result };
}
/** Released a minute ago: a later reader still sees it as prior coverage when the VM's clock steps back (on the CI VMs by as much as 0.4 s). */
const releasedMinuteAgo = (id: string) => sql`UPDATE publications SET visible_after = visible_after - interval '1 minute' WHERE article_id = ${id}`;
async function state(id: string) {
  return (await sql`SELECT a.selection_adds_value,a.selection_value_reason,a.grouping_status,p.selected,p.seat,p.eligible,p.fact_id
    FROM articles a JOIN publications p ON p.article_id=a.id WHERE a.id=${id}`)[0]!;
}
/** The judge's findings kept on a report's membership row. */
const flags = (id: string) => sql`SELECT fuller_source, restates_others FROM fact_articles WHERE article_id = ${id}`;

test("value output is required and boolean, never a silent approval", () => {
  const base = { query: "fact", decisions: [] };
  assert.equal(BatchSchema.safeParse(base).success, false);
  assert.equal(BatchSchema.safeParse({ ...base, selection: { addsValue: "true", reason: "" } }).success, false);
  assert.equal(BatchSchema.safeParse({ ...base, selection: { addsValue: false } }).success, false);
  assert.equal(BatchSchema.safeParse({ ...base, selection: { addsValue: true, reason: "不同发生" } }).success, true);
});

test("same-fact reports stay in the selection without taking the card from the first report", async () => {
  const text = family();
  const first = await root(text);
  relation = "SAME_OCCURRENCE";
  selection = { addsValue: false, reason: "相同发布" };
  const id = await report(text);
  assert.equal((await groupArticle(id)).factId, first.result.factId);
  const row = await state(id);
  // 更替语义（站长 12-02）：后到的转述不进精选（事实的「另外 N 家」可读），卡留给首报。
  assert.equal(row.selection_adds_value, false);
  assert.equal(row.selected, false);
  assert.equal((await state(first.id)).selected, true, "the first report keeps the card");
});

test("a Weibo retelling cannot take the seat the media already holds; an all-Weibo fact still grants it", async () => {
  const text = family();
  const first = await root(text);
  assert.equal((await sql`SELECT seat FROM publications WHERE article_id=${first.id}`)[0]!.seat, true);
  const wbSource = `weibo-${tag()}`;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES (${wbSource},'WB retell','json_list','T2','editorial','2100-01-01')`;
  relation = "SAME_OCCURRENCE";
  selection = { addsValue: true, reason: "同一新闻的代表报道候选" };
  const retell = await report(text, "single", true, wbSource);
  await sql`UPDATE analyses SET score=90 WHERE article_id=${retell}`;
  assert.equal((await groupArticle(retell)).factId, first.result.factId);
  const seats = (id: string) => sql<{ seat: boolean; selected: boolean }[]>`SELECT seat, selected FROM publications WHERE article_id=${id}`;
  // 更替语义（站长 12-02）：转述不进精选（组内「另外 N 家」可读）；卡留在首发的媒体稿上。
  assert.deepEqual((await seats(retell))[0], { seat: true, selected: false }, "the retelling folds out of 精选 (non-selected rows keep a visibility seat)");
  assert.deepEqual((await seats(first.id))[0], { seat: true, selected: true }, "the first press report holds the card");
  assert.notEqual((await sql`SELECT in_set FROM selected_state WHERE article_id=${retell}`)[0]?.in_set, true, "the retelling never enters the machine-selected set");
  const { cards } = await loadTimeline({ channel: "all", category: null, tag: null, limit: 40, now: new Date(Date.now() + 1000) } as never);
  // 折叠出精选的转述不进首页成员池：本事实一张卡，卡面=首发的媒体稿（非 90 分转述帖）。
  const own = cards.filter(c => [first.id, retell].includes(c.item.id));
  assert.deepEqual(own.map(c => c.item.id), [first.id], "one card for this fact, the first press report");
  const solo = await report(family(), "single", true, wbSource);
  assert.equal((await groupArticle(solo)).verdict, "new-story");
  assert.equal((await seats(solo))[0]!.seat, true, "a fact only Weibo reports still seats its account post");
});

test("a report with surer sources takes the card of the news it confirms; a mere retelling folds", async () => {
  const text = family();
  const seatOf = async (id: string) => (await sql`SELECT seat FROM publications WHERE article_id=${id}`)[0]!.seat;
  // Ordinary media throughout: no party involved, so the fuller account is what tells the reports apart.
  const press = `${sourceId}-press-${tag()}`;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES (${press},'Press','rss','T2','editorial','2100-01-01')`;
  // The scoop is on screen first; a same-occurrence retelling of it folds under the scoop's card.
  const first = await report(text, "single", true, press);
  const opened = await groupArticle(first);
  assert.equal(opened.verdict, "new-story");
  await releasedMinuteAgo(first);
  const scoop = { id: first, result: opened };
  relation = "SAME_OCCURRENCE";
  selection = { addsValue: false, reason: "重复同一爆料" };
  const retell = await report(text + "转述", "single", true, press);
  assert.equal((await groupArticle(retell)).factId, scoop.result.factId);
  // 无新信源的转述换不了卡：爆料人持卡（最新轨），转述在组内「另外 N 家」可读。
  assert.equal(await seatOf(scoop.id), true, "the scoop holds the card");

  // The same news, confirmed with parties the scoop did not have: a fuller account takes the card.
  selection = { addsValue: true, reason: "向当事方与两家合作方求证得到确认", fullerSource: true };
  const fuller = await report(text + "多方求证", "single", true, press);
  const result = await groupArticle(fuller);
  assert.equal(result.factId, scoop.result.factId, "the fuller account joins the same fact");
  assert.deepEqual(result.retired, [scoop.id], "the scoop gives way, once the fuller report is shown");
  assert.deepEqual([await seatOf(fuller), (await state(scoop.id)).selected], [true, false], "the fuller report holds the card; the scoop leaves 精选");
  assert.equal((await state(scoop.id)).fact_id, scoop.result.factId, "the scoop stays in the event as the first report");
  assert.equal(await cards([fuller, scoop.id]), 1, "one card for the news, the fuller one");

  // 既判「更全」又判「转述」的稿子按转述读（站长 2026-12-02：转述他人信源的永远不换卡；12-08 一篇 50 分的微博稿
  // 占过同事实四篇 58–60 分精选的卡）。换卡那一刻读到的是模型的两个判定，折叠后两个判定都留在它的成员行上。
  selection = { addsValue: true, reason: "综合已有报道并补充了后续进展", fullerSource: true, restatesOthers: true };
  const retelling = await report(text + "综合转述", "single", true, press);
  const result2 = await groupArticle(retelling);
  assert.deepEqual([result2.factId, result2.retired], [scoop.result.factId, undefined], "judged fuller and restating, it takes no card");
  assert.deepEqual([(await state(retelling)).selected, await seatOf(fuller), (await state(fuller)).selected], [false, true, true], "it folds; the fuller account keeps the card");
  assert.deepEqual((await flags(retelling))[0], { fuller_source: true, restates_others: true }, "both findings stay on its membership row");

  // 完整三连更替（站长小米例）：爆料 → 求证 → 当事方官宣，官宣最终持卡。
  const partySource = `${sourceId}-party-${tag()}`;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES (${partySource},'Party','rss','T1','editorial','2100-01-01')`;
  relation = "SAME_OCCURRENCE";
  selection = { addsValue: true, reason: "当事方发布", fullerSource: true };
  const announce = await report(text + "官方公告", "single", true, partySource);
  const result3 = await groupArticle(announce);
  assert.equal(result3.factId, scoop.result.factId, "the announcement joins the same fact");
  assert.deepEqual(result3.retired, [fuller], "the announcement displaces the fuller account");
  assert.deepEqual([await seatOf(announce), (await state(fuller)).selected, (await state(scoop.id)).selected], [true, false, false]);
  assert.equal(await cards([announce, fuller, scoop.id]), 1, "still one card after three turns");

  // The event page tells how the account grew: the first report, then the one with sources of its own.
  const detail = (await loadStoryDetail(scoop.result.storyId!))!;
  assert.equal(detail.developments.length, 1, "one happening, however many reports");
  const [only] = detail.developments;
  assert.deepEqual([only!.track, only!.representative.id], ["party", announce], "the announcement holds the card (most-authority track)");
  assert.deepEqual(only!.chain.map((r) => [r.id, r.source.name]), [[scoop.id, "Press"], [fuller, "Press"]], "the route: the first report, then the fuller confirmation; the retelling added nothing and is left out");
});

test("a listed outlet the judge calls a retelling takes no card from the first report; its own account still does", async () => {
  const text = family();
  const press = `${sourceId}-press-${tag()}`;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES (${press},'Press','rss','T2','editorial','2100-01-01'),
    ('web-autohome-original','Listed outlet','rss','T2','editorial','2100-01-01') ON CONFLICT (id) DO NOTHING`;
  const first = await report(text, "single", true, press);
  const opened = await groupArticle(first);
  assert.equal(opened.verdict, "new-story");
  await releasedMinuteAgo(first);
  relation = "SAME_OCCURRENCE";
  selection = { addsValue: true, reason: "据首报综合", restatesOthers: true };
  const retell = await report(text + "转述", "single", true, "web-autohome-original");
  const result = await groupArticle(retell);
  assert.deepEqual([result.factId, result.retired], [opened.factId, undefined], "a retelling takes no card, whatever its outlet");
  assert.deepEqual([(await state(retell)).selected, (await state(first)).selected], [false, true], "the first report keeps the card");
  assert.deepEqual((await flags(retell))[0], { fuller_source: false, restates_others: true }, "the finding stays on its membership row");
  // 名单里的权威媒体自己的稿子压过普通来源的首报（站长 11-29：当事人 > 权威媒体 > 发布早）。
  selection = { addsValue: true, reason: "向当事方求证得到确认" };
  const own = await report(text + "求证", "single", true, "web-autohome-original");
  const later = await groupArticle(own);
  assert.deepEqual([later.factId, later.retired, (await state(own)).selected], [opened.factId, [first], true], "the outlet's own account takes the card");
});

test("a revised report the judge calls a retelling takes no card through its outlet's authority; once found, the finding stays with it", async () => {
  const text = family();
  const press = `${sourceId}-press-${tag()}`;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES (${press},'Press','rss','T2','editorial','2100-01-01'),
    ('web-autohome-original','Listed outlet','rss','T2','editorial','2100-01-01') ON CONFLICT (id) DO NOTHING`;
  const first = await report(text, "single", true, press);
  const opened = await groupArticle(first);
  await releasedMinuteAgo(first);
  relation = "SAME_OCCURRENCE";
  selection = { addsValue: true, reason: "明确的新结果" };
  // The outlet's report first stays under the selection threshold: it joins the fact under the first report's
  // card without facing it, so with no finding about its sources. Its revision below passes and is judged.
  const id = await report(text + "报道", "single", false, "web-autohome-original");
  const joined = await groupArticle(id);
  assert.deepEqual([joined.verdict, joined.factId, (await state(id)).selected, (await state(id)).fact_id, (await state(first)).selected],
    ["same-fact", opened.factId, false, opened.factId, true], "fixture: the report sits in the fact under the first report's card");
  const [article] = await sql`SELECT url, published_at FROM articles WHERE id = ${id}`;
  for (const [revision, restates] of [[2, true], [3, false]] as const) {
    const revised = text + (restates ? "补充了细节的转述" : "向当事方求证得到确认");
    await upsertMaterial({ sourceId: "web-autohome-original", url: article!.url, title: revised, bodyText: revised,
      bodyStatus: "ok", via: "fetch", publishedAt: article!.published_at });
    await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,category,score,selected,output)
      VALUES(${id},${revision},'rule','pass',${revised},${revised},'tech',80,true,
        ${sql.json({ scope: "single", fact: { title: revised, subject: text, action: "介绍", object: text } })})`;
    selection = { addsValue: true, reason: restates ? "仍是转述" : "向当事方求证得到确认", restatesOthers: restates };
    relation = "UNRELATED"; // The new value judgement cannot move its established identity.
    const result = await groupArticle(id);
    assert.deepEqual([result.verdict, result.factId], ["kept", opened.factId]);
    assert.deepEqual([(await state(id)).selected, (await state(first)).selected], [false, true],
      restates ? "a retelling takes no card" : "called a retelling once, it stays one (判过一次就保留)");
    assert.deepEqual((await flags(id))[0], { fuller_source: false, restates_others: true }, "the finding is kept on its membership row");
  }
});

test("a revision the judge calls fuller takes no card either: it keeps its fact and can only stay out", async () => {
  const text = family();
  const press = `${sourceId}-press-${tag()}`;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES (${press},'Press','rss','T2','editorial','2100-01-01')`;
  const first = await report(text, "single", true, press);
  const opened = await groupArticle(first);
  await releasedMinuteAgo(first);
  relation = "SAME_OCCURRENCE";
  selection = { addsValue: true, reason: "明确的新结果" };
  // Under the selection threshold at first, as the report above: in the fact, not facing its card.
  const id = await report(text + "报道", "single", false, press);
  assert.equal((await groupArticle(id)).verdict, "same-fact");
  const [article] = await sql`SELECT url, published_at FROM articles WHERE id = ${id}`;
  const revised = text + "补充了独家细节";
  await upsertMaterial({ sourceId: press, url: article!.url, title: revised, bodyText: revised, bodyStatus: "ok", via: "fetch", publishedAt: article!.published_at });
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,category,score,selected,output)
    VALUES(${id},2,'rule','pass',${revised},${revised},'tech',80,true,
      ${sql.json({ scope: "single", fact: { title: revised, subject: text, action: "介绍", object: text } })})`;
  // The seat is not settled by a fuller-source claim alone (a late Weibo revision would win here and still
  // fold there), so the revision's ruling reads no such claim — as before this finding was carried at all.
  selection = { addsValue: true, reason: "补充了此前报道没有的信源", fullerSource: true };
  relation = "UNRELATED";
  const result = await groupArticle(id);
  assert.deepEqual([result.verdict, result.factId, result.retired], ["kept", opened.factId, undefined]);
  assert.deepEqual([(await state(id)).selected, (await state(first)).selected], [false, true], "the first report keeps the card");
  assert.deepEqual((await flags(id))[0], { fuller_source: false, restates_others: false }, "no finding is written to the membership row");
});

/** A report's revision in words unlike its fact's other reports: grouping recalls no fact of its own. */
async function reviseElsewhere(id: string, source: string, text: string) {
  const [article] = await sql`SELECT url, published_at FROM articles WHERE id = ${id}`;
  await upsertMaterial({ sourceId: source, url: article!.url, title: text, bodyText: text, bodyStatus: "ok", via: "fetch", publishedAt: article!.published_at });
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,category,score,selected,output)
    VALUES(${id},2,'rule','pass',${text},${text},'tech',80,true,
      ${sql.json({ scope: "single", fact: { title: text, subject: text, action: "介绍", object: text } })})`;
}
const unrecalledOwnFact = async (id: string, factId: number | null | undefined) => {
  const [decision] = await sql<{ candidates: { id: number }[] }[]>`SELECT candidates FROM grouping_decisions WHERE article_id = ${id} AND verdict = 'kept' ORDER BY id DESC LIMIT 1`;
  assert.equal(decision!.candidates.some((c) => c.id === factId), false, "fixture: the revision recalled no fact of its own");
};

test("a revision reads the retelling finding its membership row holds, though it recalled no fact of its own: its own fact's card", async () => {
  const a = family(), c = family();
  const press = `${sourceId}-press-${tag()}`;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES (${press},'Press','rss','T2','editorial','2100-01-01'),
    ('web-autohome-original','Listed outlet','rss','T2','editorial','2100-01-01') ON CONFLICT (id) DO NOTHING`;
  relation = "SAME_OCCURRENCE";
  selection = { addsValue: true, reason: "明确的新结果" };
  const first = await report(a, "single", true, press);
  const opened = await groupArticle(first);
  await releasedMinuteAgo(first);
  // Under the selection threshold at first, and judged a retelling: in the fact, the finding on its row.
  selection = { addsValue: true, reason: "综合已有报道", restatesOthers: true };
  const id = await report(a + "报道", "single", false, "web-autohome-original");
  assert.equal((await groupArticle(id)).factId, opened.factId);
  assert.deepEqual((await flags(id))[0], { fuller_source: false, restates_others: true }, "fixture: the finding is on its membership row");
  // A selected report in words like the revision's: the judge is asked, and finds it unrelated.
  relation = "SAME_STORY";
  selection = { addsValue: true, reason: "明确的新结果" };
  await root(c);
  await reviseElsewhere(id, "web-autohome-original", c + "向当事方求证得到确认");
  // By its outlet's authority alone it would take the card; the standing finding keeps it out.
  relation = "UNRELATED";
  selection = { addsValue: true, reason: "向当事方求证得到确认" };
  const result = await groupArticle(id);
  await unrecalledOwnFact(id, opened.factId);
  assert.deepEqual([result.verdict, result.factId, result.retired], ["kept", opened.factId, undefined], "it takes no card");
  assert.deepEqual([(await state(id)).selected, (await state(first)).selected], [false, true], "the first report keeps the card");
});

test("a revision judged fuller takes no card either, though it recalled no fact of its own", async () => {
  const a = family(), c = family();
  const press = `${sourceId}-press-${tag()}`;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES (${press},'Press','rss','T2','editorial','2100-01-01')`;
  relation = "SAME_OCCURRENCE";
  selection = { addsValue: true, reason: "明确的新结果" };
  const first = await report(a, "single", true, press);
  const opened = await groupArticle(first);
  await releasedMinuteAgo(first);
  const id = await report(a + "报道", "single", false, press);
  assert.equal((await groupArticle(id)).factId, opened.factId);
  relation = "SAME_STORY";
  await root(c);
  await reviseElsewhere(id, press, c + "补充了独家细节");
  relation = "UNRELATED";
  selection = { addsValue: true, reason: "补充了此前报道没有的信源", fullerSource: true };
  const result = await groupArticle(id);
  await unrecalledOwnFact(id, opened.factId);
  assert.deepEqual([result.verdict, result.factId, result.retired], ["kept", opened.factId, undefined], "it takes no card");
  assert.deepEqual([(await state(id)).selected, (await state(first)).selected], [false, true], "the first report keeps the card");
});

for (const sameUrl of [false, true]) test(`a ${sameUrl ? "same-url" : "same-fact"} copy cannot revive a low-increment fact without new value`, async () => {
  const text = family();
  await root(text);
  relation = "SAME_STORY";
  selection = { addsValue: false, reason: "旧能力已被首发报道覆盖" };
  const rejected = await report(text + "再次讲解");
  const previous = await groupArticle(rejected);
  assert.equal((await state(rejected)).selected, false);
  const id = await report(text + "再次讲解");
  if (sameUrl) await sql`UPDATE articles SET url=(SELECT url FROM articles WHERE id=${rejected}) WHERE id=${id}`;
  relation = "SAME_OCCURRENCE";
  sameOccurrenceTitle = text + "再次讲解";
  const calls = provider.hits();
  try {
    const result = await groupArticle(id);
    assert.deepEqual([result.verdict,result.factId], [sameUrl ? "same-url" : "same-fact",previous.factId]);
    assert.deepEqual([(await state(id)).selection_adds_value,(await state(id)).selected], [false,false]);
    assert.ok(provider.hits() > calls, "an unseen target fact still compares with previously selected coverage");
  } finally { sameOccurrenceTitle = null; }
});

for (const alreadySelected of [false, true]) test(`a same-url report can ${alreadySelected ? "replace a selected representative without a call" : "be the first selected report of an unseen fact"}`, async () => {
  const text = family();
  const first = await root(text, alreadySelected);
  const id = await report(text);
  await sql`UPDATE articles SET url=(SELECT url FROM articles WHERE id=${first.id}) WHERE id=${id}`;
  // 同一篇的修订版携带新内容：走 fuller 通道替换旧卡。
  selection = { addsValue: true, reason: "修订版补充了新数据", fullerSource: true };
  relation = "SAME_OCCURRENCE";
  const calls = provider.hits();
  const result = await groupArticle(id);
  assert.deepEqual([result.verdict,result.factId], ["same-url",first.result.factId]);
  assert.equal((await state(id)).selected, true);
  assert.equal(provider.hits(), calls + (alreadySelected ? 0 : 1));
});

test("a low-increment follow-up stays a distinct fact in all content without a selected slot", async () => {
  const text = family();
  const first = await root(text);
  relation = "SAME_STORY";
  selection = { addsValue: false, reason: "仅重复此前披露的能力" };
  const id = await report(text + "再介绍");
  const result = await groupArticle(id);
  assert.equal(result.storyId, first.result.storyId);
  assert.notEqual(result.factId, first.result.factId);
  const row = await state(id);
  assert.deepEqual([row.selection_adds_value,row.selected,row.eligible], [false,false,true]);
  assert.equal((await groupArticle(id)).verdict, "kept");
  assert.equal((await state(id)).selection_adds_value, false, "a no-op retry preserves its value decision");
});

test("a material revision rechecks value in the same batch while keeping its confirmed fact", async () => {
  const text = family();
  await root(text);
  relation = "SAME_STORY";
  selection = { addsValue: false, reason: "重复介绍" };
  const id = await report(text + "讲解");
  const original = await groupArticle(id);
  const [article] = await sql`SELECT url,published_at FROM articles WHERE id=${id}`;
  for (const [revision, addsValue] of [[2, false], [3, true]] as const) {
    const revised = text + (addsValue ? "独立测得新的评测结果" : "调整措辞后的讲解");
    await upsertMaterial({ sourceId, url: article!.url, title: revised, bodyText: revised,
      bodyStatus: "ok", via: "fetch", publishedAt: article!.published_at });
    await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,category,score,selected,output)
      VALUES(${id},${revision},'rule','pass',${revised},${revised},'tech',80,true,
        ${sql.json({ scope: "single", fact: { title: revised, subject: text, action: "介绍", object: text } })})`;
    assert.deepEqual([(await state(id)).grouping_status,(await state(id)).selected], ["pending",false]);
    selection = { addsValue, reason: addsValue ? "补充了新测量结果" : "仅措辞变化" };
    relation = "UNRELATED"; // The new value judgement cannot move its established identity.
    const prompts = users.length;
    const result = await groupArticle(id);
    assert.equal(users.slice(prompts).filter((user) => !user.includes("报道 A")).length, 1, "one existing batch judges the replacement revision");
    assert.deepEqual([result.verdict,result.factId,result.storyId], ["kept",original.factId,original.storyId]);
    assert.deepEqual([(await state(id)).selection_adds_value,(await state(id)).selected], [addsValue,addsValue]);
    const calls = provider.hits();
    await groupArticle(id);
    assert.equal(provider.hits(), calls, "a completed revision keeps its value without another call");
  }
});

test("an older confirmed membership with no value field keeps its existing eligibility", async () => {
  const text = family();
  const first = await root(text);
  await sql`UPDATE articles SET selection_adds_value=NULL,selection_value_reason=NULL WHERE id=${first.id}`;
  const calls = provider.hits();
  assert.equal((await groupArticle(first.id)).verdict, "kept");
  assert.equal(provider.hits(), calls);
  assert.equal((await state(first.id)).selected, true);
});

test("an independent evaluation remains selected as a new fact", async () => {
  const text = family();
  const first = await root(text);
  relation = "SAME_STORY";
  selection = { addsValue: true, reason: "独立评测首次给出结果" };
  const id = await report(text + "新评测");
  // Failure mode: a short generated summary omits the source's independent new evidence, so the
  // existing batch can never assess it. Assert the stored input reaches that actual provider call.
  const sourceEvidence = `${text} 的原文实测：Sticky Sessions 保留会话状态，Endpoint Candidates 分阶段验证新端点。`;
  await sql`UPDATE articles SET body_text=${sourceEvidence} WHERE id=${id}`;
  const result = await groupArticle(id);
  assert.notEqual(result.factId, first.result.factId);
  assert.equal((await state(id)).selected, true);
  assert.ok(users.some((user) => user.includes(sourceEvidence)), "the query's saved source evidence must reach the value judgement");
});

test("a roundup can lose its selected slot while retaining only mention links", async () => {
  const text = family();
  const first = await root(text);
  relation = "ROUNDUP";
  selection = { addsValue: false, reason: "总览没有超出已选报道的信息" };
  const id = await report(text + "总览", "composite");
  assert.equal((await groupArticle(id)).verdict, "roundup");
  assert.deepEqual((await sql`SELECT role FROM fact_articles WHERE article_id=${id} AND fact_id=${first.result.factId!}`).map(r => r.role), ["mention"]);
  const row = await state(id);
  assert.deepEqual([row.selection_adds_value,row.selected,row.eligible,row.fact_id], [false,false,true,null]);
});

// Failure modes: a selected composite has no fact, so its later single-item retelling misses prior
// coverage; or reading-only coverage gets forged into a fact/merge candidate. A terse public summary
// must not erase concrete capabilities already disclosed in the saved source. New evidence still
// deserves selection, and unpublished/unselected/out-of-window material is not reader coverage.
for (const addsValue of [false, true]) test(`a selected composite supplies reading coverage for a ${addsValue ? "new result" : "retelling"} without becoming a fact`, async () => {
  const text = family();
  const background = await report(text + "综合首发", "composite");
  await groupArticle(background);
  await releasedMinuteAgo(background);
  assert.deepEqual([(await state(background)).selected,(await state(background)).fact_id], [true,null]);
  const fullSummary = text + "。" + "已公开能力说明，".repeat(80) + "末项功能支持输出透明图层";
  await sql`UPDATE publications SET summary=${fullSummary} WHERE article_id=${background}`;
  await sql`UPDATE articles SET body_text=${text + "首发原文。" + "原文已披露的其他能力。".repeat(200) + "原文核心功能：可调参数、自动资源和多人联机"} WHERE id=${background}`;
  relation = "SAME_OCCURRENCE"; // Reading context must never be turned into an identity candidate.
  selection = { addsValue, reason: addsValue ? "给出原首发没有的新结果" : "重述综合首发已经披露的能力" };
  const id = await report(text + (addsValue ? "独立新评测" : "单项再次讲解"));
  const calls = provider.hits();
  const result = await groupArticle(id);
  assert.equal((await state(id)).selected, addsValue);
  assert.equal(provider.hits(), calls + 1, "reading coverage is judged in the existing batch with zero fact candidates");
  assert.ok(users.at(-1)!.includes(text + "综合首发"));
  assert.ok(users.at(-1)!.includes("末项功能支持输出透明图层"), "the end of a public composite summary remains readable");
  assert.ok(users.at(-1)!.includes("原文核心功能：可调参数、自动资源和多人联机"), "saved original evidence covers facts omitted by a terse summary");
  assert.doesNotMatch(users.at(-1)!, /【候选 C\d+】/);
  assert.equal(result.verdict, "new-story", "the new report owns its identity independently of the reading context");
  assert.equal((await state(background)).fact_id, null);
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE article_id=${background}`).length, 0);
});

test("reading-only context excludes unselected, nonpublic and old reports", async () => {
  for (const unavailable of ["unselected", "withdrawn", "old"] as const) {
    const text = family();
    const background = await report(text + "综合首发", "composite");
    await groupArticle(background);
    if (unavailable === "unselected") await sql`UPDATE publications SET selected=false WHERE article_id=${background}`;
    if (unavailable === "withdrawn") await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${background}`;
    if (unavailable === "old") await sql`UPDATE publications SET discovered_at=now()-interval '61 days', timeline_at=now()-interval '61 days' WHERE article_id=${background}`;
    selection = { addsValue: false, reason: "不能把不可见资料算作读者已看过" };
    const id = await report(text + "报道");
    const calls = provider.hits();
    await groupArticle(id);
    assert.equal(provider.hits(), calls, unavailable);
    assert.equal((await state(id)).selected, true, unavailable);
  }
});

/** Discovered `days` ago: out of the identity window, still in front of readers who saw it then. */
const age = async (id: string, days: number) => {
  await sql`UPDATE articles SET discovered_at=now()-make_interval(days => ${days}) WHERE id=${id}`;
  await sql`UPDATE publications SET discovered_at=now()-make_interval(days => ${days}) WHERE article_id=${id}`;
};

test("a launch selected before the identity window is still reader coverage for a re-introduction", async () => {
  const text = family();
  const launch = await root(text + "首发");
  await age(launch.id, 15);
  relation = "SAME_OCCURRENCE"; // Reading context must never be turned into an identity candidate.
  selection = { addsValue: false, reason: "再次介绍首发已经披露的能力" };
  const id = await report(text + "再次介绍用法");
  const calls = provider.hits();
  const result = await groupArticle(id);
  assert.equal(provider.hits(), calls + 1, "judged in the batch call");
  assert.ok(users.at(-1)!.includes("已公开精选阅读背景 R1") && users.at(-1)!.includes(text + "首发"));
  assert.doesNotMatch(users.at(-1)!, /【候选 C\d+】/);
  assert.equal(result.verdict, "new-story", "identity keeps its own window");
  assert.deepEqual([(await state(id)).selection_adds_value, (await state(id)).selected], [false, false]);
});

test("a selected fact still among the candidates is not repeated as reading context", async () => {
  const text = family();
  const launch = await root(text + "首发");
  relation = "SAME_OCCURRENCE";
  selection = { addsValue: true, reason: "same fact" };
  const later = await report(text + "首发另一来源"); // keeps the fact in the identity window
  assert.equal((await groupArticle(later)).factId, launch.result.factId);
  await age(launch.id, 20);
  selection = { addsValue: false, reason: "已覆盖" };
  const id = await report(text + "再次介绍");
  await groupArticle(id);
  const batch = users.findLast(u => u.includes(`【新报道】\n标题：${text}再次介绍`))!;
  assert.match(batch, /【候选 C1】/);
  assert.doesNotMatch(batch, /阅读背景/);
});

/**
 * A text only slightly like `of`: close enough to be recalled, not close enough to be judged against.
 * Sought with the stub's own vectors, whose hashing moves a text's cosine a little.
 */
function slightlyLike(of: string) {
  const fresh = Array.from({ length: 40 }, (_, i) => String.fromCharCode(0x8000 + i)).join("");
  const cosine = (a: string, b: string) => {
    const [x, y] = [stubEmbedding(a), stubEmbedding(b)];
    return x.reduce((sum, v, i) => sum + v * y[i]!, 0) / Math.sqrt(x.reduce((s, v) => s + v * v, 0) * y.reduce((s, v) => s + v * v, 0));
  };
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  return range(12, 22).flatMap((share) => range(6, 18).map((n) => of.slice(0, share) + fresh.slice(0, n)))
    .find((candidate) => { const c = cosine(reportText(of, of), reportText(candidate, candidate)); return c >= 0.605 && c < 0.625; });
}

test("a fact only slightly like the report is neither judged nor reading context", async () => {
  const text = family();
  const launch = await root(text + "首发");
  relation = "SAME_OCCURRENCE";
  selection = { addsValue: true, reason: "same fact" };
  const later = text + "首发另一来源";
  assert.equal((await groupArticle(await report(later))).factId, launch.result.factId);
  await age(launch.id, 20);
  const near = slightlyLike(later);
  assert.ok(near, "a report only slightly like the earlier one of that fact");
  const id = await report(near);
  const calls = provider.hits();
  assert.equal((await groupArticle(id)).verdict, "new-story");
  assert.equal(provider.hits(), calls, "not judged against the fact, and the fact's launch is not reading context either");
});

test("a revision is judged against the fact it keeps however unlike the fact's selected report", async () => {
  const text = family();
  const launch = await root(text + "首发");
  relation = "SAME_OCCURRENCE";
  selection = { addsValue: true, reason: "same fact" };
  const id = await report(text + "首发另一来源");
  assert.equal((await groupArticle(id)).factId, launch.result.factId);
  const near = slightlyLike(text + "首发");
  assert.ok(near, "wording only slightly like the fact's selected report");
  const [row] = await sql`SELECT url, published_at FROM articles WHERE id = ${id}`;
  await upsertMaterial({ sourceId, url: row!.url, title: near, bodyText: near, bodyStatus: "ok", via: "fetch", publishedAt: row!.published_at });
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,category,score,selected,output)
    VALUES(${id},2,'rule','pass',${near},${near},'tech',80,true,${sql.json({ scope: "single", fact: { title: near, subject: text, action: "发布", object: text } })})`;
  selection = { addsValue: false, reason: "仅措辞变化" };
  const prompts = users.length;
  assert.equal((await groupArticle(id)).verdict, "kept");
  const batch = users.slice(prompts).find((user) => user.includes(`【新报道】\n标题：${near}`));
  assert.match(batch ?? "", /【候选 C1】（该事实已有 2 篇报道；事实标题：[^\n]*首发）/, "the fact the revision keeps is put to the judge");
});

const cosineOf = (a: string, b: string) => {
  const [x, y] = [stubEmbedding(a), stubEmbedding(b)];
  return x.reduce((sum, v, i) => sum + v * y[i]!, 0) / Math.sqrt(x.reduce((s, v) => s + v * v, 0) * y.reduce((s, v) => s + v * v, 0));
};
/** How much alike two tellings are under the stub's vectors. */
const likeness = (of: string, text: string) => cosineOf(reportText(of, of), reportText(text, text));
/** The tellings most like `of` first. */
const nearest = (of: string, texts: string[]) => texts.toSorted((a, b) => likeness(of, b) - likeness(of, a));
/** What the judge was asked, in order: the fact titles of one batch prompt. */
const factTitles = (user: string) => [...user.matchAll(/事实标题：([^）\n]*)/g)].map((m) => m[1]);
/** News of its own, grouped as such however alike the earlier items. */
async function ownNews(texts: string[]) {
  relation = "UNRELATED";
  const ids: string[] = [];
  for (const text of texts) {
    const id = await report(text);
    assert.equal((await groupArticle(id)).verdict, "new-story");
    await releasedMinuteAgo(id);
    ids.push(id);
  }
  return ids;
}

test("a report outside the selection is asked about the five most similar facts only; a selected one and a roundup about all of them", async () => {
  /** Seven tellings of one base, the first sharing more of its wording each time. */
  const tellings = (base: string) => Array.from({ length: 7 }, (_, i) => base.slice(0, 23 - i) + String.fromCharCode(0x9000 + i));
  /** Groups a telling of `base` whose analysis selected it or not, with an editor's `chosen` when given. */
  const asked = async (selected: boolean, scope: "single" | "composite" = "single", chosen?: boolean) => {
    const base = family(), texts = tellings(base);
    await ownNews(texts);
    relation = "UNRELATED";
    const id = await report(base, scope, selected);
    if (chosen !== undefined) await overrideFields(id, { fields: { selected: chosen }, reason: "编辑改选", version: 0 }, "tester");
    const prompts = users.length;
    assert.equal((await groupArticle(id)).verdict, scope === "composite" ? "roundup" : "new-story");
    const batch = users.slice(prompts).find((user) => user.includes(`【新报道】\n标题：${base}`));
    return { base, texts, titles: factTitles(batch ?? "") };
  };
  /** The tellings most like the report's, however close an order near-equal similarities fall in. */
  const most = (r: Awaited<ReturnType<typeof asked>>, count: number) => nearest(r.base, r.texts).slice(0, count).toSorted();
  const outside = await asked(false);
  const order = nearest(outside.base, outside.texts);
  assert.ok(likeness(outside.base, order[4]!) - likeness(outside.base, order[5]!) > 0.01, "the fifth and the sixth telling are told apart");
  assert.deepEqual(outside.titles.toSorted(), most(outside, 5), "the five facts most like the report");
  const inside = await asked(true);
  assert.deepEqual(inside.titles.toSorted(), most(inside, 7), "a selected report is asked about every fact it recalled");
  // What the publication shows decides: 人工改选排在分析前（publication/publish.ts）。
  const chosen = await asked(false, "single", true);
  assert.deepEqual(chosen.titles.toSorted(), most(chosen, 7), "so is one an editor selected against the analysis");
  const passed = await asked(true, "single", false);
  assert.deepEqual(passed.titles.toSorted(), most(passed, 5), "one an editor took out is asked about five");
  const roundup = await asked(false, "composite");
  assert.deepEqual(roundup.titles.toSorted(), most(roundup, 7), "the events a roundup mentions are all it contributes: it is asked about every one");
});

test("a revision outside the selection is asked about the fact it keeps even when it is the least similar", async () => {
  const base = family();
  const revision = slightlyLike(base);
  assert.ok(revision, "wording only slightly like the first telling, yet recalled");
  const fresh = (from: number, n: number) => Array.from({ length: n }, (_, i) => String.fromCharCode(from + i)).join("");
  const others = Array.from({ length: 6 }, (_, k) => revision.slice(0, revision.length - 1 - k) + fresh(0x9000 + k * 40, 2 + k));
  assert.ok(likeness(revision, base) >= 0.6, "recalled, though not similar enough to be judged on its own");
  const near = nearest(revision, others);
  for (const other of others) assert.ok(likeness(revision, other) >= 0.63 && likeness(revision, other) > likeness(revision, base), "each judged before the fact it keeps");
  assert.ok(likeness(revision, near[4]!) - likeness(revision, near[5]!) > 0.01, "the fifth and the sixth other fact are told apart");
  const [root] = await ownNews([base]);
  relation = "SAME_OCCURRENCE";
  const id = await report(base, "single", false);
  assert.equal((await groupArticle(id)).factId, (await state(root!)).fact_id, "the report joined that fact");
  await ownNews(others);
  const [row] = await sql`SELECT url, published_at FROM articles WHERE id = ${id}`;
  await upsertMaterial({ sourceId, url: row!.url, title: revision, bodyText: revision, bodyStatus: "ok", via: "fetch", publishedAt: row!.published_at });
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,category,score,selected,output)
    VALUES(${id},2,'rule','pass',${revision},${revision},'tech',80,false,${sql.json({ scope: "single", fact: { title: revision, subject: base, action: "发布", object: base } })})`;
  relation = "SAME_OCCURRENCE";
  const prompts = users.length;
  assert.equal((await groupArticle(id)).verdict, "kept");
  const batch = users.slice(prompts).find((user) => user.includes(`【新报道】\n标题：${revision}`));
  const titles = factTitles(batch ?? "");
  assert.deepEqual(titles.slice(0, 5).toSorted(), near.slice(0, 5).toSorted(), "the five facts most like it");
  assert.deepEqual(titles.slice(5), [base], "and the fact it keeps, the least like it, last");
});

for (const prior of [false, true]) test(`an explicit lack of independent findings cannot become a representative with prior selection=${prior}`, async () => {
  const text = family();
  await root(text, prior);
  const id = await report(text + "试驾预告，仅复述上市配置");
  relation = prior ? "SAME_OCCURRENCE" : "SAME_STORY";
  selection = { addsValue: false, noIndependentFinding: true, reason: "无独立试驾结论" };
  await groupArticle(id);
  const row = await state(id);
  assert.equal(row.selection_adds_value, false);
  assert.equal(row.selected, false);
  assert.equal(row.eligible, true);
});

test("unselected candidates are not prior selected coverage", async () => {
  const text = family();
  await root(text, false);
  relation = "SAME_STORY";
  selection = { addsValue: false, reason: "模型误以为候选已精选" };
  const id = await report(text + "新消息");
  await groupArticle(id);
  assert.equal((await state(id)).selection_adds_value, true);
  assert.equal((await state(id)).selected, true);
});

test("value context uses the actually selected report without replacing the identity representative", async () => {
  const text = family();
  const first = await root(text, false);
  const id = await report(text + "公开精选内容");
  relation = "SAME_OCCURRENCE";
  selection = { addsValue: true, reason: "same fact" };
  await groupArticle(id);
  await releasedMinuteAgo(id);
  const [candidate] = await candidateViews([{ factId: first.result.factId!, storyId: first.result.storyId!, factTitle: text, score: 1 }]);
  assert.equal(candidate!.report.title, text);
  assert.equal(candidate!.selected, true);
  assert.equal(candidate!.selectedReport?.title, text + "公开精选内容");
});

test("a missing value answer remains failed and cannot settle a fact", async () => {
  const text = family();
  await root(text);
  relation = "SAME_STORY";
  selection = undefined;
  const id = await report(text + "缺少答案");
  await assert.rejects(groupArticle(id), /unusable output/);
  assert.equal((await state(id)).grouping_status, "failed");
  assert.equal((await state(id)).fact_id, null);
});

/** A selected report on screen, whichever source or scope; the judge leaves it alone. */
async function card(text: string, scope = "single", from = sourceId) {
  const id = await report(text, scope, true, from);
  const result = await groupArticle(id);
  await releasedMinuteAgo(id);
  return { id, ...result };
}
/** The next report: the judge calls every candidate a development, both models see one occurrence. */
function sameNewsAhead() {
  relation = "SAME_STORY";
  sameOccurrenceTitle = null;
  slots = null;
  reviewConfidence = 1;
  stanceFolds = { deepseek: false, mimo: false };
  selection = { addsValue: true, reason: "多了几个细节" };
  pairAnswers = { deepseek: "SAME_OCCURRENCE", mimo: "SAME_OCCURRENCE" };
  pairFails = false;
  pairCalls = 0;
}
const otherNews = (answer: string) => { pairAnswers = { deepseek: answer, mimo: answer }; };
async function cards(ids: string[]) {
  const { cards } = await loadTimeline({ channel: "all", category: null, tag: null, limit: 40, now: new Date(Date.now() + 1000) } as never);
  return cards.filter((c) => ids.includes(c.item.id)).length;
}
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

test("a report the judge calls a development of the fact's first report joins the card telling the same news", async () => {
  sameNewsAhead();
  const text = family();
  const shown = await root(text);
  const official = await report(text + "官方");
  const result = await groupArticle(official);
  assert.deepEqual([result.verdict, result.factId], ["same-card", shown.result.factId]);
  assert.deepEqual([(await state(official)).selected, (await state(official)).fact_id], [true, shown.result.factId], "it can still become the card's representative");
  assert.equal(await cards([shown.id, official]), 1);
  const [decision] = await sql<{ verdict: string; fact_id: number }[]>`SELECT verdict, fact_id FROM grouping_decisions WHERE article_id = ${official}`;
  assert.deepEqual([decision!.verdict, decision!.fact_id], ["same-card", shown.result.factId]);
});

test("a report judged fuller and restating folds under the card of another fact; an account that is no retelling takes it", async () => {
  sameNewsAhead();
  const text = family();
  const shown = await root(text);
  selection = { addsValue: true, reason: "综合已有报道", fullerSource: true, restatesOthers: true };
  const retelling = await report(text + "综合");
  const result = await groupArticle(retelling);
  assert.deepEqual([result.verdict, result.factId, result.retired], ["same-card", shown.result.factId, undefined], "it takes no card from the other fact");
  assert.deepEqual([(await state(retelling)).selected, (await state(shown.id)).selected, (await state(shown.id)).seat], [false, true, true],
    "it joins the card's fact and stays out of 精选; the card stays where it was");
  assert.deepEqual((await flags(retelling))[0], { fuller_source: true, restates_others: true }, "both findings stay on its membership row");
  selection = { addsValue: true, reason: "向当事方求证得到确认", fullerSource: true };
  const fuller = await report(text + "求证");
  const later = await groupArticle(fuller);
  assert.deepEqual([later.retired, (await state(fuller)).selected, (await state(shown.id)).selected], [[shown.id], true, false], "a fuller account that is no retelling takes the card");
});

test("a press report judged a retelling folds under an ordinary Weibo card and stays out: the post keeps it", async () => {
  sameNewsAhead();
  const text = family();
  const weibo = `weibo-${sourceId}-${tag()}`, press = `${sourceId}-press-${tag()}`;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES
    (${weibo},'Weibo account','json_list','T2','editorial','2100-01-01'), (${press},'Press','rss','T2','editorial','2100-01-01')`;
  const post = await report(text, "single", true, weibo);
  const opened = await groupArticle(post);
  await releasedMinuteAgo(post);
  // A candidate here would be seated by the press-folds-Weibo rule (站长 12-01); a retelling is no candidate.
  selection = { addsValue: true, reason: "据微博综合", fullerSource: true, restatesOthers: true };
  const retelling = await report(text + "综合", "single", true, press);
  const result = await groupArticle(retelling);
  assert.deepEqual([result.verdict, result.factId, result.retired], ["same-card", opened.factId, undefined]);
  assert.deepEqual([(await state(retelling)).selected, (await state(post)).selected, (await state(post)).seat], [false, true, true],
    "it joins the post's fact and stays out of 精选; the post keeps its card");
  assert.deepEqual((await flags(retelling))[0], { fuller_source: true, restates_others: true }, "both findings stay on its membership row");
  assert.equal(await cards([post, retelling]), 1, "one card for the news, the post's");
  selection = { addsValue: true, reason: "向当事方求证得到确认", fullerSource: true };
  const fuller = await report(text + "求证", "single", true, press);
  const later = await groupArticle(fuller);
  assert.deepEqual([later.retired, (await state(fuller)).selected, (await state(post)).selected], [[post], true, false], "a fuller account that is no retelling takes the card");
});

test("a report joining a fact without a card brings that fact into the fact holding the card", async () => {
  sameNewsAhead();
  const text = family();
  const shown = await root(text);
  const quiet = await report(text + "未入选", "single", false);
  const split = await groupArticle(quiet);
  assert.notEqual(split.factId, shown.result.factId, "fixture: a second fact of the story, without a card");
  await sql`UPDATE fact_articles SET fuller_source = true WHERE article_id = ${quiet}`;
  sameOccurrenceTitle = text + "未入选";
  const id = await report(text + "再报道");
  selection = { addsValue: true, reason: "多了几个细节", restatesOthers: true };
  const result = await groupArticle(id);
  assert.deepEqual([result.verdict, result.factId, result.absorbed], ["same-card", shown.result.factId, { from: split.factId, moved: 1 }]);
  assert.equal((await state(quiet)).fact_id, shown.result.factId, "the split fact's other report moved too");
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE fact_id = ${split.factId!}`).length, 0);
  assert.equal(await cards([shown.id, id]), 1);
  // 判定跟着成员行走：并入时原成员的判定不丢，折进来的报道自己的判定也留下。
  const findings = await sql`SELECT article_id, fuller_source, restates_others FROM fact_articles WHERE fact_id = ${shown.result.factId!} AND article_id IN (${quiet}, ${id})`;
  assert.deepEqual(findings.map((f) => [f.article_id, f.fuller_source, f.restates_others]).sort(), [[id, false, true], [quiet, true, false]].sort());
});

test("a withdrawal during a card comparison cannot merge two other facts", async () => {
  sameNewsAhead();
  const text = family();
  const shown = await root(text);
  const quiet = await report(text + "未入选", "single", false);
  const split = await groupArticle(quiet);
  assert.notEqual(split.factId, shown.result.factId);
  sameOccurrenceTitle = text + "未入选";
  const id = await report(text + "再报道");
  selection = { addsValue: true, reason: "多了几个细节", restatesOthers: true };
  const fetch = globalThis.fetch;
  let withdrawn = false;
  globalThis.fetch = async (input, init) => {
    if (!withdrawn && String(input).startsWith(provider.url) && String(init?.body).includes("报道 A")) {
      await setVisibility(id, { visibility: "withdrawn", version: 0, reason: "撤稿" }, "editor");
      withdrawn = true;
    }
    return fetch(input, init);
  };
  try {
    await assert.rejects(groupArticle(id), /Grouping input changed/);
  } finally {
    globalThis.fetch = fetch;
  }
  assert.equal(withdrawn, true);
  assert.equal((await state(quiet)).fact_id, split.factId);
  assert.equal((await state(shown.id)).fact_id, shown.result.factId);
  assert.equal((await flags(id)).length, 0);
});

for (const [name, answers, calls] of [
  ["a real development keeps its own card without asking the review model", { deepseek: "SAME_STORY", mimo: "SAME_OCCURRENCE" }, 1],
  ["the review model can veto: one model's answer never folds a card", { deepseek: "SAME_OCCURRENCE", mimo: "SAME_STORY" }, 2],
] as const) test(name, async () => {
  sameNewsAhead();
  const text = family();
  const shown = await root(text);
  pairAnswers = answers;
  const later = await report(text + "进展");
  pairCalls = 0;
  assert.equal((await groupArticle(later)).verdict, "new-fact-in-story");
  assert.equal(pairCalls, calls);
  assert.notEqual((await state(later)).fact_id, shown.result.factId);
  assert.equal(await cards([shown.id, later]), 2);
});

async function storyAtSelectedFactLimit() {
  sameNewsAhead();
  otherNews("SAME_STORY");
  const text = family();
  const first = await root(text);
  const storyId = first.result.storyId!;
  const second = await card(text + "交付进展");
  const third = await card(text + "渠道进展");
  assert.deepEqual([second.verdict, second.storyId, third.verdict, third.storyId],
    ["new-fact-in-story", storyId, "new-fact-in-story", storyId]);
  assert.equal(new Set([first.result.factId, second.factId, third.factId]).size, 3);
  for (const id of [first.id, second.id, third.id]) {
    const row = await state(id);
    assert.deepEqual([row.selected, row.seat], [true, true]);
  }
  return { text, storyId, third };
}

test("a story with three selected facts keeps a fourth first-party angle as a report, and withdrawal frees one seat", async () => {
  const { text, storyId, third } = await storyAtSelectedFactLimit();
  // The default fixture source is T1 and has no independent selection exemption.
  const fourth = await card(text + "官方补充");
  assert.deepEqual([fourth.verdict, fourth.storyId], ["new-fact-in-story", storyId]);
  const row = await state(fourth.id);
  assert.deepEqual([row.selection_adds_value, row.selected, row.eligible, row.fact_id], [false, false, true, fourth.factId]);
  assert.match(row.selection_value_reason, /该事件 72 小时内已有 3 张卡/);
  const [member] = await sql`SELECT role FROM fact_articles WHERE fact_id = ${fourth.factId!} AND article_id = ${fourth.id}`;
  assert.equal(member?.role, "primary");
  const detail = (await loadStoryDetail(storyId))!;
  assert.ok(detail.timeline.some(report => report.id === fourth.id && !report.selected));

  await setVisibility(third.id, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  const replacements = [await report(text + "产线更新"), await report(text + "配置更新")];
  const grouped = await Promise.all(replacements.map(id => groupArticle(id)));
  assert.ok(grouped.every(result => result.verdict === "new-fact-in-story" && result.storyId === storyId));
  const rows = await Promise.all(replacements.map(id => state(id)));
  assert.equal(rows.filter(row => row.selection_adds_value && row.selected && row.seat).length, 1, "only one concurrent grouping fills the vacancy");
  assert.equal(rows.filter(row => row.selection_adds_value === false && !row.selected).length, 1);
  assert.equal((await state(fourth.id)).selected, false, "the earlier rejected angle stays in the story without a seat");
});

test("the fourth card of a story in three days is kept from an independent source as well: its report joins the story without a seat", async () => {
  const { text, storyId } = await storyAtSelectedFactLimit();
  const fourth = await card(text + "独立信源的新进展", "single", ownArticles);
  assert.deepEqual([fourth.verdict, fourth.storyId], ["new-fact-in-story", storyId]);
  const row = await state(fourth.id);
  assert.deepEqual([row.selection_adds_value, row.selected, row.eligible, row.fact_id], [false, false, true, fourth.factId]);
});

test("a selected report that gives a fact without a card its first one counts toward the limit, as a new fact does", async () => {
  const { text, storyId } = await storyAtSelectedFactLimit();
  const quiet = await report(text + "当时未入选", "single", false);
  const split = await groupArticle(quiet);
  assert.deepEqual([split.verdict, split.storyId, (await state(quiet)).selected], ["new-fact-in-story", storyId, false]);
  relation = "SAME_OCCURRENCE";
  sameOccurrenceTitle = text + "当时未入选";
  const late = await report(text + "后来入选");
  const result = await groupArticle(late);
  assert.deepEqual([result.verdict, result.factId], ["same-fact", split.factId]);
  const row = await state(late);
  assert.deepEqual([row.selection_adds_value, row.selected], [false, false]);
  assert.match(String(row.selection_value_reason), /72 小时内已有 3 张卡/);
});

test("a card over a week away, a card on another topic and a report that will not be selected cost no comparison", async () => {
  sameNewsAhead();
  const old = family();
  const shown = await root(old);
  await sql`UPDATE publications SET timeline_at = now() - interval '8 days' WHERE article_id = ${shown.id}`;
  pairCalls = 0;
  await groupArticle(await report(old + "很久以后"));
  assert.equal(pairCalls, 0, "outside the window");
  const unseen = family();
  await root(unseen);
  pairCalls = 0;
  await groupArticle(await report(family()));
  assert.equal(pairCalls, 0, "another topic");
  await groupArticle(await report(unseen + "低分", "single", false));
  assert.equal(pairCalls, 0, "not going to be selected");
});

test("history telling the news of a card around its date stays out of selection and stays readable; with its own news it keeps its card", async () => {
  sameNewsAhead();
  const text = family();
  const shown = await root(text);
  const late = await report(text + "晚到", "single", true, sourceId, daysAgo(3));
  assert.equal((await groupArticle(late)).verdict, "historical");
  const row = await state(late);
  assert.deepEqual([row.selected, row.eligible, row.selection_adds_value, row.fact_id], [false, true, false, null]);
  assert.ok(String(row.selection_value_reason).includes(text), "the reason names the card");
  assert.equal(await cards([shown.id, late]), 1);

  otherNews("SAME_STORY");
  const own = await report(text + "另有其事", "single", true, sourceId, daysAgo(3));
  assert.equal((await groupArticle(own)).verdict, "historical");
  assert.deepEqual([(await state(own)).selected, (await state(own)).selection_value_reason], [true, "历史资料按原文时间归档"]);
});

test("a composite whose news is on a card stays out; one with news of its own keeps its card", async () => {
  sameNewsAhead();
  const text = family();
  await root(text);
  const copy = await report(text + "综合稿", "composite");
  assert.equal((await groupArticle(copy)).verdict, "roundup");
  assert.deepEqual([(await state(copy)).selected, (await state(copy)).selection_adds_value, (await state(copy)).fact_id], [false, false, null]);

  otherNews("ROUNDUP");
  const digest = await report(text + "另一篇综合稿", "composite");
  assert.equal((await groupArticle(digest)).verdict, "roundup");
  assert.equal((await state(digest)).selected, true);
});

test("a report with the news of a card that has no fact stays out, and so do later ones of its fact", async () => {
  sameNewsAhead();
  const text = family();
  otherNews("UNRELATED");
  const digest = await card(text + "综合稿", "composite");
  assert.equal((await state(digest.id)).selected, true);
  sameNewsAhead();
  const single = await report(text);
  const first = await groupArticle(single);
  assert.equal((await state(single)).selected, false);
  assert.ok(first.factId, "it keeps its identity for later reports");
  relation = "SAME_OCCURRENCE";
  const second = await report(text + "第二篇");
  assert.equal((await groupArticle(second)).factId, first.factId);
  assert.equal((await state(second)).selected, false);
});

test("a failed comparison lets no duplicate out: the report waits, and the retry settles it", async () => {
  sameNewsAhead();
  const text = family();
  const shown = await root(text);
  pairFails = true;
  const later = await report(text + "待定");
  await assert.rejects(groupArticle(later));
  assert.equal((await state(later)).selected, false);
  assert.notEqual((await state(later)).grouping_status, "complete");
  pairFails = false;
  assert.deepEqual([(await groupArticle(later)).factId, (await state(later)).selected], [shown.result.factId, true]);
});

test("a report an editor took out is compared with no card", async () => {
  sameNewsAhead();
  const text = family();
  await root(text);
  const hidden = await report(text + "已撤下");
  await setVisibility(hidden, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  pairCalls = 0;
  const result = await groupArticle(hidden);
  assert.equal(pairCalls, 0);
  assert.notEqual(result.verdict, "same-card");
});

test("a card is the same news whoever tells it: an ordinary report folds into an independent source's card, and the party's post on an ordinary card's news takes that card", async () => {
  const press = `${sourceId}-plain-${tag()}`;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES (${press},'Press','rss','T2','editorial','2100-01-01')`;
  sameNewsAhead();
  const text = family();
  const own = await card(text, "single", ownArticles);
  const retelling = await report(text + "媒体");
  const result = await groupArticle(retelling);
  assert.deepEqual([result.verdict, result.factId], ["same-card", own.factId], "it joins the independent source's fact instead of opening a card beside it");
  assert.deepEqual([(await state(retelling)).seat, (await state(own.id)).seat], [false, true], "the party's article keeps the card's face");
  assert.equal(await cards([own.id, retelling]), 1);

  const another = family();
  const shown = await report(another, "single", true, press);
  const opened = await groupArticle(shown);
  await releasedMinuteAgo(shown);
  const post = await report(another + "公众号", "single", true, ownArticles);
  const joined = await groupArticle(post);
  assert.deepEqual([joined.verdict, joined.factId], ["same-card", opened.factId], "the party's post does not open a second card for the news");
  assert.deepEqual([(await state(post)).seat, (await state(shown)).seat, (await state(shown)).selected], [true, false, true],
    "the party's post takes the card; the press report it is about folds under it");
  assert.equal(await cards([shown, post]), 1);
});

test("the owner's post on the same news gives way to their article, whichever came first and whatever fact they share", async () => {
  sameNewsAhead();
  const shared = family();
  const article = await card(shared, "single", ownArticles);
  relation = "SAME_OCCURRENCE";
  const sameFact = await report(shared + "帖子", "single", true, ownPosts);
  assert.equal((await groupArticle(sameFact)).factId, article.factId, "fixture: the post joins the article's fact");
  assert.deepEqual([(await state(sameFact)).selected, (await state(article.id)).selected], [false, true]);

  sameNewsAhead();
  const apart = family();
  const articleApart = await card(apart, "single", ownArticles);
  const post = await report(apart + "帖子", "single", true, ownPosts);
  await groupArticle(post);
  assert.deepEqual([(await state(post)).selected, (await state(articleApart.id)).selected], [false, true]);

  for (const [scope, publishedAt] of [["single", new Date()], ["composite", new Date()], ["single", daysAgo(3)]] as const) {
    sameNewsAhead();
    const text = family();
    otherNews("UNRELATED");
    const earlier = await card(text, "single", ownPosts);
    assert.equal((await state(earlier.id)).selected, true);
    sameNewsAhead();
    const later = await report(text + "文章", scope, true, ownArticles, publishedAt);
    const result = await groupArticle(later);
    assert.deepEqual([(await state(earlier.id)).selected, (await state(later)).selected, result.retired], [false, true, [earlier.id]], `${scope} ${publishedAt}`);
    assert.ok(String((await state(earlier.id)).selection_value_reason).includes(text));
  }
});

test("the owner's post and article grouped into one fact keep one card even when the card comparison misses", async () => {
  sameNewsAhead();
  const text = family();
  const article = await card(text, "single", ownArticles);
  relation = "SAME_OCCURRENCE";
  otherNews("SAME_STORY");
  const post = await report(text + "帖子", "single", true, ownPosts);
  assert.equal((await groupArticle(post)).factId, article.factId, "fixture: the post joins the article's fact");
  assert.deepEqual([(await state(post)).selected, (await state(article.id)).selected], [false, true]);
  assert.equal(await cards([post, article.id]), 1);

  sameNewsAhead();
  const first = family();
  otherNews("UNRELATED");
  const earlier = await report(first, "single", true, ownPosts);
  const founded = await groupArticle(earlier);
  await releasedMinuteAgo(earlier);
  relation = "SAME_OCCURRENCE";
  otherNews("SAME_STORY");
  const later = await report(first + "文章", "single", true, ownArticles);
  const result = await groupArticle(later);
  assert.equal(result.factId, founded.factId, "fixture: the article joins the post's fact");
  assert.deepEqual([result.retired, (await state(earlier)).selected, (await state(later)).selected], [[earlier], false, true]);
});

test("the owner's post gives way even when ordinary reports already hold the fact's card", async () => {
  sameNewsAhead();
  const text = family();
  const article = await card(text, "single", ownArticles);
  relation = "SAME_OCCURRENCE";
  const ordinary = await report(text + "普通报道");
  assert.equal((await groupArticle(ordinary)).factId, article.factId, "fixture: article and report share the fact");
  await releasedMinuteAgo(ordinary);
  const post = await report(text + "帖子", "single", true, ownPosts);
  pairCalls = 0;
  await groupArticle(post);
  assert.equal(pairCalls, 0, "sharing the article's fact settles it, although the fact has a card");
  // 当事人帖是信源本身：进精选（最权威轨），普通报道折出精选，机构文章持卡被当事人帖替换。
  // ownPosts 是作者的 echo 源（非当事人清单）：帖给文章让位且不进精选；普通报道后到同折（组内可读）。
  assert.deepEqual([(await state(post)).selected, (await state(ordinary)).selected, (await state(article.id)).selected], [false, false, true]);
});

test("a failed comparison holds the owner's article back: the post stays alone, and the retry replaces it", async () => {
  sameNewsAhead();
  const text = family();
  otherNews("UNRELATED");
  const post = await card(text, "single", ownPosts);
  sameNewsAhead();
  pairFails = true;
  const article = await report(text + "文章", "single", true, ownArticles);
  await assert.rejects(groupArticle(article));
  assert.deepEqual([(await state(article)).selected, (await state(post.id)).selected], [false, true]);
  assert.notEqual((await state(article)).grouping_status, "complete", "the repair sweep can still find it");
  pairFails = false;
  const retried = await groupArticle(article);
  assert.deepEqual([retried.retired, (await state(article)).selected, (await state(post.id)).selected], [[post.id], true, false]);
});

test("a revision that lets the owner's article into selection replaces their post, even when the fact already shows it", async () => {
  sameNewsAhead();
  const text = family();
  const article = await report(text, "single", false, ownArticles);
  const founded = await groupArticle(article);
  relation = "SAME_OCCURRENCE";
  otherNews("UNRELATED");
  const post = await report(text + "帖子", "single", true, ownPosts);
  assert.equal((await groupArticle(post)).factId, founded.factId, "fixture: the post is the fact's card while the article is not selected");
  await releasedMinuteAgo(post);
  assert.deepEqual([(await state(article)).selected, (await state(post)).selected], [false, true]);

  sameNewsAhead();
  relation = "SAME_OCCURRENCE";
  const [row] = await sql<{ url: string }[]>`SELECT url FROM articles WHERE id = ${article}`;
  const revised = text + "文章补全";
  await upsertMaterial({ sourceId: ownArticles, url: row!.url, title: revised, bodyText: revised, bodyStatus: "ok", via: "fetch", publishedAt: new Date() });
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,category,score,selected,output)
    VALUES(${article},2,'rule','pass',${revised},${revised},'tech',80,true,${sql.json({ scope: "single", fact: { title: revised, subject: text, action: "发布", object: text } })})`;
  const result = await groupArticle(article);
  assert.deepEqual([result.verdict, result.retired], ["kept", [post]]);
  assert.deepEqual([(await state(article)).selected, (await state(post)).selected], [true, false]);
});

test("the owner's post stays when the article will not be shown", async () => {
  sameNewsAhead();
  const text = family();
  otherNews("UNRELATED");
  const post = await card(text, "single", ownPosts);
  sameNewsAhead();
  const article = await report(text + "文章", "single", true, ownArticles);
  await setVisibility(article, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  await groupArticle(article);
  assert.equal((await state(post.id)).selected, true);

  const low = await report(text + "价值低的文章", "single", true, ownArticles);
  selection = { addsValue: false, reason: "没有新内容" };
  relation = "SAME_STORY";
  pairCalls = 0;
  await groupArticle(low);
  assert.equal(pairCalls, 0, "a comparison whose answer could not be used is not paid for");
  assert.deepEqual([(await state(low)).selected, (await state(post.id)).selected], [false, true]);
});

test("a revision of a report that stayed out does not bring its card back", async () => {
  sameNewsAhead();
  const text = family();
  const article = await card(text, "single", ownArticles);
  const post = await report(text + "帖子", "single", true, ownPosts);
  await groupArticle(post);
  assert.equal((await state(post)).selected, false);
  const [row] = await sql<{ url: string }[]>`SELECT url FROM articles WHERE id = ${post}`;
  const revised = text + "帖子改了措辞";
  await upsertMaterial({ sourceId: ownPosts, url: row!.url, title: revised, bodyText: revised, bodyStatus: "ok", via: "fetch", publishedAt: new Date() });
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,title_zh,summary_zh,category,score,selected,output)
    VALUES(${post},2,'rule','pass',${revised},${revised},'tech',80,true,${sql.json({ scope: "single", fact: { title: revised, subject: text, action: "发布", object: text } })})`;
  assert.equal((await groupArticle(post)).verdict, "kept");
  assert.deepEqual([(await state(post)).selected, (await state(article.id)).selected], [false, true]);
});

test("account weight is considered at the real card handover in either processing order", async () => {
  const press = `${sourceId}-rank-${tag()}`;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES (${press},'Ordinary','rss','T2','editorial','2100-01-01')`;
  for (const reverse of [false, true]) {
    const text = family();
    const start = Date.now() - 3600_000;
    const small = await report(text + "小号", "single", true, press, new Date(start));
    const large = await report(text + "大号", "single", true, press, new Date(start + 60_000));
    await sql`UPDATE articles SET author_followers = CASE WHEN id = ${large} THEN 1000000 ELSE 500 END WHERE id IN (${small}, ${large})`;
    const [first, second] = reverse ? [large, small] as const : [small, large] as const;
    relation = "SAME_OCCURRENCE";
    selection = { addsValue: true, reason: "独立报道" };
    const opened = await groupArticle(first);
    await releasedMinuteAgo(first);
    const joined = await groupArticle(second);
    assert.equal(joined.factId, opened.factId);
    assert.deepEqual(joined.retired, reverse ? undefined : [small]);
    assert.deepEqual([(await state(small)).selected, (await state(large)).selected], [false, true]);
    await releasedMinuteAgo(large);
    const echo = await report(text + "据他人转述", "single", true, press);
    await sql`UPDATE articles SET author_followers = 2000000 WHERE id = ${echo}`;
    selection = { addsValue: true, reason: "转述", restatesOthers: true };
    const repeated = await groupArticle(echo);
    assert.equal(repeated.retired, undefined);
    const fact = (await loadStoryDetail(joined.storyId!))!.developments[0]!;
    assert.deepEqual([fact.representative.id, fact.track, fact.firstReportId], [large, "representative", small]);
    assert.equal((await state(echo)).selected, false);
  }
});

test("comparison reads the edited card and never grants a fuller claim for body-only details", async () => {
  const press = `${sourceId}-copy-${tag()}`;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES (${press},'Public copy','rss','T2','editorial','2100-01-01')`;
  const text = family();
  const first = await report(text, "single", true, press);
  await groupArticle(first);
  await releasedMinuteAgo(first);
  const id = await report(text + "原始文案", "single", false, press);
  await sql`UPDATE articles SET author_followers = 999999, body_text = '正文独有采访' WHERE id = ${id}`;
  await overrideFields(id, { fields: { title: text, summary: text, category: "new-car", selected: true }, reason: "编辑选入", version: 0 }, "tester");
  const view = (await readerOf(id))!.view;
  assert.deepEqual([view.title, view.summary, view.category], [text, text, "new-car"]);
  relation = "SAME_OCCURRENCE";
  selection = { addsValue: true, reason: "正文独有采访", fullerSource: true };
  const before = users.length;
  const result = await groupArticle(id);
  assert.equal(result.retired, undefined);
  assert.deepEqual((await flags(id))[0], { fuller_source: false, restates_others: true });
  assert.ok(users.slice(before).some(u => u.startsWith(`【新报道】\n标题：${text}\n`) && u.includes(`摘要：${text}\n分类：new-car`)));
  await overrideFields(id, { fields: { selected: false }, reason: "编辑取消", version: 1 }, "tester");
  assert.equal(await readerOf(id), null);
  const post = await report(family());
  const link = "https://example.org/original-link";
  await sql`UPDATE articles SET x_post = ${sql.json({ text: link })} WHERE id = ${post}`;
  await publishArticle(post);
  const original = (await readerOf(post))!.view;
  assert.deepEqual([original.title, original.summary], [link, link]);
});

test("the next stage of a card opens a card of its own and retires the card before it, in the commit that shows the new one", async () => {
  sameNewsAhead();
  const text = family();
  const teaser = await root(text);
  slots = { deepseek: "NEXT_STAGE", mimo: "NEXT_STAGE" };
  const launch = await report(text + "正式上市");
  const result = await groupArticle(launch);
  assert.equal(result.verdict, "new-fact-in-story");
  assert.deepEqual(result.retired, [teaser.id]);
  // 开新阶段的那一刻，这条线交由 events.cards 定向结清：等不了下个 :27（预热卡到上市就结清，站长 12-20）。
  assert.deepEqual(result.settleLines, [`story:${result.storyId}`]);
  const before = await state(teaser.id);
  assert.deepEqual([before.selected, before.selection_adds_value], [false, false]);
  assert.match(String(before.selection_value_reason), /下一阶段「.*正式上市」/);
  assert.equal((await state(launch)).seat, true);
  assert.equal(await cards([teaser.id, launch]), 1);
  const [entry] = await sql<{ action: string; after: { card: string; retired: string[] } }[]>`
    SELECT action, after FROM audit_log WHERE subject = ${`fact:${teaser.result.factId}`} AND action = 'content.expire-card'`;
  assert.deepEqual(entry && [entry.action, entry.after.card, entry.after.retired], ["content.expire-card", text + "正式上市", [teaser.id]]);
  // 不会被展示的报道不跟任何卡比：前一张卡原样留着。
  const other = family();
  const kept = await root(other);
  const unseen = await report(other + "安静的进展", "single", false);
  assert.deepEqual([(await groupArticle(unseen)).retired, (await state(kept.id)).selected], [undefined, true]);
});

test("a stage with many reports gives way in one commit: every report leaves 精选 with its sync entry in step, and no seat of either fact is left as it was", async () => {
  sameNewsAhead();
  const text = family();
  const teaser = await root(text);
  // The stage's later reports join its card and stay in the selection, each with a sync entry of its own.
  const followers = [await report(text + "配置"), await report(text + "内饰"), await report(text + "动力")];
  for (const id of followers) await groupArticle(id);
  assert.equal(await cards([teaser.id, ...followers]), 1);
  slots = { deepseek: "NEXT_STAGE", mimo: "NEXT_STAGE" };
  const launch = await report(text + "正式上市");
  const result = await groupArticle(launch);
  assert.equal(result.verdict, "new-fact-in-story");
  assert.deepEqual(result.retired?.toSorted(), [teaser.id, ...followers].toSorted());
  for (const id of [teaser.id, ...followers]) {
    const row = await state(id);
    assert.deepEqual([row.selected, row.selection_adds_value], [false, false]);
    assert.notEqual((await sql`SELECT in_set FROM selected_state WHERE article_id = ${id}`)[0]?.in_set, true, "it is not left in the machine-selected set");
  }
  // The next stage holds the card of its fact, the stage before has none to hold, and nothing is left for the daily check to settle.
  assert.deepEqual([(await state(launch)).selected, (await state(launch)).seat], [true, true]);
  assert.equal(await cards([teaser.id, ...followers, launch]), 1);
  const facts = [teaser.result.factId!, result.factId!];
  const seats = await sql<SeatRow[]>`
    SELECT ${SEAT_COLUMNS} FROM publications p JOIN sources s ON s.id = p.source_id JOIN facts f ON f.id = p.fact_id WHERE p.fact_id = ANY(${facts})`;
  assert.equal(seats.length, 5);
  assert.deepEqual(seatDrift(seats), []);
  const [entry] = await sql<{ after: { card: string; retired: string[] } }[]>`
    SELECT after FROM audit_log WHERE subject = ${`fact:${teaser.result.factId}`} AND action = 'content.expire-card'`;
  assert.deepEqual(entry?.after.retired?.toSorted(), [teaser.id, ...followers].toSorted());
});

test("two cards that turn out to be one news merge in one commit: the surviving fact keeps one seat, the other card's reports fold with their sync entries following, and nothing is left to settle", async () => {
  sameNewsAhead();
  const first = family();
  const second = family();
  const mine = await root(first);
  const mineReports = [await report(first + "配置"), await report(first + "内饰")];
  const theirs = await root(second);
  const theirsReports = [await report(second + "配置")];
  for (const id of [...mineReports, ...theirsReports]) await groupArticle(id);
  const all = [mine.id, ...mineReports, theirs.id, ...theirsReports];
  assert.deepEqual([await cards([mine.id, ...mineReports]), await cards([theirs.id, ...theirsReports])], [1, 1], "fixture: two cards, each on its own fact");
  assert.deepEqual([(await state(mine.id)).seat, (await state(theirs.id)).seat], [true, true]);
  // The merge republishes every moved report and settles the seats of the facts once, at its end.
  assert.deepEqual(await mergeFactInto(mine.result.factId!, theirs.result.factId!, "test", "grouping"), { moved: 3 });
  assert.equal(await cards(all), 1);
  const seats = await sql<SeatRow[]>`
    SELECT ${SEAT_COLUMNS} FROM publications p JOIN sources s ON s.id = p.source_id JOIN facts f ON f.id = p.fact_id WHERE p.fact_id = ${theirs.result.factId!}`;
  assert.equal(seats.length, 5, "every report of both cards sits in the surviving fact");
  assert.equal(seats.filter((s) => s.seat).length, 1, "one card, one seat");
  assert.deepEqual(seatDrift(seats), []);
  for (const { article_id: id, seat } of seats) {
    assert.equal((await sql`SELECT in_set FROM selected_state WHERE article_id = ${id}`)[0]?.in_set === true, seat, `${id}: its sync entry follows its seat`);
  }
});

test("a stage the review is not sure of, or only one of the models sees, joins the card instead of retiring it", async () => {
  sameNewsAhead();
  const text = family();
  const shown = await root(text);
  slots = { deepseek: "NEXT_STAGE", mimo: "NEXT_STAGE" };
  reviewConfidence = 0.75;
  const unsure = await report(text + "把握不足");
  assert.deepEqual([(await groupArticle(unsure)).verdict, (await state(shown.id)).selected], ["same-card", true]);
  reviewConfidence = 1;
  slots = { deepseek: "NEXT_STAGE", mimo: "ABOUT_CARD" };
  const oneSided = await report(text + "一个看到");
  assert.deepEqual([(await groupArticle(oneSided)).verdict, (await state(shown.id)).selected], ["same-card", true]);
  slots = { deepseek: "NEXT_STAGE", mimo: "SEPARATE" };
  const disputed = await report(text + "另一方不同意");
  const result = await groupArticle(disputed);
  assert.deepEqual([result.verdict, result.retired, (await state(shown.id)).selected], ["new-fact-in-story", undefined, true]);
});

test("a statement joins the card of the same party's earlier one when both models let it; a disclosure the review sees, or a report that does not read as a statement, opens a card", async () => {
  sameNewsAhead();
  relation = "UNRELATED";
  otherNews("UNRELATED");
  // 三次表态各是各的当事方、各的话，彼此不像，只跟自己那一张卡像。
  const said = ["李斌回应宁德时代换电竞争：不担心蔚来的护城河被削弱", "何小鹏回应特斯拉FSD入华：不担心小鹏的智驾优势被削弱", "余承东回应小米SU7 Ultra：不担心问界的销量被抢走"];
  const more = ["，并称换电成本还会下降", "，并称智驾投入还会加大", "，并透露华为已与英伟达签署收购协议"];
  const first = await card(said[0]!);
  const later = await report(said[0]! + more[0]);
  assert.equal((await groupArticle(later)).verdict, "new-story", "fixture: the relation judge calls it another piece of news, and so does one of the two readings");
  assert.equal(await cards([first.id, later]), 2);

  stanceFolds = { deepseek: true, mimo: true };
  const second = await card(said[1]!);
  const joined = await groupArticle(await report(said[1]! + more[1]));
  assert.deepEqual([joined.verdict, joined.factId], ["same-card", second.factId], "one interview, one card");

  stanceFolds = { deepseek: true, mimo: false };
  const third = await card(said[2]!);
  const scoop = await report(said[2]! + more[2]);
  assert.equal((await groupArticle(scoop)).verdict, "new-story", "a disclosure of its own is a card of its own");
  assert.equal(await cards([third.id, scoop]), 2);

  // 不像表态的报道不问：同一句话去掉说话的动词，与表态卡再像也不比。
  const plain = "李斌回应宁德时代造车成本，不担心蔚来的毛利被摊薄";
  await card(plain);
  pairCalls = 0;
  await groupArticle(await report("李斌" + plain.slice(4) + "，芯片价格涨了好几倍还得感谢供应商"));
  assert.equal(pairCalls, 0);
  await groupArticle(await report("李斌回应" + plain.slice(4) + "，芯片价格涨了好几倍还得感谢供应商"));
  assert.ok(pairCalls > 0, "with the verb it is read against the earlier statement");
});

test("an unknown card comparison leaves its line alone and the next line still settles without repaying", async (t) => {
  sameNewsAhead();
  relation = "UNRELATED";
  slots = { deepseek: "SEPARATE", mimo: "SEPARATE" };
  const pair = async (key: string) => {
    const older = await card(family()), newer = await card(family());
    await sql`UPDATE stories SET product_key = ${key} WHERE id IN (${older.storyId!}, ${newer.storyId!})`;
    return { older, newer };
  };
  const other = await pair("sweep-next"), lost = await pair("sweep-unknown");
  const lines = ["product:sweep-unknown", "product:sweep-next"];
  slots = { deepseek: "NEXT_STAGE", mimo: "NEXT_STAGE" };
  t.mock.method(globalThis, "fetch", async () => { throw new DOMException("lost response", "TimeoutError"); }, { times: 1 });
  const run = await sweepCards({ lines, apply: true });
  const [receipt] = await sql`SELECT id FROM receipts WHERE status='unknown' AND purpose='group_card'
    AND subject=${`article:${lost.newer.id}:card:${lost.older.id}`}`;
  assert.ok(receipt);
  assert.deepEqual([run.pairs, run.blockedReceipts.length, run.expired, run.blockedReceipts], [2, 1, 1, [receipt.id]]);
  assert.equal((await state(other.older.id)).selected, false);
  assert.equal((await state(lost.older.id)).selected, true);
  assert.equal((await state(lost.newer.id)).selected, true);
  const hits = provider.hits();
  assert.deepEqual((await sweepCards({ lines, apply: true })).blockedReceipts, [receipt.id]);
  assert.equal(provider.hits(), hits);
});

test("two newly lost answers stop the sweep before it spends on a third pair", async (t) => {
  sameNewsAhead();
  relation = "UNRELATED";
  slots = { deepseek: "SEPARATE", mimo: "SEPARATE" };
  const one = await card(family()), two = await card(family()), three = await card(family());
  await sql`UPDATE stories SET product_key = 'sweep-outage' WHERE id IN (${one.storyId!}, ${two.storyId!}, ${three.storyId!})`;
  const requests = t.mock.method(globalThis, "fetch", async () => { throw new DOMException("lost response", "TimeoutError"); });
  await assert.rejects(sweepCards({ line: "product:sweep-outage", apply: true }), /lost response/);
  assert.equal(requests.mock.callCount(), 2);
});

test("the sweep reads the cards of one line again: a card telling what another tells gives way report by report, and so does a card the event has moved past; a card the party holds stays", async () => {
  sameNewsAhead();
  relation = "UNRELATED";
  const press = `${sourceId}-sweep-${tag()}`;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES (${press},'Press','rss','T2','editorial','2100-01-01')`;
  const opened = async (text: string, from = press) => {
    const id = await report(text, "single", true, from);
    const result = await groupArticle(id);
    await releasedMinuteAgo(id);
    return { id, ...result };
  };
  const put = async (key: string, stories: number[]) => sql`UPDATE stories SET product_key = ${key} WHERE id = ANY(${stories}::bigint[])`;
  const selected = async (id: string) => (await state(id)).selected;
  // 归入：三张卡归组时各成一条事件线、没有互相比过，事后归到同一车型下。
  const [a, b, c] = [family(), family(), family()];
  const first = await opened(a), second = await opened(b), third = await opened(c);
  await put("fold", [first.storyId!, second.storyId!, third.storyId!]);
  slots = { deepseek: "ABOUT_CARD", mimo: "ABOUT_CARD" };
  const read = await sweepCards({ line: "product:fold" });
  assert.deepEqual([read.pairs, read.folded, read.expired], [2, 2, 0]);
  assert.deepEqual(read.results.map((r) => [r.action, r.away, r.retired]), [["fold", "newer", [third.id]], ["fold", "newer", [second.id]]]);
  assert.deepEqual(await Promise.all([first.id, second.id, third.id].map(selected)), [true, true, true], "a run without apply writes nothing");
  // A timed-out review cannot retire a card. Other pairs still get read.
  const [held] = await sql<{ id: number }[]>`UPDATE receipts SET status = 'unknown', error = 'timeout'
    WHERE purpose = 'group_card_review' AND subject = ${`article:${third.id}:card:${second.id}`} RETURNING id`;
  assert.ok(held);
  const partial = await sweepCards({ line: "product:fold" });
  assert.deepEqual(partial.blockedReceipts, [held.id]);
  assert.ok(partial.folded > 0);
  assert.ok(!partial.results.some(r => r.newer === read.results[0]!.newer && r.older === read.results[0]!.older));
  const callsAfter = pairCalls;
  assert.deepEqual((await sweepCards({ line: "product:fold" })).blockedReceipts, [held.id]);
  assert.equal(pairCalls, callsAfter);
  await sql`UPDATE receipts SET status = 'completed', error = NULL WHERE id = ${held.id}`;
  const done = await sweepCards({ line: "product:fold", apply: true });
  assert.deepEqual([done.folded, await selected(first.id), await selected(second.id), await selected(third.id)], [2, true, false, false]);
  assert.match(String((await state(third.id)).selection_value_reason), /读者已在精选看过同一条新闻：/);
  assert.equal(await cards([first.id, second.id, third.id]), 1);

  // 当事方的卡是正主：媒体先报的让给它。两张都是当事方自己的卡时都留着——并进别的卡它只让出卡面，不离开精选。
  const [x, y] = [family(), family()];
  const early = await opened(family()), own = await opened(x, ownArticles), anotherOwn = await opened(y, ownArticles);
  await put("party", [early.storyId!, own.storyId!, anotherOwn.storyId!]);
  const kept = await sweepCards({ line: "product:party", apply: true });
  assert.match(kept.results.find((r) => r.newer === y && r.older === x)!.note!, /当事方自己的卡/);
  assert.deepEqual(((r) => [r.away, r.retired])(kept.results.find((r) => r.action === "fold")!), ["older", [early.id]]);
  assert.deepEqual(await Promise.all([early.id, own.id, anotherOwn.id].map(selected)), [false, true, true]);

  // 折卡比的是卡现在的分量（入选报道数），不是事实一辈子聚到的总数：卡撤掉后新报道仍会聚进那条事实
  // （12-21 智己LS9：一条事实白天又聚了 119 篇，差点反过来顶掉只有 2 篇的交付卡）。
  const buried = await opened(family()), stageCard = await opened(family() + "开启全国交付");
  await put("depth", [buried.storyId!, stageCard.storyId!]);
  // 阶段卡的事实带两篇入选（判「并进」的报道带着入选折进来）；另一条只有持卡稿入选，外加一堆未入选的成员。
  const mate = await report(family(), "single", true, press);
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${stageCard.factId!}, ${mate}, 'report') ON CONFLICT DO NOTHING`;
  await publishArticle(mate);
  await sql`UPDATE publications SET selected = true WHERE article_id = ${mate}`;
  for (let i = 0; i < 4; i++) {
    const extra = await report(family(), "single", false, press);
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${buried.factId!}, ${extra}, 'report') ON CONFLICT DO NOTHING`;
    await publishArticle(extra);
    await sql`UPDATE publications SET selected = false WHERE article_id = ${extra}`;
  }
  const [buriedDepth] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM publications WHERE fact_id = ${buried.factId!} AND selected AND visibility = 'public'`;
  const [stageDepth] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM publications WHERE fact_id = ${stageCard.factId!} AND selected AND visibility = 'public'`;
  assert.deepEqual([buriedDepth.n, stageDepth.n], [1, 2], "fixture: 一条只有持卡稿入选，另一条卡带着两篇入选");
  const depth = await sweepCards({ line: "product:depth" });
  assert.deepEqual([depth.folded, depth.results[0]!.away, depth.results[0]!.retired], [1, "older", [buried.id]],
    "事实里堆着的未入选报道（旧算法数 5 比 2 会折掉阶段卡）不顶另一张卡的入选两篇");

  // 过期：事件走到了下一阶段，旧的那张撤出。
  const teaser = await opened(family()), launch = await opened(family() + "正式上市");
  await put("stage", [teaser.storyId!, launch.storyId!]);
  slots = { deepseek: "NEXT_STAGE", mimo: "NEXT_STAGE" };
  const staged = await sweepCards({ line: "product:stage" });
  assert.deepEqual([staged.expired, staged.results[0]!.away, staged.results[0]!.retired, await selected(teaser.id)], [1, "older", [teaser.id], true]);
  // 每小时的定时任务照登记的那样跑一遍：它登记的是执行，不是干跑（上线第一小时它只算不撤，12-21）。
  await ENGINE_SCHEDULES.find((s) => s.name === "cards.sweep")!.run();
  // 开新阶段后的定向结清走同一入口（events.cards 队列的处理器），线已结清时不再有可撤的。
  const settled = await runCardsSettleJob({ lines: ["product:stage", `story:${teaser.storyId}`] });
  assert.deepEqual([settled.folded, settled.expired], [0, 0]);
  assert.deepEqual([await selected(teaser.id), await cards([teaser.id, launch.id])], [false, 1]);
  assert.match(String((await state(teaser.id)).selection_value_reason), /下一阶段/);
});

test("two readings of a card decide together, and the next stage needs both of them sure", () => {
  const next = "NEXT_STAGE", about = "ABOUT_CARD", apart = "SEPARATE";
  assert.deepEqual([
    cardSlot(about, about), cardSlot(about, next), cardSlot(next, about), cardSlot(apart, next), cardSlot(next, apart, 0.9),
    cardSlot(apart, apart), cardSlot(null, about), cardSlot(next, null), cardSlot(next, next), cardSlot(next, next, 0.75),
  ], [about, about, about, apart, apart, apart, apart, apart, next, about]);
  assert.deepEqual([normalizeSlot("about-card"), normalizeSlot("Next Stage"), normalizeSlot("SEPARATE"), normalizeSlot("")], [about, next, apart, null]);
  assert.deepEqual([
    looksLikeStance("李斌回应宁德时代换电竞争：不担心蔚来护城河被削弱"), looksLikeStance("蔚来李斌谈汽车供应链突破与透明供应链"),
    looksLikeStance("地平线余凯：35% 用户遇到智驾宣传与实际不符"), looksLikeStance("蔚来全新ET5T正式发布，上市售价27.88万元起"),
  ], [true, true, true, false]);
});
