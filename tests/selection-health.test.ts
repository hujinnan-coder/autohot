// 精选健康日检（scripts/selection-health.ts）：每日卡数与首页同一次读取（同一事实只算一张卡、独立报道各算一张、
// 晚于媒体的普通微博帖让席不成卡、当事人帖不让、撤稿后跟随首页、北京日界是半开区间、超配额时 裁剪前 = 展示 + 裁掉）；
// 无持卡行的事实只数按规则该有席位的；归组延迟四档互斥且按北京日取昨日；「近 24 小时」是滚动窗口。
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { DEPLOYMENT } from "@aihot/site";
import { closeDb, sql } from "@aihot/backend/db";
import { installModules } from "@aihot/backend/modules";
import { beijingDate, beijingMidnight } from "@aihot/contracts/time";
import { loadDailyCards, loadTimeline } from "@aihot/backend/publication/timeline";
import { factsWithoutHolder, groupingDelay, lateReviews, partyScores, restatingHolders, selectionHealth, sourceJudgements } from "@aihot/backend/operations/selection-health";

after(closeDb);

/** An instant on the Beijing clock, to the minute or to the second. */
const at = (day: string, time: string) => new Date(Date.parse(`${day}T${time.length === 5 ? `${time}:00` : time}+08:00`));

type Options = { fact?: number; tier?: string; selected?: boolean; visibility?: string; future?: boolean; composite?: boolean; seat?: boolean; score?: number | null; channel?: string };

/** A report with its publication row; `at` is its own timeline time. */
async function report(source: string, suffix: string, at: Date, options: Options = {}) {
  const id = `${source}-${suffix}`;
  await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at)
    VALUES (${id}, ${source}, ${id}, ${`https://example.org/${id}`}, ${id}, ${at}, ${at})`;
  const analysis = options.composite
    ? (await sql<{ id: number }[]>`INSERT INTO analyses (article_id, input_revision, origin, output) VALUES (${id}, 1, 'rule', ${sql.json({ scope: "composite" })}) RETURNING id`)[0]!
    : null;
  await sql`INSERT INTO publications (article_id, source_id, analysis_id, title, url, discovered_at, timeline_at, sort_at, visible_after,
    selected, eligible, visibility, channel, tags, fact_id, seat, score)
    VALUES (${id}, ${source}, ${analysis?.id ?? null}, ${id}, ${`https://example.org/${id}`}, ${at}, ${at}, ${at}, ${options.future ? new Date(+at + 86_400_000) : at},
      ${options.selected ?? true}, true, ${options.visibility ?? 'public'}, ${options.channel ?? 'news'}, ${[source]}, ${options.fact ?? null}, ${options.seat ?? true}, ${options.score ?? null})`;
  if (options.fact !== undefined) await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${options.fact}, ${id}, 'report')`;
  return id;
}

