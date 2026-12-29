// Failure modes: a reader can reuse withdrawn text for more than six minutes; stale-while-revalidate
// extends that window; report images use the static brand lifetime; conditional reads restore it.
import { tag } from './setup.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { after, before, test } from 'node:test';
import { sql, closeDb } from '@aihot/backend/db';
import { stopBoss } from '@aihot/backend/jobs/queue';
import { latestHotRanking } from '@aihot/backend/publication/hot';
import { publishArticle } from '@aihot/backend/publication/publish';
import { upsertMaterial } from '@aihot/backend/content/materials';
import { buildApp } from '../apps/api/src/app.ts';
import { standby } from '@aihot/backend/lib/cache';

const app = await buildApp();
const T = tag();
let id: string;
before(async () => {
  // Found, published and released a minute ago: a rolling window that ends at the reader's clock holds it.
  const minuteAgo = new Date(Date.now()-60000);
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,site_fulltext,syndicate_fulltext)
    VALUES(${T},'Cache example','rss','T1','editorial',true,true)`;
  id = (await upsertMaterial({ sourceId:T, url:`https://example.com/${T}`,title:'公开缓存示例',
    bodyText:'允许公开的正文。'.repeat(50),bodyStatus:'ok',via:'fetch',publishedAt:minuteAgo,discoveredAt:minuteAgo })).articleId;
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,category,title_zh,summary_zh,score,selected)
    VALUES(${id},1,'rule','pass','new-car','公开缓存示例','公开缓存摘要',90,true)`;
  await publishArticle(id,{releasedAt:minuteAgo});
  for (const [kind,key] of [['daily','2099-10-04'],['weekly','2099-W40'],['monthly','2099-10']]) {
    const entry = {itemId:id,title:'公开缓存示例',summary:'公开缓存摘要'};
    const content = kind==='daily' ? {sections:[{label:'模型',items:[entry]}],flashes:[]}
      : {headline:'公开缓存示例',themes:[{heading:'模型',storyRefs:[entry]}]};
    await sql`INSERT INTO reports(kind,key,window_start,window_end,content,generated_at)
      VALUES(${kind!},${key!},now()-interval '1 day',now(),${sql.json(content)},now())`;
  }
});
after(async()=>{await app.close();await stopBoss();await closeDb();});

test('mutable content never authorizes a reader to reuse stale data beyond the withdrawal window',async(t)=>{
  const paths = ['/api/v1/agent','/openapi-v1.json','/api/v1/items','/api/v1/dailies','/api/v1/dailies/2099-10-04',
    '/api/v1/weeklies/2099-W40','/api/v1/monthlies/2099-10','/api/v1/selected/snapshot',
    '/api/v1/agent/daily/2099-10-04','/api/v1/agent/weekly/2099-W40',
    '/feed.xml','/feed/full.xml','/feed/all.xml','/feed/daily.xml','/feed/weekly.xml','/feed/monthly.xml',
    `/items/${id}/markdown`, `/og/items/${id}.png`, `/og/posters/${id}.png`,
    '/og/reports/daily/2099-10-04.png','/og/reports/weekly/2099-W40.png','/og/reports/monthly/2099-10.png'];
  const failures:string[]=[];
  for (const url of paths) {
    const response=await app.inject({method:'GET',url});
    assert.equal(response.statusCode,200,url);
    const responses=[response];
    if(response.headers.etag){
      // A VM's wall clock steps back when it syncs with its host (on the CI VMs by as much as 0.4 s).
      t.mock.timers.enable({apis:['Date'],now:Date.now()-1000});
      const conditional=await app.inject({method:'GET',url,headers:{'if-none-match':String(response.headers.etag)}});
      t.mock.timers.reset();
      assert.equal(conditional.statusCode,304,url);
      responses.push(conditional);
    }
    for(const r of responses){
      const cc=String(r.headers['cache-control']);
      const ttl=Number(cc.match(/(?:^|,)\s*max-age=(\d+)/)?.[1]??Infinity);
      const stale=Number(cc.match(/stale-while-revalidate=(\d+)/)?.[1]??0);
      if(ttl+stale>360) failures.push(`${url} ${r.statusCode}: ${cc}`);
    }
  }
  assert.deepEqual(failures,[], 'a cache purge cannot evict a reader\'s private HTTP cache');
});

test('near expiry, home visits share one background read without extending the answer they receive', async (t) => {
  const api = await buildApp();
  t.after(() => api.close());
  // The report was released a minute ago. Keep this test's timeline windows in the past
  // so a later test on the real clock never sees a snapshot from the future.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 45_000 });
  const home = () => api.inject('/api/site/timeline?cover=inline');
  const first = await home();
  assert.equal(first.statusCode, 200);
  assert.ok(first.body.includes(id));
  const deadline = first.headers['x-accel-expires'];
  const waiting = async () => {
    for (let i = 0; i < 200; i++) {
      const rows = await sql<{ pid: number }[]>`SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%hot_rankings%'`;
      if (rows.length) {
        assert.equal(rows.length, 1, 'only one ranking read for the whole burst');
        return rows[0]!.pid;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('no background read reached the locked ranking');
  };

  t.mock.timers.tick(11_000);
  await sql.begin(async tx => {
    await tx`LOCK TABLE hot_rankings IN ACCESS EXCLUSIVE MODE`;
    for (const hit of await Promise.all(Array.from({ length: 6 }, home))) {
      assert.equal(hit.body, first.body);
      assert.equal(hit.headers['x-accel-expires'], deadline);
      assert.equal(hit.headers['cache-control'], 'public, max-age=49, s-maxage=49');
    }
    // Signal delivery alone does not mean the shared read has finished cancelling.
    const pid = await waiting();
    const cancelled = assert.rejects(latestHotRanking(), { code: '57014' });
    await tx`SELECT pg_cancel_backend(${pid})`;
    await cancelled;
  });
  assert.equal((await home()).headers['x-accel-expires'], deadline, 'a failed refresh grants no new lifetime');
  t.mock.timers.tick(5_000);
  const next = await home();
  assert.equal(next.headers['cache-control'], 'public, max-age=60, s-maxage=60', 'a live read recovers at expiry');

  t.mock.timers.tick(11_000);
  assert.equal((await home()).headers['x-accel-expires'], next.headers['x-accel-expires']);
  for (let i = 0; i < 200; i++) {
    if ((await home()).headers['x-accel-expires'] !== next.headers['x-accel-expires']) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal((await home()).headers['cache-control'], 'public, max-age=60, s-maxage=60', 'a successful refresh publishes its own deadline');

  t.mock.timers.tick(11_000);
  try {
    await sql.begin(async tx => {
      await tx`LOCK TABLE hot_rankings IN ACCESS EXCLUSIVE MODE`;
      assert.equal((await home()).body, first.body);
      await waiting();
      await sql`UPDATE sources SET participation_mode = 'isolated' WHERE id = ${T}`;
      const blocked = await home();
      assert.equal(blocked.statusCode, 503);
      assert.equal(blocked.headers['cache-control'], 'no-store');
      assert.equal(blocked.headers['x-accel-expires'], undefined);
      assert.ok(!blocked.body.includes(id));
    });
  } finally {
    await sql`UPDATE sources SET participation_mode = 'editorial' WHERE id = ${T}`;
  }
});

