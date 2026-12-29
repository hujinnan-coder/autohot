import { createHmac, randomUUID } from "node:crypto";
import { config } from "@aihot/backend/config";
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { sql, closeDb } from "@aihot/backend/db";
import { createSource, updateSource } from "@aihot/backend/admin/sources";
import { mergeOptions, overrideFields, rerun, setSeoIndexed, setVisibility } from "@aihot/backend/admin/content";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { publishArticle } from "@aihot/backend/publication/publish";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";
import { sha256 } from "@aihot/backend/lib/ids";
import { ADMIN } from "@aihot/site";
import { buildApp } from "../apps/api/src/app.ts";
import { checkFigures } from "@aihot/industry/figure-check";
import { reviewFigures } from "@aihot/backend/admin/figures";
import { registerAdmin } from "../apps/api/src/routes/admin.ts";

const T = tag();
const sourceId = `admin-${T}`;
await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${sourceId}, 'Admin review', 'rss', 'T1')`;
const app = await buildApp();
// The engine's admin API, which a site without admin pages does not mount.
if (!ADMIN) registerAdmin(app);
after(async () => { await app.close(); await stopBoss(); await closeDb(); });

async function article() {
  return (await upsertMaterial({ sourceId, url: `https://example.com/${tag()}`, title: "审查材料", bodyText: "正文", bodyStatus: "ok", via: "fetch", publishedAt: new Date() })).articleId;
}

test("a merge target resolves by link, number and title with counts and explicit unavailable targets", async () => {
  const create = async (title: string, merged: number | null = null) => (await sql<{ id: number; public_id: string }[]>`
    INSERT INTO stories (public_id, title, merged_into) VALUES (gen_random_uuid(), ${title}, ${merged}) RETURNING id, public_id`)[0]!;
  const from = await create("原事件"), target = await create(`上市报道 ${T}`), alias = await create(`上市报道 ${T}`, target.id);
  const articleId = await article();
  for (let i = 0; i < 2; i++) {
    const [fact] = await sql`INSERT INTO facts (public_id, story_id, title) VALUES (${tag()}, ${target.id}, '交付') RETURNING id`;
    await sql`INSERT INTO fact_articles (fact_id, article_id) VALUES (${fact!.id}, ${articleId})`;
  }
  for (const q of [`#${target.id}`, String(target.id), `https://example.com/story/${target.public_id}?via=search`, `/story/${target.public_id}`, `上市报道 ${T}`]) {
    const result = await mergeOptions(from.id, q);
    assert.equal(result.from?.title, "原事件");
    assert.deepEqual(result.matches.map(s => [s.id, s.reports, s.merged]), [[target.id, 1, false]]);
  }
  assert.equal((await mergeOptions(from.id, `#${alias.id}`)).matches[0]!.merged, true);
  assert.equal((await mergeOptions(from.id, `#${from.id}`)).matches[0]!.id, from.id);
  assert.deepEqual((await mergeOptions(from.id, "#999999999999999999999")).matches, []);
});

