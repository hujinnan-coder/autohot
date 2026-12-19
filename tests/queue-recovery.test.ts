import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { after, test, type TestContext } from "node:test";
import postgres from "postgres";
import { config } from "@aihot/backend/config";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { getBoss, enqueue, QUEUES, recordRun, stopBoss } from "@aihot/backend/jobs/queue";

import { closeDb, sql } from "@aihot/backend/db";
import { closeInterruptedRuns, runOwner } from "@aihot/backend/jobs/runs";
import { acquireWorkerInstance, type LockLoss } from "@aihot/backend/operations/instance";
import { BudgetExceededError } from "@aihot/backend/providers/receipts";
import { publishArticle } from "@aihot/backend/publication/publish";

after(async () => { await stopBoss(); await closeDb(); });

test("a worker lock excludes a second database session until released", async () => {
  const options = { key: `worker-${tag()}`, waitMs: 0 };
  const first = await acquireWorkerInstance(options);
  try {
    await assert.rejects(acquireWorkerInstance(options), /another worker is running.*0 seconds/i);
  } finally {
    await first.release();
  }
  const third = await acquireWorkerInstance(options);
  await third.release();
});

/** The backend holding the given worker lock in this database; null when nobody does (advisory locks are per database). */
async function lockHolder(key: string): Promise<number | null> {
  const [row] = await sql`SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted
    AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND classid = ((hashtext(${key})::bigint >> 32) & 4294967295)::oid
    AND objid = (hashtext(${key})::bigint & 4294967295)::oid AND objsubid = 1`;
  return row?.pid ?? null;
}

/** What the other sessions of this database are doing, for the message when a worker does not do what was expected. */
async function sessions(): Promise<string> {
  const rows = await sql`
    SELECT pid, application_name, state, wait_event_type, wait_event, round(extract(epoch FROM now() - state_change))::int AS for_s, left(query, 70) AS query
    FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() ORDER BY pid`;
  return rows.map((row) => `${row.pid} ${row.application_name || "-"} ${row.state} ${row.wait_event_type ?? ""}/${row.wait_event ?? ""} ${row.for_s}s ${row.query ?? ""}`).join("\n");
}

/** Whether this process can pause the lock's backend: only a database running on this machine has it in reach. */
function pausable(pid: number): boolean {
  try {
    const command = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    const database = decodeURIComponent(new URL(config.databaseUrl).pathname.slice(1));
    return /^\s*postgres:/i.test(command) && command.includes(` ${database} `);
  } catch {
    return false;
  }
}

test("the worker refuses a pool of a single connection at once", async () => {
  const max = sql.options.max;
  sql.options.max = 1;
  try {
    await assert.rejects(acquireWorkerInstance({ key: `worker-pool-${tag()}`, waitMs: 0 }), /DATABASE_POOL_MAX is 1; the worker needs at least 2/);
  } finally {
    sql.options.max = max;
  }
});

test("a lock session the database ends is reported lost at once, and the lock is free again", async () => {
  const key = `worker-lost-${tag()}`;
  const instance = await acquireWorkerInstance({ key, waitMs: 0, checkIntervalMs: 50, checkTimeoutMs: 2_000 });
  let lost: LockLoss | undefined;
  void instance.lost.then((loss) => { lost = loss; });
  const holder = await lockHolder(key);
  assert.ok(holder, "the instance holds the lock");
  await delay(250);
  assert.equal(lost, undefined, "an intact session passes its checks");
  assert.ok((await sql`SELECT pg_terminate_backend(${holder}) AS terminated`)[0]?.terminated);
  const reported = await Promise.race([instance.lost, delay(2_000).then(() => null)]);
  assert.equal(reported?.reason, "closed");
  assert.equal(await lockHolder(key), null, "the lock went with its session");
  const released = instance.release();
  assert.equal(instance.release(), released, "release of a closed session is idempotent");
  await released;
  const next = await acquireWorkerInstance({ key, waitMs: 0 });
  await next.release();
});

