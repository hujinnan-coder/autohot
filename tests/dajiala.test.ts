// WeChat accounts through Dajiala: a body that failed for a passing reason is fetched again on the
// next check and the article goes back to analysis; a body already stored is not bought again; the key
// the requests carry in their query never follows a redirect to another origin.
import { Reply, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { mpArticle } from "@aihot/backend/providers/dajiala";
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from "undici";
import { BudgetExceededError } from "@aihot/backend/providers/receipts";
import { checkMpAccount, readPublicMpBody } from "@aihot/backend/sources/mp";

const T = tag();
const MP_SOURCE = `test-mp-${T}`;

// Dajiala: one new post whose body answers 503 the first time.
const MP_URL = `https://mp.weixin.qq.com/s/test-${T}`;
let bodyCalls = 0;
let historyPosts: Array<{ position: number; url: string; title: string; post_time: number; digest: string; sn: string }> | null = null;
const dajiala = await stub((_hit, req) => {
  if (req.url.startsWith("/fbmain/monitor/v3/post_history")) {
    const data = historyPosts ?? [{ position: 1, url: MP_URL, title: `公众号文章 ${T}`, post_time: Math.floor(Date.now() / 1000) - 3600, digest: "摘要", sn: `sn-${T}` }];
    return { code: 0, data, remain_money: 100 };
  }
  bodyCalls += 1;
  if (bodyCalls === 1) return new Reply(503, { error: "busy" });
  return { code: 0, title: `公众号文章 ${T}`, content: `<p>正文第一段 ${T}</p><p>正文第二段</p>`, author: "作者", desc: "描述" };
});

process.env.DAJIALA_BASE_URL = dajiala.url;
process.env.DAJIALA_KEY = "test-key";
config.allowPrivateNetworkFetch = true;

before(async () => {
  await sql`UPDATE budgets SET per_minute = 1000, per_hour = 10000, per_day = 100000 WHERE service = 'dajiala'`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, cursor, next_fetch_at)
            VALUES (${MP_SOURCE}, 'Test mp', 'mp_account', ${sql.json({ ghid: `gh_${T}` })}, 'T1', 'editorial',
                    ${sql.json({ lastCheckedAt: new Date().toISOString() })}, '2100-01-01')`;
});
after(async () => {
  await dajiala.close();
  await stopBoss();
  await closeDb();
});

test("a WeChat body that failed for a passing reason is fetched on the next check and analysed again", async () => {
  const article = async () =>
    (await sql<{ body_status: string; revision: number; retry: { attempts: number } | null }[]>`
      SELECT body_status, revision, raw->'dajiala'->'bodyRetry' AS retry FROM articles WHERE source_id = ${MP_SOURCE}`)[0]!;

  const first = await checkMpAccount(MP_SOURCE, "manual");
  assert.equal(first.status, "ok");
  assert.deepEqual({ ...(await article()) }, { body_status: "none", revision: 1, retry: { attempts: 1, error: 'dajiala HTTP 503: {"error":"busy"}' } });

  const second = await checkMpAccount(MP_SOURCE, "manual");
  assert.equal(second.status, "ok");
  assert.equal(bodyCalls, 2, "the body is asked for once more");
  const now = await article();
  assert.deepEqual([now.body_status, now.revision, now.retry], ["ok", 2, null], "the body arrives as a new revision and retrying stops");
  const [queued] = await sql<{ processing_state: string }[]>`SELECT processing_state FROM articles WHERE source_id = ${MP_SOURCE}`;
  assert.equal(queued!.processing_state, "new", "the article goes back to analysis");

  await checkMpAccount(MP_SOURCE, "manual");
  assert.equal(bodyCalls, 2, "a body already stored is not bought again");
});

test("a post dropped by ingestNoiseFilter is never stored and never spends a body fetch", async () => {
  // A separate source and ghid: the paid list response is reused within its 10-minute window.
  const SRC = `${MP_SOURCE}-nf`;
  await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode, cursor, next_fetch_at)
    VALUES (${SRC}, 'Test mp nf', 'mp_account', ${sql.json({ ghid: `gh_${T}nf`, ingestNoiseFilter: { dropMarkersTitleOnly: ["周报"] } })}, 'T1', 'editorial',
            ${sql.json({ lastCheckedAt: new Date().toISOString() })}, '2100-01-01')`;
  const posts = [
    { position: 1, url: `${MP_URL}-weekly`, title: `新能源周报 ${T}`, post_time: Math.floor(Date.now() / 1000) - 1200, digest: "本周汇总", sn: `sn-weekly-${T}` },
    { position: 2, url: `${MP_URL}-news`, title: `今日要闻 ${T}`, post_time: Math.floor(Date.now() / 1000) - 600, digest: "快讯", sn: `sn-news-${T}` },
  ];
  historyPosts = posts;
  const before = bodyCalls;
  const run = await checkMpAccount(SRC, "manual");
  assert.equal(run.status, "ok");
  assert.equal(bodyCalls, before + 1, "only the kept post's body is bought; the weekly never reaches the fetch");
  assert.equal((await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM articles WHERE url = ${posts[0]!.url}`)[0]!.n, 0, "the weekly is not stored");
  assert.equal((await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM articles WHERE url = ${posts[1]!.url}`)[0]!.n, 1, "the kept post is stored");
  historyPosts = null;
});

