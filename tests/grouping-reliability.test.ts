// Failure modes: unavailable identity requests must remain undecided, an incomplete model response
// must not become "unrelated", and releasing an unknown receipt must resume the exact grouping job
// that a native TimeoutError failed. Lost pending jobs, of reports and discussion posts alike, must
// recover without reviving terminal failures or buying the same request indefinitely.
import { embeddingsStub, gate, pointModels, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { MODELS } from "@aihot/backend/providers/llm";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { overrideFields, setVisibility } from "@aihot/backend/admin/content";
import { groupArticle } from "@aihot/backend/events/group";
import { compareOccurrence } from "@aihot/industry/topic-occurrences";
import { BatchSchema, batchSchemaFor, PairSchema, verdictsByFact, type CandidateView } from "@aihot/backend/events/relate";
import { detachFromFact, requestRegroup } from "@aihot/backend/events/corrections";
import { settleNonEditorial } from "@aihot/backend/jobs/content";
import { runGroupingJob, sweepUngrouped } from "@aihot/backend/jobs/events";
import { enqueue, getBoss, QUEUES, stopBoss } from "@aihot/backend/jobs/queue";
import { recoverStaleWork, releaseReceipt } from "@aihot/backend/operations/recover";
import { publishArticle } from "@aihot/backend/publication/publish";

const T = tag();
const sourceId = `group-reliability-${T}`;
const signalSource = `group-reliability-signal-${T}`;
let response: "complete" | "missing" = "complete";
// A later report of the fixture's event folds under the card already showing it, so the withdraw cases
// below need a report that holds a card of its own: the judge keeps "withdraw-*" reports apart from every
// other one (all decisions UNRELATED), in the batch and in the pair comparison alike.
const apart = /标题：[^\n]*withdraw-(?:revision|regroup)/;
const provider = await stub((_hit, request) => {
  const body = JSON.parse(request.body);
  const text = body.messages[1].content as string;
  if (text.includes("【报道 A】")) return { choices: [{ message: { content: JSON.stringify({ a: "发布", b: "发布", relation: apart.test(text) ? "UNRELATED" : "SAME_OCCURRENCE", difference: "", confidence: 1 }) } }] };
  const ids = [...text.matchAll(/【候选 (C\d+)】/g)].map(m => m[1]);
  const ownEvent = apart.test(text.split("\n").slice(0, 2).join("\n"));
  return { choices: [{ message: { content: JSON.stringify({ query: "新新车上市", decisions: (response === "missing" ? [] : ids).map(id => ({ id, relation: ownEvent ? "UNRELATED" : "SAME_OCCURRENCE", confidence: 1, note: "" })), selection: { addsValue: true, reason: "fixture news" } }) } }] };
});
pointModels(provider.url, ["deepseek-flash", "mimo-v2.6-flash", "glm-5.3-flash"]);
MODELS["test-group-primary"] = { ...MODELS["deepseek-flash"]!, key: "test-group-primary" };
MODELS["test-group-backup"] = { ...MODELS["glm-5.3-flash"]!, key: "test-group-backup", fallbackFor: { group: "test-group-primary" } };
process.env.GROUP_MODEL = "test-group-primary";
process.env.GROUP_REVIEW_MODEL = "mimo-v2.6-flash";
const embeddings = await embeddingsStub();
let factId: number;

/** A report of the fixture's event, its title and summary ending in `wording` when that is shorter than its address's `suffix`. */
async function report(suffix: string, composite = false, wording = suffix) {
  const { articleId } = await upsertMaterial({ sourceId, url: `https://example.org/group-${T}/${suffix}`, title: `新新车上市${T}`, bodyText: "今日发布新模型和价格。", bodyStatus: "ok", via: "fetch", publishedAt: new Date() });
  await sql`INSERT INTO analyses (article_id,input_revision,origin,relevance,category,title_zh,summary_zh,score,selected,output)
    VALUES (${articleId},1,'rule','pass','new-car',${`新新车上市${T} ${wording}`},${`新新车上市和价格${T} ${wording}`},80,true,${sql.json({ scope: composite ? "composite" : "single", fact: { title: "新新车上市", subject: "实验室", action: "发布", object: "模型" } })})`;
  await sql`UPDATE articles SET processing_state='analyzed' WHERE id=${articleId}`;
  await publishArticle(articleId);
  return articleId;
}

/** A discussion post as collection leaves it: recorded, then handed to grouping. */
async function post(suffix: string, history = false) {
  const { articleId } = await upsertMaterial({ sourceId: signalSource, url: `https://example.org/group-${T}/${suffix}`, title: `讨论新新车上市${T} ${suffix}`, via: "fetch",
    publishedAt: history ? new Date(Date.now() - 30 * 86400_000) : new Date(), backfill: history ? "test history" : null });
  await settleNonEditorial(articleId);
  return articleId;
}

before(async () => {
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,next_fetch_at) VALUES (${sourceId},'Group reliability','rss','T1','editorial','2100-01-01'),
    (${signalSource},'Group reliability signal','rss','T2','hot_signal','2100-01-01')`;
  const id = await report("root");
  const [story] = await sql`INSERT INTO stories (public_id,title) VALUES (${randomUUID()},'新新车上市') RETURNING id`;
  const [fact] = await sql`INSERT INTO facts (public_id,story_id,title) VALUES (${`f-${T}`},${story!.id},'新新车上市') RETURNING id`;
  factId = Number(fact!.id);
  await sql`INSERT INTO fact_articles (fact_id,article_id,role) VALUES (${factId},${id},'primary')`;
  await groupArticle(id);
});
after(async () => { await provider.close(); await embeddings.close(); await stopBoss(); await closeDb(); });

test("positional rows cannot replace named decisions or silently lose their evidence", () => {
  const parse = (decisions: unknown[]) => BatchSchema.parse({ decisions, selection: { addsValue: true, reason: "独立实测" } }).decisions;
  const first = ["C1", "UNRELATED", 0.97, "独立试驾，不是上市发布"];
  const second = ["C2", "SAME_OCCURRENCE", 1, ""];
  // A compact answer must not silently lose why two occurrences differ.
  for (const reason of [undefined, null, false, "   ", "甲".repeat(401)]) {
    const row = reason === undefined ? first.slice(0, 3) : [...first.slice(0, 3), reason];
    assert.throws(() => parse([row, second]));
  }
  assert.throws(() => parse([["C1", "SAME_OCCURRENCE", 1]]));
  assert.throws(() => parse([first, second]));
  const one = batchSchemaFor(1);
  const selection = { addsValue: false, reason: "已覆盖" };
  const named = { id: "C1", relation: "UNRELATED", confidence: 0.97, note: "试驾" };
  for (const decisions of [[], [{ ...named, id: "C2" }], [named, named]]) assert.throws(() => one.parse({ decisions, selection }));
  assert.equal(one.parse({ decisions: [named], selection }).decisions[0]!.id, "C1");
});

test("missing and invalid identity answers cannot silently assert unrelated", () => {
  assert.equal(BatchSchema.safeParse({}).success, false);
  assert.equal(BatchSchema.safeParse({ decisions: [{ id: "C1", relation: "TYPO", confidence: 0.99 }] }).success, false);
  assert.equal(BatchSchema.safeParse({ decisions: [{ relation: "SAME_OCCURRENCE", confidence: 1 }] }).success, false);
  assert.equal(PairSchema.safeParse({}).success, false);
  const cands = [{ factId: 1 }, { factId: 2 }] as CandidateView[];
  assert.throws(() => verdictsByFact([{ id: "C1", relation: "UNRELATED", confidence: 1 }], cands), /candidate|候选/i);
  assert.throws(() => verdictsByFact([{ id: "C1", relation: "UNRELATED", confidence: 1 }, { id: "C1", relation: "UNRELATED", confidence: 1 }], cands), /candidate|候选/i);
});

for (const composite of [false, true]) test(`a ${composite ? "roundup" : "single report"} with an incomplete answer stays unresolved and can recover`, async () => {
  const id = await report(composite ? "roundup" : "incomplete", composite);
  response = "missing";
  await assert.rejects(groupArticle(id), /unusable output/);
  const [failed] = await sql`SELECT grouped_at,grouping_status,grouping_receipt_id FROM articles WHERE id=${id}`;
  assert.equal(failed!.grouped_at, null);
  assert.equal(failed!.grouping_status, "failed");
  assert.ok(failed!.grouping_receipt_id);
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE article_id=${id}`).length, 0);
  response = "complete";
  const result = await groupArticle(id);
  assert.equal(result.verdict, composite ? "roundup" : "same-fact");
  const [done] = await sql`SELECT grouped_at,grouping_status,grouping_receipt_id,grouping_error FROM articles WHERE id=${id}`;
  assert.equal(done!.grouping_status, "complete");
  assert.ok(done!.grouped_at);
  assert.equal(done!.grouping_receipt_id, null);
  assert.equal(done!.grouping_error, null);
});