async function source(id: string, tier = "T2") {
  await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${id}, ${id}, 'rss', ${tier})`;
  return id;
}

async function fact(key: string, at: Date, storyId?: number) {
  return (await sql<{ id: number }[]>`INSERT INTO facts (public_id, title, created_at, story_id) VALUES (${key}, ${key}, ${at}, ${storyId ?? null}) RETURNING id`)[0]!.id;
}

/** Every card the home page shows for the Beijing days, read page by page without filters. */
async function homeCards(now: Date, days: readonly string[]): Promise<Record<string, string[]>> {
  const byDay: Record<string, string[]> = {};
  const wanted = new Set(days);
  const floor = beijingMidnight(days[0]!).getTime();
  let cursor: string | null = null;
  for (let page = 0; page < 50; page++) {
    const data = await loadTimeline({ channel: "all", category: null, tag: null, now, cursor, limit: 40 });
    for (const card of data.cards) {
      const day = beijingDate(card.anchorAt);
      if (wanted.has(day)) byDay[day] = [...(byDay[day] ?? []), card.item.id];
    }
    // Pages run newest first: stop once one ends before the first wanted day.
    if (!data.nextCursor || (data.cards.length && new Date(data.cards.at(-1)!.anchorAt).getTime() < floor)) break;
    cursor = data.nextCursor;
  }
  return byDay;
}

test("daily card counts count a fact once and standalone reports as cards, and match the home page under the cap", async () => {
  const cap = DEPLOYMENT.timelineDailyCap;
  DEPLOYMENT.timelineDailyCap = 3;
  try {
    const T = tag();
    const a = await source(`health-a-${T}`);
    const now = at("2025-05-06", "12:00");
    const f = await fact(`health-a-${T}`, at("2025-05-05", "08:00"));
    // Four reports of one fact make one card, dated by the report holding it (the earliest here, scoring 46);
    // the card is ranked by its best report, the 70 of 09:00.
    const folded: string[] = [];
    for (const [i, time] of ["08:00", "09:00", "10:00", "11:00"].entries()) folded.push(await report(a, `f${i}`, at("2025-05-05", time), { fact: f, score: [46, 70, 58, 61][i]! }));
    // Four standalone reports make four cards.
    const alone: string[] = [];
    for (const [i, time] of ["12:00", "13:00", "14:00", "15:00"].entries()) alone.push(await report(a, `s${i}`, at("2025-05-05", time), { score: [62, 55, 58, 52][i]! }));
    // Not in the selected set the home page reads: unselected, withdrawn, not released yet, a composite retelling.
    await report(a, "unselected", at("2025-05-05", "12:30"), { selected: false });
    await report(a, 'withdrawn', at("2025-05-05", "12:40"), { visibility: 'withdrawn' });
    await report(a, "future", at("2025-05-05", "12:50"), { future: true });
    await report(a, "composite", at("2025-05-05", "13:30"), { composite: true });
    // Another day is left whole.
    const eve = await report(a, "eve", at("2025-05-04", "23:00"));

    const days = ["2025-05-04", "2025-05-05", "2025-05-06"];
    const counts = await loadDailyCards(now, days);
    assert.deepEqual(counts, [
      { day: "2025-05-04", reports: 1, beforeCap: 1, shown: 1, cut: 0 },
      { day: "2025-05-05", reports: 8, beforeCap: 5, shown: 3, cut: 2 },
      { day: "2025-05-06", reports: 0, beforeCap: 0, shown: 0, cut: 0 },
    ]);
    // The home page keeps the day's three highest-scoring cards and still runs newest first: the fact's card by
    // the 70 of its 09:00 report although the report holding it scores 46, then the 62 and the 58. The 55 and
    // the 52 are cut, the newest card of the day among them.
    const home = await homeCards(now, days);
    assert.deepEqual(home["2025-05-05"], [alone[2], alone[0], folded[0]]);
    assert.deepEqual(home["2025-05-04"], [eve]);
    assert.ok(!home["2025-05-05"]!.some((id) => id === alone[1] || id === alone[3]), "the 13:00 and 15:00 reports are the ones cut");
    for (const c of counts) assert.equal(c.beforeCap, c.shown + c.cut);
  } finally {
    DEPLOYMENT.timelineDailyCap = cap;
  }
});

test("withdrawing a holder hands the card to the next report, withdrawing the last one removes it", async () => {
  const T = tag();
  const a = await source(`health-w-${T}`);
  const now = at("2025-06-11", "12:00");
  const day = ["2025-06-10"];
  const base = await factsWithoutHolder(now);
  const f = await fact(`health-w-${T}`, at("2025-06-10", "09:00"));
  const holder = await report(a, "holder", at("2025-06-10", "09:00"), { fact: f, seat: false });
  const later = await report(a, "later", at("2025-06-10", "10:00"), { fact: f, seat: false });
  const alone = await report(a, "alone", at("2025-06-10", "11:00"));
  const shape = async (ids: string[]) => assert.deepEqual((await homeCards(now, day))["2025-06-10"], ids);
  assert.equal(await factsWithoutHolder(now), base + 1, "a fact whose selected reports hold no seat is reported");
  await sql`UPDATE publications SET seat = true WHERE article_id = ${later}`;
  assert.equal(await factsWithoutHolder(now), base);

  assert.deepEqual(await loadDailyCards(now, day), [{ day: "2025-06-10", reports: 3, beforeCap: 2, shown: 2, cut: 0 }]);
  await shape([alone, holder]);
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${holder}`;
  assert.deepEqual(await loadDailyCards(now, day), [{ day: "2025-06-10", reports: 2, beforeCap: 2, shown: 2, cut: 0 }]);
  await shape([alone, later]);
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${later}`;
  assert.deepEqual(await loadDailyCards(now, day), [{ day: "2025-06-10", reports: 1, beforeCap: 1, shown: 1, cut: 0 }]);
  await shape([alone]);
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${alone}`;
  assert.deepEqual(await loadDailyCards(now, day), [{ day: "2025-06-10", reports: 0, beforeCap: 0, shown: 0, cut: 0 }]);
  assert.deepEqual(await homeCards(now, day), {});
});

