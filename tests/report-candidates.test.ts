import { editionAt, gate, tag } from "./setup.ts";
// A selected item released across the daily edition time must appear in the next issue exactly once.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { publishArticle, publishArticleTx } from "@aihot/backend/publication/publish";
import { composeDaily } from "@aihot/backend/reports/compose";
import { candidates, dailyEdition, periodEntries } from "@aihot/backend/reports/edition";

const T = tag();
const SOURCE = `test-report-boundary-${T}`;

before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at)
            VALUES (${SOURCE}, 'Report boundary test', 'rss', 'T1', 'editorial', '2100-01-01')`;
});
after(async () => {
  await stopBoss();
  await closeDb();
});

async function analyzed(label: string, discoveredAt: Date, publishedAt = discoveredAt): Promise<string> {
  const { articleId, backfill } = await upsertMaterial({
    sourceId: SOURCE,
    url: `https://example.com/report-boundary-${T}-${label}`,
    title: `Report boundary ${label}`,
    bodyText: `Report boundary ${label} body`,
    bodyStatus: "ok",
    publishedAt,
    discoveredAt,
    via: "fetch",
  });
  assert.equal(backfill, false);
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
            VALUES (${articleId}, 1, 'rule', 'pass', 'new-car', ${`标题 ${label}`}, ${`摘要 ${label}`}, 90, true)`;
  return articleId;
}

async function selected(label: string, discoveredAt: Date, releasedAt: Date, publishedAt = discoveredAt): Promise<string> {
  const articleId = await analyzed(label, discoveredAt, publishedAt);
  const published = await publishArticle(articleId, { now: releasedAt, releasedAt });
  assert.equal(published?.selected, true);
  return articleId;
}

test("reports assign delayed and boundary releases to the period readers first see them", async () => {
  const onTime = await selected("on-time", editionAt("daily", "2020-01-02", -120), editionAt("daily", "2020-01-02", -60));
  const delayed = await selected("delayed", editionAt("daily", "2020-01-02", -60), editionAt("daily", "2020-01-02", 120));
  const atBoundary = await selected("at-boundary", editionAt("daily", "2020-01-02", -60), editionAt("daily", "2020-01-02"));
  const groupedBefore = await analyzed("grouped-before", editionAt("daily", "2020-01-02", -120));
  await publishArticle(groupedBefore, { now: editionAt("daily", "2020-01-02", -120) });
  await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = ${editionAt("daily", "2020-01-02", -60)} WHERE id = ${groupedBefore}`;
  await publishArticle(groupedBefore, { now: editionAt("daily", "2020-01-02", -50) });
  const groupedLate = await analyzed("grouped-late", editionAt("daily", "2020-01-02", -120));
  await publishArticle(groupedLate, { now: editionAt("daily", "2020-01-02", -120) }); // waits for identity confirmation
  await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = ${editionAt("daily", "2020-01-02", -10)} WHERE id = ${groupedLate}`;
  const boundary = editionAt("daily", "2020-01-02");
  const previous = new Set((await candidates(editionAt("daily", "2020-01-01"), boundary)).map((c) => c.itemId));

  assert.equal(previous.has(onTime), true);
  assert.equal(previous.has(groupedBefore), true);
  for (const id of [delayed, atBoundary, groupedLate]) assert.equal(previous.has(id), false);

  await composeDaily("2020-01-02");
  await publishArticle(groupedLate, { now: editionAt("daily", "2020-01-02", 10) });
  const [release] = await sql<{ visible_after: Date }[]>`SELECT visible_after FROM publications WHERE article_id = ${groupedLate}`;
  assert.equal(release!.visible_after.toISOString(), editionAt("daily", "2020-01-02", 10).toISOString());
  const next = new Set((await candidates(boundary, editionAt("daily", "2020-01-03"))).map((c) => c.itemId));
  assert.equal(next.has(onTime), false);
  assert.equal(next.has(groupedBefore), false);
  for (const id of [delayed, atBoundary, groupedLate]) assert.equal(next.has(id), true);
  await composeDaily("2020-01-03");
  const reports = await sql<{ key: string; content: { sections: Array<{ items: Array<{ itemId: string }> }>; flashes: Array<{ itemId: string }> } }[]>`
    SELECT key, content FROM reports WHERE kind = 'daily' AND key IN ('2020-01-02', '2020-01-03')`;
  // An issue carries an item as an entry or as a flash (one source fills at most two entries).
  const items = (key: string) => {
    const content = reports.find((r) => r.key === key)!.content;
    return new Set([...content.sections.flatMap((s) => s.items), ...content.flashes].map((i) => i.itemId));
  };
  assert.equal(items("2020-01-02").has(onTime), true);
  assert.equal(items("2020-01-02").has(groupedBefore), true);
  assert.equal(items("2020-01-02").has(delayed), false);
  assert.equal(items("2020-01-02").has(atBoundary), false);
  assert.equal(items("2020-01-02").has(groupedLate), false);
  assert.equal(items("2020-01-03").has(onTime), false);
  assert.equal(items("2020-01-03").has(groupedBefore), false);
  assert.equal(items("2020-01-03").has(delayed), true);
  assert.equal(items("2020-01-03").has(atBoundary), true);
  assert.equal(items("2020-01-03").has(groupedLate), true);
});

/** An issue's entries and flashes, as its page lists them. */
async function carried(date: string): Promise<Set<string>> {
  const [r] = await sql<{ content: { sections: Array<{ items: Array<{ itemId: string }> }>; flashes: Array<{ itemId: string }>; picks?: Array<{ itemId: string }> } }[]>`
    SELECT content FROM reports WHERE kind = 'daily' AND key = ${date}`;
  const c = r!.content;
  return new Set([...c.sections.flatMap((s) => s.items), ...c.flashes, ...(c.picks ?? [])].map((i) => i.itemId));
}

test("a report published before the window is the news of the day it came out: no issue carries it, however soon it was collected", async () => {
  const date = "2020-04-02";
  const at = (seconds: number) => editionAt("daily", date, seconds);
  // The issue's window began the day before at the edition time. Both reports were collected and released
  // inside it; the first came out six hours before it began (the grace), the second a minute earlier still.
  const withinGrace = await selected("within-grace", at(-120), at(-120), at(-86_400 - 21_600));
  const beforeWindow = await selected("before-window", at(-60), at(-60), at(-86_400 - 21_660));
  const thisIssue = new Set((await candidates(at(-86_400), at(0))).map((c) => c.itemId));
  const nextIssue = new Set((await candidates(at(0), editionAt("daily", "2020-04-03", 0))).map((c) => c.itemId));
  assert.equal(thisIssue.has(withinGrace), true, "published within the grace before the window: carried");
  assert.equal(thisIssue.has(beforeWindow), false);
  assert.equal(nextIssue.has(beforeWindow), false, "and not the next issue's either");

  await composeDaily(date);
  assert.equal((await carried(date)).has(withinGrace), true);
  assert.equal((await carried(date)).has(beforeWindow), false);
});

test("an event the selection missed is carried for news of the window: a party's post in it, or one picked up in it, never one the window only restates", async () => {
  const date = "2020-05-02";
  const at = (seconds: number) => editionAt("daily", date, seconds);
  const start = at(-86_400), end = at(0);
  const others = [1, 2].map((i) => `${SOURCE}-other-${i}`);
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at)
            VALUES (${others[0]}, 'Other report source', 'rss', 'T2', 'editorial', '2100-01-01'),
                   (${others[1]}, 'Another report source', 'rss', 'T2', 'editorial', '2100-01-01')`;
  /**
   * An unscored-in-selection report of the party's source published at `party`, and of each other source
   * at its time in `follows`, all collected at `at(-60)`, on one new event.
   */
  const event = async (party: Date, follows: [Date, Date] = [at(-3_600), at(-7_200)]) => {
    const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (gen_random_uuid(), 'Event') RETURNING id`;
    const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (gen_random_uuid(), ${story!.id}, 'Fact') RETURNING id`;
    for (const [sourceId, publishedAt] of [[SOURCE, party], [others[0], follows[0]], [others[1], follows[1]]] as const) {
      const { articleId } = await upsertMaterial({ sourceId, url: `https://example.com/report-fill-${T}-${[party, ...follows].map((d) => d.getTime()).join("-")}-${sourceId}`,
        title: "Report fill", bodyText: "Report fill body", bodyStatus: "ok", publishedAt, discoveredAt: at(-60), via: "fetch" });
      await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
                VALUES (${articleId}, 1, 'rule', 'pass', 'new-car', '标题', '摘要', 55, false)`;
      const published = await publishArticle(articleId, { now: at(-60), releasedAt: at(-60) });
      assert.equal(published?.visibility, "public");
      await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${articleId}, 'report')`;
      await sql`UPDATE publications SET fact_id = ${fact!.id}, story_id = ${story!.id} WHERE article_id = ${articleId}`;
      await sql`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at)
                VALUES (${story!.id}, ${articleId}, ${`source:${sourceId}`}, ${sourceId}, 'editorial', ${publishedAt})`;
    }
    return story!.id;
  };
  const carriedEvent = async (storyId: number) => (await dailyEdition(date, start, end)).entries.some((e) => e.storyId === storyId && e.entry.fillIn === true);

  // The party's post is news of the window: the event is carried although nothing of it was selected.
  assert.equal(await carriedEvent(await event(at(-5_400))), true);
  // Posted 40 hours before the cutoff and alone for more than a day: the news took off when the others
  // reported it, inside the window.
  assert.equal(await carriedEvent(await event(at(-144_000))), true);
  // Taken up within half an hour, the day before the window: a report collected inside the window only
  // restates that earlier day's news.
  assert.equal(await carriedEvent(await event(at(-144_000), [at(-142_200), at(-3_600)])), false);
});