// The grouping decision and the paid result it consumes must commit together. Without this,
// a failed completion can leave an article grouped while its paid response stays "received".
for (const kind of ["report", "roundup", "kept"] as const) test(`receipt completion failure rolls back ${kind} grouping and recovery reuses the response`, async (t) => {
  // Both attempts read the selected set at one instant, so the recovery repeats the same request even when the VM's
  // clock steps back between them (on the CI VMs by as much as 0.4 s).
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const id = await report(`receipt-atomic-${kind}`, kind === "roundup");
  if (kind === "kept") {
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${factId}, ${id}, 'report')`;
    await sql`UPDATE articles SET selection_adds_value = NULL WHERE id = ${id}`;
  }
  await sql.unsafe(`CREATE FUNCTION fail_grouping_receipt() RETURNS trigger LANGUAGE plpgsql AS $body$ BEGIN
    IF NEW.status = 'completed' AND NEW.purpose = 'group_article'
      THEN RAISE EXCEPTION 'grouping receipt commit interrupted';
    END IF;
    RETURN NEW; END $body$`);
  await sql`CREATE TRIGGER fail_grouping_receipt BEFORE UPDATE ON receipts FOR EACH ROW EXECUTE FUNCTION fail_grouping_receipt()`;
  const before = provider.hits();
  try {
    await assert.rejects(groupArticle(id), /grouping receipt commit interrupted/);
  } finally {
    await sql`DROP TRIGGER fail_grouping_receipt ON receipts`;
    await sql`DROP FUNCTION fail_grouping_receipt()`;
  }
  const after = provider.hits();
  assert.ok(after > before, "the model response was received before the injected commit failure");
  assert.equal((await sql`SELECT 1 FROM grouping_decisions WHERE article_id = ${id}`).length, 0, "the decision must roll back");
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE article_id = ${id}`).length, kind === "kept" ? 1 : 0,
    "no new membership can commit when receipt completion fails");
  const [failed] = await sql<{ grouping_status: string }[]>`SELECT grouping_status FROM articles WHERE id = ${id}`;
  assert.equal(failed!.grouping_status, "failed");
  const receipts = await sql<{ purpose: string; status: string }[]>`
    SELECT purpose, status FROM receipts WHERE purpose IN ('group_article', 'group_review')
      AND subject LIKE ${`article:${id}%`} ORDER BY id`;
  assert.ok(receipts.some((receipt) => receipt.purpose === "group_article"), "the batch judgement has a receipt");
  assert.ok(receipts.every((receipt) => receipt.status === "received"), "no receipt completes on a rolled-back decision");

  const result = await groupArticle(id);
  assert.equal(result.verdict, kind === "roundup" ? "roundup" : kind === "kept" ? "kept" : "same-fact");
  assert.equal(provider.hits(), after, "recovery must reuse the already paid response");
  const completed = await sql<{ status: string }[]>`
    SELECT status FROM receipts WHERE purpose IN ('group_article', 'group_review')
      AND subject LIKE ${`article:${id}%`}`;
  assert.equal(completed.length, receipts.length);
  assert.ok(completed.every((receipt) => receipt.status === "completed"));
  assert.equal((await sql`SELECT 1 FROM grouping_decisions WHERE article_id = ${id}`).length, 1);
});

