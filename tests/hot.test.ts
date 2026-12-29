// Heat is counted from the evidence as it stands: a withdrawn report no longer counts and a source
// counts in its current role; participants are independent actors (one company's channels are one,
// every Hacker News author is one); only news that took off within the 24-hour window is heat, however
// many restate it later; the change compares with the earlier time's own 24-hour window, and a source
// added since then is left out of the comparison.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { computeHotRanking, heatRows, heatSeries, snapshotHeat, type HotEntry } from "@aihot/backend/events/hot";
import { dailyGaps, markDailyGap } from "@aihot/backend/admin/daily-gaps";
import { dailyRetention } from "@aihot/backend/operations/retention";
import { loadHotStrip, rankingExtras } from "@aihot/backend/publication/hot";
import { dedupByProduct } from "@aihot/backend/publication/product";
import { loadHot, loadStoryDetail, v1HotTopics } from "@aihot/backend/publication/stories";
import { buildApp } from "../apps/api/src/app.ts";

const T = `hot-${tag()}`;
const AT = new Date("2099-03-01T12:00:00Z");
const H = 3600_000;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

after(async () => {
  await app?.close();
  await closeDb();
});

async function source(key: string, opts: { mode?: string; owner?: string; createdAt?: Date } = {}) {
  const id = `${T}-${key}`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, owner_entity_id, created_at, next_fetch_at)
            VALUES (${id}, ${id}, 'rss', 'T2', ${opts.mode ?? "editorial"}, ${opts.owner ?? null}, ${opts.createdAt ?? new Date("2099-01-01")}, '2100-01-01')`;
  return id;
}

let n = 0;
/** The event's news: the fact its reports share unless a post is given another or one of its own. */
const newsFacts = new Map<number, number>();
async function newsFact(story: number) {
  let id = newsFacts.get(story);
  if (id === undefined) {
    id = (await sql<{ id: number }[]>`INSERT INTO facts (public_id,story_id,title) VALUES (${`${T}-news-${story}`},${story},${`${T}-news-${story}`}) RETURNING id`)[0]!.id;
    newsFacts.set(story, id);
  }
  return id;
}

async function signal(story: number, sourceId: string, hoursBefore: number, opts: { author?: string; kind?: string; withdrawn?: boolean; role?: string | null; composite?: boolean; standalone?: boolean; fact?: number | "own"; from?: Date } = {}) {
  n += 1;
  const id = `${T}-a${n}`;
  const at = new Date((opts.from ?? AT).getTime() - hoursBefore * H);
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, author, discovered_at, timeline_at)
            VALUES (${id}, ${sourceId}, ${id}, ${`https://example.org/${id}`}, ${id}, ${opts.author ?? null}, ${at}, ${at})`;
  const [analysis] = await sql`INSERT INTO analyses (article_id,input_revision,origin,output)
    VALUES (${id},1,'rule',${sql.json({scope:opts.composite ? 'composite' : 'single'})}) RETURNING id`;
  await sql`INSERT INTO publications (article_id, analysis_id, revision, visibility, eligible, selected, title, source_id, channel, first_party, url, discovered_at, timeline_at, body_mode, sort_at)
    VALUES (${id}, ${analysis!.id}, 1, ${opts.withdrawn ? 'withdrawn' : 'public'}, true, false, ${id}, ${sourceId}, 'news', false, ${`https://example.org/${id}`}, ${at}, ${at}, 'summary', ${at})`;
  if (opts.role !== null) {
    // A post reports news: the event's own, or the fact given (a restatement of it or of another).
    const factId = opts.fact === "own" ? (await sql`INSERT INTO facts (public_id,story_id,title) VALUES (${id},${story},${id}) RETURNING id`)[0]!.id
      : opts.fact ?? await newsFact(story);
    await sql`INSERT INTO fact_articles (fact_id,article_id,role) VALUES (${factId},${id},${opts.role ?? 'report'})`;
  }
  if (opts.standalone) await sql`INSERT INTO grouping_overrides (article_id,mode,reason) VALUES (${id},'standalone','Reviewed independent roundup')`;
  // The stored key and kind are what the grouping wrote at the time; heat reads the current ones.
  await sql`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at)
            VALUES (${story}, ${id}, ${`source:${sourceId}`}, ${sourceId}, ${opts.kind ?? "editorial"}, ${at})`;
  return id;
}

async function story() {
  const [s] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${randomUUID()}, ${T}) RETURNING id`;
  return s!.id;
}
const rowOf = async (id: number, at = AT) => (await heatRows(at)).find((r) => Number(r.story_id) === id);

test("product dedup keeps all major nodes or the first ordinary event in display order", () => {
  const rows = [
    { id: "preview", productKey: "model-a", majorNode: false },
    { id: "unkeyed-first", productKey: null, majorNode: null },
    { id: "first-ordinary", productKey: "model-b", majorNode: null },
    { id: "debut", productKey: "model-a", majorNode: true },
    { id: "later-ordinary", productKey: "model-b", majorNode: false },
    { id: "unkeyed-second", productKey: null, majorNode: null },
    { id: "launch", productKey: "model-a", majorNode: true },
    { id: "delivery", productKey: "model-a", majorNode: null },
  ];
  assert.deepEqual(dedupByProduct(rows), [rows[1], rows[2], rows[3], rows[5], rows[6]]);
});

test("editorial heat follows factual membership; a discussion post with no fact follows the event's news", async () => {
  const s = await story();
  const report = await signal(s, await source('member'), 1);
  await signal(s, await source('second-member'), 1);
  await signal(s, await source('mention'), 1, {role:'mention'});
  await signal(s, await source('orphan'), 1, {role:null});
  await signal(s, await source('composite'), 1, {composite:true});
  await signal(s, await source('signal-only', {mode:'hot_signal'}), 1, {role:null,kind:'signal'});
  await signal(s, await source('independent-signal', {mode:'hot_signal'}), 1, {role:null,kind:'signal',standalone:true});
  await signal(s, await source('independent-report'), 1, {standalone:true});
  const before = await rowOf(s);
  assert.deepEqual([Number(before?.participants),Number(before?.editorial_participants),Number(before?.signal_participants)],[3,2,1]);
  const moved = await story();
  await sql`UPDATE facts SET story_id=${moved} WHERE id IN (SELECT fact_id FROM fact_articles WHERE article_id=${report})`;
  assert.equal(await rowOf(s), undefined, 'with the news moved to another event, the discussion post has no news to follow');
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE story_id=${s}`).length,8,'stale evidence is retained for audit');
});