test("an official page dated to the day only is the news of the day it was collected, not of a day later", async () => {
  const date = "2020-06-02";
  const at = (seconds: number) => editionAt("daily", date, seconds);
  // The page gives its date alone, so it is stamped with that day's midnight (07:00 on the 1st is
  // 25,200 seconds after it).
  const stamped = editionAt("daily", "2020-06-01", -25_200);
  // Collected at 16:00 on its day, nine hours into the issue's window.
  const thatDay = await selected("dated-that-day", at(-86_400 + 32_400), at(-86_400 + 32_400), stamped);
  // The same page collected the next morning, inside the following issue's window.
  const aDayLate = await selected("dated-a-day-late", at(3_600), at(3_600), stamped);
  const first = new Set((await candidates(at(-86_400), at(0))).map((c) => c.itemId));
  const next = new Set((await candidates(at(0), editionAt("daily", "2020-06-03", 0))).map((c) => c.itemId));
  assert.equal(first.has(thatDay), true, "collected on its day: carried by that day's issue");
  assert.equal(next.has(aDayLate), false, "collected a day late and alone: read as midday of its own day, news of neither issue");
});

test("midnight stays inside one issue: the window boundary is the edition time", async () => {
  const date = "2020-02-10", prev = "2020-02-09", next = "2020-02-11";
  const at = (day: string, seconds: number) => editionAt("daily", day, seconds);
  // The issue spans [02-09 07:00, 02-10 07:00) Beijing time. Midnight is seven hours before the cutoff.
  const late = await selected("23:59", at(date, -25_260), at(date, -25_260));
  const midnight = await selected("00:01", at(date, -25_140), at(date, -25_140));
  const edge = await selected("06:59", at(date, -60), at(date, -60));
  const afterEdge = await selected("07:01", at(date, 60), at(date, 60));

  const inIssue = async (start: string, end: string) =>
    new Set((await candidates(at(start, 0), at(end, 0))).map((c) => c.itemId));
  const thisIssue = await inIssue(prev, date);
  const nextIssue = await inIssue(date, next);
  for (const id of [late, midnight, edge]) {
    assert.equal(thisIssue.has(id), true, "arrived before 07:00, belongs to this issue");
    assert.equal(nextIssue.has(id), false);
  }
  assert.equal(nextIssue.has(afterEdge), true, "07:01 is the next issue's");
  assert.equal(thisIssue.has(afterEdge), false);
});

