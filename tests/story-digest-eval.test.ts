// The story-digest evaluation (scripts/eval-story-digests.ts) is the check before a prompt change reaches every
// event, so two things are held: a case exported from an event is what the site itself sends (other reports,
// order, framing, system prompt, model or sampling would make the comparison meaningless), and nothing is
// paid for when the calls exceed the limit or the candidate cannot be compared.
import { pointModels, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { REPO_ROOT } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { buildStoryDigestInput, composeStoryDigest, digestSelection } from "@aihot/backend/events/digest";
import { parseDigestEvalJsonl } from "../scripts/eval-story-digests-core.ts";

const exec = promisify(execFile);
const key = `digest-eval-${tag()}`;
const now = new Date();
const at = (hours: number) => new Date(+now - hours * 3600_000);

after(async () => {
  await closeDb();
});

test("a digest rewrite keeps early first-party reports and a representative of each fact", () => {
  const reports = Array.from({ length: 60 }, (_, i) => ({
    id: `report-${i + 1}`, title: `报道 ${i + 1}`, summary: null, source_name: "测试信源",
    at: at(60 - i), first_party: i === 1 || i === 59,
    fact_id: i === 4 ? 3 : i === 3 || i === 5 ? 2 : 1, fact_subject: null, fact_action: null, fact_object: null,
    fact_conditions: null, evidence: null, structured_fact: null,
  }));
  const story = { title: "测试事件", digest: "上一版综述使用过的内容" };
  const rewrite = buildStoryDigestInput(story, reports, { corrected: true });
  const lines = rewrite.match(/^.*报道 report-\d+｜/gm);
  assert.deepEqual(lines, [
    "【早期】【一手】报道 report-2｜",
    "【早期】报道 report-5｜",
    "【早期】报道 report-6｜",
    ...reports.slice(-40).map((r) => `${r.first_party ? "【一手】" : ""}报道 ${r.id}｜`),
  ]);
  assert.doesNotMatch(rewrite, /上一版综述/);

  const incremental = buildStoryDigestInput(story, reports, { corrected: false, knownArticleIds: reports.slice(0, -1).map((r) => r.id) });
  assert.match(incremental, /上一版综述/);
  assert.deepEqual([...incremental.matchAll(/报道 (report-\d+)｜/g)].map(match => match[1]), digestSelection(reports).map(r => r.id));
  assert.match(incremental, /【新】报道 report-60｜/);
});

test("a launch keeps its early offer conditions with the reporting source after the window moves", () => {
  const report = (id: string, hours: number, quote?: string) => ({
    id, title: "新车型上市", summary: "公布三个版本的指导价。", source_name: id, at: at(hours), first_party: false,
    fact_id: 1, fact_subject: "车企", fact_action: "上市", fact_object: "新车型", evidence: null,
    fact_conditions: "建组时的旧条件", structured_fact: quote ? { conditions: [{ text: quote, quote }] } : null,
  });
  const early = report("首发媒体", 90, "置换补贴仅限12月31日前锁单。");
  const other = report("金融报道", 85, "低息贷款截至1月15日，不能叠加置换补贴。");
  const repeated = report("同义转述", 80, "低息贷款截止到 1 月 15 日，不能叠加置换补贴");
  const recent = Array.from({ length: 45 }, (_, i) => report("报道" + i, 45 - i));
  const reports = [early, other, repeated, ...recent];
  const story = { title: "车型上市", digest: "早期旧报价" };
  for (const corrected of [true, false]) {
    const input = buildStoryDigestInput(story, reports, { corrected });
    assert.match(input, /【早期】.*报道 首发媒体[^\n]*\n条件与证据：[^\n]*置换补贴仅限12月31日前锁单/);
    assert.match(input, /【早期】.*报道 金融报道[^\n]*\n条件与证据：[^\n]*低息贷款截至1月15日/);
    assert.equal(input.split("置换补贴仅限").length, 2);
    assert.doesNotMatch(input, /同义转述/);
    assert.equal(input.includes("早期旧报价"), !corrected);
  }
  // A later source already covers this condition. An unrelated shared fact field cannot pin a report.
  const covered = [...reports, report("最新", 0, "置换补贴仅限12月31日前锁单")];
  assert.deepEqual(digestSelection(covered).filter(r => r.at <= at(45)).map(r => r.id), [other.id]);
});

test("digest evidence preserves distinct source quotes and limitations without repeating identical copies", () => {
  const report = {
    id: "a", title: "优惠", summary: null, source_name: "甲", at: now, first_party: true,
    fact_id: 1, fact_subject: "厂家", fact_action: "宣布", fact_object: "订阅",
    fact_conditions: "仅限新用户；按年付款", evidence: "首月免费\n仅限新用户\nAnnual billing",
    structured_fact: { evidence: "首月免费", conditions: [
      { text: "仅限新用户", quote: "仅限新用户" }, { text: "按年付款", quote: "Annual billing" },
    ] },
  };
  const other = { ...report, id: "b", source_name: "乙", fact_conditions: "仅限国内", evidence: "不含附加服务" };
  const text = buildStoryDigestInput({ title: "更新条款", digest: null }, [report, other], { corrected: false });
  const [first, second] = text.split("报道 b｜");
  for (const term of ["首月免费", "仅限新用户", "按年付款", "Annual billing"]) {
    assert.equal(first!.split(term).length, 2);
    assert.ok(second!.includes(term));
  }
  assert.ok(second!.includes("不含附加服务") && second!.includes("仅限国内"));
  assert.ok(!first!.includes("不含附加服务") && !first!.includes("仅限国内"));
});

test("a digest can refer to identical fact fields only inside the same fact and the same request", () => {
  const a = { id: "a", title: "发布", summary: null, source_name: "甲", at: now, first_party: true,
    fact_id: 1, fact_subject: "生产商", fact_action: "发布", fact_object: "本地服务", fact_conditions: "仅限新用户",
    evidence: "首发原文", structured_fact: null };
  const b = { ...a, id: "b", source_name: "乙", evidence: "不同引文" };
  const render = (rows: typeof a[]) => buildStoryDigestInput({ title: "发布", digest: null }, rows, { corrected: false });
  const single = render([b]);
  const combined = render([a, b, { ...b, id: "c", fact_id: 2 }, { ...b, id: "d", fact_conditions: "仅限北京" }]);
  assert.equal(combined.split("仅限新用户").length - 1, 2);
  assert.match(combined, /报道 b｜事实 1[^]*?同该事实首条[^]*?不同引文/);
  assert.match(combined, /报道 c｜事实 2[^]*?仅限新用户/);
  assert.match(combined, /报道 d｜事实 1[^]*?仅限北京/);
  assert.equal(render([b]), single);
  assert.match(single, /仅限新用户/);
  assert.doesNotMatch(single, /同该事实首条/);
});

test("digest input labels corrections before early and first-party labels", () => {
  const reports = Array.from({ length: 41 }, (_, i) => ({
    id: `r${i}`, title: `报道 ${i}`, summary: null, source_name: "测试信源",
    at: at(41 - i), first_party: i === 0, fact_id: 1,
    fact_subject: null, fact_action: null, fact_object: null, fact_conditions: null, evidence: null, structured_fact: null,
  }));
  const story = { title: "测试事件", digest: "上一版综述" };
  const input = buildStoryDigestInput(story, reports, { corrected: true, changedIds: ["r0", "r40"] });
  assert.deepEqual(input.match(/^【已更正】.*$/gm)?.map(line => line.split("｜")[0]), [
    "【已更正】【早期】【一手】报道 r0",
    "【已更正】报道 r40",
  ]);
  assert.match(input, /标【已更正】的报道，其当前内容与此前综述所依据的不同/);
});

/** Runs the script against a provider stub; a refusal comes back as its exit code and output. */
async function run(args: string[], providerUrl: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, MODEL_CALLS_ENABLED: "true" };
  pointModels(providerUrl, ["deepseek-flash"], env);
  try {
    const { stdout, stderr } = await exec(process.execPath, ["scripts/eval-story-digests.ts", ...args], { cwd: REPO_ROOT, env, timeout: 30_000 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failed.code ?? 1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

const scratch = () => mkdtempSync(path.join(tmpdir(), "story-digest-eval-"));
const answer = (title: string, digest: string, tokens: [number, number]) => ({
  id: "local",
  choices: [{ message: { content: JSON.stringify({ title, digest }) } }],
  usage: { prompt_tokens: tokens[0], completion_tokens: tokens[1] },
});

async function source(suffix: string, tier: string) {
  const id = `${key}-${suffix}`;
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,config,next_fetch_at)
    VALUES (${id},${`来源 ${suffix}`},'rss',${tier},'editorial',${sql.json({})},'2100-01-01')`;
  return id;
}

async function story(title: string) {
  const [s] = await sql<{ id: number; public_id: string }[]>`
    INSERT INTO stories (public_id,title,first_report_at,latest_at) VALUES (${randomUUID()},${title},${at(100)},${at(0)}) RETURNING id, public_id::text`;
  const [f] = await sql<{ id: number }[]>`INSERT INTO facts (public_id,story_id,title,subject,action,object,conditions)
    VALUES (${`f-${randomUUID()}`},${s!.id},${title},'Acme','发布','Atlas','仅限首批客户') RETURNING id`;
  return { id: Number(s!.id), publicId: s!.public_id, factId: Number(f!.id) };
}

async function report(sourceId: string, group: Awaited<ReturnType<typeof story>>, opts: { suffix: string; title: string; hours: number; role?: string; visibility?: string }) {
  const id = `${key}-${opts.suffix}`;
  const date = at(opts.hours);
  await sql`INSERT INTO articles (id,source_id,identity_key,url,title,timeline_at,discovered_at,published_at)
    VALUES (${id},${sourceId},${id},${`https://example.org/${id}`},${opts.title},${date},${date},${date})`;
  const [a] = await sql<{ id: number }[]>`INSERT INTO analyses (article_id,input_revision,origin,relevance,title_zh,summary_zh,score,selected,output)
    VALUES (${id},1,'rule','pass',${opts.title},${opts.title},70,true,
      ${sql.json({ fact: { evidence: `${opts.title} 原文`, conditions: [{ text: "仅限首批客户", quote: "first customers only" }] } })}) RETURNING id`;
  await sql`INSERT INTO publications (article_id,analysis_id,source_id,title,summary,url,channel,first_party,timeline_at,discovered_at,published_at,sort_at,
    story_id,fact_id,selected,eligible,visible_after,tags,body_mode,score,visibility)
    VALUES (${id},${a!.id},${sourceId},${opts.title},${`${opts.title} 的摘要`},${`https://example.org/${id}`},'news',true,${date},${date},${date},${date},
    ${group.id},${group.factId},true,true,${date},${[key]},'full',70,${opts.visibility ?? "public"})`;
  await sql`INSERT INTO fact_articles (fact_id,article_id,role,evidence) VALUES (${group.factId},${id},${opts.role ?? "report"},${`${opts.title} 的证据`})`;
  return id;
}

async function storyState(storyId: number) {
  const [row] = await sql<{ digest: string | null; version: number; versions: number }[]>`
    SELECT digest, version, (SELECT count(*) FROM story_digests WHERE story_id = s.id) AS versions FROM stories s WHERE id = ${storyId}`;
  return { ...row! };
}

test("an exported case matches the site's first digest and its rewrite of a version without report fingerprints", async (t) => {
  const bodies: string[] = [];
  // An empty title keeps the event's title, so later steps read the same event the export read.
  const provider = await stub((_hit, req) => {
    bodies.push(req.body);
    return answer("", "Acme 已向首批客户开放 Atlas 有限测试。", [100, 20]);
  });
  pointModels(provider.url, ["deepseek-flash"]);
  const dir = scratch();
  t.after(async () => {
    await provider.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const official = await source("official", "T1");
  const media = await source("media", "T2");
  const g = await story("Acme 发布 Atlas");
  const first = await report(official, g, { suffix: "first", title: "Acme 发布 Atlas", hours: 30 });
  // Two reports from the same moment: the site keeps the order it read them in.
  await report(media, g, { suffix: "B", title: "同一时刻的报道 B", hours: 10 });
  await report(media, g, { suffix: "a", title: "同一时刻的报道 a", hours: 10 });
  await report(media, g, { suffix: "mention", title: "MENTION ONLY", hours: 5, role: "mention" });
  await report(media, g, { suffix: "withdrawn", title: "WITHDRAWN REPORT", hours: 4, visibility: "withdrawn" });

  for (const step of ["first digest", "rewrite after a correction"] as const) {
    if (step === "rewrite after a correction") {
      // A legacy version has no per-report fingerprints, as with a standalone evaluation case.
      await sql`UPDATE story_digests SET report_hashes = NULL WHERE story_id = ${g.id}`;
      await sql`UPDATE publications SET summary = '已经更正的摘要' WHERE article_id = ${first}`;
    }
    const snapshot = path.join(dir, `${step.replace(/\W+/g, "-")}.jsonl`);
    const before = await storyState(g.id);
    const exported = await run(["--stories", g.publicId.toUpperCase(), "--out", snapshot], provider.url);
    assert.equal(exported.code, 0, exported.stderr);
    assert.equal(bodies.length, step === "first digest" ? 0 : 2, `${step}: exporting calls no model`);
    assert.deepEqual(await storyState(g.id), before, `${step}: exporting writes nothing`);
    const [row] = parseDigestEvalJsonl(readFileSync(snapshot, "utf8"));
    assert.equal(row!.caseId, g.publicId);
    assert.equal(row!.reports.length, 3, `${step}: mentions and withdrawn reports are not evidence`);
    assert.equal(row!.inputMode, step === "first digest" ? "incremental" : "corrected");

    assert.equal((await composeStoryDigest(g.id)).updated, true);
    const site = bodies.at(-1)!;
    if (step === "first digest") assert.match(site, /【新】/);
    else {
      assert.match(site, /已经更正的摘要/);
      assert.doesNotMatch(site, /【已更正】(?:【一手】)?报道/);
    }
    const evaluated = await run(["--cases", snapshot, "--out-dir", dir], provider.url);
    assert.equal(evaluated.code, 0, evaluated.stderr);
    assert.equal(bodies.at(-1), site, `${step}: model, system prompt, input and sampling are the site's, byte for byte`);
  }
});

const evalCase = (caseId: string, title: string) => ({
  caseId,
  story: { title, previousDigest: null },
  inputMode: "incremental",
  knownArticleIds: [],
  reports: [{
    id: `${caseId}-r1`,
    publishedAt: "2026-09-01T09:00:00+08:00",
    source: "Acme",
    firstParty: true,
    title: `${title}的报道`,
    summary: "Acme 向首批客户开放 Atlas 有限测试。",
    fact: { id: 1, subject: "Acme", action: "开放", object: "Atlas", conditions: "仅限首批客户", evidence: "首批客户本月开始试用", structured: null },
  }],
});

test("nothing is sent when the calls exceed the limit or the candidate cannot be compared", async (t) => {
  const provider = await stub(() => answer("", "不应调用的综述文字。", [1, 1]));
  const dir = scratch();
  t.after(async () => {
    await provider.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const marker = tag();
  const write = (name: string, text: string) => {
    const file = path.join(dir, name);
    writeFileSync(file, text);
    return file;
  };
  const two = write("two.jsonl", [1, 2].map((n) => JSON.stringify(evalCase(`${marker}-${n}`, `事件 ${n}`))).join("\n"));
  const ten = write("ten.jsonl", Array.from({ length: 10 }, (_, n) => JSON.stringify(evalCase(`${marker}-ten-${n}`, `事件 ${n}`))).join("\n"));
  const candidate = write("candidate.md", "你是 {{siteName}} 的事件编辑。只输出 JSON：{\"title\": \"...\", \"digest\": \"...\"}\n");
  const unknownValue = write("unknown.md", "你是 {{siteName}} 的事件编辑，服务 {{audience}}。\n");
  const same = path.join(dir, "same.md");
  copyFileSync(path.join(REPO_ROOT, "industry/prompts/story-digest.md"), same);

  const over = await run(["--cases", two, "--system", candidate, "--max-calls", "3", "--out-dir", dir], provider.url);
  assert.notEqual(over.code, 0);
  assert.match(over.stdout + over.stderr, /\b4\b.*--max-calls 3/s);
  const overDefault = await run(["--cases", ten, "--system", candidate, "--out-dir", dir], provider.url);
  assert.notEqual(overDefault.code, 0);
  assert.match(overDefault.stdout + overDefault.stderr, /\b20\b.*--max-calls 18/s, "the default limit is 18 calls");
  const unrendered = await run(["--cases", two, "--system", unknownValue, "--out-dir", dir], provider.url);
  assert.notEqual(unrendered.code, 0);
  assert.match(unrendered.stderr, /\{\{audience\}\}/);
  const identical = await run(["--cases", two, "--system", same, "--out-dir", dir], provider.url);
  assert.notEqual(identical.code, 0);
  assert.match(identical.stderr, /same as the site's prompt/);
  assert.equal(provider.hits(), 0);
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith("story-digests-")), [], "no report for a run that did not start");
});