test("withdrawn reports and changed roles are counted as they stand now", async () => {
  const s = await story();
  await signal(s, await source("a"), 1);
  await signal(s, await source("b"), 1, { withdrawn: true });
  await signal(s, await source("c", { mode: "hot_signal" }), 1, { kind: "editorial" }); // since demoted
  await signal(s, await source("d", { mode: "isolated" }), 1);
  const r = await rowOf(s);
  assert.equal(Number(r?.participants), 2, "a and c; the withdrawn report and the isolated source are out");
  assert.equal(Number(r?.editorial_participants), 1);
  assert.equal(Number(r?.signal_participants), 1);
});

test("event observation is incomplete only while a source of its current heat is behind", async () => {
  const s = await story();
  const a = await source("clock-a");
  const b = await source("clock-b");
  await signal(s, a, 2);
  const complete = async () => (await loadStoryDetail(s, AT))!.whyHot.observationComplete;
  assert.equal(await complete(), true, "one voice alone is not heat");
  await signal(s, b, 1);
  await sql`UPDATE sources SET last_ok_at = ${AT} WHERE id = ${a}`;
  assert.equal(await complete(), false, "the second source is behind");
  await signal(s, await source("clock-stale"), 30);
  await sql`UPDATE sources SET last_ok_at = ${AT} WHERE id = ${b}`;
  assert.equal(await complete(), true, "a source outside the window does not make the event incomplete");
});

test("news is heat for a day from when it took off: restatements after that add nothing, a new development counts again", async () => {
  const s = await story();
  // Two accounts reported the launch within an hour of each other 30 hours ago: it took off then. Inside
  // the window three accounts restate it, and a discussion post attached to no fact follows it.
  const opener = await signal(s, await source("opener"), 30, { fact: "own" });
  const launch = (await sql<{ fact_id: number }[]>`SELECT fact_id FROM fact_articles WHERE article_id = ${opener}`)[0]!.fact_id;
  await signal(s, await source("joiner"), 29, { fact: launch });
  for (const key of ["late-1", "late-2", "late-3"]) await signal(s, await source(key), 1, { fact: launch });
  await signal(s, await source("late-talk", { mode: "hot_signal" }), 1, { role: null, kind: "signal" });
  assert.equal(await rowOf(s), undefined, "a day after the news took off, restatements and talk about it are no heat");
  assert.equal((await loadStoryDetail(s, AT))!.whyHot.participants24h, 0, "the event page counts who the ranking counts");

  // A development two accounts reported in the window is news again: their reports count, the
  // restatements of the launch still do not, and the discussion post now follows the newer news.
  const followUp = await signal(s, await source("follow-up"), 2, { fact: "own" });
  const development = (await sql<{ fact_id: number }[]>`SELECT fact_id FROM fact_articles WHERE article_id = ${followUp}`)[0]!.fact_id;
  await signal(s, await source("follow-up-2"), 2, { fact: development });
  const r = await rowOf(s);
  assert.deepEqual([Number(r?.participants), Number(r?.editorial_participants), Number(r?.signal_participants)], [3, 2, 1]);
  assert.equal((await loadStoryDetail(s, AT))!.whyHot.participants24h, 3);

  // One window later the development is old news too, whatever is posted about it by then.
  const later = new Date(+AT + 23 * H);
  await signal(s, await source("later-restatement"), 1, { fact: development, from: later });
  assert.equal(await rowOf(s, later), undefined);
});

test("news one account reported alone is heat once a second account joins it within a day, not before and not after", async () => {
  const s = await story();
  const first = await signal(s, await source("first"), 72, { fact: "own" });
  const news = (await sql<{ fact_id: number }[]>`SELECT fact_id FROM fact_articles WHERE article_id = ${first}`)[0]!.fact_id;
  assert.equal(await rowOf(s), undefined, "one account alone is no heat");
  await signal(s, await source("alone-again"), 42, { fact: news });
  assert.equal(await rowOf(s), undefined, "another lone account more than a day later does not make it take off");
  await signal(s, await source("joins-today"), 2, { fact: news });
  assert.equal(await rowOf(s), undefined, "nor does one more alone");
  await signal(s, await source("joins-too"), 1, { fact: news });
  const r = await rowOf(s);
  assert.deepEqual([Number(r?.participants), Number(r?.editorial_participants)], [2, 2], "it took off when two accounts joined within a day, inside the window");
  assert.ok(Number(r?.heat) > 0);
});

test("an event's heat line counts at each hour what the ranking counted then", async () => {
  const s = await story();
  // Reported 50 hours ago, taken up two hours later, restated by a third account inside the window.
  const opener = await signal(s, await source("line-opener"), 50, { fact: "own" });
  const news = (await sql<{ fact_id: number }[]>`SELECT fact_id FROM fact_articles WHERE article_id = ${opener}`)[0]!.fact_id;
  await signal(s, await source("line-joiner"), 48, { fact: news });
  await signal(s, await source("line-late"), 2, { fact: news });
  const hours = [48, 46, 24, 2].map((h) => new Date(+AT - h * H));
  for (const hour of hours) await sql`INSERT INTO story_heat_hourly (story_id, hour, heat, participants, cohort, complete) VALUES (${s}, ${hour}, 0, 0, 0, true)`;
  const line = await heatSeries(s, AT, 7);
  // Heat from the moment the second account reported; a day after that nothing, nor for the
  // restatement collected since.
  assert.deepEqual(line.map((p) => [p.hour.getTime(), p.participants, p.heat > 0]), [
    [+hours[0]!, 2, true], [+hours[1]!, 2, true], [+hours[2]!, 0, false], [+hours[3]!, 0, false],
  ]);
});

