import assert from "node:assert/strict";
import { after, test } from "node:test";
import { tag } from "../../../tests/setup.ts";
import { sql, closeDb } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { installModules } from "@aihot/backend/modules";
import { parseSelectionGoldJsonl } from "../../../scripts/eval-selection-core.ts";
import { buildApp } from "../../../apps/api/src/app.ts";
import { goldLines, labelingPage, markArticle, unmarkArticle } from "../backend/marks.ts";
import labeling from "../server.ts";

const T = tag();
const sourceId = `labeling-${T}`;
await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${sourceId}, '汽车媒体', 'rss', 'T2')`;
installModules([labeling]);
const app = await buildApp();
after(async () => { await app.close(); await closeDb(); });

async function scored(title: string, score: number | null, relevance = "pass", fromSource = sourceId) {
  const { articleId } = await upsertMaterial({ sourceId: fromSource, url: `https://example.com/${tag()}`, title, bodyText: `${title}的正文`, bodyStatus: "ok", via: "fetch", publishedAt: new Date() });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
            VALUES (${articleId}, 1, 'rule', ${relevance}, 'market', ${title}, ${`${title}的摘要`}, ${score}, false, ${sql.json({ threshold: 76 })})`;
  return articleId;
}

const ids = (page: { items: Array<{ articleId: string }> }, of: string[]) => page.items.map((i) => i.articleId).filter((id) => of.includes(id));

test("the queue puts the cases nearest the threshold first, without the model's score, and leaves out blocked items", async () => {
  const far = await scored("低分快讯", 20);
  const near = await scored("贴着门槛的调价", 74);
  const high = await scored("购置税减半", 92);
  const blocked = await scored("显示器开售", null, "block");
  const page = await labelingPage({}, "csrf");
  assert.deepEqual(ids(page, [far, near, high, blocked]), [near, high, far]);
  assert.ok(page.items.every((i) => i.score === null && i.mark === null));

  const mid = await labelingPage({ band: "mid" }, "csrf");
  assert.deepEqual(ids(mid, [far, near, high]), []);
  const highBand = await labelingPage({ band: "high" }, "csrf");
  assert.deepEqual(ids(highBand, [far, near, high]), [near, high]);

  const aiSourceId = `${T}-ai`;
  const aiSourceName = "TechCrunch：AI";
  await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${aiSourceId}, ${aiSourceName}, 'rss', 'T2')`;
  const ai = await scored("新模型发布", 65, "pass", aiSourceId);
  const all = await labelingPage({}, "csrf");
  const filtered = await labelingPage({ source: aiSourceName, page: "2" }, "csrf");
  assert.deepEqual(filtered.items.map((i) => i.articleId), [ai]);
  assert.equal(filtered.page, 1);
  assert.equal(filtered.hasMore, false);
  assert.deepEqual(filtered.counts, all.counts);
  assert.deepEqual(filtered.sources, all.sources);
  assert.deepEqual(filtered.sources.filter((name) => name === "汽车媒体" || name === aiSourceName), ["汽车媒体", aiSourceName]);
  assert.equal(filtered.sourceCounts["汽车媒体"], 3);
  assert.equal(filtered.sourceCounts[aiSourceName], 1);
  assert.deepEqual((await labelingPage({ source: aiSourceName, band: "high" }, "csrf")).items, []);
  assert.ok(!(await labelingPage({ view: "done" }, "csrf")).sources.includes(aiSourceName));

  const unknown = await labelingPage({ source: "TechCrunch" }, "csrf");
  assert.deepEqual(unknown.items, []);
  assert.deepEqual(unknown.counts, all.counts);
  assert.deepEqual(unknown.sources, all.sources);
});

test("a label keeps the material as judged, shows the model's score after, and exports as a gold case", async () => {
  const id = await scored("欧盟调整对华电动车关税", 70);
  assert.equal(await markArticle(id, { decision: "select", value: "decision", note: "直接影响中国车企" }, "admin:1"), true);
  const done = await labelingPage({ view: "done" }, "csrf");
  const item = done.items.find((i) => i.articleId === id)!;
  assert.equal(item.score, 70);
  assert.equal(item.threshold, 76);
  assert.deepEqual({ decision: item.mark!.decision, value: item.mark!.value }, { decision: "select", value: "decision" });
  assert.ok(!(await labelingPage({}, "csrf")).items.some((i) => i.articleId === id));

  // The sample is the material as it was judged, whatever later becomes of the article.
  await sql`UPDATE articles SET title = '改过的标题', body_text = '改过的正文' WHERE id = ${id}`;
  const cases = parseSelectionGoldJsonl((await goldLines()).join("\n"));
  const gold = cases.find((c) => c.caseId === id)!;
  assert.equal(gold.gold.decision, "select");
  assert.equal(gold.material.title, "欧盟调整对华电动车关税");
  assert.equal(gold.material.bodyOriginal, "欧盟调整对华电动车关税的正文");
  assert.deepEqual(gold.sourceFacts, { sourceKind: "rss", sourceTier: "T2", firstParty: false, language: null, tags: [], selectionClass: null, fetchesBody: false });
  assert.equal(gold.samplingContext?.samplingStratum, "market");
});

