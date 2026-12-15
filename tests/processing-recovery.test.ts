// Recovery must finish the same evaluation that failed, and commit the release, queue and audit together.
import { gate, pointModels, Reply, stub, tag } from "./setup.ts";
import { analysisStep, SELECTING_SCORE } from "./analysis-steps.ts";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { after, afterEach, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { groupArticle } from "@aihot/backend/events/group";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { rerun } from "@aihot/backend/admin/content";
import { processArticle, queueProcessing, registerContentJobs, sweepUnprocessed } from "@aihot/backend/jobs/content";
import { enqueue, getBoss, QUEUES, stopBoss } from "@aihot/backend/jobs/queue";
import { recoverStaleWork, releaseReceipt } from "@aihot/backend/operations/recover";
import { ReceiptUnknownError } from "@aihot/backend/providers/receipts";

const T = tag();
const SOURCE = `recovery-${T}`;
let original = true;
let refuseScore = true;
const calls: string[] = [];
let heldFailure: { input: string; asked: ReturnType<typeof gate<void>>; release: ReturnType<typeof gate<void>> } | null = null;
const provider = await stub(async (_hit, request) => {
  if (heldFailure && request.body.includes(heldFailure.input)) {
    heldFailure.asked.open();
    await heldFailure.release.promise;
    return new Reply(400, { error: "old revision refused" });
  }
  const step = analysisStep(request.body);
  calls.push(step);
  if (step === "score" && refuseScore) {
    refuseScore = false;
    return new Reply(503, { error: "temporary outage" });
  }
  const content = step === "prefilter" ? { label: original ? "BLOCK" : "PASS", reason: "local fixture" }
    : step === "score" ? { attentionScore: SELECTING_SCORE }
    : step === "structure" ? { category: "new-car", tags: [], subjects: [], scope: "unknown", fact: null }
    : { itemType: "new_car", authorRole: "principal", tags: ["新车上市"], editorialJudgment: "模型能力提升", titleZh: `新判断 ${T}`, summaryZh: "新车上市并提供评测和价格。" };
  return { choices: [{ message: { content: JSON.stringify(content) } }] };
});
pointModels(provider.url);

before(async () => {
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,next_fetch_at)
    VALUES (${SOURCE},'Recovery','rss','T1','editorial','2100-01-01')`;
});
after(async () => { await stopBoss(); await provider.close(); await closeDb(); });
afterEach(async () => {
  await sql`DELETE FROM pgboss.job WHERE data->>'articleId' IN (SELECT id FROM articles WHERE source_id=${SOURCE})`;
});

async function article(name: string) {
  return (await upsertMaterial({ sourceId: SOURCE, url: `https://example.org/${T}/${name}`, title: `AI model ${T} ${name}`,
    bodyText: `AI lab release ${T} ${name}. ` + "The new model includes benchmark and price details. ".repeat(12),
    bodyStatus: "ok", via: "fetch", backfill: "test fixture", publishedAt: new Date() })).articleId;
}

/** Wakes this process's analysis workers to fetch now, instead of waiting out their polling interval. */
async function wakeAnalysis() {
  const boss = await getBoss();
  for (const worker of boss.getWipData()) if (worker.name === QUEUES.analyze) boss.notifyWorker(worker.id);
}

/** The analysis jobs just queued, queued a minute ago: the fetch's `start_after <= now` holds even when the VM's clock steps back (on the CI VMs by as much as 0.4 s). */
const queuedMinuteAgo = () => sql`UPDATE pgboss.job SET start_after = start_after - interval '1 minute' WHERE name = ${QUEUES.analyze} AND state = 'created'`;

async function waitFor(check: () => Promise<boolean>) {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, "queue did not settle");
    await delay(20);
  }
}