test("an official page dated to the day only is news of when it was collected that day", async () => {
  const s = await story();
  // Two official pages stamped with the day's midnight (Beijing), collected at 15:00 and 16:00.
  const first = await signal(s, await source("dated-first"), 5);
  const second = await signal(s, await source("dated-second"), 4);
  await sql`UPDATE publications SET published_at = ${new Date("2099-03-01T00:00:00+08:00")} WHERE article_id IN (${first}, ${second})`;
  assert.equal(Number((await rowOf(s, new Date(+AT + 18 * H)))?.participants), 2, "still heat 22 hours after it was collected, not gone with the midnight it is stamped with");
  assert.equal(await rowOf(s, new Date(+AT + 21 * H)), undefined);
});

test("one company's channels are one participant; every community author is one", async () => {
  const s = await story();
  await signal(s, await source("owner-x", { owner: `acme-${T}` }), 2);
  await signal(s, await source("owner-y", { owner: `acme-${T}` }), 2);
  // The real community feeds are named in the code; a test source stands for none of them, so here the
  // authors of one ordinary feed stay one participant.
  const feed = await source("feed");
  await signal(s, feed, 2, { author: "alice" });
  await signal(s, feed, 2, { author: "bob" });
  const r = await rowOf(s);
  assert.equal(Number(r?.participants), 2);
});

test("publisher attribution repairs participant identity without rewriting stored evidence", async () => {
  const s = await story();
  const publisher = await source('verified-publisher', {owner:`publisher-${T}`});
  const discovery = await source('aggregator');
  await signal(s, publisher, 2);
  const corrected = await signal(s, discovery, 1);
  assert.equal(Number((await rowOf(s))?.participants),2);
  await sql`UPDATE articles SET source_id=${publisher} WHERE id=${corrected}`;
  assert.equal(await rowOf(s), undefined,'the same publisher is one participant after provenance repair, and one account alone is no heat');
  assert.equal((await sql`SELECT source_id FROM story_signals WHERE article_id=${corrected}`)[0]!.source_id,discovery,'the original evidence remains auditable');
});

test("the change compares with the earlier time's full 24-hour window, without sources added since", async () => {
  const s = await story();
  await signal(s, await source("now-1"), 1);
  await signal(s, await source("now-2"), 1);
  // News two accounts reported 26 hours ago: past the current window, inside the one six hours earlier.
  const older = await signal(s, await source("old"), 26, { fact: "own" });
  const oldNews = (await sql<{ fact_id: number }[]>`SELECT fact_id FROM fact_articles WHERE article_id = ${older}`)[0]!.fact_id;
  await signal(s, await source("old-too"), 26, { fact: oldNews });
  const r = await rowOf(s);
  assert.equal(Number(r?.participants), 2, "evidence past the window counts for nothing now");
  assert.ok(Number(r?.heat_prev) > 0, "the earlier window keeps the news that took off 26 hours ago");

  const t = await story();
  const steady = await source("steady");
  await signal(t, steady, 2);
  await signal(t, steady, 8);
  await signal(t, await source("added", { createdAt: new Date(AT.getTime() - 3 * H) }), 1);
  const u = await rowOf(t);
  assert.equal(Number(u?.participants), 2);
  assert.equal(Number(u?.uncomparable), 1, "the source added three hours ago is left out of the change");
  assert.ok(Number(u?.heat_obs) < Number(u?.heat));
});