for (const newest of [1, 2]) test(`a WeChat check finishes a stored post without buying a new one with the core reserve (newest ${newest})`, async () => {
  const sourceId = `${MP_SOURCE}-reserve-${newest}`;
  const posts = [1, 2].map(n => ({
    url: `${MP_URL}-reserve-${newest}-${n}`, sn: `reserve-${T}-${newest}-${n}`, title: `行业要闻 ${n}`,
    post_time: Math.floor(Date.now() / 1000) - (n === newest ? 1 : 2) * 600, digest: "摘要",
  }));
  let lists = 0;
  const bodies: string[] = [];
  const provider = await stub((_hit, req) => {
    if (req.url.includes("post_history")) return { code: 0, data: posts.slice(0, ++lists) };
    bodies.push(new URL(req.url, "http://localhost").searchParams.get("url")!);
    if (bodies.length === 1) return new Reply(503, { error: "busy" });
    return { code: 0, content: "<p>补齐正文</p>" };
  });
  const saved = process.env.DAJIALA_BASE_URL;
  process.env.DAJIALA_BASE_URL = provider.url;
  try {
    await sql`INSERT INTO sources (id, name, kind, config, tier, participation_mode)
              VALUES (${sourceId}, 'Test mp reserve', 'mp_account', ${sql.json({ ghid: sourceId })}, 'T1', 'editorial')`;
    assert.equal((await checkMpAccount(sourceId, "manual")).status, "ok");
    // The list costs ¥1 and brings the total to ¥78. Only the two yuan reserved for core work remain.
    await sql`INSERT INTO service_prices (service, currency, per_request) VALUES ('dajiala','CNY',1)`;
    await sql`INSERT INTO settings (key,value) VALUES ('cost.hardCap','{"monthlyCNY":80}'),
      ('cost.hardCap.opening',jsonb_build_object('month',to_char(now() AT TIME ZONE 'Asia/Shanghai','YYYY-MM'),'cny',77))`;
    assert.equal((await checkMpAccount(sourceId, "schedule")).status, "skipped");
    assert.deepEqual(bodies, [posts[0]!.url, posts[0]!.url]);
    const rows = await sql`SELECT url, body_status FROM articles WHERE source_id = ${sourceId}`;
    assert.deepEqual(rows.map(row => [row.url, row.body_status]), [[posts[0]!.url, "ok"]]);
  } finally {
    process.env.DAJIALA_BASE_URL = saved;
    await provider.close();
    await sql`DELETE FROM settings WHERE key IN ('cost.hardCap','cost.hardCap.opening')`;
    await sql`DELETE FROM receipts WHERE service = 'dajiala' AND subject = ${sourceId}`;
    await sql`DELETE FROM service_prices WHERE service = 'dajiala' AND model = ''`;
  }
});