test("a failed audit rolls back the receipt release and the processing job", async () => {
  const id = await article("atomic");
  await sql`UPDATE articles SET processing_state='failed',processing_error='unknown receipt' WHERE id=${id}`;
  const [receipt] = await sql<{ id: number }[]>`INSERT INTO receipts (logical_key,service,purpose,subject,status)
    VALUES (${`atomic-${T}`},'deepseek','score_article',${`article:${id}@1`},'unknown') RETURNING id`;
  await sql.unsafe(`CREATE FUNCTION fail_release_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.actor = 'test-release-atomic' THEN RAISE EXCEPTION 'injected audit failure'; END IF; RETURN NEW; END $$`);
  await sql.unsafe("CREATE TRIGGER fail_release_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION fail_release_audit()");
  try {
    await assert.rejects(releaseReceipt(receipt!.id, { billed: false, note: "verified" }, "test-release-atomic"), /injected audit failure/);
  } finally {
    await sql.unsafe("DROP TRIGGER fail_release_audit ON audit_log");
    await sql.unsafe("DROP FUNCTION fail_release_audit()");
  }
  assert.equal((await sql`SELECT status FROM receipts WHERE id=${receipt!.id}`)[0]!.status, "unknown");
  assert.equal((await sql`SELECT processing_state FROM articles WHERE id=${id}`)[0]!.processing_state, "failed");
  assert.equal((await sql`SELECT 1 FROM pgboss.job WHERE data->>'articleId'=${id}`).length, 0);
  const released = await releaseReceipt(receipt!.id, { billed: false, note: "verified" }, "test");
  assert.equal(released?.requeued, true);
  assert.equal((await sql`SELECT 1 FROM audit_log WHERE subject=${`receipt:${receipt!.id}`} AND action='receipt.release'`).length, 1);
  const boss = await getBoss();
  await queuedMinuteAgo();
  const jobs = await boss.fetch(QUEUES.analyze);
  for (const job of jobs) await boss.complete(QUEUES.analyze, job.id);
});

test("an authorized recovery preserves unknown billing instead of claiming no charge", async () => {
  const id = await article("billing-unknown");
  await sql`UPDATE articles SET processing_state='failed',processing_error='unknown receipt' WHERE id=${id}`;
  const [receipt] = await sql<{ id: number }[]>`INSERT INTO receipts(logical_key,service,purpose,subject,status)
    VALUES(${`billing-unknown-${T}`},'deepseek','summarize_article',${`article:${id}@1`},'unknown') RETURNING id`;
  await sql`INSERT INTO receipt_attempts(receipt_id,service,attempt,status,error) VALUES(${receipt!.id},'deepseek',1,'unknown','request timed out')`;
  const result = await releaseReceipt(receipt!.id, { billed: null, note: "owner authorized recovery; billing remains unknown" }, "test");
  assert.equal(result?.requeued, true);
  const [record] = await sql`SELECT error FROM receipts WHERE id=${receipt!.id}`;
  assert.match(record!.error, /计费未知/);
  assert.doesNotMatch(record!.error, /供应商未计费/);
  const [logged] = await sql`SELECT after FROM audit_log WHERE action='receipt.release' AND subject=${`receipt:${receipt!.id}`}`;
  assert.equal(logged!.after.billed, null);
});

test("a manual re-evaluation survives extraction, a lost job, and receipt release with the same paid identity", async () => {
  const id = await article("identity");
  const attemptTag = `admin:${T}`;
  const boss = await getBoss();
  await queueProcessing(id, { attemptTag });
  await queuedMinuteAgo();
  const [job] = await boss.fetch(QUEUES.analyze);
  assert.ok(job);
  await boss.complete(QUEUES.analyze, job.id);
  // The extraction job carries only articleId; its handoff must retain the evaluation identity.
  await queueProcessing(id, { step: "analyze" });
  await queuedMinuteAgo();
  const [afterBody] = await boss.fetch(QUEUES.analyze);
  assert.deepEqual(afterBody!.data, { articleId: id, attemptTag });
  await boss.complete(QUEUES.analyze, afterBody!.id);
  await sql`UPDATE articles SET processing_state='failed' WHERE id=${id}`;
  const [r] = await sql<{ id: number }[]>`INSERT INTO receipts (logical_key,service,purpose,subject,status)
    VALUES (${`identity-${T}`},'deepseek','score_article',${`article:${id}@1`},'unknown') RETURNING id`;
  await releaseReceipt(r!.id, { billed: false, note: "verified" }, "test");
  await queuedMinuteAgo();
  const [afterRelease] = await boss.fetch(QUEUES.analyze);
  assert.deepEqual(afterRelease!.data, { articleId: id, attemptTag });
  await boss.complete(QUEUES.analyze, afterRelease!.id);
});