// Snapshot batching must keep incomplete-hour repair, upsert idempotency and corrected cohort
// counts.
test("a story ranks only when one of its reports is selected", async () => {
  const at = new Date(Date.now() - 60_000);
  const none = await story();
  const some = await story();
  // 不能上榜的重大节点不能盖掉同车型有精选报道的普通事件。
  await sql`UPDATE stories SET product_key = ${T}, major_node = (id = ${none}) WHERE id IN (${none}, ${some})`;
  // Each story: one piece of news that two independent editorial sources reported, so it took off and
  // clears MIN_PARTICIPANTS.
  const news = new Map<number, number>();
  for (const [sid, key, selected] of [
    [none, "quiet-a", false], [none, "quiet-b", false],
    [some, "loud-a", false], [some, "loud-b", true],
  ] as const) {
    const srcId = `${T}-${key}`;
    await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,created_at,next_fetch_at)
      VALUES (${srcId},${srcId},'rss','T2','editorial','2099-01-01','2100-01-01')`;
    const f = news.get(sid) ?? (await sql<{ id: number }[]>`INSERT INTO facts(public_id,story_id,title) VALUES (${`${T}-news-${sid}`},${sid},${key}) RETURNING id`)[0]!.id;
    news.set(sid, f);
    await sql`INSERT INTO articles(id,source_id,identity_key,url,title,discovered_at,timeline_at)
      VALUES (${key},${srcId},${key},${`https://example.org/${key}`},${key},${at},${at})`;
    await sql`INSERT INTO fact_articles(fact_id,article_id,role) VALUES (${f},${key},'report')`;
    await sql`INSERT INTO publications(article_id,source_id,title,url,timeline_at,discovered_at,sort_at,body_mode,eligible,selected,channel,story_id,fact_id,score,visible_after)
      VALUES (${key},${srcId},${key},${`https://example.org/${key}`},${at},${at},${at},'summary',true,${selected},'news',${sid},${f},${selected ? 60 : 30},${selected ? at : null})`;
    await sql`INSERT INTO story_signals(story_id,article_id,participant_key,source_id,kind,observed_at)
      VALUES (${sid},${key},${`source:${srcId}`},${srcId},'editorial',${at})`;
  }
  await computeHotRanking();
  const hot = await loadHot();
  const [rankedSome, rankedNone] = await Promise.all([loadStoryDetail(some), loadStoryDetail(none)]);
  const board = await sql<{ entries: Array<{ "story_id": number }> }[]>`
    SELECT entries FROM hot_rankings WHERE computed_at = (SELECT max(computed_at) FROM hot_rankings)`;
  const ids = board[0]!.entries.map((e) => (e as Record<string, unknown>)["storyId"] as number);
  assert.ok(ids.includes(some), `story ${some} missing from ${JSON.stringify(ids)}`);
  assert.ok(!ids.includes(none), `story ${none} should not rank: ${JSON.stringify(ids)}`);
  // Later tests insert their own rankings with older timestamps; drop ours so latestHotRanking sees theirs.
  await sql`DELETE FROM hot_rankings WHERE computed_at = (SELECT max(computed_at) FROM hot_rankings)`;
  void rankedSome; void rankedNone; void hot;
});

// 外文源独占的事件：有报道讲国内就上榜，不讲国内的不上榜；有不带「外文」标签的源报道过也上榜。
test("a story reported only by sources tagged 外文 ranks when a report is about China or an untagged source reported it", async () => {
  const at = new Date(Date.now() - 60_000);
  // Each story's reports share its news, which two of them reported: it took off.
  const news = new Map<number, number>();
  const add = async (key: string, storyId: number, opts: { foreign?: boolean; selected?: boolean; title?: string; entity?: string } = {}) => {
    const srcId = `${T}-${key}`;
    const id = `${T}-${key}`;
    await sql`INSERT INTO sources (id,name,kind,tier,tags,participation_mode,created_at,next_fetch_at)
      VALUES (${srcId},${srcId},'rss','T2',${opts.foreign ? ["外文"] : []},'editorial','2099-01-01','2100-01-01')`;
    const f = news.get(storyId) ?? (await sql<{ id: number }[]>`INSERT INTO facts(public_id,story_id,title) VALUES (${`${T}-news-${storyId}`},${storyId},${key}) RETURNING id`)[0]!.id;
    news.set(storyId, f);
    const title = opts.title ?? key;
    await sql`INSERT INTO articles(id,source_id,identity_key,url,title,discovered_at,timeline_at)
      VALUES (${id},${srcId},${id},${`https://example.org/${id}`},${title},${at},${at})`;
    await sql`INSERT INTO fact_articles(fact_id,article_id,role) VALUES (${f},${id},'report')`;
    await sql`INSERT INTO publications(article_id,source_id,title,url,timeline_at,discovered_at,sort_at,body_mode,eligible,selected,channel,story_id,fact_id,score,visible_after,tags)
      VALUES (${id},${srcId},${title},${`https://example.org/${id}`},${at},${at},${at},'summary',true,${opts.selected ?? false},'news',${storyId},${f},${opts.selected ? 60 : 30},${opts.selected ? at : null},${opts.entity ? [`entity:${opts.entity}`] : []})`;
    await sql`INSERT INTO story_signals(story_id,article_id,participant_key,source_id,kind,observed_at)
      VALUES (${storyId},${id},${`source:${srcId}`},${srcId},'editorial',${at})`;
  };
  const aboutChina = await story();
  const abroad = await story();
  const covered = await story();
  for (const [sid, key, opts] of [
    [aboutChina, "cn-a", { foreign: true, selected: true, title: "特斯拉 FSD 即将进入中国" }],
    [aboutChina, "cn-b", { foreign: true }],
    [abroad, "abroad-a", { foreign: true, selected: true, title: "特斯拉 Cybercab 在迈阿密开放乘坐" }],
    [abroad, "abroad-b", { foreign: true }],
    [covered, "cov-a", { foreign: true, selected: true, title: "福特将关闭科隆工厂" }],
    [covered, "cov-b", { foreign: true }],
    [covered, "cov-zh", { title: "福特科隆工厂将停产" }],
  ] as const) await add(key, sid, opts);
  await computeHotRanking();
  const board = await sql<{ entries: Array<{ "story_id": number }> }[]>`
    SELECT entries FROM hot_rankings WHERE computed_at = (SELECT max(computed_at) FROM hot_rankings)`;
  const ids = board[0]!.entries.map((e) => (e as Record<string, unknown>)["storyId"] as number);
  assert.ok(ids.includes(aboutChina), `the story about China missing from ${JSON.stringify(ids)}`);
  assert.ok(ids.includes(covered), `the story a Chinese source reported missing from ${JSON.stringify(ids)}`);
  assert.ok(!ids.includes(abroad), `the story abroad should not rank: ${JSON.stringify(ids)}`);
  await sql`DELETE FROM hot_rankings WHERE computed_at = (SELECT max(computed_at) FROM hot_rankings)`;
});

test("hourly snapshots are idempotent and repair an incomplete hour after collection catches up", async () => {
  const s = await story();
  const src = await source("snapshot");
  const other = await source("snapshot-other");
  await signal(s, src, 2);
  await signal(s, other, 2);
  await snapshotHeat(AT);
  assert.equal((await sql`SELECT complete FROM story_heat_hourly WHERE story_id = ${s} AND hour = ${AT}`)[0]!.complete, false);
  await sql`UPDATE sources SET last_ok_at = ${new Date(+AT + H)} WHERE id IN (${src}, ${other})`;
  await snapshotHeat(new Date(+AT + H));
  await snapshotHeat(new Date(+AT + H));
  const rows = await sql`SELECT hour, complete, participants FROM story_heat_hourly WHERE story_id = ${s} ORDER BY hour`;
  assert.equal(rows.length, 2);
  assert.ok(rows.every(r => r.complete && r.participants === 2));
});

test("hourly snapshot repair leaves an incomplete hour on a merged story as it was", async () => {
  const merged = await story();
  const survivor = await story();
  const at = new Date(+AT + 72 * H);
  const hour = new Date(+at - H);
  await sql`UPDATE stories SET merged_into = ${survivor} WHERE id = ${merged}`;
  await sql`INSERT INTO story_heat_hourly (story_id, hour, heat, participants, cohort, complete)
    VALUES (${merged}, ${hour}, 9.5, 3, 2, false)`;
  const history = () => sql`SELECT hour, heat, participants, cohort, complete FROM story_heat_hourly WHERE story_id = ${merged}`;
  const before = await history();

  assert.equal((await snapshotHeat(at)).repaired, 0);
  assert.deepEqual(await history(), before);
});

test("daily retention deletes hourly story heat older than 30 days", async () => {
  const s = await story();
  const now = new Date("2020-01-01T12:00:00Z");
  const old = new Date(+now - 31 * 24 * H);
  const recent = new Date(+now - 29 * 24 * H);
  await sql`INSERT INTO story_heat_hourly (story_id, hour, heat, participants)
    VALUES (${s}, ${old}, 8, 1), (${s}, ${recent}, 9, 1)`;

  assert.equal((await dailyRetention(now)).deletedHeatHours, 1);
  const rows = await sql`SELECT hour FROM story_heat_hourly WHERE story_id = ${s}`;
  assert.deepEqual(rows.map((r) => r.hour), [recent]);
});

test("daily retention deletes fetch history older than 30 days, keeping each source's latest ok and failed runs", async () => {
  const src = await source("retention-fetch-runs");
  const loner = await source("retention-fetch-loner");
  const now = new Date("2020-01-01T12:00:00Z");
  await sql`INSERT INTO fetch_runs (source_id, started_at, finished_at, status, found_count, new_count)
    VALUES (${src}, ${new Date(+now - 40 * 24 * H)}, ${new Date(+now - 40 * 24 * H + 3_000)}, 'failed', 0, 0),
           (${src}, ${new Date(+now - 39 * 24 * H)}, ${new Date(+now - 39 * 24 * H + 3_000)}, 'skipped', 0, 0),
           (${src}, ${new Date(+now - 38 * 24 * H)}, ${new Date(+now - 38 * 24 * H + 3_000)}, 'ok', 5, 1),
           (${src}, ${new Date(+now - 31 * 24 * H)}, ${new Date(+now - 31 * 24 * H + 3_000)}, 'ok', 5, 1),
           (${loner}, ${new Date(+now - 42 * 24 * H)}, ${new Date(+now - 42 * 24 * H + 3_000)}, 'failed', 0, 0)`;

  // The 38-day-old ok goes (a newer one exists); the 40-day-old failed stays — it is still that
  // source's newest failure, and deleting it would read as a recovery in the alerts. A newer
  // skipped does not outrank it. The lone old run is that source's last word and stays.
  assert.equal((await dailyRetention(now)).deletedFetchRuns, 2);
  const left = await sql<{ source_id: string; status: string; started_at: Date }[]>`
    SELECT source_id, status, started_at FROM fetch_runs WHERE source_id IN (${src}, ${loner}) ORDER BY started_at`;
  assert.deepEqual(left.map((row) => [row.source_id, row.status, row.started_at.getTime()]), [
    [loner, "failed", +new Date(+now - 42 * 24 * H)],
    [src, "failed", +new Date(+now - 40 * 24 * H)],
    [src, "ok", +new Date(+now - 31 * 24 * H)],
  ]);
});

test("an hour taken again updates the cohort after a source changes role", async () => {
  const s = await story();
  const src = await source("cohort");
  const other = await source("cohort-other");
  const hour = new Date(Math.floor(Date.now() / H) * H);
  await signal(s, src, 1, { from: hour });
  await signal(s, other, 1, { from: hour });
  await sql`UPDATE sources SET created_at = '2020-01-01', last_ok_at = ${new Date()} WHERE id IN (${src}, ${other})`;
  await snapshotHeat(hour);
  const taken = () => sql`SELECT participants, cohort FROM story_heat_hourly WHERE story_id = ${s}`;
  assert.deepEqual((await taken()).map(r => [r.participants, r.cohort]), [[2, 2]]);
  await sql`UPDATE sources SET participation_mode = 'hot_signal' WHERE id = ${src}`;
  await snapshotHeat(hour);
  assert.deepEqual((await taken()).map(r => [r.participants, r.cohort]), [[2, 1]], "the hour's one row now counts the cohort as the sources stand");
});

test("hot cards send a Unicode-safe excerpt while the event keeps its complete public text", async () => {
  const at = new Date(Date.now() - 120_000);
  const intro = "摘要".repeat(238) + "🤖".repeat(4);
  const full = intro + "仅在详情显示".repeat(300);
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,next_fetch_at)
    VALUES ('hot-card','Hot card','rss','T1','editorial','2100-01-01')`;
  const [s] = await sql<{ id: number; public_id: string }[]>`INSERT INTO stories(public_id,title,summary)
    VALUES (${randomUUID()},'Hot card',${full}) RETURNING id,public_id`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts(public_id,story_id,title)
    VALUES (${randomUUID()},${s!.id},'Hot card') RETURNING id`;
  await sql`INSERT INTO articles(id,source_id,identity_key,url,title,discovered_at,timeline_at)
    VALUES ('hot-card','hot-card','hot-card','https://example.org/hot-card','Hot card',${at},${at})`;
  await sql`INSERT INTO fact_articles(fact_id,article_id,role) VALUES (${fact!.id},'hot-card','report')`;
  await sql`INSERT INTO publications(article_id,source_id,title,summary,url,timeline_at,discovered_at,sort_at,body_mode,eligible,channel,story_id,fact_id)
    VALUES ('hot-card','hot-card','Hot card',${full},'https://example.org/hot-card',${at},${at},${at},'summary',true,'news',${s!.id},${fact!.id})`;
  const entry: HotEntry = { rank: 1, storyId: s!.id, storyPublicId: s!.public_id, title: "Hot card", heat: 10, trend: "flat", trendPct: 0, badges: [], participantCount: 0, sourceCount: 1, signalCount: 0, reportCount: 1, sourceNames: ["Hot card"], latestAt: at.toISOString(), firstReportAt: at.toISOString(), representativeItemId: "hot-card", representativeUrl: "https://example.org/hot-card", representativeSource: "Hot card", participants: [] };
  await sql`INSERT INTO hot_rankings(computed_at,rule_version,entries,published) VALUES (${at},'test',${sql.json([entry] as never)},true)`;
  assert.equal((await loadHot()).entries[0]!.summary, intro + "…");
  assert.equal((await loadStoryDetail(s!.id))!.summary, full, "the event remains the full reading surface");
  await sql`UPDATE stories SET summary='短摘要' WHERE id=${s!.id}`;
  await sql`UPDATE publications SET summary='短摘要' WHERE article_id='hot-card'`;
  assert.equal((await loadHot()).entries[0]!.summary, "短摘要");
});

test("hot covers follow current visibility within one ranking", async () => {
  const src = "cover-scope";
  const at = new Date(Date.now() - 90_000);
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,next_fetch_at)
    VALUES (${src},${src},'rss','T1','editorial','2100-01-01')`;
  const [s] = await sql<{ id: number; public_id: string }[]>`INSERT INTO stories (public_id,title)
    VALUES (${randomUUID()},'封面范围') RETURNING id,public_id`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id,story_id,title)
    VALUES (${randomUUID()},${s!.id},'封面范围') RETURNING id`;
  for (const [id, image] of [["cover-representative", null], ["cover-primary", "primary"], ["cover-fallback", "fallback"]] as const) {
    await sql`INSERT INTO articles (id,source_id,identity_key,url,title,discovered_at,timeline_at,media)
      VALUES (${id},${src},${id},${"https://example.org/" + id},${id},${at},${at},
        ${sql.json(image ? [{ kind: "image", url: "https://example.org/" + image + ".png", width: 800, height: 450 }] : [])})`;
    await sql`INSERT INTO fact_articles (fact_id,article_id,role) VALUES (${fact!.id},${id},'report')`;
    await sql`INSERT INTO publications (article_id,source_id,title,url,timeline_at,discovered_at,sort_at,body_mode,eligible,channel,story_id,fact_id,score)
      VALUES (${id},${src},${id},${"https://example.org/" + id},${at},${at},${at},${image ? "full" : "summary"},true,'news',${s!.id},${fact!.id},${image === "primary" ? 90 : 80})`;
  }
  const entry: HotEntry = { rank: 1, storyId: s!.id, storyPublicId: s!.public_id, title: "封面范围", heat: 10, trend: "flat", trendPct: 0, badges: [],
    participantCount: 2, sourceCount: 1, signalCount: 0, reportCount: 3, sourceNames: [src], latestAt: at.toISOString(), firstReportAt: at.toISOString(),
    representativeItemId: "cover-representative", representativeUrl: "https://example.org/cover-representative", representativeSource: src, participants: [] };
  await sql`INSERT INTO hot_rankings (computed_at,rule_version,entries,published)
    VALUES (${at},'test',${sql.json([entry] as never)},true)`;
  const cover = async () => {
    const hot = await loadHot();
    assert.equal(hot.entries.length, 1, "the public representative keeps the story on the same ranking");
    const url = hot.entries[0]!.cover?.url;
    return url ? new URL(url, "http://localhost").searchParams.get("u") : null;
  };
  assert.equal(await cover(), "https://example.org/primary.png");
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = 'cover-primary'`;
  assert.equal(await cover(), "https://example.org/fallback.png", "a withdrawn secondary report cannot remain the cover");
  await sql`UPDATE publications SET body_mode = 'summary' WHERE article_id = 'cover-fallback'`;
  assert.equal(await cover(), "https://example.org/fallback.png", "a summary report can still lend its picture to the card");
});

