// Run separately with node --test-global-setup=tests/databases.ts --import ./tests/databases.ts --test tests/bench/story-read.ts.
// The normal runner creates a separate database copy and a fresh temporary image cache for this process.
import "../setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { sql, closeDb } from "@aihot/backend/db";
import { buildApp } from "../../apps/api/src/app.ts";
import { stopBoss } from "@aihot/backend/jobs/queue";

const url = new URL(process.env.DATABASE_URL!);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && /_f\d+_(test|ci)$/.test(url.pathname),
  "requires a local disposable test runner copy");

async function fixture(count: number) {
  const uid = randomUUID();
  const [story] = await sql`INSERT INTO stories(public_id, title, first_report_at)
    VALUES (${uid}, ${`测试事件 ${count}`}, now() - interval '1 day') RETURNING id`;
  const source = `fixture-${count}`;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at)
    VALUES (${source},'本地模拟报道','rss','T2','editorial','2100-01-01')`;
  for (let i = 0; i < 5; i++) {
    const [fact] = await sql`INSERT INTO facts(public_id,story_id,title)
      VALUES (${randomUUID()},${story!.id},${`测试进展 ${i}`}) RETURNING id`;
    await sql`WITH a AS (
      INSERT INTO articles(id,source_id,identity_key,url,title,timeline_at,discovered_at,published_at)
      SELECT ${source}||'-'||n, ${source}, ${source}||'-id-'||n, 'https://example.invalid/'||${source}||'/'||n,'报道 '||n,
        now() - n * interval '1 minute',now() - n * interval '1 minute',now() - n * interval '1 minute'
      FROM generate_series(${i + 1}::int,${count}::int,5) n RETURNING *
    ), p AS (
      INSERT INTO publications (article_id,source_id,title,summary,url,channel,timeline_at,discovered_at,published_at,sort_at,story_id,fact_id,selected,eligible,visible_after)
      SELECT id, source_id,title,title||repeat('用于本地测量的模拟摘要。',25),url,'news',timeline_at,discovered_at,published_at,timeline_at,
        ${story!.id},${fact!.id},id=${source + "-" + (i+1)},true,discovered_at FROM a RETURNING *
    ) INSERT INTO fact_articles(fact_id,article_id,role) SELECT fact_id,article_id,'report' FROM p`;
  }
  return uid;
}

test("story detail, poster and conditional requests", async t => {
  const app = await buildApp();
  t.after(async () => { await app.close(); await stopBoss(); await closeDb(); });
  await app.ready();
  let queries = 0, rows = 0, chainIds = 0;
  // Count PostgreSQL statements and rows actually sent to the application, not physical disk pages.
  const instrumentation = sql.options as unknown as { debug: () => void; transform: { row: { from: (r: unknown) => unknown } } };
  instrumentation.debug = () => { queries++; };
  instrumentation.transform.row.from = row => {
    rows++;
    const chain = (row as { chain?: unknown[] }).chain;
    if (Array.isArray(chain)) chainIds += chain.length;
    return row;
  };
  for (const count of [100,500,1000]) {
    const id = await fixture(count);
    for (const [kind, path] of [["detail", `/api/site/stories/${id}`], ["poster", `/og/posters/stories/${id}.png`]] as const) {
      let tag = "";
      for (const mode of ["cold", "warm", "conditional"] as const) {
        const times: number[] = [];
        let bytes = 0, hits = 0;
        rows = queries = 0;
        for (let i = 0; i < (mode === "cold" ? 1 : 20); i++) {
          const start = performance.now();
          const response = await app.inject({ method: "GET", url: path, headers: mode === "conditional" ? { "if-none-match": tag } : {} });
          times.push(performance.now() - start);
          assert.equal(response.statusCode, mode === "conditional" ? 304 : 200);
          if (mode === "conditional") hits++;
          else {
            assert.ok(response.headers.etag);
            tag = String(response.headers.etag);
            if (kind === "detail") {
              assert.equal(response.json().reportCount, count);
              assert.equal(response.json().timeline.length, 100);
            }
          }
          bytes += response.rawPayload.byteLength;
        }
        assert.ok(queries && rows);
        times.sort((a,b) => a-b);
        const n = times.length;
        const percentile = (p: number) => Number(times[Math.ceil(n*p)-1]!.toFixed(2));
        console.log(JSON.stringify({kind,count,mode,n,p50:percentile(.5),p95:percentile(.95),
          queries:queries/n,rows:rows/n,bytes:bytes/n,hits,maxRSSKiB:process.resourceUsage().maxRSS}));
      }
    }
  }
  // Worst case for transporting evidence: one unseated fact, every source adds something.
  // The reader must keep the whole chain, but the SQL result need not send it once for each source.
  const count = 250;
  const uid = randomUUID();
  const [story] = await sql`INSERT INTO stories(public_id,title,first_report_at) VALUES (${uid},'多信源进展',now()) RETURNING id`;
  const [fact] = await sql`INSERT INTO facts(public_id,story_id,title) VALUES (${randomUUID()},${story!.id},'重要补充') RETURNING id`;
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at)
    SELECT 'mixed-'||n,'测试信源 '||n,'rss','T2','editorial','2100-01-01' FROM generate_series(1,${count}::int) n`;
  await sql`WITH a AS (
    INSERT INTO articles(id,source_id,identity_key,url,title,timeline_at,discovered_at,published_at)
    SELECT 'mixed-'||n, 'mixed-'||n, 'mixed-'||n, 'https://example.invalid/mixed/'||n,'补充 '||n,
      now()-n*interval '1 minute',now(),now()-n*interval '1 minute'
    FROM generate_series(1,${count}::int) n RETURNING *
  ), p AS (
    INSERT INTO publications(article_id,source_id,title,summary,url,channel,timeline_at,discovered_at,published_at,sort_at,story_id,fact_id,selected,eligible,visible_after)
    SELECT id,source_id,title,title,url,'news',timeline_at,discovered_at,published_at,timeline_at,
      ${story!.id},${fact!.id},false,true,discovered_at FROM a RETURNING *
  ) INSERT INTO fact_articles(fact_id,article_id,role,fuller_source) SELECT fact_id,article_id,'report',true FROM p`;
  rows = queries = chainIds = 0;
  const start = performance.now();
  const response = await app.inject({ method: "GET", url: `/api/site/stories/${uid}` });
  assert.equal(response.statusCode, 200);
  const data = response.json();
  assert.equal(data.reportCount, count);
  assert.equal(data.developments[0].chain.length, count - 1);
  console.log(JSON.stringify({kind:"multi-source",count,chainIds,rows,queries,ms:performance.now()-start}));
  assert.ok(chainIds <= count, "an evidence id is transferred at most once for the fact");
});