test("a release reports no loss", async () => {
  const key = `worker-release-${tag()}`;
  const instance = await acquireWorkerInstance({ key, waitMs: 0, checkIntervalMs: 20, checkTimeoutMs: 2_000 });
  let lost = false;
  void instance.lost.then(() => { lost = true; });
  await delay(150);
  await Promise.all([instance.release(), instance.release()]);
  assert.equal(await lockHolder(key), null, "released once, by whichever call");
  await delay(150);
  assert.equal(lost, false, "closing the session at release is not a loss");
});

test("a lock session that stops answering is given up on its check's timeout", async (t) => {
  const key = `worker-silent-${tag()}`;
  const instance = await acquireWorkerInstance({ key, waitMs: 0, checkIntervalMs: 100, checkTimeoutMs: 500 });
  const holder = await lockHolder(key);
  if (!holder || !pausable(holder)) {
    await instance.release();
    t.skip("the lock's backend is not a process of this machine");
    return;
  }
  t.after(() => { try { process.kill(holder, "SIGCONT"); } catch { /* already gone */ } });
  process.kill(holder, "SIGSTOP");
  const paused = performance.now();
  const reported = await Promise.race([instance.lost, delay(5_000).then(() => null)]);
  const afterMs = performance.now() - paused;
  assert.equal(reported?.reason, "timeout");
  assert.ok(afterMs >= 450 && afterMs < 4_000, `reported ${Math.round(afterMs)} ms after the backend fell silent`);
  const releasing = performance.now();
  await instance.release();
  assert.ok(performance.now() - releasing < 1_000, "nothing waits on the silent session");
  process.kill(holder, "SIGCONT");
  const deadline = performance.now() + 5_000;
  while ((await lockHolder(key)) !== null && performance.now() < deadline) await delay(50);
  assert.equal(await lockHolder(key), null, "the session ended with its connection once the backend ran again");
});

test("a release while a check waits on a silent session neither hangs nor reports a loss", async (t) => {
  const key = `worker-overlap-${tag()}`;
  const instance = await acquireWorkerInstance({ key, waitMs: 0, checkIntervalMs: 100, checkTimeoutMs: 400 });
  const holder = await lockHolder(key);
  if (!holder || !pausable(holder)) {
    await instance.release();
    t.skip("the lock's backend is not a process of this machine");
    return;
  }
  t.after(() => { try { process.kill(holder, "SIGCONT"); } catch { /* already gone */ } });
  process.kill(holder, "SIGSTOP");
  await delay(300); // one check has gone out and is waiting on the paused backend
  let lost = false;
  void instance.lost.then(() => { lost = true; });
  const started = performance.now();
  await instance.release();
  assert.ok(performance.now() - started < 1_500, "the release gives up on the pending check, not on the session");
  assert.equal(lost, false, "a check that times out after the release began is no loss");
  process.kill(holder, "SIGCONT");
  const deadline = performance.now() + 5_000;
  while ((await lockHolder(key)) !== null && performance.now() < deadline) await delay(50);
  assert.equal(await lockHolder(key), null);
});

test("an array-valued schedule result keeps its owner without adding a false result row", async () => {
  const job = `balances-${tag()}`;
  const result = [{ service: "provider", balance: 100, ok: true, low: false }];
  assert.deepEqual(await recordRun(job, async () => result), result);
  const [row] = await sql`SELECT status,detail FROM job_runs WHERE job=${job}`;
  assert.equal(row!.status, "ok");
  assert.deepEqual(row!.detail, { result, owner: await runOwner() });
});

test("a run stopped by a paid-call budget is recorded as skipped, not failed", async () => {
  const job = `budget-${tag()}`;
  await assert.rejects(recordRun(job, async () => { throw new BudgetExceededError("socialdata", "hour", 600); }), /Budget/);
  const [skipped] = await sql`SELECT status,error FROM job_runs WHERE job=${job}`;
  assert.equal(skipped!.status, "skipped", "a budget pause is not a failure");
  assert.match(String(skipped!.error), /Budget/);
  const failedJob = `${job}-failed`;
  await assert.rejects(recordRun(failedJob, async () => { throw new Error("real failure"); }), /real failure/);
  const [failed] = await sql`SELECT status FROM job_runs WHERE job=${failedJob}`;
  assert.equal(failed!.status, "failed", "other errors still fail");
  await sql`DELETE FROM job_runs WHERE job IN (${job}, ${failedJob})`;
});