test("primary timeout continues through the backup; two timeouts wait for release of the actual blocked job", async () => {
  const continuedId = await report("backup-continues");
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith(provider.url) && JSON.parse(String(init?.body)).model === "deepseek-flash") throw new DOMException("request timed out", "TimeoutError");
    return realFetch(input, init);
  };
  try { assert.equal((await groupArticle(continuedId)).verdict, "same-fact"); }
  finally { globalThis.fetch = realFetch; }
  const paid = await sql`SELECT service,status FROM receipts WHERE purpose='group_article' AND subject=${`article:${continuedId}`} ORDER BY id`;
  assert.deepEqual(paid.map(r => [r.service,r.status]), [["deepseek","unknown"],["zhipu","completed"]]);
  const hits = provider.hits();
  await groupArticle(continuedId);
  assert.equal(provider.hits(), hits, "the completed identity is not judged again after primary recovery");
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE article_id=${continuedId}`).length, 1);
  const id = await report("timeout");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith(provider.url)) throw new DOMException("request timed out", "TimeoutError");
    return originalFetch(input, init);
  };
  let error: unknown;
  try { await groupArticle(id); } catch (thrown) { error = thrown; } finally { globalThis.fetch = originalFetch; }
  assert.match(String(error), /timed out/);
  const [failed] = await sql`SELECT grouping_status,grouping_receipt_id FROM articles WHERE id=${id}`;
  assert.equal(failed!.grouping_status, "failed");
  assert.ok(failed!.grouping_receipt_id);
  // The job's handler fails with what groupArticle threw: the queue stores that error, receipt id included.
  const boss = await getBoss();
  const data = { articleId: id };
  // Queued and taken a minute before the release, as when a paid call times out: the stamps keep their order even
  // when the VM's clock steps back (on the CI VMs by as much as 0.4 s).
  const jobId = await enqueue(QUEUES.group, data, { retryLimit: 0, singletonKey: id, startAfter: new Date(Date.now() - 60_000) });
  await boss.fetch(QUEUES.group);
  await sql`UPDATE pgboss.job SET started_on = started_on - interval '1 minute' WHERE id = ${jobId!}`;
  await boss.fail(QUEUES.group, jobId!, error as Error);
  await releaseReceipt(Number(failed!.grouping_receipt_id), { billed: false, note: "local fixture verified" }, "test");
  await recoverStaleWork();
  const jobs = await boss.fetch(QUEUES.group);
  assert.deepEqual(jobs.map((job) => [job.id, job.data]), [[jobId, data]]);
  assert.equal((await groupArticle(id)).verdict, "same-fact");
  await boss.complete(QUEUES.group, jobs[0]!.id);
  await sweepUngrouped();
  assert.equal((await boss.fetch(QUEUES.group)).length, 0, "successful work is not repeatedly queued");
});

/** The sweep's jobs, queued a minute ago: the fetch's `start_after <= now` holds even when the VM's clock steps back (on the CI VMs by as much as 0.4 s). */
const queuedMinuteAgo = () => sql`UPDATE pgboss.job SET start_after = start_after - interval '1 minute' WHERE name = ${QUEUES.group} AND state = 'created'`;

/** Ways a grouping attempt can fail to reach any model: each runs the attempt while it lasts. */
const waits: Record<string, (attempt: () => Promise<unknown>) => Promise<void>> = {
  "a spent budget": async (attempt) => {
    const budgets = await sql`SELECT service,per_minute,per_hour,per_day FROM budgets`;
    const hits = provider.hits();
    try {
      await sql`UPDATE budgets SET per_minute=0,per_hour=0,per_day=0`;
      await assert.rejects(attempt(), /Budget for .* exhausted/);
      assert.equal(provider.hits(), hits, "no model request is sent while waiting for budget");
    } finally {
      for (const b of budgets) await sql`UPDATE budgets SET per_minute=${b.per_minute},per_hour=${b.per_hour},per_day=${b.per_day} WHERE service=${b.service}`;
    }
  },
  "a provider outage on primary and backup": async (attempt) => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => [provider.url, embeddings.url].some((url) => String(input).startsWith(url))
      ? new Response(JSON.stringify({ error: "overloaded" }), { status: 503, headers: { "content-type": "application/json" } })
      : realFetch(input, init);
    try { await assert.rejects(attempt(), /503/); }
    finally {
      globalThis.fetch = realFetch;
      await sql`DELETE FROM settings WHERE key LIKE 'model.circuit.%'`;
    }
  },
};

// Isolated DB, local providers, restore the fixture's quotas and delete the delayed job.
test("a paused grouping keeps its manual intent but skips an already completed decision", async () => {
  const id = await report("capacity");
  const budgets = await sql`SELECT service, per_minute FROM budgets`;
  const hits = provider.hits();
  try {
    await sql`UPDATE budgets SET per_minute=0`;
    const manual = await requestRegroup(id, randomUUID());
    const [queued] = await sql`DELETE FROM pgboss.job WHERE id=${manual} RETURNING data`;
    assert.equal(queued!.data.regroup, true);
    assert.equal((await runGroupingJob(queued!.data)).verdict, "waiting");
    const [saved] = await sql`SELECT data, start_after > created_on AS delayed, retry_count FROM pgboss.job
      WHERE name=${QUEUES.group} AND data->>'articleId'=${id} AND state='created'`;
    assert.ok(saved?.delayed);
    assert.equal(saved!.retry_count, 0);
    assert.equal(saved!.data.regroup, true);
    await sql`UPDATE articles SET grouping_status='complete',grouped_at=now() WHERE id=${id}`;
    assert.equal((await runGroupingJob(saved!.data)).verdict, "skipped");
    assert.equal(provider.hits(), hits);
  } finally {
    for (const b of budgets) await sql`UPDATE budgets SET per_minute=${b.per_minute} WHERE service=${b.service}`;
    await sql`DELETE FROM pgboss.job WHERE data->>'articleId'=${id}`;
  }
});

// A discussion post's grouping job outlives a long wait no better than a report's: once its queue
// retries are spent, only the repair sweep queues it again.
for (const [index, [cause, during]] of Object.entries(waits).entries()) for (const material of ["report", "discussion post"] as const) {
  test(`${cause} leaves a ${material}'s grouping pending and the repair sweep resumes it`, async () => {
    const signalOnly = material === "discussion post";
    const suffix = `${cause}-${material}`.replaceAll(" ", "-");
    // What a report says is what gets embedded (setup.ts stubEmbedding). Ending in the whole of `suffix`, the
    // report is nearly as unlike the fact's other reports as the grouping's candidate floor allows
    // (events/group.ts): with about one tag in ten it is not judged against them, and is founded as a new
    // story. Its address keeps the whole suffix; its title and summary end in a short one.
    const id = signalOnly ? await post(suffix) : await report(suffix, false, `wait-${index + 1}-report`);
    await during(() => groupArticle(id, { signalOnly }));
    assert.equal((await sql`SELECT grouping_status FROM articles WHERE id=${id}`)[0]!.grouping_status, "pending");
    await sql`UPDATE articles SET created_at=now()-interval '5 minutes' WHERE id=${id}`;
    assert.equal((await sweepUngrouped()).enqueued, 1);
    assert.equal((await sweepUngrouped()).enqueued, 0);
    const [queued] = await sql<{ priority: number }[]>`SELECT priority FROM pgboss.job WHERE name=${QUEUES.group} AND data->>'articleId'=${id} AND state='created'`;
    assert.equal(queued!.priority, signalOnly ? -1 : 1, "queued again in its first place");
    const boss = await getBoss();
    await queuedMinuteAgo();
    const jobs = await boss.fetch(QUEUES.group);
    assert.deepEqual(jobs.map(job => job.data), [signalOnly ? { articleId: id, signalOnly } : { articleId: id }]);
    const { verdict } = await groupArticle(id, { signalOnly });
    if (!signalOnly) assert.equal(verdict, "same-fact");
    await boss.complete(QUEUES.group, jobs[0]!.id);
    assert.equal((await sql`SELECT grouping_status FROM articles WHERE id=${id}`)[0]!.grouping_status, "complete");
  });
}