test("an already released receipt wakes its failed grouping job once, with the original parameters", async () => {
  const id = await article("grouping");
  const [receipt] = await sql<{ id: number }[]>`INSERT INTO receipts (logical_key,service,purpose,subject,status)
    VALUES (${`embedding-${T}`},'dashscope','embedding',${`article:${id}`},'unknown') RETURNING id`;
  const data = { articleId: id, signalOnly: true };
  // Queued and run a minute ago, its receipt released by the admin half a minute ago; the woken job runs now. Stamps
  // made milliseconds apart would trade places when the VM's clock steps back (on the CI VMs by as much as 0.4 s).
  const jobId = await enqueue(QUEUES.group, data, { retryLimit: 0, singletonKey: id, startAfter: new Date(Date.now() - 60_000) });
  const boss = await getBoss();
  const [initial] = await boss.fetch(QUEUES.group);
  assert.equal(initial!.id, jobId);
  await boss.fail(QUEUES.group, jobId!, new ReceiptUnknownError(receipt!.id, "receipt outcome unknown"));
  await sql`UPDATE pgboss.job SET started_on = now() - interval '1 minute' WHERE id = ${jobId!}`;
  await releaseReceipt(receipt!.id, { billed: false, note: "verified" }, "test");
  await sql`UPDATE audit_log SET created_at = now() - interval '30 seconds' WHERE action = 'receipt.release' AND subject = ${`receipt:${receipt!.id}`}`;
  // This also covers a process stopping just after the release, before waking the queue.
  await recoverStaleWork();
  const [resumed] = await boss.fetch(QUEUES.group);
  assert.equal(resumed?.id, jobId);
  assert.deepEqual(resumed!.data, data);
  await boss.fail(QUEUES.group, jobId!, new ReceiptUnknownError(receipt!.id, "failed again after release"));
  await recoverStaleWork();
  assert.equal((await boss.getJobById(QUEUES.group, jobId!))!.state, "failed", "the old release cannot create an endless retry loop");
});