test("recovery closes a killed process's runs, preserves live and foreign owners and retains evidence", { skip: !["linux", "darwin"].includes(process.platform) }, async (t) => {
  const timezone = process.env.TZ;
  process.env.TZ = "Pacific/Honolulu";
  t.after(() => { if (timezone === undefined) delete process.env.TZ; else process.env.TZ = timezone; });
  const id = `owner-${tag()}`;
  const server = http.createServer(() => {});
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await sql`INSERT INTO sources(id,name,kind,config) VALUES(${id},${id},'rss',${sql.json({ feedUrl: `http://127.0.0.1:${port}/feed` })})`;
  const script = `
    import { config } from '@aihot/backend/config';
    import { sql } from '@aihot/backend/db';
    import { recordRun } from '@aihot/backend/jobs/queue';
    import { collectSource } from '@aihot/backend/sources/collect';
    config.allowPrivateNetworkFetch = true;
    const id = process.argv[1];
    const pending = recordRun(id, () => collectSource(id));
    const check = setInterval(async () => {
      const rows = await sql\`SELECT id FROM fetch_runs WHERE source_id = \${id}\`;
      if (rows.length) { clearInterval(check); process.send('started'); }
    }, 10);
    await pending;
  `;
  let output = "";
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, id], { env: { ...process.env, TZ: "UTC" }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const exited = childExit(t, child, () => output);
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", data => { output += data; });
  try {
    await Promise.race([once(child, "message"), exited().then(() => { throw new Error(`owner child exited: ${output}`); })]);
    const [running] = await sql`SELECT detail FROM job_runs WHERE job = ${id}`;
    assert.equal(running!.detail.owner.pid, child.pid);
    assert.equal(running!.detail.owner.host, (await runOwner()).host);
    await closeInterruptedRuns();
    assert.equal((await sql`SELECT status FROM job_runs WHERE job=${id}`)[0]!.status, "running");
    assert.equal((await sql`SELECT status FROM fetch_runs WHERE source_id=${id}`)[0]!.status, "running");
    child.kill("SIGKILL");
    await exited();
    const owner = await runOwner();
    const [foreign] = await sql`INSERT INTO job_runs(job,detail) VALUES(${id + "-foreign"},${sql.json({ owner: { ...owner, host: "another-host" } })}) RETURNING id`;
    const [unknown] = await sql`INSERT INTO job_runs(job) VALUES(${id + "-unknown"}) RETURNING id`;
    const [reused] = await sql`INSERT INTO job_runs(job,detail) VALUES(${id + "-reused"},${sql.json({ owner: { ...owner, birth: "previous-process" } })}) RETURNING id`;
    const [finished] = await sql`INSERT INTO job_runs(job,status,finished_at,detail) VALUES(${id + "-done"},'ok',now(),${sql.json(running!.detail)}) RETURNING id`;
    assert.deepEqual(await closeInterruptedRuns(), { jobs: 2, fetches: 1 });
    for (const table of ["job_runs", "fetch_runs"]) {
      const rows = await sql`SELECT * FROM ${sql(table)} WHERE ${table === "job_runs" ? sql`job = ${id}` : sql`source_id = ${id}`}`;
      assert.equal(rows[0]!.status, "skipped");
      assert.ok(rows[0]!.finished_at);
      assert.equal(rows[0]!.detail.owner.pid, child.pid);
      const [audit] = await sql`SELECT before,after FROM audit_log WHERE action='run.interrupted' AND subject=${`${table}:${rows[0]!.id}`}`;
      assert.equal(audit!.before.status, "running");
      assert.equal(audit!.after.status, "skipped");
      assert.equal(audit!.before.detail.owner.pid, child.pid);
    }
    const unchanged = await sql`SELECT id,status FROM job_runs WHERE id IN ${sql([foreign!.id,unknown!.id,reused!.id,finished!.id])} ORDER BY id`;
    assert.deepEqual(unchanged.map(row => row.status), ["running", "running", "skipped", "ok"]);
    assert.deepEqual(await closeInterruptedRuns(), { jobs: 0, fetches: 0 });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("a failed first database connection does not poison all later queue requests", async () => {
  const original = config.databaseUrl;
  const missing = new URL(original);
  missing.pathname = "/aihot_missing_queue_recovery_test";
  config.databaseUrl = missing.toString();
  try {
    await assert.rejects(getBoss(), /does not exist/);
  } finally {
    config.databaseUrl = original;
  }
  const boss = await getBoss();
  const id = await enqueue(QUEUES.analyze, { articleId: "recovered" });
  assert.ok(id);
  assert.equal((await boss.getJobById<{ articleId: string }>(QUEUES.analyze, id))?.data.articleId, "recovered");
});

// API or inspection clients must not steal cron forwarding; only the designated worker dispatches.
test('ordinary clients leave timer dispatch to the designated worker', async () => {
  const boss = await getBoss();
  await boss.createQueue('ownership.target');
  await boss.createQueue('__pgboss__send-it');
  const id = await boss.send('__pgboss__send-it', { name: 'ownership.target', key: '', data: {}, options: {} });
  assert.ok(id);
  await new Promise(resolve => setTimeout(resolve, 6500));
  assert.equal((await sql`SELECT state FROM pgboss.job WHERE id=${id}`)[0]!.state, 'created');
  assert.equal((await sql`SELECT count(*)::int AS count FROM pgboss.job WHERE name='ownership.target'`)[0]!.count, 0);
  await stopBoss();
  await getBoss({ supervise: true });
  const deadline = Date.now() + 12000;
  while ((await sql`SELECT count(*)::int AS count FROM pgboss.job WHERE name='ownership.target'`)[0]!.count === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal((await sql`SELECT count(*)::int AS count FROM pgboss.job WHERE name='ownership.target'`)[0]!.count, 1);
});

type LogLine = Record<string, unknown> & { msg: string };

/** Register cleanup as soon as the child is spawned, and bound each wait for its exit. */
function childExit(t: TestContext, child: ChildProcess, output: () => string) {
  const closed = once(child, "close");
  void closed.catch(() => {}); // A spawn error can arrive before the test starts waiting for exit.
  async function exited() {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`child did not exit within 60 seconds:\n${output()}`)), 60_000);
    });
    try {
      return await Promise.race([closed, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited();
  });
  return exited;
}

/** The real worker entry as a child process on this file's database, its log lines collected. */
function startWorker(t: TestContext) {
  const lines: LogLine[] = [];
  const other: string[] = [];
  const output = () => [...other, ...lines.map((line) => JSON.stringify(line))].join("\n");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    COLLECT_ENABLED: "false",
    MODEL_CALLS_ENABLED: "false",
    FEISHU_CONTENT_PUSH_ENABLED: "false",
    FEISHU_INTERNAL_ENABLED: "false",
    DINGTALK_CONTENT_PUSH_ENABLED: "false",
    INDEXNOW_SUBMIT_ENABLED: "false",
    BAIDU_PUSH_ENABLED: "false",
    PROVIDER_BALANCE_ENABLED: "false",
    READER_MAIL_ENABLED: "false",
  };
  for (const key of ["SECRET_ID", "SECRET_KEY", "BUCKET", "REGION", "DOMAIN"]) delete env[`DB_BACKUP_STORE_${key}`];
  const child = spawn(process.execPath, ["apps/worker/src/main.ts"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = childExit(t, child, output);
  for (const stream of [child.stdout!, child.stderr!]) {
    let rest = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      const parts = (rest + chunk).split("\n");
      rest = parts.pop()!;
      for (const part of parts) {
        try { lines.push(JSON.parse(part)); } catch { other.push(part); }
      }
    });
    stream.on("end", () => { if (rest) other.push(rest); });
  }
  return {
    child,
    lines,
    exited,
    output,
    count: (msg: string) => lines.filter((line) => line.msg === msg).length,
    /** Resolves once a logged line matches; a worker that exits first, or stays silent, fails the test with its output. */
    until: async (predicate: (line: LogLine) => boolean, ms = 30_000) => {
      const deadline = Date.now() + ms;
      while (!lines.some(predicate)) {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error(`the worker exited before it logged the expected line:\n${output()}`);
        if (Date.now() > deadline) throw new Error(`the worker did not log the expected line in time:\n${output()}\nsessions:\n${await sessions()}`);
        await delay(50);
      }
    },
  };
}