// Failure mode: the sweep founds work for posts the pipeline never groups (history adds no heat).
test("the repair sweep leaves discussion posts that are history", async () => {
  const id = await post("sweep-history-post", true);
  await sql`UPDATE articles SET created_at=now()-interval '5 minutes' WHERE id=${id}`;
  assert.equal((await sql`SELECT grouping_status FROM articles WHERE id=${id}`)[0]!.grouping_status, "pending");
  assert.equal((await sweepUngrouped()).enqueued, 0);
});

test("a lost pending grouping job is repaired once, but a terminal failure waits for recovery", async () => {
  const pending = await report("lost");
  const failed = await report("terminal");
  await sql`UPDATE articles SET created_at=now()-interval '5 minutes' WHERE id IN (${pending},${failed})`;
  await sql`UPDATE articles SET grouping_status='failed',grouping_error='requires review' WHERE id=${failed}`;
  assert.equal((await sweepUngrouped()).enqueued, 1);
  assert.equal((await sweepUngrouped()).enqueued, 0);
  const boss = await getBoss();
  await queuedMinuteAgo();
  const jobs = await boss.fetch(QUEUES.group);
  assert.equal(jobs.length, 1);
  assert.equal((jobs[0]!.data as { articleId: string }).articleId, pending);
  await groupArticle(pending);
  await boss.complete(QUEUES.group, jobs[0]!.id);
  await detachFromFact(failed, "verified independent", "test");
  const [manual] = await sql`SELECT grouping_status,grouping_error FROM articles WHERE id=${failed}`;
  assert.deepEqual({ ...manual }, { grouping_status: "complete", grouping_error: null });
});