test("overriding display tags keeps analyzed entities unless an editor sets them explicitly", async () => {
  const id = await article();
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, summary_zh, tags, subjects, selected)
            VALUES (${id}, 1, 'rule', 'pass', '摘要', ARRAY['新车上市'], ARRAY['byd'], false)`;
  await publishArticle(id);
  const tags = async () => (await sql<{ tags: string[] }[]>`SELECT tags FROM publications WHERE article_id = ${id}`)[0]!.tags;
  assert.deepEqual(await tags(), ["新车上市", "entity:byd"]);

  await overrideFields(id, { fields: { tags: ["技术发布"] }, version: 0, reason: "更正显示标签" }, "test");
  assert.deepEqual(await tags(), ["技术发布", "entity:byd"]);

  await overrideFields(id, { fields: { tags: ["技术发布", "entity:geely"] }, version: 1, reason: "更正实体标签" }, "test");
  assert.deepEqual(await tags(), ["技术发布", "entity:geely"]);
});

test("concurrent source intake creates one source for the same feed", async () => {
  const blocker = await sql.reserve();
  await blocker`BEGIN`;
  await blocker`LOCK TABLE sources IN SHARE MODE`;
  const pending = Promise.all(Array.from({ length: 4 }, (_, i) => createSource({
    id: `intake-${T}-${i}`, name: "Same feed", kind: "rss", config: { feedUrl: `https://example.com/feed-${T}` },
  }, "test")));
  try {
    // Hold inserts until all four requests have reached a lock: reproduce simultaneous clicks,
    // independently of how quickly the database happens to execute their duplicate checks.
    for (let i = 0; ; i++) {
      const [waiting] = await sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (waiting!.n === 4) break;
      assert.ok(i < 200, "all concurrent requests reached the database");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    await blocker`ROLLBACK`;
    blocker.release();
  }
  const results = await pending;
  assert.equal(results.filter((r) => r.created).length, 1);
  const created = results.find((r) => r.created)!;
  assert.ok(created.created);
  for (const result of results) if (!result.created) assert.equal(result.duplicate.id, created.source.id);
});

test("a source transaction rolled back at commit leaves no successful audit entry", async () => {
  await sql.unsafe(`CREATE FUNCTION refuse_admin_source_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.name = 'refuse-admin-commit' THEN RAISE EXCEPTION 'refused at commit'; END IF; RETURN NEW; END $$`);
  await sql.unsafe(`CREATE CONSTRAINT TRIGGER refuse_admin_source_commit AFTER UPDATE ON sources
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_admin_source_commit()`);
  try {
    const [before] = await sql`SELECT updated_at FROM sources WHERE id = ${sourceId}`;
    await assert.rejects(updateSource(sourceId, { patch: { name: "refuse-admin-commit" }, version: (before!.updated_at as Date).toISOString() }, "test-rollback"), /refused at commit/);
    const rows = await sql`SELECT 1 FROM audit_log WHERE actor = 'test-rollback'`;
    assert.equal(rows.length, 0);
  } finally {
    await sql.unsafe("DROP TRIGGER refuse_admin_source_commit ON sources; DROP FUNCTION refuse_admin_source_commit()");
  }
});

test("content corrections, public projection and audit either commit together or remain retryable", async () => {
  const id = await article();
  await publishArticle(id);
  await sql.unsafe(`CREATE FUNCTION refuse_admin_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.actor = 'test-refuse-audit' THEN RAISE EXCEPTION 'audit unavailable'; END IF; RETURN NEW; END $$`);
  await sql.unsafe("CREATE TRIGGER refuse_admin_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION refuse_admin_audit()");
  try {
    for (const write of [
      () => overrideFields(id, { fields: { title: "更正标题" }, version: 0, reason: "校正" }, "test-refuse-audit"),
      () => setVisibility(id, { visibility: "withdrawn", version: 0, reason: "校正" }, "test-refuse-audit"),
    ]) {
      await assert.rejects(write(), /audit unavailable/);
      assert.equal((await sql`SELECT 1 FROM editorial_overrides WHERE article_id = ${id}`).length, 0);
      const [p] = await sql`SELECT title, visibility FROM publications WHERE article_id = ${id}`;
      assert.equal(p!.title, "审查材料");
      assert.equal(p!.visibility, "public");
    }
  } finally {
    await sql.unsafe("DROP TRIGGER refuse_admin_audit ON audit_log; DROP FUNCTION refuse_admin_audit()");
  }
  await overrideFields(id, { fields: { title: "更正标题" }, version: 0, reason: "校正" }, "test");
  await assert.rejects(setVisibility(id, { visibility: "withdrawn", version: 0, reason: "过期页面" }, "test"), { code: "conflict" });
  const [p] = await sql`SELECT title, visibility FROM publications WHERE article_id = ${id}`;
  assert.equal(p!.title, "更正标题");
  assert.equal(p!.visibility, "public");
});