/** Resolves once the worker logs that it holds the lock, to the database session it holds the lock on. */
async function holding(worker: ReturnType<typeof startWorker>): Promise<number> {
  await worker.until((line) => line.msg === "instance lock acquired");
  return Number(worker.lines.find((line) => line.msg === "instance lock acquired")?.session);
}

test("a worker whose lock session ends stops with the lock-lost status, and only then can another start", async (t) => {
  const first = startWorker(t);
  // Started together, either worker may win the lock: the first is up and holding it before the second exists.
  const holder = await holding(first);
  assert.equal(await lockHolder("worker_instance"), holder);
  await first.until((line) => line.msg === "worker started");
  const second = startWorker(t);
  await second.until((line) => line.msg === "another worker is running, waiting for it to exit");
  assert.ok(!second.lines.some((line) => line.msg === "instance lock acquired"), "the second waits while the first holds the lock");
  await sql`SELECT pg_terminate_backend(${holder})`;
  assert.deepEqual(await first.exited(), [75, null], first.output());
  assert.ok(first.lines.some((line) => line.msg === "worker lost its instance lock" && line.reason === "closed"));
  assert.equal(first.count("worker stopping"), 1);
  assert.equal(first.count("worker stopped"), 1);
  assert.equal(first.lines.find((line) => line.msg === "worker stopping")?.cause, "instance lock lost: closed");
  const next = await holding(second);
  assert.ok(next !== holder, "the second worker now holds the lock on a session of its own");
  await second.until((line) => line.msg === "worker started", 60_000);
  second.child.kill("SIGTERM");
  assert.deepEqual(await second.exited(), [0, null], second.output());
  assert.ok(!second.lines.some((line) => /lost/.test(line.msg)), "a normal stop is not a lost lock");
  assert.equal(await lockHolder("worker_instance"), null);
});