test("relabeling replaces the label and undoing returns the item to the queue", async () => {
  const id = await scored("车企高管微博互怼", 60);
  await markArticle(id, { decision: "reject" }, "admin:1");
  await markArticle(id, { decision: "either", value: "topic" }, "admin:1");
  const [row] = await sql`SELECT decision, value FROM labeling_marks WHERE article_id = ${id}`;
  assert.deepEqual({ ...row }, { decision: "either", value: "topic" });
  assert.equal(await unmarkArticle(id), true);
  assert.ok((await labelingPage({ band: "mid" }, "csrf")).items.some((i) => i.articleId === id));
  await assert.rejects(markArticle(id, { decision: "maybe" }, "admin:1"));
  assert.equal(await markArticle("no-such-article", { decision: "select" }, "admin:1"), false);
});

test("review separates split scores, source policy and human misses without revealing scores before labeling", async () => {
  const split = await scored("分歧", 75);
  const policy = await scored("超过门槛仍排除", 85);
  const missed = await scored("低分漏选", 40);
  const all = [split, policy, missed];
  await sql`UPDATE analyses SET output = output || '{"scores":[70,80]}'::jsonb WHERE article_id=${split}`;
  await sql`UPDATE analyses SET output = output || '{"scores":[85,85]}'::jsonb WHERE article_id=${policy}`;
  await markArticle(missed, { decision: "select" }, "admin:1");
  const suspects = await labelingPage({ review: "miss" }, "");
  assert.deepEqual(ids(suspects, all), [split, policy]);
  assert.ok(suspects.items.every(i => i.score === null && i.selected === null));
  assert.deepEqual(ids(await labelingPage({ review: "border" }, ""), all), [split]);
  assert.deepEqual(ids(await labelingPage({ review: "conflict" }, ""), all), [policy]);
  for (const review of ["miss", "conflict"]) {
    const done = await labelingPage({ review, view: "done" }, "");
    assert.deepEqual(ids(done, all), [missed]);
    assert.equal(done.items.find(i => i.articleId === missed)?.selected, false);
  }
});

test("selection errors use the right denominator and legacy labels keep unknown slices", async () => {
  const { selectionBreakdown } = await import("../../../scripts/eval-selection-core.ts");
  const [sample] = parseSelectionGoldJsonl(JSON.stringify({
    caseId: "legacy", material: { title: "旧素材", sourceName: "媒体" },
    sourceFacts: { sourceKind: "rss" }, gold: { decision: "select" },
  }));
  const report = selectionBreakdown([
    { sample: sample!, gold: "select", decision: "select" },
    { sample: sample!, gold: "select", decision: "reject" },
    { sample: sample!, gold: "reject", decision: "select" },
    { sample: sample!, gold: "reject", decision: "reject" },
    { sample: sample!, gold: "reject", decision: "reject" },
    { sample: sample!, gold: "reject", decision: null },
    { sample: sample!, gold: "either", decision: "select" },
  ]);
  const m = report.source.媒体!;
  assert.deepEqual([m.precision, m.recall, m.falsePositiveRate, m.falseDiscoveryRate, m.falseNegativeRate], [0.5, 0.5, 0.333, 0.5, 0.5]);
  assert.deepEqual([m.errors, m.either, m.decisive, m.coverage], [1, 1, 5, 0.833]);
  assert.deepEqual([report.contentType.unknown, report.eventType.unknown, report.sourceTags.missing], [m, m, m]);
});