test("repeating a completed command returns its job without resetting newer processing or a manual detach", async () => {
  await getBoss();
  for (const step of ["analyze", "extract", "group"] as const) {
    const id = await article();
    const key = `request-${step}-${T}`;
    const first = await rerun(id, step, key, "test");
    assert.ok(first?.jobId);
    await sql`UPDATE pgboss.job SET state = 'completed', completed_on = now() WHERE id = ${first.jobId}`;
    await sql`UPDATE articles SET processing_state = 'analyzed', revision = revision + 1 WHERE id = ${id}`;
    await sql`INSERT INTO grouping_overrides (article_id, reason, actor) VALUES (${id}, 'later manual detach', 'test')`;
    const again = await rerun(id, step, key, "test");
    assert.deepEqual(again, first);
    const [state] = await sql`SELECT processing_state FROM articles WHERE id = ${id}`;
    assert.equal(state!.processing_state, "analyzed");
    assert.equal((await sql`SELECT 1 FROM grouping_overrides WHERE article_id = ${id}`).length, 1);
    assert.equal((await sql`SELECT 1 FROM audit_log WHERE request_id = ${key}`).length, 1);
  }
});

test("a rejected SEO correction leaves both the decision and public indexing unchanged", async () => {
  const id = await article();
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, summary_zh, selected)
            VALUES (${id}, 1, 'rule', 'pass', '可收录的正文摘要', false)`;
  await publishArticle(id);
  const [before] = await sql`SELECT seo_indexed_at, seo_excluded_at, indexable FROM publications WHERE article_id = ${id}`;
  await sql.unsafe(`CREATE FUNCTION refuse_admin_seo_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.actor = 'test-refuse-seo' THEN RAISE EXCEPTION 'audit unavailable'; END IF; RETURN NEW; END $$`);
  await sql.unsafe("CREATE TRIGGER refuse_admin_seo_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION refuse_admin_seo_audit()");
  try {
    await assert.rejects(setSeoIndexed(id, { indexed: true, reason: "人工收录" }, "test-refuse-seo"), /audit unavailable/);
    const [after] = await sql`SELECT seo_indexed_at, seo_excluded_at, indexable FROM publications WHERE article_id = ${id}`;
    assert.deepEqual(after, before);
  } finally {
    await sql.unsafe("DROP TRIGGER refuse_admin_seo_audit ON audit_log; DROP FUNCTION refuse_admin_seo_audit()");
  }
  await setSeoIndexed(id, { indexed: true, reason: "人工收录" }, "test");
  const [indexed] = await sql`SELECT seo_indexed_at, seo_excluded_at, indexable FROM publications WHERE article_id = ${id}`;
  assert.ok(indexed!.seo_indexed_at);
  assert.equal(indexed!.seo_excluded_at, null);
  assert.equal(indexed!.indexable, true);
  await setSeoIndexed(id, { indexed: false, reason: "取消收录" }, "test");
  const [excluded] = await sql`SELECT seo_indexed_at, seo_excluded_at, indexable FROM publications WHERE article_id = ${id}`;
  assert.equal(excluded!.seo_indexed_at, null);
  assert.ok(excluded!.seo_excluded_at);
  assert.equal(excluded!.indexable, false);
});

async function adminHeaders() {
  const token = `admin-session-${tag()}`;
  const [user] = await sql`INSERT INTO admin_users (display_name) VALUES ('Review') RETURNING id`;
  config.adminPassword = "admin-corrections-test-password";
  const binding = createHmac("sha256", process.env.SESSION_SECRET!).update(JSON.stringify(["admin-session-v1", "password", config.adminPassword])).digest("hex");
  await sql`INSERT INTO admin_sessions (id_hash, user_id, csrf_token, expires_at, auth_method, auth_binding) VALUES (${sha256(token)}, ${user!.id}, 'review-csrf', now() + interval '1 hour', 'password', ${binding})`;
  return { cookie: `aihot_admin=${token}`, "x-csrf-token": "review-csrf", "idempotency-key": `invalid-${T}` };
}

test("bad admin input is a client error and never starts processing", async () => {
  const headers = await adminHeaders();
  const source = await app.inject({ method: "POST", url: "/api/admin/sources", headers, payload: { id: "bad" } });
  assert.equal(source.statusCode, 400);
  const id = await article();
  await sql`UPDATE articles SET processing_state = 'analyzed' WHERE id = ${id}`;
  const response = await app.inject({ method: "POST", url: `/api/admin/content/${id}/rerun`, headers, payload: { step: "typo" } });
  assert.equal(response.statusCode, 400);
  const [state] = await sql`SELECT processing_state FROM articles WHERE id = ${id}`;
  assert.equal(state!.processing_state, "analyzed");
});

test("the authenticated merge preview gives the target title and counts each report once", async () => {
  const headers = await adminHeaders();
  const [target] = await sql`INSERT INTO stories (public_id, title) VALUES (${randomUUID()}, '目标事件') RETURNING id`;
  const [retired] = await sql`INSERT INTO stories (public_id, title, merged_into) VALUES (${randomUUID()}, '已合并事件', ${target!.id}) RETURNING id`;
  const facts = await sql`INSERT INTO facts (public_id, story_id, title) VALUES
    (${tag()}, ${target!.id}, '事实一'), (${tag()}, ${target!.id}, '事实二') RETURNING id`;
  const report = await article();
  const mention = await article();
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES
    (${facts[0]!.id}, ${report}, 'primary'), (${facts[1]!.id}, ${report}, 'report'), (${facts[0]!.id}, ${mention}, 'mention')`;
  const url = `/api/admin/stories/${target!.id}`;
  assert.equal((await app.inject({ url })).statusCode, 401);
  const preview = await app.inject({ url, headers });
  assert.equal(preview.statusCode, 200);
  assert.deepEqual(preview.json(), { title: "目标事件", reportCount: 1 });
  for (const missing of ["999999999", "1e0", String(retired!.id)]) {
    assert.equal((await app.inject({ url: `/api/admin/stories/${missing}`, headers })).statusCode, 404);
  }
});