test("only fresh automatic archive analysis waits for a discounted window, with its import transaction", async (t) => {
  const archive = async (name: string) => {
    const id = await article(name);
    await sql`UPDATE articles SET published_at=discovered_at-interval '30 days',backfill=true WHERE id=${id}`;
    return id;
  };
  const live = await article("live");
  const morning = await archive("morning");
  const due = await archive("first-body");
  const afternoon = await archive("afternoon");
  const weekend = await archive("weekend");
  const retry = await archive("retrying");
  const job = async (id: string | null) => {
    assert.ok(id);
    const [row] = await sql`SELECT data,start_after,start_after = created_on AS immediate FROM pgboss.job WHERE id=${id}`;
    return row!;
  };
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-15T10:10:00+08:00") });
  await sql`INSERT INTO settings (key, value) VALUES ('cost.hardCap', ${sql.json({ monthlyCNY: 2000, usdCny: 6.7 })})`;
  try {
    await assert.rejects(sql.begin(async (tx) => {
      assert.ok(await queueProcessing(morning, { db: tx }));
      throw new Error("import aborted");
    }), /import aborted/);
    assert.equal((await sql`SELECT processing_queued_at FROM articles WHERE id=${morning}`)[0]!.processing_queued_at, null);
    const repeats = await Promise.all([sql.begin(tx => queueProcessing(morning, { db: tx })), queueProcessing(morning)]);
    assert.equal(repeats.filter(Boolean).length, 1, "concurrent imports queue a single paid evaluation");
    const first = await job(repeats[0] ?? repeats[1]);
    const noon = Date.parse("2026-12-15T12:00:00+08:00");
    assert.ok(+first.start_after >= noon && +first.start_after < noon + 15 * 60_000);
    await sql`UPDATE articles SET revision=2 WHERE id=${due}`;
    const extracted = await job(await queueProcessing(due, { reason: "first-body" }));
    assert.ok(+extracted.start_after >= noon && +extracted.start_after < noon + 15 * 60_000);
    assert.equal(await queueProcessing(due), null, "a repeated discovery keeps the first body on its original schedule");
    assert.ok((await job(await queueProcessing(live))).immediate, "today's backfill is live");
    await sql`UPDATE articles SET processing_retry_at=now()-interval '1 minute' WHERE id=${retry}`;
    assert.ok((await job(await queueProcessing(retry))).immediate);
    const manual = await rerun(morning, "analyze", `manual-${T}`, "test");
    assert.ok((await job(manual!.jobId)).immediate);
    assert.equal((await processArticle(morning, first.data)).state, "stale");

    t.mock.timers.setTime(Date.parse("2026-12-15T17:30:00+08:00"));
    const later = await job(await queueProcessing(afternoon));
    const evening = Date.parse("2026-12-15T18:00:00+08:00");
    assert.ok(+later.start_after >= evening && +later.start_after < evening + 15 * 60_000);
    await sql`UPDATE articles SET revision=revision+1,processing_queued_at=NULL WHERE id=${afternoon}`;
    assert.ok((await job(await queueProcessing(afternoon))).immediate, "a revision does not wait for the old job");
    assert.equal((await processArticle(afternoon, later.data)).state, "stale");
    t.mock.timers.setTime(Date.parse("2026-12-19T10:10:00+08:00"));
    assert.ok((await job(await queueProcessing(weekend))).immediate, "a weekend is already discounted");
  } finally {
    await sql`DELETE FROM settings WHERE key='cost.hardCap'`;
  }
  // The local mock provider has no price. Once due, run through the normal test provider.
  t.mock.timers.reset();
  const [ready] = await sql`SELECT data FROM pgboss.job WHERE name=${QUEUES.analyze} AND data->>'articleId'=${due}`;
  assert.equal((await processArticle(due, ready!.data)).state, "block", "on time, the archive is evaluated normally");
  assert.equal((await processArticle(due, ready!.data)).state, "stale", "a replay no longer owns the evaluation");
});

test("a temporary provider failure resumes the manual evaluation instead of reinstalling the old verdict", async () => {
  calls.length = 0;
  const id = await article("retry");
  assert.equal((await processArticle(id)).state, "block");
  original = false;
  await registerContentJobs(await getBoss());
  const result = await rerun(id, "analyze", `retry-${T}`, "test");
  await wakeAnalysis();
  await waitFor(async () => (await sql`SELECT state FROM pgboss.job WHERE id=${result!.jobId}`)[0]?.state === "completed");
  assert.equal((await sql`SELECT processing_attempts FROM articles WHERE id=${id}`)[0]!.processing_attempts, 1);
  await sql`UPDATE articles SET processing_retry_at=now()-interval '1 minute',created_at=now()-interval '10 minutes' WHERE id=${id}`;
  await sweepUnprocessed();
  await wakeAnalysis();
  await waitFor(async () => (await sql`SELECT 1 FROM pgboss.job WHERE name=${QUEUES.analyze} AND data->>'articleId'=${id} AND state<'completed'`).length === 0);
  assert.equal((await sql`SELECT processing_state FROM articles WHERE id=${id}`)[0]!.processing_state, "analyzed");
  assert.equal((await sql`SELECT selection_candidate FROM publications WHERE article_id=${id}`)[0]!.selection_candidate, true);
  assert.equal(calls.filter((s) => s === "prefilter").length, 2, "one original and one manual prefilter; recovery buys neither again");
  assert.equal(calls.filter((s) => s === "structure").length, 1, "the paid structure response survives the score failure");
});