test('public JSON and feeds gzip on request, keep the same bytes and never compress a 304', async () => {
  const minuteAgo = new Date(Date.now() - 60000);
  for (let i = 0; i < 8; i++) {
    const extra = (await upsertMaterial({ sourceId: T, url: `https://example.com/${T}-gzip-${i}`, title: `Gzip sample ${i}`,
      bodyText: '用于压缩测试的公开正文。'.repeat(60), bodyStatus: 'ok', via: 'fetch', publishedAt: minuteAgo, discoveredAt: minuteAgo })).articleId;
    await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,category,title_zh,summary_zh,score,selected)
      VALUES(${extra},1,'rule','pass','new-car',${`Gzip sample ${i}`},${'用于压缩测试的摘要。'.repeat(10)},90,true)`;
    await publishArticle(extra, { releasedAt: minuteAgo });
  }
  // limit=30 keeps this warm-up key apart from the home timeline lock test's default limit=20 below.
  for (const url of ['/api/site/timeline?limit=30', '/api/v1/items', '/feed.xml']) {
    const plain = await app.inject({ method: 'GET', url, headers: { 'accept-encoding': 'identity' } });
    assert.equal(plain.statusCode, 200, url);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.ok(Buffer.byteLength(plain.body) >= 1024, `${url}: body too small for gzip`);
    assert.match(String(plain.headers.vary), /Accept-Encoding/);

    const zipped = await app.inject({ method: 'GET', url, headers: { 'accept-encoding': 'gzip, deflate' } });
    assert.equal(zipped.statusCode, 200, url);
    assert.equal(zipped.headers['content-encoding'], 'gzip');
    assert.ok(gunzipSync(zipped.rawPayload).equals(plain.rawPayload), `${url}: gunzip differs from identity`);
    assert.equal(zipped.headers.etag, plain.headers.etag);

    const refused = await app.inject({ method: 'GET', url, headers: { 'accept-encoding': 'gzip;q=0, identity;q=1' } });
    assert.equal(refused.headers['content-encoding'], undefined);
    assert.ok(refused.rawPayload.equals(plain.rawPayload));

    const conditional = await app.inject({ method: 'GET', url, headers: { 'accept-encoding': 'gzip', 'if-none-match': String(zipped.headers.etag) } });
    assert.equal(conditional.statusCode, 304, url);
    assert.equal(conditional.headers['content-encoding'], undefined);
    assert.equal(conditional.rawPayload.length, 0);
    assert.equal(conditional.headers.etag, plain.headers.etag);
  }

  // Reusing the weak validator must not replay another request's snapshot time or page token.
  const snapshot = async (encoding: string) => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/selected/snapshot?limit=4', headers: { 'accept-encoding': encoding } });
    assert.equal(res.statusCode, 200);
    if (encoding === 'gzip') assert.equal(res.headers['content-encoding'], 'gzip');
    const body = encoding === 'gzip' ? JSON.parse(gunzipSync(res.rawPayload).toString()) : res.json();
    return { etag: res.headers.etag, asOf: body.asOf };
  };
  const first = await snapshot('gzip');
  const middle = await snapshot('identity');
  const last = await snapshot('gzip');
  assert.equal(first.etag, last.etag);
  assert.ok(last.asOf >= middle.asOf, 'a compressed snapshot must not go back in time');
});

test('report, story and hot responses share a one-minute deadline with the pages that read them', async (t) => {
  const publicId = randomUUID();
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at)
    VALUES (${publicId}, 'Cache example story', now(), now()) RETURNING id`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title)
    VALUES (${`fact-${publicId}`}, ${story!.id}, 'Cache example fact') RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${id}, 'report')`;

  const index = '/api/site/reports/daily';
  const latest = `${index}/latest-page`;
  const detail = `${index}/2099-10-04`;
  const storyUrl = `/api/site/stories/${publicId}`;
  const paths = [index, latest, detail, `${index}/navigation/2099-10-04`, `${index}/months/2099-10`, storyUrl, '/api/site/hot'];
  const withdrawnText = new Map([[index, '公开缓存示例'], [latest, '公开缓存摘要'], [detail, '公开缓存摘要'], [storyUrl, '公开缓存示例']]);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (const url of paths) {
    const response = await app.inject({ method: 'GET', url });
    assert.equal(response.statusCode, 200, url);
    const expiry = String(response.headers['x-accel-expires']);
    assert.match(expiry, /^@\d+$/, url);
    const seconds = Number(expiry.slice(1)) - Math.floor(Date.now() / 1000);
    assert.ok(seconds > 0 && seconds <= 61, `${url}: ${seconds}s`);
    const text = withdrawnText.get(url);
    if (text) assert.ok(response.body.includes(text), url);
  }

  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${id}`;
  t.mock.timers.tick(61_000);
  for (const [url, text] of withdrawnText) {
    const response = await app.inject({ method: 'GET', url });
    assert.equal(response.statusCode, url === storyUrl ? 404 : 200, url);
    assert.ok(!response.body.includes(text), `${url} still shows withdrawn content`);
  }
  for (const url of [`${index}/1900-01-01`, storyUrl]) {
    const response = await app.inject({ method: 'GET', url });
    assert.equal(response.statusCode, 404, url);
    assert.equal(response.headers['cache-control'], 'no-store', url);
    assert.equal(response.headers['x-accel-expires'], undefined, url);
  }
});