test("the rolling 48-hour queue uses publication time, with discovery as the fallback, and keeps older gold", async () => {
  const source = `window-${T}`;
  await sql`INSERT INTO sources (id, name, kind, tier) VALUES (${source}, ${source}, 'rss', 'T2')`;
  const make = (title: string) => scored(title, 72, "pass", source);
  const fresh = await make("近两天的发布");
  const late = await make("刚补录的旧闻");
  const missing = await make("时间未知的新稿");
  const old = await make("时间未知的旧稿");
  const future = await make("未来时间");
  await sql`UPDATE articles SET published_at = now() - interval '47 hours 59 minutes' WHERE id = ${fresh}`;
  await sql`UPDATE articles SET published_at = now() - interval '48 hours 1 minute' WHERE id = ${late}`;
  await sql`UPDATE articles SET published_at = NULL WHERE id IN (${missing}, ${old})`;
  await sql`UPDATE articles SET discovered_at = now() - interval '49 hours' WHERE id = ${old}`;
  await sql`UPDATE articles SET published_at = now() + interval '1 hour' WHERE id = ${future}`;
  const todo = await labelingPage({ source }, "csrf");
  assert.deepEqual(todo.items.map((i) => i.articleId).sort(), [fresh, missing].sort());
  assert.equal(todo.sourceCounts[source], 2);
  assert.ok(await markArticle(late, { decision: "reject" }, "admin:1"));
  const done = await labelingPage({ view: "done", source }, "csrf");
  assert.equal(done.items.length, 0);
  assert.ok(!done.sources.includes(source));
  assert.ok(parseSelectionGoldJsonl((await goldLines()).join("\n")).some((c) => c.caseId === late));
});

test("labels are only for a signed-in admin", async () => {
  const id = await scored("比亚迪调价", 66);
  const read = await app.inject({ method: "GET", url: "/api/admin/labeling" });
  assert.equal(read.statusCode, 401);
  const write = await app.inject({ method: "PUT", url: `/api/admin/labeling/${id}`, payload: { decision: "select" } });
  assert.equal(write.statusCode, 401);
  assert.equal((await sql`SELECT 1 FROM labeling_marks WHERE article_id = ${id}`).length, 0);
});

// Each article and source live in this file's database copy. No model calls are required.
test("a gold snapshot renders the same prefilter and score input and stays frozen when relabeled", async () => {
  const { buildScoreInput, loadAnalyzeInput, selectionThreshold } = await import("@aihot/backend/editorial/analyze");
  const { prefilterUser } = await import("@aihot/backend/editorial/writing");
  const { selectionInput } = await import("../../../scripts/eval-selection-core.ts");
  for (const label of ["官方号", "高管", "车评人", "行业组织"]) {
    const name = "account-" + tag();
    await sql`INSERT INTO sources(id,name,kind,tier,tags,selection_class)
      VALUES (${name},'测试账号','x_search','T1',${[label]},'data')`;
    const id = await scored("新车价格 " + label, 45, "pass", name);
    await sql`UPDATE articles SET publication_time='2026-12-12',author='张三', x_post=${sql.json({
      text: "细节", handle: "account", authorName: "张三", quoted: { text: "原文", handle: "origin" },
      media: [{kind: "image", url: "https://example.org/m.jpg?token=test-secret"}],
    })} WHERE id=${id}`;
    await sql`UPDATE analyses SET tags=ARRAY['新车上市'], output=output || '{"itemType":"new_car"}'::jsonb WHERE article_id=${id}`;
    const live = (await loadAnalyzeInput(id))!;
    assert.equal(await markArticle(id, { decision: "select" }, "admin:1"), true);
    await sql`UPDATE sources SET tags=ARRAY['媒体'] WHERE id=${name}`;
    await sql`UPDATE articles SET title='改后', revision=2 WHERE id=${id}`;
    await sql`INSERT INTO analyses (article_id,input_revision,origin,relevance,score,selected,title_zh)
      VALUES (${id},2,'rule','pass',95,true,'新版本')`;
    assert.equal(await markArticle(id, { decision: "either" }, "admin:1"), true);
    const reviewed = (await labelingPage({ view: "done" }, "")).items.find(i => i.articleId === id)!;
    assert.deepEqual([reviewed.title, reviewed.score, reviewed.selected], [live.title, 45, false]);
    const lines = (await goldLines()).join("\n");
    assert.doesNotMatch(lines, /test-secret/);
    const frozen = parseSelectionGoldJsonl(lines).find(r => r.caseId === id)!;
    assert.equal(frozen.gold.decision, "either");
    assert.deepEqual(frozen.sourceFacts.tags, [label]);
    assert.equal(frozen.samplingContext?.eventType, "新车上市");
    assert.equal(frozen.samplingContext?.contentType, "new_car");
    const offline = selectionInput(frozen);
    assert.equal(prefilterUser(offline), prefilterUser(live));
    assert.equal(buildScoreInput(offline), buildScoreInput(live));
    assert.equal(selectionThreshold(offline.source), selectionThreshold(live.source));
    assert.ok(buildScoreInput(offline).includes(label === "车评人" ? "自媒体（个人博主）" : "官方、机构或当事人"));
  }
  const blocked = await scored("曾通过后拦截", 73);
  await sql`INSERT INTO analyses (article_id,input_revision,origin,relevance) VALUES (${blocked},1,'rule','block')`;
  assert.equal(await markArticle(blocked, { decision: "select" }, "admin:1"), false);
  assert.deepEqual(ids(await labelingPage({}, ""), [blocked]), []);
});