// Failure modes: a bulk repair of old articles is queued as live work and holds up today's news; a report
// that can reach the front page waits in the same burst behind reports that cannot.
test("the repair sweep queues a selected report ahead of the rest of live work, and history behind both", async () => {
  const old = await report("sweep-history");
  const live = await report("sweep-live");
  const plain = await report("sweep-plain");
  await sql`UPDATE analyses SET selected=false WHERE article_id=${plain}`;
  await sql`UPDATE articles SET backfill=true,published_at=now()-interval '30 days' WHERE id=${old}`;
  await sql`UPDATE articles SET created_at=now()-interval '5 minutes' WHERE id IN (${old},${live},${plain})`;
  assert.equal((await sweepUngrouped()).enqueued, 3);
  const queued = await sql<{ article: string; priority: number }[]>`
    SELECT data->>'articleId' AS article, priority FROM pgboss.job WHERE name=${QUEUES.group} AND data->>'articleId' IN (${old},${live},${plain})`;
  assert.deepEqual(Object.fromEntries(queued.map((j) => [j.article, j.priority])), { [old]: -2, [live]: 1, [plain]: 0 });
  const boss = await getBoss();
  const jobs = [...await boss.fetch(QUEUES.group), ...await boss.fetch(QUEUES.group), ...await boss.fetch(QUEUES.group)];
  assert.deepEqual(jobs.map(job => (job.data as { articleId: string }).articleId), [live, plain, old], "served in that order");
  for (const job of jobs) {
    await groupArticle((job.data as { articleId: string }).articleId);
    await boss.complete(QUEUES.group, job.id);
  }
});