test('the last answer covers a read that fails or is slow for a while; a hung read never holds its key', async (t) => {
  let answer = 'first';
  let hold = false;
  let release: { ok: (value: string) => void; fail: (error: Error) => void } | null = null;
  const calls: string[] = [];
  const failures: Error[] = [];
  const read = standby((key: string) => key, (key: string) => {
    calls.push(key);
    if (!hold) return Promise.resolve(answer);
    return new Promise<string>((resolve, reject) => { release = { ok: resolve, fail: reject }; });
  }, { maxKeys: 40, waitMs: 30, giveUpMs: 500, maxAgeMs: 300_000, onFailure: (error) => failures.push(error as Error) });

  // Before the first answer there is nothing to fall back on: the reader waits, then gets the error.
  hold = true;
  let settled = false;
  const cold = read('home').finally(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(settled, false, 'a reader without a previous answer waits for the read');
  release!.fail(new Error('database down'));
  await assert.rejects(cold, /database down/);
  assert.deepEqual(failures.map((e) => e.message), ['database down']);

  hold = false;
  assert.deepEqual(await read('home'), { value: 'first', stale: false });

  // A slow read: once the reader has waited `waitMs` it takes the last answer, marked stale; readers that overlap share the read.
  hold = true;
  const started = calls.length;
  assert.deepEqual(await read('home'), { value: 'first', stale: true });
  assert.deepEqual(await read('home'), { value: 'first', stale: true });
  assert.equal(calls.length, started + 1, 'readers that overlap share the slow read');
  release!.ok('second');
  await new Promise((resolve) => setImmediate(resolve));
  const next = read('home');
  assert.deepEqual(await next, { value: 'second', stale: true }, 'a slow read that ends well replaces the kept answer');

  // A failed read: the last answer again, at once, and the failure is reported.
  const failing = read('home');
  release!.fail(new Error('database down'));
  assert.deepEqual(await failing, { value: 'second', stale: true });
  assert.deepEqual(failures.map((e) => e.message), ['database down', 'database down']);
  hold = false;

  // Past `maxAgeMs` the last answer covers nothing: the reader gets the error again.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 300_001 });
  hold = true;
  const aged = read('home');
  await new Promise((resolve) => setImmediate(resolve));
  release!.fail(new Error('database down'));
  await assert.rejects(aged, /database down/);
  t.mock.timers.reset();
  assert.deepEqual(failures.map((e) => e.message), ['database down', 'database down', 'database down']);
  hold = false;
  assert.deepEqual(await read('home'), { value: 'first', stale: false });

  // A read that never ends counts as failed once `giveUpMs` passes, and no longer holds the key.
  hold = true;
  assert.deepEqual(await read('home'), { value: 'first', stale: true });
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(failures.at(-1)?.message, 'read gave nothing within 500 ms');
  hold = false;
  const hung = calls.length;
  assert.deepEqual(await read('home'), { value: 'first', stale: false });
  assert.equal(calls.length, hung + 1, 'the next reader starts a read of its own');
});

test('the home timeline answers with its previous answer while its read is slow or fails, where no cache keeps it', async () => {
  const home = async () => {
    const response = await app.inject({ method: 'GET', url: '/api/site/timeline' });
    return { status: response.statusCode, cache: String(response.headers['cache-control']), expires: response.headers['x-accel-expires'],
      warning: response.headers.warning, body: response.body };
  };
  // A selected report on the page: the read only reaches the database while there is something to list.
  const minuteAgo = new Date(Date.now()-60000);
  const listed = (await upsertMaterial({ sourceId:T, url:`https://example.com/${T}-listed`,title:'Home timeline example',
    bodyText:'Home timeline example body. '.repeat(50),bodyStatus:'ok',via:'fetch',publishedAt:minuteAgo,discoveredAt:minuteAgo })).articleId;
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,category,title_zh,summary_zh,score,selected)
    VALUES(${listed},1,'rule','pass','new-car','Home timeline example','Home timeline example summary',90,true)`;
  await publishArticle(listed,{releasedAt:minuteAgo});
  // Health checks must not wait for a locked table. The first visit can join the warm read.
  const started = await buildApp({ warmHome: true });
  try {
    await sql.begin(async tx => {
      await tx`LOCK TABLE publications IN ACCESS EXCLUSIVE MODE`;
      await started.ready();
    });
    const initial = await started.inject('/api/site/timeline?cover=inline');
    assert.equal(initial.statusCode, 200);
    // A crawler burst can occupy the entire pool with event reads. A cached document
    // must still be checked and returned before any of those connections is released.
    const busy = await Promise.all(Array.from({ length: sql.options.max }, () => sql.reserve()));
    try {
      const hit = await Promise.race([
        started.inject('/api/site/timeline?cover=inline'),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('blocked on the main pool')), 2000).unref()),
      ]);
      assert.equal(hit.statusCode, 200);
      assert.equal(hit.body, initial.body);
    } finally {
      for (const connection of busy) connection.release();
    }
    await sql.begin(async tx => {
      await tx`LOCK TABLE publications IN ACCESS EXCLUSIVE MODE`;
      const document = await started.inject('/api/site/timeline?cover=inline');
      assert.equal(document.statusCode, 200);
      assert.equal(document.headers['x-accel-expires'], initial.headers['x-accel-expires']);
      assert.equal(document.body, initial.body);
      const first = await started.inject('/api/site/timeline');
      assert.equal(first.statusCode, 200);
      assert.equal(first.headers['cache-control'], 'no-store');
      assert.ok(first.body.includes(listed));
    });
    await started.inject('/api/site/timeline');
  } finally {
    await started.close();
  }
  // A replacement process can serve its first request even before its own read finishes.
  const replacement = await buildApp({ warmHome: true });
  try {
    await sql.begin(async tx => {
      await tx`LOCK TABLE publications IN ACCESS EXCLUSIVE MODE`;
      await replacement.ready();
      const response = await replacement.inject('/api/site/timeline?cover=inline');
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.ok(response.body.includes(listed));
    });
  } finally {
    await replacement.close();
  }
  const fresh = await home();
  assert.equal(fresh.status, 200);
  assert.equal(fresh.cache, 'public, max-age=60, s-maxage=60');
  assert.ok(fresh.body.includes(listed), 'the page lists the report');
  assert.match(String(fresh.expires), /^@\d+$/);

  // A reader waiting on a lock stands for a database that answers slowly, a terminated one for one that fails.
  const holder = await sql.reserve();
  const readers = async (waiting: boolean) => {
    for (let i = 0; i < 500; i += 1) {
      const [{ n }] = await sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (waiting ? n > 0 : n === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(waiting ? 'no reader reached the lock' : 'a reader is still waiting');
  };
  const kept = (answer: Awaited<ReturnType<typeof home>>) => {
    assert.equal(answer.status, 200);
    assert.equal(answer.cache, 'no-store');
    assert.equal(answer.expires, undefined);
    assert.equal(answer.warning, '110 - "Response is stale"');
    assert.equal(answer.body, fresh.body, 'the previous answer, as it was');
  };
  try {
    await holder`BEGIN`;
    await holder`LOCK TABLE publications IN ACCESS EXCLUSIVE MODE`;
    const slow = home();
    await readers(true);
    kept(await slow);
    const failing = home();
    await readers(true);
    await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    kept(await failing);
  } finally {
    await holder`ROLLBACK`;
    holder.release();
  }
  const back = await home();
  assert.equal(back.status, 200);
  assert.equal(back.cache, 'public, max-age=60, s-maxage=60');
  assert.equal(back.warning, undefined);
  await sql`UPDATE sources SET participation_mode='isolated' WHERE id=${T}`;
  try {
    await sql.begin(async tx => {
      await tx`LOCK TABLE publications IN ACCESS EXCLUSIVE MODE`;
      const blocked = await app.inject('/api/site/timeline?cover=inline');
      assert.equal(blocked.statusCode, 503);
      assert.equal(blocked.body.includes(listed), false);
    });
  } finally {
    await sql`UPDATE sources SET participation_mode='editorial' WHERE id=${T}`;
  }
});

test('standby discards the least recently refreshed key at capacity', async () => {
  // A separate per-test cache with an in-memory upstream. No timers need to fire.
  let up = true;
  const read = standby((key: string) => key, async (key: string) => {
    if (!up) throw new Error('unavailable');
    return key;
  }, { maxKeys: 2, waitMs: 20, giveUpMs: 2000, maxAgeMs: 300_000, onFailure: () => {} });
  for (const key of ['first', 'second', 'first', 'third']) await read(key);
  up = false;
  await assert.rejects(read('second'), /unavailable/);
  assert.deepEqual(await read('first'), { value: 'first', stale: true });
});