test("in one story, a Weibo post after the press makes no card in the daily check or on the home page; a scoop and a party account keep theirs", async () => {
  const cap = DEPLOYMENT.timelineDailyCap;
  DEPLOYMENT.timelineDailyCap = 0;
  const T = tag();
  const media = await source(`health-y-${T}`);
  const account = await source(`weibo-y-${T}`);
  const party = await source(`weibo-y-owner-${T}`);
  installModules([{ name: "test-health", independentSelectedSources: [party] }]);
  try {
    const now = at("2025-08-06", "12:00");
    const day = ["2025-08-05"];
    const base = await factsWithoutHolder(now);
    const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${randomUUID()}, 'Launch') RETURNING id`;
    const launch = await fact(`health-y-launch-${T}`, at("2025-08-05", "08:00"), story!.id);
    const followUp = await fact(`health-y-follow-${T}`, at("2025-08-05", "10:00"), story!.id);
    const scoopFact = await fact(`health-y-scoop-${T}`, at("2025-08-05", "07:00"), story!.id);
    const partyFact = await fact(`health-y-party-${T}`, at("2025-08-05", "11:00"), story!.id);
    // One story, four facts. The press reported the launch at 08:00.
    const press = await report(media, "press", at("2025-08-05", "08:00"), { fact: launch });
    // A later post of an ordinary account, on another fact of the story, yields to the press: no seat, no card.
    const late = await report(account, "late", at("2025-08-05", "10:00"), { fact: followUp, channel: "weibo", seat: false });
    // A post from before the press keeps its seat and its card.
    const scoop = await report(account, "scoop", at("2025-08-05", "07:00"), { fact: scoopFact, channel: "weibo" });
    // A party account is never folded by the press, however late it posts.
    const post = await report(party, "post", at("2025-08-05", "11:00"), { fact: partyFact, channel: "weibo" });

    // Four selected reports of the day and three cards, page by page as the home page returns them: the
    // folded post is a report and nothing else.
    assert.deepEqual(await loadDailyCards(now, day), [{ day: "2025-08-05", reports: 4, beforeCap: 3, shown: 3, cut: 0 }]);
    assert.deepEqual(await homeCards(now, day), { "2025-08-05": [post, press, scoop] });
    // Under a cap of two the home page keeps the day's newest two cards (none has a score here: equal, so the
    // newer win) and puts the scoop's aside.
    DEPLOYMENT.timelineDailyCap = 2;
    assert.deepEqual(await loadDailyCards(now, day), [{ day: "2025-08-05", reports: 4, beforeCap: 3, shown: 2, cut: 1 }]);
    assert.deepEqual(await homeCards(now, day), { "2025-08-05": [post, press] });
    // The fact without a seated report has none by rule: nothing is missing.
    assert.equal(await factsWithoutHolder(now), base);

    // The press report withdrawn, the later post is the story's first report again and has its card back.
    // Its seat still says folded: that is a holder to settle again, and the check says so.
    await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${press}`;
    assert.deepEqual(await loadDailyCards(now, day), [{ day: "2025-08-05", reports: 3, beforeCap: 3, shown: 2, cut: 1 }]);
    assert.deepEqual(await homeCards(now, day), { "2025-08-05": [post, late] });
    assert.equal(await factsWithoutHolder(now), base + 1, "a post that holds a seat by rule and holds none is reported");
    await sql`UPDATE publications SET visibility = 'public' WHERE article_id = ${press}`;
    assert.equal(await factsWithoutHolder(now), base, "folded again, it is not a missing holder");

    // A party account's post holds its seat by rule whatever the press did.
    await sql`UPDATE publications SET seat = false WHERE article_id = ${post}`;
    assert.equal(await factsWithoutHolder(now), base + 1);
  } finally {
    installModules([]);
    DEPLOYMENT.timelineDailyCap = cap;
  }
});