/** A plain HTTP origin for redirect answers; `hits` records every request it receives. */
async function origin(answer: (url: URL, res: http.ServerResponse) => void) {
  const hits: string[] = [];
  const server = http.createServer((req, res) => { hits.push(req.url!); answer(new URL(req.url!, "http://origin"), res); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { hits, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test("the Dajiala key never follows a redirect to another origin; a same-origin redirect still works", async () => {
  const json = (res: http.ServerResponse) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"code":0,"title":"fixture","content":"fixture"}'); };
  const elsewhere = await origin((_url, res) => json(res));
  let cross = true;
  const provider = await origin((url, res) => {
    if (url.pathname !== "/fbmain/monitor/v3/article_detail") return json(res);
    res.writeHead(302, { location: cross ? `${elsewhere.url}/provider${url.search}` : `/provider-final${url.search}` });
    res.end();
  });
  const saved = process.env.DAJIALA_BASE_URL;
  process.env.DAJIALA_BASE_URL = provider.url;
  try {
    await assert.rejects(mpArticle("https://example.org/cross", { subject: `${T}-cross`, identity: `${T}-cross` }), /redirect/i);
    assert.equal(elsewhere.hits.length, 0, "the key never reaches another origin");
    cross = false;
    assert.equal((await mpArticle("https://example.org/same", { subject: `${T}-same`, identity: `${T}-same` })).content, "fixture");
    assert.equal(new URL(provider.hits.at(-1)!, provider.url).searchParams.get("key"), "test-key");
  } finally {
    process.env.DAJIALA_BASE_URL = saved;
    await provider.close();
    await elsewhere.close();
  }
});

test("WeChat public articles must match the post, preserve attribution and not spend a detail call", async () => {
  const sourceId = `${MP_SOURCE}-public`;
  const url = `https://mp.weixin.qq.com/s?__biz=public${T}&mid=123&idx=1&sn=example`;
  const post = { position: 1, url, sn: `public-${T}`, title: "新车发布", digest: "摘要", post_time: Math.floor(Date.now() / 1000), item_show_type: 0 };
  const text = "这是一篇正常发布的公开图文内容。".repeat(12);
  const html = `<meta property="og:url" content="${url}"><meta name="author" content="作者"><h1 id="activity-name">新车发布</h1>
    <span id="js_name">汽车资讯</span><div id="js_content"><p>${text}</p><script>bad()</script></div>`;
  const previous = getGlobalDispatcher();
  const reader = new MockAgent();
  reader.disableNetConnect();
  reader.enableNetConnect(/^127\.0\.0\.1:/);
  const page = (body: string) => reader.get("https://mp.weixin.qq.com").intercept({ method: "GET", path: new URL(url).pathname + new URL(url).search }).reply(200, body);
  setGlobalDispatcher(reader);
  try {
    for (const invalid of [html.replace("mid=123", "mid=456"), html.replace("新车发布", "其他新闻"),
      html.replace("</p>", '</p><div class="promo"><img data-src="https://mmbiz.qpic.cn/figure"></div>'),
      html.replace(text, "仅摘要"), html + '<div id="js_pay_area"></div>', "<title>请在微信客户端打开链接</title>"]) {
      page(invalid);
      assert.equal(await readPublicMpBody(post), null);
    }
    page(html.replace("</p>", '</p><img data-src="https://mmbiz.qpic.cn/cover">'));
    const preview = await readPublicMpBody(post);
    assert.ok(preview);
    assert.ok(preview.content.includes(' src="https://mmbiz.qpic.cn/cover"'));
    assert.ok(!preview.content.includes("bad()"));
    await sql`INSERT INTO sources (id,name,kind,config,tier,participation_mode) VALUES
      (${sourceId}, 'mp public', 'mp_account', ${sql.json({ ghid: sourceId })}, 'T2', 'editorial')`;
    historyPosts = [post];
    const before = bodyCalls;
    page(html);
    const result = await checkMpAccount(sourceId, "schedule");
    assert.equal(result.created, 1);
    assert.equal(bodyCalls, before);
    const [stored] = await sql`SELECT author,body_text,body_status FROM articles WHERE source_id=${sourceId}`;
    assert.deepEqual({ ...stored }, { author: "作者", body_text: text, body_status: "ok" });
    reader.assertNoPendingInterceptors();
  } finally {
    historyPosts = null;
    setGlobalDispatcher(previous);
    await reader.close();
  }
});

test("a budget retry across a ten-minute boundary reuses only the unfinished WeChat list", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const sourceId = `${MP_SOURCE}-resume`;
  let lists = 0;
  const saved = process.env.DAJIALA_BASE_URL;
  const provider = await stub(async (_hit, req) => {
    if (req.url.includes("post_history")) {
      if (++lists === 1) await sql`UPDATE budgets SET per_minute=0 WHERE service='dajiala'`;
      return { code: 0, data: [{ url: `${MP_URL}-resume`, sn: sourceId, title: "新车简报", post_time: Math.floor(Date.now()/1000) }] };
    }
    return { code: 0, content: "<p>付费兜底正文</p>" };
  });
  process.env.DAJIALA_BASE_URL = provider.url;
  try {
    await sql`INSERT INTO sources (id,name,kind,config,tier,participation_mode) VALUES
      (${sourceId}, 'mp resume', 'mp_account', ${sql.json({ ghid: sourceId })}, 'T2', 'editorial')`;
    await checkMpAccount(sourceId, "schedule").catch(error => { if (!(error instanceof BudgetExceededError)) throw error; });
    assert.equal((await sql`SELECT id FROM articles WHERE source_id=${sourceId}`).length, 0);
    await sql`UPDATE budgets SET per_minute=1000 WHERE service='dajiala'`;
    t.mock.timers.tick(14 * 60_000);
    const retry = await checkMpAccount(sourceId, "schedule");
    assert.equal(retry.created, 1);
    assert.equal(retry.reused, true);
    assert.equal(lists, 1);
    t.mock.timers.tick(12 * 3600_000);
    assert.equal((await checkMpAccount(sourceId, "schedule")).status, "ok");
    assert.equal(lists, 2);
  } finally {
    await sql`UPDATE budgets SET per_minute=1000 WHERE service='dajiala'`;
    process.env.DAJIALA_BASE_URL = saved;
    await provider.close();
  }
});

test("approved RSS replaces a list call, audits on the next slot and fails back permanently", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const id = "mp-c2214cb9a8f6", key = "wechat.trial.20261231.ggfeed";
  const ghid = "gh_c2214cb9a8f6", original = getGlobalDispatcher();
  const mock = new MockAgent();
  mock.disableNetConnect();
  mock.enableNetConnect(/^127\.0\.0\.1:/);
  const now = Math.floor(Date.now()/1000);
  const post = (n:number) => ({position:1,title:"行业资讯第"+n+"期",sn:"sign"+n,digest:"详情",
    post_time:now+n*1000-3000,item_show_type:0,
    url:"https://mp.weixin.qq.com/s?__biz=MzYyNDE5OTMyMw%3D%3D&mid="+n+"&idx=1&sn=sign"+n});
  const page = (n:number, path:string) => mock.get("https://mp.weixin.qq.com").intercept({path}).reply(200,
    '<meta property="og:url" content="'+post(n).url+'"><span id="js_name">高工智能汽车</span><script>var ct = "'+
    post(n).post_time+'";</script><h1 id="activity-name">'+post(n).title+'</h1><div id="js_content"><p>'+"智能驾驶产业动态".repeat(30)+'</p></div>');
  const feed = () => mock.get("https://decemberpei.cyou").intercept({path:"/rssbox/wechat-gaogongzhinengqiche.xml"});
  const mode = async () => (await sql`SELECT value->>'mode' AS m FROM settings WHERE key=${key}`)[0]?.m;
  const count = async () => (await sql`SELECT count(*)::int AS n FROM receipts WHERE purpose='mp_history' AND subject=${id}`)[0]!.n;
  const check = async () => {
    t.mock.timers.tick(12*3600_000);
    return checkMpAccount(id,"schedule");
  };
  setGlobalDispatcher(mock);
  try {
    await sql`INSERT INTO sources (id,name,kind,config,tier,participation_mode) VALUES
      (${id},'高工智能汽车','mp_account',${sql.json({ghid})},'T2','editorial')`;
    historyPosts = [post(1)];
    page(1,post(1).url.slice("https://mp.weixin.qq.com".length));
    assert.equal((await check()).created,1);
    await sql`INSERT INTO settings(key,value) VALUES(${key},'{"mode":"armed"}')`;
    feed().reply(200,'<rss><channel><title>微信公众号-高工智能汽车</title>'+[2,1].map(n=>'<item><link>https://mp.weixin.qq.com/s/item'+n+'</link><title>'+post(n).title+'</title></item>').join("")+'</channel></rss>');
    page(2,"/s/item2");
    page(1,"/s/item1");
    assert.equal((await check()).created,1);
    assert.equal(await count(),1);
    historyPosts = [post(2),post(1)];
    assert.equal((await check()).created,0);
    assert.equal(await count(),2);
    assert.equal(await mode(),"armed");
    feed().reply(503,"outage");
    assert.equal((await check()).status,"ok");
    assert.equal(await mode(),"original");
    assert.equal(await count(),3);
    assert.equal((await check()).status,"ok");
    assert.equal(await count(),4);
    mock.assertNoPendingInterceptors();
  } finally {
    historyPosts=null;
    setGlobalDispatcher(original);
    await mock.close();
  }
});