// Failure modes: a report changes while its old model response is in flight; neither the old answer
// nor a late timeout may complete or fail the replacement revision.
for (const change of ["revision", "editor", "withdrawal"] as const)
for (const lateFailure of [false, true]) test(`an old grouping ${lateFailure ? "failure" : "answer"} cannot settle after ${change}`, async () => {
  const suffix = `${change}-${lateFailure ? "failure" : "answer"}`;
  const id = await report(suffix);
  const asked = gate();
  const release = gate();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith(provider.url)) {
      asked.open();
      await release.promise;
      if (lateFailure) throw new DOMException("old request timed out", "TimeoutError");
    }
    return originalFetch(input, init);
  };
  const grouping = groupArticle(id);
  const rejected = assert.rejects(grouping);
  try {
    await asked.promise;
    if (change === "revision") {
      await upsertMaterial({ sourceId, url: `https://example.org/group-${T}/${suffix}`, title: `Corrected material ${T}`, bodyText: "A different product and corrected report.", bodyStatus: "ok", via: "fetch", publishedAt: new Date() });
    } else if (change === "editor") {
      await overrideFields(id, { fields: { title: "编辑核实的标题", summary: "校正交付时间", selected: false },
        version: 0, reason: "更正" }, "editor");
    } else {
      await setVisibility(id, { visibility: "withdrawn", version: 0, reason: "撤稿" }, "editor");
    }
    release.open();
    await rejected;
  } finally { release.open(); globalThis.fetch = originalFetch; }
  const [current] = await sql`SELECT revision,grouping_status,grouping_error,grouping_receipt_id,selection_adds_value FROM articles WHERE id=${id}`;
  assert.deepEqual({ ...current }, { revision: change === "revision" ? 2 : 1, grouping_status: "pending", grouping_error: null, grouping_receipt_id: null, selection_adds_value: null });
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE article_id=${id}`).length, 0);
  assert.equal((await sql`SELECT 1 FROM grouping_decisions WHERE article_id=${id}`).length, 0);
  if (change === "revision") return;
  await sql`UPDATE articles SET created_at=now()-interval '5 minutes' WHERE id=${id}`;
  await sweepUngrouped();
  const jobs = await sql`SELECT 1 FROM pgboss.job WHERE name='events.group' AND data->>'articleId'=${id}`;
  assert.equal(jobs.length, change === "editor" ? 1 : 0);
  if (change === "editor") {
    await groupArticle(id);
    const [published] = await sql`SELECT title,summary,selected FROM publications WHERE article_id=${id}`;
    assert.deepEqual(published, { title: "编辑核实的标题", summary: "校正交付时间", selected: false });
  } else {
    assert.equal((await sql`SELECT visibility FROM publications WHERE article_id=${id}`)[0]?.visibility, "withdrawn");
  }
});


// Failure mode: a pending decision is recorded but an old public projection still exposes it as selected.
// The report opens an event of its own (the judge keeps it apart), so it is the one holding the card
// when its decision falls due again.
for (const change of ["revision", "regroup"] as const) test(`${change} withdraws the old selected projection in the same transaction`, async () => {
  const suffix = `withdraw-${change}`;
  const id = await report(suffix);
  await groupArticle(id);
  assert.equal((await sql`SELECT selected FROM publications WHERE article_id=${id}`)[0]!.selected, true);
  if (change === "revision") {
    await upsertMaterial({ sourceId, url: `https://example.org/group-${T}/${suffix}`, title: `Changed original ${T}`, bodyText: "New corrected material.", bodyStatus: "ok", via: "fetch", publishedAt: new Date() });
  } else {
    await sql.begin(tx => requestRegroup(id, `request-${T}`, tx));
  }
  const [current] = await sql`SELECT a.grouping_status,p.selected FROM articles a JOIN publications p ON p.article_id=a.id WHERE a.id=${id}`;
  assert.deepEqual({ ...current }, { grouping_status: "pending", selected: false });
});

// File-local database, one account per ordering, same fixture fact and local model as the tests above.
for (const order of ["before", "during", "after"]) test(`link resolution ${order} Weibo grouping cannot bypass an existing card`, async () => {
  const { resolveAuthor } = await import("../modules/weibo-monitor/backend/resolve-links.ts");
  const mid = "9120" + ["before", "during", "after"].indexOf(order);
  const source = "weibopage-" + mid;
  const at = new Date(Date.now() - 1000);
  const text = `新新车上市${T} weibo ${order}`;
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode) VALUES (${source},'微博','external','T2','editorial')`;
  const { articleId: id } = await upsertMaterial({ sourceId: source, url: `https://m.weibo.cn/u/${mid}?weibo_post=1`,
    title: text, bodyText: text, publishedAt: at, discoveredAt: at, bodyStatus: "ok", via: "fetch" });
  await sql`INSERT INTO analyses (article_id,input_revision,origin,relevance,category,title_zh,summary_zh,score,selected,output)
    VALUES (${id},1,'rule','pass','new-car',${text},${`新新车上市和价格${T}`},90,true,'{"scope":"single"}')`;
  await sql`UPDATE articles SET processing_state='analyzed' WHERE id=${id}`;
  await publishArticle(id);
  const resolve = () => resolveAuthor(source, [{ article_id: id, revision: 1, source_id: source, title: text,
    body_text: text, timeline_at: at, published_at: at }], [{ mid, text }], new AbortController().signal);
  if (order === "after") await groupArticle(id);
  if (order === "during") {
    const asked = gate(), release = gate();
    const fetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      if (String(input).startsWith(provider.url)) { asked.open(); await release.promise; }
      return fetch(input, init);
    };
    const grouping = groupArticle(id);
    try {
      await Promise.race([asked.promise, grouping.then(() => assert.fail("expected a grouping request"))]);
      assert.equal((await resolve()).resolved, 1);
      release.open();
      await assert.rejects(grouping, /Grouping input changed/);
    } finally { release.open(); globalThis.fetch = fetch; }
  } else assert.equal((await resolve()).resolved, 1);
  assert.equal((await resolve()).resolved, 0);
  const [current] = await sql`SELECT a.grouping_status, p.selected, p.selection_candidate, p.url FROM articles a
    JOIN publications p ON p.article_id=a.id WHERE a.id=${id}`;
  assert.deepEqual(current, { grouping_status: "pending", selected: false, selection_candidate: true, url: `https://m.weibo.cn/status/${mid}` });
  assert.equal((await sql`SELECT 1 FROM pgboss.job WHERE name='events.group' AND data->>'articleId'=${id}`).length, 1);
  await groupArticle(id);
  const [done] = await sql`SELECT a.grouping_status, p.selected, p.fact_id FROM articles a JOIN publications p ON p.article_id=a.id WHERE a.id=${id}`;
  assert.deepEqual(done, { grouping_status: "complete", selected: false, fact_id: factId });
  assert.equal((await sql`SELECT 1 FROM selected_ledger WHERE article_id=${id}`).length, 0);
});