test("cards and reports change days at Beijing midnight, on half-open days", async () => {
  const cap = DEPLOYMENT.timelineDailyCap;
  DEPLOYMENT.timelineDailyCap = 1;
  try {
    const T = tag();
    const media = await source(`health-m-${T}`);
    const official = await source(`health-m-o-${T}`, "T1");
    const f = await fact(`health-m-${T}`, at("2025-07-01", "23:30"));
    // 23:59:59 on 1 July is the last minute of that day; 00:00:00 on 2 July is the first of the next.
    const last = await report(media, "last", at("2025-07-01", "23:59:59"));
    await report(media, "first", at("2025-07-02", "00:00:00"));
    // The official report holds the fact's card although the media reported it earlier.
    await report(media, "early", at("2025-07-01", "23:30"), { fact: f });
    const holder = await report(official, "holder", at("2025-07-02", "00:00:30"), { fact: f });

    // One millisecond before midnight 1 July is still today. The official report is not released yet,
    // so the fact's card still sits on 1 July with its earliest report, and the cap puts one card aside.
    const midnight = at("2025-07-02", "00:00:00");
    const healthLate = await selectionHealth(new Date(+midnight - 1));
    assert.deepEqual([healthLate.yesterday, healthLate.today], ["2025-06-30", "2025-07-01"]);
    assert.deepEqual(healthLate.dailyCards, [
      { day: "2025-06-30", reports: 0, beforeCap: 0, shown: 0, cut: 0 },
      { day: "2025-07-01", reports: 2, beforeCap: 2, shown: 1, cut: 1 },
    ]);
    // At midnight that day is yesterday, and the report of 00:00:00 is today's.
    const healthMidnight = await selectionHealth(midnight);
    assert.deepEqual([healthMidnight.yesterday, healthMidnight.today], ["2025-07-01", "2025-07-02"]);
    assert.deepEqual(healthMidnight.dailyCards, [
      { day: "2025-07-01", reports: 2, beforeCap: 2, shown: 1, cut: 1 },
      { day: "2025-07-02", reports: 1, beforeCap: 1, shown: 1, cut: 0 },
    ]);
    // Once the official report is released it takes the card to 2 July; the report of 23:30 stays a
    // report of 1 July. The cap of one keeps the fact's card (the newer of two without scores) and puts
    // aside the report of 00:00:00.
    const health = await selectionHealth(at("2025-07-02", "09:00"));
    assert.deepEqual([health.yesterday, health.today, health.cap], ["2025-07-01", "2025-07-02", 1]);
    assert.deepEqual(health.dailyCards, [
      { day: "2025-07-01", reports: 2, beforeCap: 1, shown: 1, cut: 0 },
      { day: "2025-07-02", reports: 2, beforeCap: 2, shown: 1, cut: 1 },
    ]);
    assert.deepEqual(await homeCards(health.now, ["2025-07-01", "2025-07-02"]), { "2025-07-01": [last], "2025-07-02": [holder] });
  } finally {
    DEPLOYMENT.timelineDailyCap = cap;
  }
});