test("faces are 精选组 sources by tier (T1, T1.5, T2), at most 6; 氛围组 only counts in +N", async () => {
  const facesTag = `hotfaces-${T}`;
  const inputs = [
    { name: "signal T1 with avatar", kind: "signal", tier: "T1", avatar: true },
    { name: "T2 with avatar A", kind: "editorial", tier: "T2", avatar: true },
    { name: "T1 without avatar", kind: "editorial", tier: "T1", avatar: false },
    { name: "T1.5 with avatar", kind: "editorial", tier: "T1_5", avatar: true },
    { name: "signal without avatar", kind: "signal", tier: "T2", avatar: false },
    { name: "T1 with avatar", kind: "editorial", tier: "T1", avatar: true },
    { name: "T2 with avatar B", kind: "editorial", tier: "T2", avatar: true },
    { name: "T2 without avatar", kind: "editorial", tier: "T2", avatar: false },
    { name: "T2 with avatar C", kind: "editorial", tier: "T2", avatar: true },
    { name: "T2 with avatar D", kind: "editorial", tier: "T2", avatar: true },
  ] as const;
  const faceName = (i: number) => `${facesTag}-${inputs[i]!.name}`;
  const faceSourceId = (i: number) => `${facesTag}-${i}`;
  const imageUrl = (i: number) => inputs[i]!.avatar ? `https://example.org/${facesTag}/${i}.png` : null;
  const at = new Date(Date.now() - 60_000);
  for (const [i, person] of inputs.entries()) {
    await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,icon_url,next_fetch_at)
      VALUES (${faceSourceId(i)},${faceName(i)},'rss',${person.tier},${person.kind === "editorial" ? "editorial" : "hot_signal"},${imageUrl(i)},'2100-01-01')`;
    await sql`INSERT INTO articles (id,source_id,identity_key,url,title,discovered_at,timeline_at)
      VALUES(${faceSourceId(i)},${faceSourceId(i)},${faceSourceId(i)},${"https://example.org/" + faceSourceId(i)},${faceName(i)},${at},${at})`;
  }
  const entries: HotEntry[] = [];
  for (let i = 0; i < 3; i++) {
    const [s] = await sql<{ id: number; public_id: string }[]>`INSERT INTO stories(public_id,title) VALUES(${randomUUID()},${facesTag}) RETURNING id,public_id`;
    const [fact] = await sql`INSERT INTO facts(public_id,story_id,title) VALUES(${randomUUID()},${s!.id},${facesTag}) RETURNING id`;
    for (const [p, person] of inputs.entries()) if (person.kind === "editorial") {
      await sql`INSERT INTO fact_articles(fact_id,article_id,role) VALUES(${fact!.id},${faceSourceId(p)},'report')`;
      await sql`INSERT INTO publications(article_id,source_id,title,url,timeline_at,discovered_at,sort_at,body_mode,eligible,channel)
        VALUES(${faceSourceId(p)},${faceSourceId(p)},${faceName(p)},${"https://example.org/" + faceSourceId(p)},${at},${at},${at},'summary',true,'news')
        ON CONFLICT(article_id) DO NOTHING`;
    }
    for (const [p, person] of inputs.entries()) await sql`INSERT INTO story_signals(story_id,article_id,participant_key,source_id,kind,observed_at)
      VALUES(${s!.id},${faceSourceId(p)},${faceSourceId(p)},${faceSourceId(p)},${person.kind},${at})`;
    entries.push({ rank: i + 1, storyId: s!.id, storyPublicId: s!.public_id, title: facesTag, heat: 10, trend: "flat", trendPct: 0, badges: [],
      participantCount: 12, sourceCount: 8, signalCount: 2, reportCount: 5, sourceNames: inputs.map((_, idx) => faceName(idx)), latestAt: at.toISOString(), firstReportAt: at.toISOString(),
      representativeItemId: faceSourceId(1), representativeUrl: "https://example.org/" + faceSourceId(1), representativeSource: faceName(1), participants: [
        ...inputs.map((p, idx) => ({ name: faceName(idx), kind: p.kind, tier: p.tier })),
        { name: `${faceName(5)}（another channel）`, kind: "editorial", tier: "T1" },
      ] });
  }
  const [saved] = await sql<{ id: number }[]>`INSERT INTO hot_rankings(computed_at,rule_version,entries,published)
    VALUES(${at},'test',${sql.json(entries as never)},true) RETURNING id`;
  const ranking = { id: saved!.id, computedAt: at.toISOString(), ruleVersion: "test", entries, coverage: null };
  const extras = await rankingExtras(ranking);
  const full = extras.participants(entries[0]!);
  const home = (await loadHotStrip())![0]!;
  const hot = (await loadHot()).entries[0]!;
  const order = [5, 2, 3, 1, 6, 8, 9, 7, 0, 4];
  assert.deepEqual(full.map(p => p.name), order.map(faceName));
  assert.deepEqual(home.participants, full, "home shows the same faces");
  assert.deepEqual(hot.participants, full, "/hot shows the same faces");
  assert.equal(home.participantCount, 12, "the +N count still includes everyone");
  assert.equal(hot.participantCount, 12);
  assert.deepEqual(full.slice(0, 6).map(p => p.iconUrl ? new URL(p.iconUrl, "http://localhost").searchParams.get("u") : null), order.slice(0, 6).map(imageUrl), "visible faces keep their image or initial");
  assert.equal(full[1]!.iconUrl, null, "a visible initial still takes one of the six slots");
  const signals = extras.participants({ ...entries[0]!, participants: entries[0]!.participants.filter(p => p.kind === "signal") });
  assert.deepEqual(signals, order.filter(i => inputs[i]!.kind === "signal").map(i => ({ name: faceName(i), kind: "signal" })), "no editorial faces means no image URLs at all");
  const external = (await v1HotTopics()).items[0]!;
  assert.equal(external.participantCount, 12);
  assert.deepEqual(external.sourceNames, entries[0]!.sourceNames, "machine clients keep every stored source name");
  assert.deepEqual(Object.keys(external).sort(), ["rank", "id", "title", "source", "links", "sourceCount", "signalCount", "participantCount", "sourceNames", "latestAt"].sort(), "the external hot-topic contract is unchanged");
});

test("search carries exactly the existing topic links and five visible hot links, including after a withdrawal", async () => {
  app ??= await buildApp();
  const at = new Date(Date.now() - 30_000);
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,next_fetch_at)
    VALUES ('suggestions','Suggestions','rss','T1','editorial','2100-01-01')`;
  const entries: HotEntry[] = [];
  for (let i = 1; i <= 6; i++) {
    const title = `Suggestion ${i}`;
    const id = `suggestion-${i}`;
    const [s] = await sql<{ id: number; public_id: string }[]>`INSERT INTO stories (public_id,title)
      VALUES (${randomUUID()},${title}) RETURNING id,public_id`;
    const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id,story_id,title)
      VALUES (${randomUUID()},${s!.id},${title}) RETURNING id`;
    await sql`INSERT INTO articles (id,source_id,identity_key,url,title,discovered_at,timeline_at)
      VALUES (${id},'suggestions',${id},${"https://example.org/" + id},${title},${at},${at})`;
    await sql`INSERT INTO fact_articles (fact_id,article_id,role) VALUES (${fact!.id},${id},'report')`;
    await sql`INSERT INTO publications (article_id,source_id,title,url,timeline_at,discovered_at,sort_at,body_mode,eligible,channel,story_id,fact_id)
      VALUES (${id},'suggestions',${title},${"https://example.org/" + id},${at},${at},${at},'summary',true,'news',${s!.id},${fact!.id})`;
    entries.push({ rank: i, storyId: s!.id, storyPublicId: s!.public_id, title, heat: 10, trend: "flat", trendPct: 0, badges: [],
      participantCount: 0, sourceCount: 1, signalCount: 0, reportCount: 1, sourceNames: ["Suggestions"], latestAt: at.toISOString(), firstReportAt: at.toISOString(),
      representativeItemId: id, representativeUrl: "https://example.org/" + id, representativeSource: "Suggestions", participants: [] });
  }
  await sql`INSERT INTO hot_rankings (computed_at,rule_version,entries,published) VALUES (${at},'test',${sql.json(entries as never)},true)`;
  const legacy = await loadHot("board");
  assert.deepEqual(legacy.more, []);
  assert.equal(legacy.entries.length, entries.length);
  const read = () => app!.inject({ method: "GET", url: "/api/site/search/suggestions" });
  const fullTopics = (await app!.inject({ method: "GET", url: "/api/site/topics" })).json();
  const first = await read();
  assert.equal(first.statusCode, 200);
  const expectedTopics = fullTopics.topics.map((t: { slug: string; name: string; group: string }) => ({ slug: t.slug, name: t.name, group: t.group }));
  const expectedHot = entries.slice(0, 5).map(e => ({ rank: e.rank, title: e.title, to: "/story/" + e.storyPublicId }));
  assert.deepEqual(first.json(), { topics: expectedTopics, hot: expectedHot });
  assert.equal(first.headers["cache-control"], "public, max-age=30, s-maxage=30, must-revalidate");
  assert.ok(first.headers.etag);
  assert.equal((await app!.inject({ method: "GET", url: "/api/site/search/suggestions", headers: { "if-none-match": String(first.headers.etag) } })).statusCode, 304);
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = 'suggestion-1'`;
  const next = await read();
  assert.deepEqual(next.json().hot, entries.slice(1, 6).map(e => ({ rank: e.rank, title: e.title, to: "/story/" + e.storyPublicId })));
  assert.notEqual(next.headers.etag, first.headers.etag);
});