test("数字核对区分车型、价格种类、交付周期和续航工况，保留等价写法", () => {
  const check = (title: string, raw: string) => checkFigures({ title, summary: null, reason: null }, raw);
  assert.deepEqual(check("小米 SU7 指导价19.98万元，交付1.2万辆，CLTC续航700公里", "SU7 指导价 199,800 元，交付12000台，续航700 km（CLTC）"), []);
  assert.deepEqual(check("售价18.79万至21.99万元", "18.79–21.99万元"), []);
  assert.deepEqual(check("售价18.79万至21.99万", "187900元起，最高219900元"), []);
  assert.deepEqual(check("YU7GT，售价25.98万元", "YU7 GT售价25.98万"), []);
  assert.deepEqual(check("纯电续航200公里/综合续航1200公里", "纯电续航200km，综合续航1200公里"), []);
  assert.deepEqual(check("续航测试最高时速120 km/h，11月粉丝增长12万", ""), []);
  assert.deepEqual(check("欧洲（含英国、德国）销量12,000辆", "欧洲销量（不含出口）12000辆"), []);
  assert.deepEqual(check("前三季度出口1.2万台", "前三季度出口汽车销量12000台"), []);
  assert.deepEqual(check("前10个月交付1.2万辆", "前10个月累计交付12000辆"), []);
  assert.deepEqual(check("比预售价降低1万元", "上市降价了10000元"), []);
  assert.deepEqual(check("2027款，限速120公里/小时，销量涨幅达23%", ""), []);
  assert.deepEqual(check("约1.23万辆", "12,312 vehicles"), []);
  for (const [title, raw, expected] of [
    ["SU7 售价21.99万元", "SU7 售价19.98万元，YU7 售价21.99万元", "车型"],
    ["SU7 售价21.99万元", "SU7 售价19.98万元、YU7 售价21.99万元", "车型"],
    ["SU7 Ultra，售价21.99万元", "YU7GT，售价21.99万", "车型"],
    ["SU7 Pro 售价19.98万元", "SU7 Max 售价19.98万元", "版本"],
    ["售价9.98万元", "首付9.98万元，售价25.98万元", "金额用途"],
    ["售价25.98万", "售价21.99万元", "数值"],
    ["指导价19.98万元", "预售价19.98万元", "价格类型"],
    ["权益价19.98万元", "官方指导价199800元", "价格类型"],
    ["售价18.79万至21.99万元", "售价19.79万至21.99万元", "数值"],
    ["11月交付1.2万辆", "11月批发12000辆", "统计口径"],
    ["11月销量1.2万辆", "11月召回12000辆", "统计口径"],
    ["零售销量1.2万辆", "批发销量12000辆", "销售口径"],
    ["2026年11月销量1.2万辆", "2025年11月销量12000辆", "年份"],
    ["11月销量1.2万辆", "10月销量12000辆", "月份"],
    ["11月交付1.2万辆", "截至11月累计交付12000辆", "统计周期"],
    ["国内销量1.2万辆", "全球销量12000辆", "市场"],
    ["CLTC续航700公里", "WLTP续航700公里", "工况"],
    ["纯电续航700公里", "综合续航700公里", "动力"],
    ["纯电续航200km/综合续航1200km", "纯电续航250公里/综合续航1200公里", "数值"],
    ["交付12万辆", "交付12,000辆", "数值"],
    ["交付12万辆", "详情见图", "文字材料不足"],
  ]) assert.ok(check(title, raw)[0]?.reason.includes(expected), title);
  assert.deepEqual(checkFigures({ title: "预售", summary: "售价21.99万元", reason: "交付2万辆" }, "售价19.99万元，交付3万辆")
    .map(issue => issue.field), ["摘要", "推荐理由"]);
});