test("grouping delay buckets are half-open and yesterday is the Beijing day", async () => {
  const T = tag();
  const a = await source(`health-d-${T}`);
  const now = at("2026-12-03", "09:10");
  const decided = async (suffix: string, decidedAt: Date, delayMs: number | null, verdict = "same-fact") => {
    const id = `${a}-${suffix}`;
    const published = delayMs === null ? null : new Date(+decidedAt - delayMs);
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, published_at, discovered_at, timeline_at)
      VALUES (${id}, ${a}, ${id}, ${`https://example.org/${id}`}, ${id}, ${published}, ${published ?? new Date(+decidedAt - 600_000)}, ${decidedAt})`;
    await sql`INSERT INTO grouping_decisions (article_id, verdict, created_at) VALUES (${id}, ${verdict}, ${decidedAt})`;
  };
  const minute = 60_000, hour = 3_600_000;
  await decided("under", at("2026-12-02", "10:00:00"), 30 * minute - 1);
  await decided("at30", at("2026-12-02", "10:01:00"), 30 * minute);
  await decided("under2h", at("2026-12-02", "10:02:00"), 2 * hour - 1);
  await decided("at2h", at("2026-12-02", "10:03:00"), 2 * hour);
  await decided("under6h", at("2026-12-02", "10:04:00"), 6 * hour - 1);
  await decided("at6h", at("2026-12-02", "10:05:00"), 6 * hour);
  await decided("over", at("2026-12-02", "10:06:00"), 7 * hour);
  await decided("undated", at("2026-12-02", "10:07:00"), null);
  await decided("first", at("2026-12-02", "00:00:00"), hour);
  // 07:00 on 3 December is 23:00 UTC on 2 December: today, not yesterday.
  await decided("next-day-utc", at("2026-12-03", "07:00:00"), hour);
  await decided("at-end", at("2026-12-03", "00:00:00"), hour);
  await decided("new-story", at("2026-12-02", "11:00:00"), hour, "new-story");

  assert.deepEqual(await groupingDelay("2026-12-02"), { judged: 9, within30m: 2, m30to2h: 3, h2to6h: 2, over6h: 2, worstSeconds: 7 * 3600 });
  assert.deepEqual(await groupingDelay("2026-11-30"), { judged: 0, within30m: 0, m30to2h: 0, h2to6h: 0, over6h: 0, worstSeconds: null });
  // The health check names the Beijing day before its instant.
  assert.equal((await selectionHealth(now)).yesterday, "2026-12-02");
});

test("source judgements cover the rolling 24 hours before now, both ends open", async () => {
  const T = tag();
  const a = await source(`health-j-${T}`);
  // A clock after the wall clock: the other tests' rows, created as they ran, are outside the window.
  const now = at("2027-01-05", "09:10");
  const f = await fact(`health-j-${T}`, new Date(+now - 3 * 3_600_000));
  const joined = async (suffix: string, createdAt: Date, flags: { restates?: boolean; fuller?: boolean } = {}) => {
    const id = `${a}-${suffix}`;
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at) VALUES (${id}, ${a}, ${id}, ${id}, ${id}, ${createdAt}, ${createdAt})`;
    await sql`INSERT INTO fact_articles (fact_id, article_id, role, created_at, restates_others, fuller_source)
      VALUES (${f}, ${id}, 'report', ${createdAt}, ${flags.restates ?? false}, ${flags.fuller ?? false})`;
  };
  await joined("inside", new Date(+now - 86_400_000 + 1_000), { restates: true });
  await joined("just-outside", new Date(+now - 86_400_000 - 1_000));
  await joined("recent", new Date(+now - 3_600_000), { fuller: true });
  // A replay from an earlier `now` does not see what was written at or after it.
  await joined("at-now", now, { restates: true });
  await joined("after-now", new Date(+now + 60_000), { restates: true, fuller: true });
  assert.deepEqual(await sourceJudgements(now), { joined: 2, restates: 1, fuller: 1 });
});