// The oldest waiting articles keep a fixed slice of every sweep round: behind a backlog larger than one
// round's limit they would otherwise wait forever, however long the queue drains.
test("the sweep reserves room for the oldest waiting articles behind the newest 450", async () => {
  await sql`
    INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, timeline_at, created_at, processing_state)
    SELECT 'stall-' || ${T} || '-' || g, ${SOURCE}, 'stall-key-' || ${T} || '-' || g,
           'https://example.org/' || ${T} || '/stall/' || g, 'Stall filler ' || g, ts, ts, ts, 'new'
    FROM generate_series(1, 520) g, LATERAL (SELECT now() - ((g + 5) || ' minutes')::interval AS ts) t`;
  try {
    await sweepUnprocessed();
    const queued = await sql<{ id: string }[]>`
      SELECT data->>'articleId' AS id FROM pgboss.job
      WHERE data->>'articleId' LIKE ('stall-' || ${T} || '-%')`;
    const picked = new Set(queued.map((r) => r.id));
    assert.equal(picked.size, 500, "one full round: the newest 450 and the oldest 50");
    for (let g = 471; g <= 520; g++) assert.ok(picked.has(`stall-${T}-${g}`), `the oldest slice includes rank ${g} from the old end`);
    for (let g = 451; g <= 470; g++) assert.ok(!picked.has(`stall-${T}-${g}`), `the middle waits behind the newest: rank ${g}`);
    for (let g = 1; g <= 450; g++) assert.ok(picked.has(`stall-${T}-${g}`), `the newest slice includes rank ${g} from the new end`);
  } finally {
    await sql`DELETE FROM pgboss.job WHERE data->>'articleId' LIKE ('stall-' || ${T} || '-%')`;
    await sql`DELETE FROM articles WHERE id LIKE ('stall-' || ${T} || '-%')`;
  }
});

// Failure modes: an old paid call can fail after a new material revision has already finished;
// its refusal must neither replace that verdict nor restore retries or clear the new queue state.
test("a late refusal for an old revision preserves the new revision's completed processing", async () => {
  const id = await article("revision-race");
  const asked = gate();
  const release = gate();
  heldFailure = { input: `revision-race`, asked, release };
  const jobId = await queueProcessing(id);
  await wakeAnalysis();
  await asked.promise;
  try {
    await upsertMaterial({ sourceId: SOURCE, url: `https://example.org/${T}/revision-race`, title: `Corrected ${T}`,
      bodyText: "A different corrected article body. ".repeat(30), bodyStatus: "ok", via: "fetch", publishedAt: new Date() });
    heldFailure = null;
    original = true;
    assert.equal((await processArticle(id)).state, "block");
  } finally {
    heldFailure = null;
    release.open();
  }
  await waitFor(async () => (await sql`SELECT state FROM pgboss.job WHERE id=${jobId}`)[0]?.state === "completed");
  const [current] = await sql`SELECT processing_state, processing_attempts, processing_error, processing_retry_at FROM articles WHERE id=${id}`;
  assert.equal(current!.processing_state, "blocked");
  assert.equal(current!.processing_attempts, 0);
  assert.equal(current!.processing_error, null);
  assert.equal(current!.processing_retry_at, null);
});


// Failure mode: archive analysis finishes but skips the new required grouping confirmation forever.
test("historical analysis queues a free identity confirmation behind live news", async () => {
  const id = await article("historical-confirmation");
  await sql`UPDATE articles SET published_at=now()-interval '30 days',backfill=true WHERE id=${id}`;
  original = false;
  refuseScore = false;
  await processArticle(id);
  const [job] = await sql`SELECT data,priority FROM pgboss.job WHERE name=${QUEUES.group} AND data->>'articleId'=${id} AND state='created'`;
  assert.ok(job, "history must receive a completed identity decision too");
  assert.equal(job!.priority, -2);
  const hits = provider.hits();
  assert.equal((await groupArticle(id)).verdict, "historical");
  assert.equal(provider.hits(), hits, "historical grouping calls no model");
  const [a] = await sql`SELECT grouping_status FROM articles WHERE id=${id}`;
  assert.equal(a!.grouping_status, "complete");
});
