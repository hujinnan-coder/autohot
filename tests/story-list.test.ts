// Event pages as lists (publication/story-list): the story archive and a topic's events.
// Written before the code, from the ways it can go wrong:
// - an event of a single report, or one merged into another, is listed;
// - an event is filed under a day other than the Beijing day it was first reported, or newer days come later;
// - a topic's events leave out an event with a report in the topic, or take one that only mentions the topic,
//   or one whose reports fall short of the two an event page needs;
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
/** A published report of an event, about the companies named. */
async function report(title: string, subjects: string[] = []): Promise<string> {
  n += 1;
  const at = new Date(Date.now() - 3_600_000);
  const { articleId } = await upsertMaterial({
    sourceId: MEDIA, url: `https://example.com/story-list-${T}-${n}`, title, bodyText: "body", bodyHtml: "<p>body</p>", bodyStatus: "ok", via: "fetch", publishedAt: at,
  });
  await sql`UPDATE articles SET discovered_at = ${at}, timeline_at = ${at}, grouped_at = now() WHERE id = ${articleId}`;
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, subjects, tags)
            VALUES (${articleId}, 1, 'rule', 'pass', 'new-car', ${title}, ${`摘要 ${n}`}, 80, false, ${subjects}, '{"新车上市"}')`;
  await publishArticle(articleId, { releasedAt: new Date(at.getTime() + 60_000) });
  return articleId;
}

/** An event with `reports` reports, first reported at `at`. */
async function event(title: string, reports: Array<{ title: string; subjects?: string[] }>, at: Date, digest: string | null = null): Promise<{ id: number; publicId: string }> {
  const publicId = randomUUID();
  const [s] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at, digest)
    VALUES (${publicId}, ${title}, ${at}, ${at}, ${digest}) RETURNING id`;
  const [f] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`f-${T}-${randomUUID()}`}, ${s!.id}, ${title}) RETURNING id`;
  for (const r of reports) {
    const articleId = await report(r.title, r.subjects);
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${f!.id}, ${articleId}, 'report')`;
    await sql`UPDATE publications SET story_id = ${s!.id} WHERE article_id = ${articleId}`;
  }
  return { id: s!.id, publicId };
}

const now = () => new Date();

test("the archive lists each event of two reports or more once, under the Beijing day it was first reported, newer days first", async () => {
  // 01:30 and 18:30 of two Beijing days: the same and the previous UTC date.
  const late = new Date("2026-12-26T17:30:00Z");
  const early = new Date("2026-12-25T10:30:00Z");
  const newer = await event("甲事件", [{ title: `甲事件首发 ${T}` }, { title: `甲事件再报 ${T}` }], late, "甲事件的综述");
  const older = await event("乙事件", [{ title: `乙事件首发 ${T}` }, { title: `乙事件再报 ${T}` }, { title: `乙事件三报 ${T}` }], early);
  const single = await event("丙事件", [{ title: `丙事件独报 ${T}` }], late);
  const merged = await event("丁事件", [{ title: `丁事件首发 ${T}` }, { title: `丁事件再报 ${T}` }], late);
  await sql`UPDATE stories SET merged_into = ${newer.id} WHERE id = ${merged.id}`;

  const index = await loadStoryArchive(now());
  assert.deepEqual(index.days.map((d) => d.date), ["2026-12-27", "2026-12-25"]);
  assert.deepEqual(index.days.map((d) => d.count), [1, 1]);
  assert.equal(index.total, 2);

  const day = await loadStoryArchiveDay("2026-12-27", 1, now());
  assert.deepEqual(day?.items.map((e) => e.publicId), [newer.publicId]);
  assert.equal(day?.items[0]?.reportCount, 2);
  assert.equal(day?.items[0]?.digest, "甲事件的综述");
  assert.equal(new Date(day!.items[0]!.firstReportAt).toISOString(), late.toISOString());
  assert.equal((await loadStoryArchiveDay("2026-12-25", 1, now()))?.items[0]?.publicId, older.publicId);
  assert.equal((await loadStoryArchiveDay("2026-12-25", 1, now()))?.items[0]?.digest, null);
  assert.equal((await loadStoryArchiveDay("2026-12-25", 1, now()))?.items[0]?.reportCount, 3);
  assert.ok(![single.publicId, merged.publicId, older.publicId].includes(day!.items[0]!.publicId));
});

test("a digest longer than a list shows ends in an ellipsis", async () => {
  const long = "综述".repeat(100);
  const e = await event("戊事件", [{ title: `戊事件首发 ${T}` }, { title: `戊事件再报 ${T}` }], new Date("2026-12-26T17:30:00Z"), long);
  const day = await loadStoryArchiveDay("2026-12-27", 1, now());
  const item = day?.items.find((i) => i.publicId === e.publicId);
  assert.equal(Array.from(item!.digest!).length, 120);
  assert.ok(item!.digest!.endsWith("…"));
});

test("a topic's events are the ones with a report in it; only the pilot topics have them", async () => {
  const at = new Date("2026-12-24T17:30:00Z");
  const about = await event("特斯拉降价", [{ title: `特斯拉宣布降价 ${T}`, subjects: ["tesla"] }, { title: `特斯拉降价后的第一天 ${T}` }], at);
  // Two reports, neither in the topic: one only mentions Tesla, the other names another company.
  const mention = await event("蔚来的新车", [{ title: `蔚来发布新车，对手尚未回应 ${T}`, subjects: ["nio", "tesla"] }, { title: `蔚来新车的配置 ${T}`, subjects: ["nio"] }], at);
  // In the topic, but a single report: its page is noindex and is not listed.
  const single = await event("特斯拉的单报", [{ title: `特斯拉的单报 ${T}`, subjects: ["tesla"] }], at);

  const tesla = await loadTopicEvents("tesla", 1, now());
  assert.ok(tesla);
  assert.equal(tesla.topic.name, "特斯拉");
  assert.ok(tesla.items.some((e) => e.publicId === about.publicId), "the event with a report in the topic");
  for (const id of [mention.publicId, single.publicId]) assert.ok(!tesla.items.some((e) => e.publicId === id));
  assert.equal((await loadTopicEvents("tesla", tesla.pages + 1, now())), null, "a page past the end");

  // A topic outside the pilot has no events page, whatever its events; a pilot topic without events has none yet.
  assert.equal(await loadTopicEvents("smart", 1, now()), null);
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
  assert.equal((await app.inject({ method: "GET", url: "/api/site/topics/smart/events" })).statusCode, 404, "a topic outside the pilot");
  assert.equal((await app.inject({ method: "GET", url: "/api/site/topics/tesla/events?page=99" })).statusCode, 404);
  // A topic outside the pilot does not offer events on its page.
  const other = await app.inject({ method: "GET", url: "/api/site/topics/smart" });
  assert.equal(other.statusCode, 200);
  assert.equal("events" in other.json(), false);
});