test("数字核对只向管理员展示已发布的同版精选，修正和撤稿后不再提示", async () => {
  const id = await article();
  await sql`UPDATE articles SET grouping_status='complete', body_text='指导价19.98万元。仅后台可见的其他材料' WHERE id=${id}`;
  await sql`INSERT INTO analyses (article_id,input_revision,origin,relevance,title_zh,summary_zh,selected)
    VALUES (${id},1,'rule','pass','指导价29.98万元','新车公布售价',true)`;
  await publishArticle(id);
  const url = "/api/admin/figure-review";
  const headers = await adminHeaders();
  assert.equal((await app.inject(url)).statusCode, 401);
  const list = await app.inject({ url, headers });
  assert.equal(list.statusCode, 200);
  const item = list.json().items.find((r: { id: string }) => r.id === id);
  assert.equal(item.issues[0].original, "指导价19.98万元");
  assert.ok(!list.body.includes("仅后台可见"));
  const detail = await app.inject({ url: `/api/admin/content/${id}`, headers });
  assert.deepEqual(detail.json().figureIssues, item.issues);
  const released = (await sql`SELECT visible_after FROM publications WHERE article_id=${id}`)[0].visible_after;
  for (const delta of [-1000, 86_400_000]) {
    const review = await reviewFigures(undefined, new Date(released.getTime() + delta));
    assert.ok(!review.items.some(row => row.id === id));
  }
  await sql`UPDATE articles SET revision=2 WHERE id=${id}`;
  assert.equal((await reviewFigures(id)).checked, 0);
  await sql`UPDATE articles SET revision=1 WHERE id=${id}`;
  await overrideFields(id, { fields: { title: "指导价19.98万元" }, version: 0, reason: "核实车价" }, "test");
  assert.deepEqual(await reviewFigures(id), { checked: 1, items: [] });
  await setVisibility(id, { visibility: "withdrawn", version: 1, reason: "撤稿" }, "test");
  assert.equal((await reviewFigures(id)).checked, 0);
});