// Only this file's database, process and advisory-lock session. Leave the heartbeat row locked
// throughout shutdown so the child cannot rely on a database response to meet its deadline.
test("a permanently blocked heartbeat cannot hold a worker past its lock-loss deadline", async (t) => {
  const worker = startWorker(t);
  const holder = await holding(worker);
  await worker.until(line => line.msg === "worker started");
  const blocker = postgres(config.databaseUrl, { max: 1, connect_timeout: 10, onnotice: () => {} });
  try {
    await blocker`BEGIN`;
    await blocker`LOCK TABLE settings IN SHARE MODE`;
    assert.ok((await sql`SELECT pg_terminate_backend(${holder}) AS terminated`)[0]?.terminated);
    assert.deepEqual(await worker.exited(), [75, null], worker.output());
    assert.ok(worker.lines.some(line => line.msg === "worker shutdown cut off" && line.stage === "heartbeat"), worker.output());
  } finally {
    await blocker.end({ timeout: 0 });
  }
});

test("repeated signals drain the worker once and it exits normally", async (t) => {
  const worker = startWorker(t);
  await worker.until((line) => line.msg === "worker started");
  for (const signal of ["SIGTERM", "SIGTERM", "SIGINT", "SIGTERM", "SIGINT"] as const) worker.child.kill(signal);
  assert.deepEqual(await worker.exited(), [0, null], worker.output());
  assert.equal(worker.count("worker stopping"), 1);
  assert.equal(worker.count("worker stopped"), 1);
  assert.ok(!worker.lines.some((line) => /lost/.test(line.msg)));
});

