// Event pages as lists (publication/story-list): the story archive and a topic's events.
// Written before the code, from the ways it can go wrong:
// - an event of a single report, one merged into another, or one whose reports only mention it is listed;
// - an event is filed under a day other than the Beijing day of its first report, or newer days come later;
// - an event the columns date wrongly or not at all is filed by that instead of by its reports;
// - a topic's events leave out an event with a report of its own in the topic, or take one it only mentions;
// - a topic outside the pilot gets an events page, or a pilot topic's page does not say how many it has;
// - an impossible date or a page past the end answers 200.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { installModules } from "@aihot/backend/modules";
import { publishArticle } from "@aihot/backend/publication/publish";
import { loadStoryArchive, loadStoryArchiveDay, loadTopicEvents } from "@aihot/backend/publication/story-list";
import { SERVER_MODULES } from "@aihot/site/modules/server";
import { buildApp } from "../apps/api/src/app.ts";

const T = tag();
const MEDIA = `test-story-list-media-${T}`;
installModules(SERVER_MODULES);
const app = await buildApp();

after(async () => {
  await app.close();
  await stopBoss();
  await closeDb();
});

await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at) VALUES (${MEDIA}, 'Media', 'rss', 'T2', 'editorial', '2100-01-01')`;

let n = 0;
/** A published report at `at`, about the companies named. */
async function report(title: string, subjects: string[], at: Date): Promise<string> {
  n += 1;
  const { articleId } = await upsertMaterial({
    sourceId: MEDIA, url: `https://example.com/story-list-${T}-${n}`, title, bodyText: "body", bodyHtml: "<p>body</p>", bodyStatus: "ok", via: "fetch", publishedAt: at,
  });
  await sql`UPDATE articles SET discovered_at = ${at}, timeline_at = ${at}, grouped_at = now() WHERE id = ${articleId}`;
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, subjects, tags)
            VALUES (${articleId}, 1, 'rule', 'pass', 'new-car', ${title}, ${`摘要 ${n}`}, 80, false, ${subjects}, '{"新车上市"}')`;
  await publishArticle(articleId, { releasedAt: new Date(at.getTime() + 60_000) });
  return articleId;
}

/**
 * An event with `reports` reports at `at`, each direct evidence unless it only `mention`s the event. The row's
 * own first-report time is `dated`, which the reports need not agree with.
 */
async function event(title: string, reports: Array<{ title: string; subjects?: string[]; mention?: boolean }>, at: Date, dated: Date | null = at): Promise<{ id: number; publicId: string }> {
  const publicId = randomUUID();
  const [s] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at)
    VALUES (${publicId}, ${title}, ${dated}, ${at}) RETURNING id`;
  const [f] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`f-${T}-${randomUUID()}`}, ${s!.id}, ${title}) RETURNING id`;
  for (const r of reports) {
    const articleId = await report(r.title, r.subjects ?? [], at);
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${f!.id}, ${articleId}, ${r.mention ? "mention" : "report"})`;
    await sql`UPDATE publications SET story_id = ${s!.id} WHERE article_id = ${articleId}`;
  }
  return { id: s!.id, publicId };
}

const now = () => new Date();
/** 01:30 of a Beijing day: the previous UTC date. */
const late = new Date("2026-12-26T17:30:00Z");
const early = new Date("2026-12-25T10:30:00Z");

test("the archive lists each event of two reports and listed evidence once, under the Beijing day of its first report, newer first", async () => {
  const newer = await event("甲事件", [{ title: `甲事件首发 ${T}` }, { title: `甲事件再报 ${T}` }], late);
  const older = await event("乙事件", [{ title: `乙事件首发 ${T}` }, { title: `乙事件再报 ${T}` }, { title: `乙事件三报 ${T}` }], early);
  const single = await event("丙事件", [{ title: `丙事件独报 ${T}` }], late);
  const merged = await event("丁事件", [{ title: `丁事件首发 ${T}` }, { title: `丁事件再报 ${T}` }], late);
  await sql`UPDATE stories SET merged_into = ${newer.id} WHERE id = ${merged.id}`;
  // Two public reports, but both only mention the event: its page has no evidence to show.
  const mentions = await event("戊事件", [{ title: `戊事件被提及 ${T}`, mention: true }, { title: `戊事件又被提及 ${T}`, mention: true }], late);
  // The row says nothing of when it was first reported; its reports do, a minute after 甲.
  const undated = await event("己事件", [{ title: `己事件首发 ${T}` }, { title: `己事件再报 ${T}` }], new Date(late.getTime() + 60_000), null);

  const index = await loadStoryArchive(now());
  assert.deepEqual(index.days.map((d) => d.date), ["2026-12-27", "2026-12-25"]);
  assert.deepEqual(index.days.map((d) => d.count), [2, 1]);
  assert.equal(index.total, 3);

  const day = await loadStoryArchiveDay("2026-12-27", 1, now());
  assert.deepEqual(day?.items.map((e) => e.publicId), [undated.publicId, newer.publicId]);
  assert.equal(day?.pages, 1);
  assert.equal(day?.items[1]?.reportCount, 2);
  assert.equal(new Date(day!.items[1]!.firstReportAt).toISOString(), late.toISOString());
  assert.equal(new Date(day!.items[0]!.firstReportAt).toISOString(), new Date(late.getTime() + 60_000).toISOString(), "dated by its reports, not by its row");
  assert.equal("digest" in day!.items[0]!, false, "the digest is read on the event's own page only");

  const before = await loadStoryArchiveDay("2026-12-25", 1, now());
  assert.deepEqual(before?.items.map((e) => e.publicId), [older.publicId]);
  assert.equal(before?.items[0]?.reportCount, 3);
  assert.equal((await loadStoryArchiveDay("2026-12-27", 2, now())), null, "a page past the end");
  for (const gone of [single, merged, mentions]) {
    assert.ok(!day?.items.some((e) => e.publicId === gone.publicId) && !before?.items.some((e) => e.publicId === gone.publicId), `${gone.publicId} is not listed`);
  }
});