test("a lost manual regroup and an older queued ordinary job both stay outside the reserved budget", async () => {
  const id = await report("manual-repair");
  const before = provider.hits();
  try {
    await sql`UPDATE articles SET created_at=now()-interval '5 minutes' WHERE id=${id}`;
    await requestRegroup(id, randomUUID());
    await sql`INSERT INTO settings(key,value) VALUES ('cost.hardCap','{"monthlyCNY":1800}'),
      ('cost.hardCap.opening',jsonb_build_object('month',to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM'),'cny',1755))
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
    await sql`DELETE FROM pgboss.job WHERE name=${QUEUES.group} AND data->>'articleId'=${id}`;
    await sweepUngrouped();
    const [job] = await sql`SELECT data FROM pgboss.job WHERE name=${QUEUES.group} AND data->>'articleId'=${id} AND state='created'`;
    assert.equal(job?.data.regroup, true);
    for (const data of [{ articleId: id }, job!.data]) {
      assert.equal((await runGroupingJob(data)).verdict, "waiting");
      assert.equal(provider.hits(), before);
    }
    const evaluated = await report("manual-evaluation");
    await sql`UPDATE articles SET processing_attempt_tag='admin:fixture' WHERE id=${evaluated}`;
    assert.equal((await runGroupingJob({ articleId: evaluated })).verdict, "waiting");
    assert.equal(provider.hits(), before);
    await sql`DELETE FROM pgboss.job WHERE data->>'articleId'=${evaluated}`;
  } finally {
    await sql`DELETE FROM settings WHERE key IN ('cost.hardCap','cost.hardCap.opening')`;
    await sql`DELETE FROM pgboss.job WHERE data->>'articleId'=${id}`;
  }
});

test("a queued manual regroup cannot claim a newer revision", async () => {
  const suffix = "queued-before-revision";
  const id = await report(suffix);
  const job = await requestRegroup(id, randomUUID());
  const [saved] = await sql`SELECT data FROM pgboss.job WHERE id = ${job}`;
  await upsertMaterial({ sourceId, url: `https://example.org/group-${T}/${suffix}`, title: "Changed original", bodyText: "A corrected announcement.".repeat(20), bodyStatus: "ok", via: "fetch", publishedAt: new Date() });
  const hits = provider.hits();
  assert.equal((await runGroupingJob(saved!.data)).verdict, "skipped");
  const [row] = await sql`SELECT revision, regroup_revision FROM articles WHERE id=${id}`;
  assert.equal(row!.revision, 2);
  assert.notEqual(row!.regroup_revision, row!.revision);
  assert.equal(provider.hits(), hits);
});

test("announcements require the same model, stage, time window and figures even without a topic", () => {
  const item = (title: string, summary = "", day = 1) => ({title, summary, at: new Date(Date.UTC(2026, 11, day))});
  const compare = compareOccurrence(item("东风日产NX7上市首月大定超1.8万台"));
  assert.equal(compare(item("东风日产 NX7 上市首月大定突破18000辆")), "same");
  for (const title of ["东风日产NX7上市首月大定超1.9万台", "东风日产NX7上市首月锁单超1.8万台",
    "东风日产NX7上市首月大定超1.8万台，5000台现车售罄", "东风日产NX7上市首月大定超1.8万台，同步开启交付"]) {
    assert.notEqual(compare(item(title)), "same");
  }
  assert.notEqual(compare(item("东风日产NX7上市首月大定超1.8万台", "", 4)), "same");
  const arrival = compareOccurrence(item("奕境X9纯电版首批试驾车已到店，覆盖全国76家门店", "覆盖55城、76家门店"));
  assert.equal(arrival(item("奕境 X9 首批纯电版试驾车到店，覆盖55城、76家门店")), "same");
  assert.notEqual(arrival(item("奕境X9首批纯电版试驾车到店，覆盖56城、76家门店")), "same");
  const stream = compareOccurrence(item("享界V8纯电续航首测直播定档12月28日，挑战深圳–南宁全程0补能", "定档12月28日11:00"));
  const route = "享界 V8 纯电续航首测直播：深圳至南宁全程0补能挑战";
  assert.equal(stream(item(route, "将于12月28日11:00开启")), "same");
  assert.notEqual(stream(item(route, "将于12月28日12:00开启")), "same");
  assert.notEqual(stream(item(route + "已完成", "将于12月28日11:00开启")), "same");
  const launch = compareOccurrence(item("星海X6上市，售价12.98万至18.98万元"));
  assert.equal(launch(item("星海X6正式上市，售价12.98-18.98万元")), "same");
  assert.notEqual(launch(item("星海X6上市，售价12.98-19.98万元")), "same");
  assert.notEqual(launch(item("星海X6上市，限时售价12.98-18.98万元")), "same");
});

test("a same-day equity subscription is not the signing of a strategic partnership", () => {
  const at = new Date();
  const deal = { title: "甲方追加投资乙方", summary: "双方已签署战略合作协议，甲方拟以每股3.4港元认购股份。", at };
  const signing = { title: "甲方与乙方订立五年战略合作框架协议", summary: "深化智能驾驶领域合作。", at };
  assert.equal(compareOccurrence(deal)(signing), "different");
  assert.equal(compareOccurrence(signing)(deal), "different");
  assert.equal(compareOccurrence(deal)({ ...signing, summary: deal.summary }), undefined);
  assert.equal(compareOccurrence(deal)({ ...signing, title: "甲方追加投资乙方，双方签署五年战略合作框架协议" }), undefined);
  assert.equal(compareOccurrence(signing)({ ...deal, summary: "签署合作协议，商讨未来投资机会。" }), undefined);
});

test("fact writes use a corroborated occurrence and veto an otherwise unanimous match to a later milestone", async () => {
  // Both fixture judges always say SAME_OCCURRENCE. No selected seat or real provider needed.
  const write = async (suffix: string, title: string) => {
    const id = await report("milestone-" + suffix);
    await sql`UPDATE analyses SET title_zh=${title},summary_zh='本次生产线下线的车型为小米SU7，新车已在工厂完成总装。',selected=false
              WHERE article_id=${id}`;
    await publishArticle(id);
    const result = await groupArticle(id);
    const [row] = await sql`SELECT fact_id FROM fact_articles WHERE article_id=${id} AND role IN ('primary','report')`;
    assert.ok(row);
    assert.equal(row.fact_id, result.factId);
    return { id, fact: row.fact_id };
  };
  const first = await write("one", "小米SU7第12万辆量产车下线，生产节奏再度提速");
  const copy = await write("copy", "小米 SU7 第120000台车下线，工厂传来好消息");
  const repeat = await write("repeat", "小米SU7第12万辆量产车下线，生产节奏再度提速");
  const [decision] = await sql`SELECT candidates FROM grouping_decisions WHERE article_id=${repeat.id}`;
  const trace = decision!.candidates.find((c: { id: number }) => c.id === first.fact)?.headline;
  assert.equal(trace?.joined, true);
  assert.equal(trace.shown, false);
  assert.ok(trace.rank >= 1);
  const next = await write("next", "小米SU7第13万辆量产车下线，生产节奏再度提速");
  assert.equal(first.fact, copy.fact);
  assert.notEqual(first.fact, next.fact);
  const receipts = await sql`SELECT purpose FROM receipts WHERE subject LIKE ${"article:" + copy.id + "%"} AND purpose IN ('group_article','group_review')`;
  assert.deepEqual(receipts.map(r => r.purpose), ["group_article"]);
});

test("a price comparison with an unnamed subject cannot establish a specific model launch", () => {
  const at = new Date();
  const comparison = { title: "售价不到竞品 X800 一半的探险车", summary: "主打简单实用。", at };
  const launch = { title: "全新 K650 探险车售价 8799 美元", summary: "推出 2027 款 K650 探险车，起售价8799美元。", at };
  assert.equal(compareOccurrence(comparison)(launch), "different");
  assert.equal(compareOccurrence(launch)(comparison), "different");
  assert.equal(compareOccurrence({ ...comparison, summary: "主角为 K650" })(launch), undefined);
  assert.equal(compareOccurrence({ ...comparison, summary: "今天上市" })(launch), undefined);
});

test("a scheduled OTA and its actual rollout stay separate even on the same date", () => {
  const at = new Date();
  const preview = { title: "消息称辅助驾驶系统将迎 OTA 升级", summary: "将在今天发布会上发布一系列成果。", at };
  const live = { title: "车企发布城市领航，今日开启 OTA", summary: "正式发布城市领航，并开启 OTA 升级，按车型分批次推送。", at };
  assert.equal(compareOccurrence(preview)(live), "different");
  assert.equal(compareOccurrence(live)({ ...preview, title: "高管预告 Robotaxi 商业化消息" }), undefined);
  assert.equal(compareOccurrence(live)(preview), "different");
  assert.equal(compareOccurrence(live)({ ...preview, title: "消息人士：将发布智能化成果，并进行 OTA 升级" }), "different");
  assert.equal(compareOccurrence(preview)({ ...live, summary: "预计今日正式发布并开启 OTA。" }), undefined);
  assert.equal(compareOccurrence(live)({ ...live, title: "城市领航已开启 OTA，后续将分批推送" }), undefined);
});