test("period entries dedup products across dailies in the period's ranked order", async () => {
  const first = "2020-03-02", second = "2020-03-03";
  const issues = new Map<string, Array<{ itemId: string; sources: number }>>([[first, []], [second, []]]);
  const items = new Map<string, string>();
  for (const [date, label, productKey, majorNode, sources] of [
    [first, "preview", "model-a", false, 12],
    [first, "first-ordinary", "model-b", null, 10],
    [first, "debut", "model-a", true, 8],
    [second, "later-ordinary", "model-b", false, 6],
    [second, "launch", "model-a", true, 4],
  ] as const) {
    const at = editionAt("daily", date, -60);
    const itemId = await selected(label, at, at);
    const [story] = await sql<{ id: number }[]>`
      INSERT INTO stories (public_id, title, product_key, major_node)
      VALUES (gen_random_uuid(), ${label}, ${productKey}, ${majorNode}) RETURNING id`;
    const [fact] = await sql<{ id: number }[]>`
      INSERT INTO facts (public_id, story_id, title) VALUES (${itemId}, ${story!.id}, ${label}) RETURNING id`;
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${itemId}, 'report')`;
    await sql`UPDATE publications SET fact_id = ${fact!.id} WHERE article_id = ${itemId}`;
    issues.get(date)!.push({ itemId, sources });
    items.set(label, itemId);
  }
  for (const [date, entries] of issues) {
    const content = { sections: [{ items: entries }] };
    await sql`INSERT INTO reports (kind, key, window_start, window_end, content, generated_at)
      VALUES ('daily', ${date}, ${editionAt("daily", date, -86400)}, ${editionAt("daily", date)}, ${sql.json(content)}, now())`;
  }
  const period = await periodEntries(first, second);
  assert.equal(period.issues, 2);
  assert.deepEqual(period.entries.map((entry) => entry.itemId), [items.get("first-ordinary"), items.get("debut"), items.get("launch")]);
});

/** Observe an actual PostgreSQL lock wait before advancing the clock or releasing the transaction. */
async function waitForBlocked(blocker: number, operation: Promise<unknown>) {
  const deadline = performance.now() + 5_000;
  while (!(await sql`SELECT 1 FROM pg_stat_activity WHERE ${blocker} = ANY(pg_blocking_pids(pid))`)[0]) {
    if (performance.now() >= deadline) assert.fail("operation did not wait for the held transaction");
    await Promise.race([operation.then(() => assert.fail("operation finished before the held transaction committed")), delay(10)]);
  }
}

for (const lock of ["article", "fact seat", "report snapshot"] as const) {
  test(`a release waiting for the ${lock} lock uses the time after the cutoff`, async (t) => {
    const id = await analyzed(`waiting-${lock}`, editionAt("daily", "2020-01-02", -120));
    await publishArticle(id, { now: editionAt("daily", "2020-01-02", -120) });
    await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = ${editionAt("daily", "2020-01-02", -60)} WHERE id = ${id}`;
    const [fact] = lock === "fact seat" ? await sql<{ id: number }[]>`INSERT INTO facts (public_id, title) VALUES (${`report-seat-${T}`}, 'fact') RETURNING id` : [];
    if (fact) await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact.id}, ${id}, 'report')`;
    const acquired = gate<number>();
    const release = gate();
    const holding = sql.begin(async (tx) => {
      if (lock === "article") await tx`SELECT 1 FROM articles WHERE id = ${id} FOR UPDATE`;
      else if (fact) await tx`SELECT pg_advisory_xact_lock(hashtext(${`seat:${fact.id}`}))`;
      else await tx`SELECT pg_advisory_xact_lock(hashtext('report_candidates'))`;
      const [row] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      acquired.open(row!.pid);
      await release.promise;
    });
    let publication: Promise<unknown> | undefined;
    try {
      const pid = await Promise.race([acquired.promise, holding.then(() => assert.fail("lock holder exited before acquiring its lock"))]);
      t.mock.timers.enable({ apis: ["Date"], now: editionAt("daily", "2020-01-02", -1) });
      publication = publishArticle(id);
      await waitForBlocked(pid, publication);
      t.mock.timers.setTime(editionAt("daily", "2020-01-02", 10).getTime());
      release.open();
      await holding;
      await publication;

      const [published] = await sql<{ visible_after: Date; changed_at: Date }[]>`
        SELECT p.visible_after, l.changed_at FROM publications p JOIN selected_ledger l ON l.article_id = p.article_id
        WHERE p.article_id = ${id} ORDER BY l.seq DESC LIMIT 1`;
      assert.equal(published!.visible_after.toISOString(), editionAt("daily", "2020-01-02", 10).toISOString());
      assert.equal(published!.changed_at.toISOString(), published!.visible_after.toISOString());
      const boundary = editionAt("daily", "2020-01-02");
      assert.equal((await candidates(editionAt("daily", "2020-01-01"), boundary)).some((c) => c.itemId === id), false);
      assert.equal((await candidates(boundary, editionAt("daily", "2020-01-03"))).some((c) => c.itemId === id), true);
    } finally {
      release.open();
      await Promise.allSettled([holding, publication]);
    }
  });
}

test("daily composition waits for a pre-cutoff release to commit instead of losing it between issues", async (t) => {
  const id = await analyzed("commit-after-cutoff", editionAt("daily", "2020-01-04", -120));
  await publishArticle(id, { now: editionAt("daily", "2020-01-04", -120) });
  await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = ${editionAt("daily", "2020-01-04", -60)} WHERE id = ${id}`;
  t.mock.timers.enable({ apis: ["Date"], now: editionAt("daily", "2020-01-04", -1) });
  const written = gate<number>();
  const commit = gate();
  const publication = sql.begin(async (tx) => {
    await publishArticleTx(tx, id);
    const [row] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    written.open(row!.pid);
    await commit.promise;
  });
  let report: ReturnType<typeof composeDaily> | undefined;
  try {
    const pid = await Promise.race([written.promise, publication.then(() => assert.fail("publication exited before the commit gate"))]);
    t.mock.timers.setTime(editionAt("daily", "2020-01-04", 10).getTime());
    report = composeDaily("2020-01-04");
    await waitForBlocked(pid, report);
    commit.open();
    await publication;
    await report;
    await assert.rejects(composeDaily("2020-01-05"), /nothing judged/);
    const reports = await sql<{ key: string; content: { sections: Array<{ items: Array<{ itemId: string }> }> } }[]>`
      SELECT key, content FROM reports WHERE kind = 'daily' AND key IN ('2020-01-04', '2020-01-05')`;
    const hasItem = (key: string) => reports.find((r) => r.key === key)!.content.sections.some((s) => s.items.some((item) => item.itemId === id));
    assert.equal(hasItem("2020-01-04"), true);
    assert.equal(reports.some((r) => r.key === "2020-01-05"), false);
    assert.equal((await candidates(editionAt("daily", "2020-01-04"), editionAt("daily", "2020-01-05"))).some((c) => c.itemId === id), false);
  } finally {
    commit.open();
    await Promise.allSettled([publication, report]);
  }
});