test("a topic's events are the ones with a report of their own in it; only the pilot topics have them", async () => {
  // In the topic by one report; the other is nobody's in particular.
  const about = await event("特斯拉降价", [{ title: `特斯拉宣布降价 ${T}`, subjects: ["tesla"] }, { title: `降价后的第一天 ${T}` }], late);
  // Two reports: one mentions the event in a report about Tesla, the other is about somebody else.
  const mention = await event("被顺带提及的事件", [{ title: `特斯拉的盘点里提到一件事 ${T}`, subjects: ["tesla"], mention: true }, { title: `蔚来的新车 ${T}`, subjects: ["nio"] }], late);
  // In the topic by its single report: a one-report event is not listed.
  const single = await event("特斯拉的单报", [{ title: `特斯拉的单报 ${T}`, subjects: ["tesla"] }], late);
  // An event of a company outside the pilot.
  const audi = await event("奥迪的新车", [{ title: `奥迪发布新车 ${T}`, subjects: ["audi"] }, { title: `奥迪新车的配置 ${T}`, subjects: ["audi"] }], late);

  const tesla = await loadTopicEvents("tesla", 1, now());
  assert.ok(tesla);
  assert.equal(tesla.topic.name, "特斯拉");
  assert.deepEqual(tesla.items.map((e) => e.publicId), [about.publicId]);
  assert.equal((await loadTopicEvents("tesla", tesla.pages + 1, now())), null, "a page past the end");

  // Left out of the topic for the reasons above, not for having no page: the archive lists them.
  const archive = await loadStoryArchiveDay("2026-12-27", 1, now());
  for (const e of [mention, audi]) assert.ok(archive?.items.some((i) => i.publicId === e.publicId), `${e.publicId} is listed by the archive`);
  assert.ok(!archive?.items.some((i) => i.publicId === single.publicId), "a one-report event has no page anywhere");

  // A topic outside the pilot has no events page, though events of its own exist; a pilot topic without events has none yet.
  assert.equal(await loadTopicEvents("audi", 1, now()), null);
  assert.equal(await loadTopicEvents("nio-es8", 1, now()), null);
  assert.equal(await loadTopicEvents("no-such-topic", 1, now()), null);
});

test("the pages' addresses answer what the lists read", async () => {
  const index = await app.inject({ method: "GET", url: "/api/site/story-archive" });
  assert.equal(index.statusCode, 200);
  assert.equal(index.json().days[0].date, "2026-12-27");

  const day = await app.inject({ method: "GET", url: "/api/site/story-archive/2026-12-27" });
  assert.equal(day.statusCode, 200);
  assert.equal(day.json().page, 1);
  assert.equal((await app.inject({ method: "GET", url: "/api/site/story-archive/2026-12-27?page=2" })).statusCode, 404, "a page past the end");
  assert.equal((await app.inject({ method: "GET", url: "/api/site/story-archive/2026-02-30" })).statusCode, 404, "an impossible date");
  assert.equal((await app.inject({ method: "GET", url: "/api/site/story-archive/20261227" })).statusCode, 404);

  const events = await app.inject({ method: "GET", url: "/api/site/topics/tesla/events" });
  assert.equal(events.statusCode, 200);
  const topic = await app.inject({ method: "GET", url: "/api/site/topics/tesla" });
  assert.equal(topic.json().events?.total, events.json().total);
  assert.equal((await app.inject({ method: "GET", url: "/api/site/topics/audi/events" })).statusCode, 404, "a topic outside the pilot");
  assert.equal((await app.inject({ method: "GET", url: "/api/site/topics/tesla/events?page=99" })).statusCode, 404);
  // A topic outside the pilot does not offer events on its page, nor one of the pilot without events.
  for (const slug of ["audi", "nio-es8"]) {
    const other = await app.inject({ method: "GET", url: `/api/site/topics/${slug}` });
    assert.equal(other.statusCode, 200, slug);
    assert.equal("events" in other.json(), false, slug);
  }
});