test("the extended board shares the top ten's snapshot and keeps withdrawn evidence and internal IDs out", async () => {
  app ??= await buildApp();
  const a = await source("board-a");
  const b = await source("board-b");
  const at = new Date(AT.getTime() + 96 * H);
  const stories = [];
  // All inside the heat window, the newest first: 52 stories rank 10 + 40 and two stay off the board.
  for (let i = 0; i < 52; i++) {
    const sid = await story();
    const selected = await signal(sid, a, -96 + i / 4);
    await signal(sid, b, -96 + i / 4);
    await sql`UPDATE publications SET selected=true, visible_after='2020-01-01' WHERE article_id=${selected}`;
    await sql`UPDATE stories SET title=${"事件 " + (i + 1)} WHERE id=${sid}`;
    stories.push({ sid, selected });
  }
  await computeHotRanking(at);
  const read = async () => {
    const res = await app!.inject({ method: "GET", url: "/api/site/hot?view=board" });
    assert.equal(res.statusCode, 200, res.body.slice(0, 300));
    return res.json();
  };
  const top = await loadHot();
  assert.equal("more" in top, false);
  assert.equal(top.entries.length, 10);
  assert.deepEqual((await app.inject({ method: "GET", url: "/api/site/hot" })).json(), top);
  assert.equal((await v1HotTopics()).count, 10);
  const board = await read();
  assert.deepEqual(board.entries, top.entries);
  assert.equal(board.computedAt, top.computedAt);
  assert.equal(board.more.length, 40);
  for (const [i, e] of board.more.entries()) {
    assert.equal(e.rank, i + 11);
    assert.equal(e.story.title, "事件 " + (i + 11));
    assert.equal("storyId" in e, false);
    assert.equal(e.participantCount, 2);
  }
  assert.ok(board.more[0].badges.includes("new"));
  assert.ok(!board.more.at(-1).badges.includes("new"));
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${stories[10]!.selected}`;
  await sql`UPDATE stories SET title='更新后的标题' WHERE id=${stories[11]!.sid}`;
  await sql`UPDATE fact_articles SET role='mention' WHERE article_id=${stories[12]!.selected}`;
  const changed = await read();
  assert.equal(changed.more.length, 38);
  assert.equal(changed.more[0].rank, 12);
  assert.equal(changed.more[0].story.title, "更新后的标题");
  assert.equal(changed.more[1].rank, 14);
});

test("daily gaps use current independent voices across facts, exclude issue picks and never publish an annotation", async () => {
  const date = "2088-07-03";
  const end = new Date("2088-07-02T23:00:00Z");
  const [a, b, c, d] = await Promise.all(["a","b","c","d"].map(k => source("gap-" + k, { createdAt: new Date("2088-01-01") })));
  await sql`UPDATE sources SET signal_group_id = ${T} WHERE id IN (${a!}, ${b!})`;
  const event = await story();
  const add = (s: number, sourceId: string, hours = 1) => signal(s, sourceId, hours, { from: end, fact: "own" });
  await add(event, a!);
  await add(event, b!);
  const main = await add(event, c!);
  const picked = await story();
  const pick = await add(picked, c!);
  await add(picked, a!);
  await add(picked, d!);
  await sql`UPDATE publications SET story_id = ${picked} WHERE article_id = ${pick}`;
  await sql`UPDATE stories SET title = '车型召回范围扩大' WHERE id = ${event}`;
  const edition = { picks: [{ itemId: pick }] };
  await sql`INSERT INTO reports(kind, key, window_start, window_end, content, generated_at)
    VALUES ('daily', ${date}, ${new Date(+end - 24 * H)}, ${end}, ${sql.json(edition)}, ${end})`;
  await add(event, d!, 0);
  assert.deepEqual((await dailyGaps(date)).items, [], "two sources belong to one publisher, the cutoff is exclusive");
  const third = await add(event, d!, 2);
  const review = await dailyGaps(date);
  assert.equal(review.items.length, 1);
  const row = review.items[0]!;
  assert.equal(row.participants, 3);
  assert.equal(row.focus, "召回");
  assert.equal(row.reports.length, 3);
  const input = { date, story: row.story, label: "确有漏报" as const, version: 0 };
  await markDailyGap(input, "editor");
  await assert.rejects(markDailyGap({ ...input, label: "传闻" }, "late"), /更新/);
  const saved = (await dailyGaps(date)).items[0]!;
  assert.equal(saved.label, "确有漏报");
  assert.ok(saved.version > 0);
  assert.deepEqual((await sql`SELECT content FROM reports WHERE kind='daily' AND key=${date}`)[0]!.content, edition);
  assert.equal((await sql`SELECT selected FROM publications WHERE article_id = ${main}`)[0]!.selected, false);
  await sql`UPDATE publications SET selected=true, visible_after=${new Date(+end - H)}, story_id=${event} WHERE article_id = ${main}`;
  assert.deepEqual((await dailyGaps(date)).items, []);
  await sql`UPDATE publications SET story_id=NULL WHERE article_id = ${main}`;
  assert.deepEqual((await dailyGaps(date)).items, [], "a current fact can carry the selection despite a stale publication link");
  await sql`UPDATE publications SET selected=false, visible_after=NULL WHERE article_id = ${main}`;
  await sql`UPDATE articles SET backfill=true WHERE id=${third}`;
  assert.deepEqual((await dailyGaps(date)).items, []);
  await sql`UPDATE articles SET backfill=false WHERE id=${third}`;
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${third}`;
  assert.deepEqual((await dailyGaps(date)).items, []);
  await assert.rejects(markDailyGap({ ...input, version: saved.version }, "editor"), /更新/);
  await assert.rejects(dailyGaps("2088-02-31"), /核对/);
});