test("a restating holder counts against an earlier selected report unless it is the party", async () => {
  const T = tag();
  const media = await source(`health-r-${T}`);
  const official = await source(`health-r-o-${T}`, "T1");
  const now = at("2026-11-20", "12:00");
  const member = async (s: string, suffix: string, time: string, factId: number, restates: boolean) => {
    const id = await report(s, `r${suffix}`, at("2026-11-19", time), { fact: factId });
    await sql`UPDATE fact_articles SET restates_others = ${restates} WHERE fact_id = ${factId} AND article_id = ${id}`;
  };
  const f1 = await fact(`health-r1-${T}`, new Date(+now - 86_400_000));
  await member(media, "1-early", "08:00", f1, false);
  await member(media, "1-holder", "10:00", f1, true);
  const f2 = await fact(`health-r2-${T}`, new Date(+now - 86_400_000));
  await member(media, "2-early", "08:00", f2, false);
  await member(media, "2-holder", "10:00", f2, true);
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${`${media}-r2-early`}`;
  const f3 = await fact(`health-r3-${T}`, new Date(+now - 86_400_000));
  await member(media, "3-early", "08:00", f3, false);
  await member(official, "3-holder", "10:00", f3, true);

  // Six reports carry a seat; the withdrawn one is out, so five cards.
  assert.deepEqual(await restatingHolders(now), { cards: 5, restatingHolders: 3, overEarlierSelected: 1 });
});

test("party post scores cover the Beijing day before, across both weibo channels", async () => {
  const uid = tag();
  const party = await source(`weibo-${uid}`, "T1");
  const page = await source(`weibopage-${uid}`, "T1");
  const other = await source(`weibo-o${uid}`, "T2");
  await sql`UPDATE sources SET tags = ARRAY['高管'] WHERE id IN (${party}, ${page})`;
  await sql`UPDATE sources SET tags = ARRAY['车评人'] WHERE id = ${other}`;
  const post = async (s: string, suffix: string, at: Date, score: number | null) => {
    const id = await report(s, `p${suffix}`, at, { score });
    if (score !== null) await sql`INSERT INTO analyses (article_id, input_revision, origin, score, output) VALUES (${id}, 1, 'rule', ${score}, '{}')`;
  };
  await post(party, "pass", at("2026-12-02", "08:00"), 45);
  await post(party, "41", at("2026-12-02", "09:00"), 41);
  await post(party, "30", at("2026-12-02", "10:00"), 30);
  await post(party, "low", at("2026-12-02", "11:00"), 20);
  await post(party, "unscored", at("2026-12-02", "12:00"), null);
  await post(page, "35", at("2026-12-02", "13:00"), 35);
  await post(other, "50", at("2026-12-02", "14:00"), 50);
  // Discovered at midnight: 3 December already.
  await post(party, "midnight", at("2026-12-03", "00:00:00"), 35);

  const scores = await partyScores("2026-12-02");
  assert.deepEqual(scores, {
    discovered: 6, scored: 5, passed: 1, nearMiss: 3, below30: 1,
    nearMissList: [
      { source: party, score: 41, title: `${party}-p41` },
      { source: page, score: 35, title: `${page}-p35` },
      { source: party, score: 30, title: `${party}-p30` },
    ],
  });
});

test("late reviews list the day's selections whose story's selection went quiet for 3+ days, not continuous ones", async () => {
  const T = tag();
  const media = await source(`health-l-${T}`);
  const now = at("2026-12-02", "12:00");
  const s1 = (await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${randomUUID()}, 'Quiet story') RETURNING id`)[0]!.id;
  const f1 = await fact(`health-l1-${T}`, new Date(+now - 5 * 86_400_000), s1);
  await report(media, "l1-first", new Date(+now - 5 * 86_400_000), { fact: f1 });
  const late = await report(media, "l1-late", new Date(+now - 86_400_000), { fact: f1 });
  const s2 = (await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${randomUUID()}, 'Fresh story') RETURNING id`)[0]!.id;
  const f2 = await fact(`health-l2-${T}`, new Date(+now - 86_400_000), s2);
  await report(media, "l2-first", new Date(+now - 86_400_000), { fact: f2 });
  await report(media, "l2-next", new Date(+now - 3_600_000), { fact: f2 });
  const found = await lateReviews("2026-12-01", now);
  assert.deepEqual(found, {
    count: 1,
    list: [{ source: media, title: late, gapDays: 4 }],
  });
});