/** Publishing a live selection enqueues its notification through the real publication path. */
async function publishSelection(sourceId: string): Promise<string> {
  const key = tag();
  const { articleId } = await upsertMaterial({
    sourceId, url: `https://example.org/${key}`, title: `News ${key}`, bodyStatus: "none", via: "fetch", publishedAt: new Date(),
  });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, reason_zh, score, selected)
    VALUES (${articleId}, 1, 'rule', 'pass', 'new-car', ${`新闻 ${key}`}, '测试摘要', '推荐理由', 90, true)`;
  await sql`UPDATE articles SET grouping_status = 'complete', grouped_at = now(), selection_adds_value = true WHERE id = ${articleId}`;
  assert.equal((await publishArticle(articleId))?.selected, true);
  const [job] = await sql<{ id: string }[]>`SELECT id FROM pgboss.job WHERE name = ${QUEUES.notifySelected} AND data->>'articleId' = ${articleId}`;
  assert.ok(job, "publishing the selection enqueued its notification");
  return job.id;
}

async function notificationState(id: string): Promise<string | undefined> {
  const [job] = await sql<{ state: string }[]>`SELECT state FROM pgboss.job WHERE name = ${QUEUES.notifySelected} AND id = ${id}`;
  return job?.state;
}

async function waitForNotification(worker: ReturnType<typeof startWorker>, id: string, expected: "active" | "completed") {
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline) {
    if (await notificationState(id) === expected) {
      if (expected === "completed") return;
      // An active job may still be warming its share image. Wait until its write actually hits the lock.
      const waiting = await sql`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid)
        WHERE l.locktype = 'relation' AND l.relation = 'delivery_leases'::regclass AND NOT l.granted
        AND a.datname = current_database() AND a.query LIKE '%INSERT INTO delivery_leases%'`;
      if (waiting.length) return;
    }
    await delay(50);
  }
  assert.fail(`notification ${id} did not become ${expected}${expected === "active" ? " and block on delivery_leases" : ""}:\n${worker.output()}\n${await sessions()}`);
}

for (const signalFirst of [false, true]) {
  test(`lock loss ${signalFirst ? "during signal drain" : "before a signal"} stops a worker with a blocked notification`, async (t) => {
    const sourceId = `worker-notify-${tag()}`;
    await sql`INSERT INTO sources (id, name, kind, tier, participation_mode) VALUES (${sourceId}, 'Worker notifications', 'rss', 'T1', 'editorial')`;
    const first = startWorker(t);
    const holder = await holding(first);
    await first.until((line) => line.msg === "worker started");

    const locker = postgres(config.databaseUrl, { max: 1, connect_timeout: 10, onnotice: () => {} });
    try {
      await locker`BEGIN`;
      await locker`LOCK TABLE delivery_leases IN ACCESS EXCLUSIVE MODE`;
      const job = await publishSelection(sourceId);
      await waitForNotification(first, job, "active");
      if (signalFirst) {
        first.child.kill("SIGTERM");
        await first.until((line) => line.msg === "worker stopping");
      }

      const lostAt = performance.now();
      assert.ok((await sql`SELECT pg_terminate_backend(${holder}) AS terminated`)[0]?.terminated);
      assert.deepEqual(await first.exited(), [signalFirst ? 0 : 75, null], first.output());
      assert.ok(performance.now() - lostAt < 60_000, first.output());
      assert.equal(first.count("worker stopping"), 1, first.output());
      assert.equal(first.count("worker stopped"), 1, first.output());
      assert.equal(first.count("worker lost its instance lock"), 1, first.output());
      assert.equal(first.lines.find((line) => line.msg === "worker stopping")?.cause, signalFirst ? "SIGTERM" : "instance lock lost: closed");
      assert.doesNotMatch(first.output(), /UnhandledPromiseRejection|ERR_UNHANDLED_REJECTION|uncaughtException|worker shutdown failed/i);
      if (!signalFirst) assert.equal(await notificationState(job), "failed", first.output());
    } finally {
      await locker.end({ timeout: 0 });
    }

    const second = startWorker(t);
    assert.notEqual(await holding(second), holder);
    await second.until((line) => line.msg === "worker started");
    await waitForNotification(second, await publishSelection(sourceId), "completed");
    second.child.kill("SIGTERM");
    assert.deepEqual(await second.exited(), [0, null], second.output());
  });
}
