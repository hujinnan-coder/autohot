import { reportedMeasurements } from "@aihot/industry/reported-measurements";
import { gate, stub, tag } from "./setup.ts";
import { purchaseTerms } from "@aihot/industry/purchase-terms";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { after, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { detailFactsHash } from "@aihot/backend/editorial/detail-facts";
import { holdSeatRepresentative, representativePriority } from "@aihot/backend/publication/representative";
import { seatCandidates } from "@aihot/backend/publication/rules";
import { loadTimeline } from "@aihot/backend/publication/timeline";
import { loadStoryFollowups } from "@aihot/backend/publication/followups";
import { loadGroupReports } from "@aihot/backend/publication/groups";
import { storyMarkdown } from "@aihot/backend/publication/markdown";
import { exportMarkdown, loadItemDetail } from "@aihot/backend/publication/detail";
import { toFeedItemSummary, type ItemRow } from "@aihot/backend/publication/items";
import { readerWeiboLink } from "@aihot/backend/publication/links";
import { loadStoryDetail, loadStoryExport, loadStoryForImage, v1HotTopics, v1Story } from "@aihot/backend/publication/stories";
import { candidates } from "@aihot/backend/reports/edition";
import { byReportTime, composeStoryDigest, digestSelection, routineDigestTime, DIGEST_PROMPT_VERSION, DIGEST_SYSTEM, DigestSchema } from "@aihot/backend/events/digest";
import { chatJson } from "@aihot/backend/providers/llm";
import { computeHotRanking } from "@aihot/backend/events/hot";
import { detachFromFact, moveToFact, rewriteStoryDigest } from "@aihot/backend/events/corrections";
import { enqueueDigest, runDigestJob } from "@aihot/backend/jobs/events";
import { overrideFields, setVisibility } from "@aihot/backend/admin/content";
import { publishArticle } from "@aihot/backend/publication/publish";
import { enqueue, QUEUES, stopBoss } from "@aihot/backend/jobs/queue";
import { latestHotRanking } from "@aihot/backend/publication/hot";
import { storyTexts } from "@aihot/backend/publication/story-text";
import { digestInputsHash, digestReportHash, digestReports } from "@aihot/backend/publication/story-evidence";
import { proxiedImage, proxiedImageSet } from "@aihot/backend/media/imgproxy";
import { ENTITIES, entityIdentity, entityNames } from "@aihot/backend/editorial/vocabulary";

test("purchase terms keep dated deposits separate from finance, and skip uncertain offers", () => {
  const deposit = "1000元订金抵5000元购车红包（限时：2027年1月31日（含）截止）";
  const loan = "2年6万0息（与置换礼不同享）";
  const valid = purchaseTerms(["惊喜礼：" + deposit, "金融礼：购车享" + loan, "2年5万元免息贷款或3000元置换补贴，二者不可同时享受。"]);
  assert.deepEqual(valid.deposits, ["订金 1000 元抵 5000 元，截止日期为 2027 年 1 月 31 日"]);
  assert.deepEqual(valid.choices, ["2 年免息额度 6 万元，与置换补贴不可同享", "2 年免息额度 5 万元，与 3000 元置换补贴不可同享"]);
  assert.deepEqual(purchaseTerms([
    "只限部分车型：" + deposit, "旗舰版可享" + loan, "未提供" + loan, deposit.replace("1月", "2月"),
    "1000元定金抵5000元购车款", "置换补贴截至2027年1月31日", "2年5万元免息或置换补贴",
  ]), { deposits: [], choices: [] });
});

const key = `evidence-${tag()}`;
const now = new Date();
const at = (hours: number) => new Date(+now - hours * 3600_000);
let digestPrompt = "";
let digestHold: { entered: ReturnType<typeof gate<void>>; release: ReturnType<typeof gate<void>> } | null = null;
const provider = await stub(async (_hit, req) => {
  digestPrompt = JSON.parse(req.body).messages[1].content;
  if (digestHold) {
    const hold = digestHold;
    digestHold = null;
    hold.entered.open();
    await hold.release.promise;
  }
  return { id: "local", choices: [{ message: { content: JSON.stringify({ title: "Tesla 发布 Dots", digest: "Dots 的对话可用，但自主执行任务仍然消耗额度。", latest: "模型生成的无关最新进展不得使用" }) } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } };
});
process.env.DEEPSEEK_BASE_URL = `${provider.url}/v1`;
process.env.DEEPSEEK_API_KEY = "test-key";
after(async () => { await provider.close(); await stopBoss(); await closeDb(); });

async function source(suffix: string, tier: string, owner: string | null = null, role: string | null = null) {
  const id = `${key}-${suffix}`;
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,owner_entity_id,config,next_fetch_at)
    VALUES (${id},${suffix},'rss',${tier},'editorial',${owner},${sql.json(role ? { publisherRole: role } : {})},'2100-01-01')`;
  return id;
}
async function story(title = "Tesla 发布 Dots") {
  const [s] = await sql`INSERT INTO stories (public_id,title,first_report_at,latest_at) VALUES (${randomUUID()},${title},${at(100)},${at(0)}) RETURNING id, public_id`;
  const [f] = await sql`INSERT INTO facts (public_id,story_id,title,subject,action,object,conditions)
    VALUES (${`f-${randomUUID()}`},${s!.id},${title},'Tesla','发布','Dots','自主执行任务消耗额度') RETURNING id, public_id`;
  return { storyId: Number(s!.id), storyPublicId: s!.public_id as string, factId: Number(f!.id), factPublicId: f!.public_id as string };
}
async function report(sourceId: string, group: Awaited<ReturnType<typeof story>>, opts: { title: string; hours: number; selected?: boolean; score?: number; role?: string }) {
  const id = `${key}-${randomUUID()}`;
  const date = at(opts.hours);
  await sql`INSERT INTO articles (id,source_id,identity_key,url,title,timeline_at,discovered_at,published_at)
    VALUES (${id},${sourceId},${id},${`https://example.org/${id}`},${opts.title},${date},${date},${date})`;
  const [a] = await sql`INSERT INTO analyses (article_id,input_revision,origin,relevance,title_zh,summary_zh,score,selected,output)
    VALUES (${id},1,'rule','pass',${opts.title},${opts.title},${opts.score ?? 70},${opts.selected ?? true},
      ${sql.json({ fact: { evidence: "Tasks consume usage.", conditions: [{ text: "自主任务消耗额度", quote: "Tasks consume usage." }] } })}) RETURNING id`;
  await sql`INSERT INTO publications (article_id,analysis_id,source_id,title,summary,url,channel,first_party,timeline_at,discovered_at,published_at,sort_at,
    story_id,fact_id,selected,eligible,visible_after,tags,body_mode,score)
    VALUES (${id},${a!.id},${sourceId},${opts.title},${opts.title},${`https://example.org/${id}`},'news',true,${date},${date},${date},${date},
    ${group.storyId},${group.factId},${opts.selected ?? true},true,${date},${[key]},'full',${opts.score ?? 70})`;
  await sql`INSERT INTO fact_articles (fact_id,article_id,role,evidence) VALUES (${group.factId},${id},${opts.role ?? 'report'},'Tasks consume usage.')`;
  return id;
}

test("synthetic weibo links face readers as the author's profile; real links pass through", () => {
  // weibo-monitor 给拿不到 mid 的短帖造 `u/<uid>?weibo_post=<哈希>#<哈希>` 的合成地址（入库去重的身份）。
  assert.equal(readerWeiboLink("https://m.weibo.cn/u/1670183810?weibo_post=89a2b251#89a2b251"), "https://m.weibo.cn/u/1670183810");
  assert.equal(readerWeiboLink("https://m.weibo.cn/u/1670183810"), "https://m.weibo.cn/u/1670183810");
  assert.equal(readerWeiboLink("https://m.weibo.cn/status/5370354725817575"), "https://m.weibo.cn/status/5370354725817575");
  assert.equal(readerWeiboLink("https://example.org/article"), "https://example.org/article");
});

const feedRow: ItemRow = {
  id: "feed-item", title: "条目标题", original_title: null, summary: "摘要", reason: null,
  category: null, tags: [], score: 75, selected: true, channel: "news", source_id: "feed-source",
  url: "https://example.org/article", published_at: now, discovered_at: now, timeline_at: now,
  seat: true, visibility: "public", body_mode: "summary", indexable: true, fact_id: null,
  source_name: "信源名", source_icon_url: null, source_mode: "editorial", x_post: null, x_article: null,
  author: null, language: null, story_public_id: null, story_title: null, zh_text: null, quoted_zh: null,
};

test("Weibo feed cards show the first three proxied post images without requiring full text", () => {
  const urls = Array.from({ length: 4 }, (_, i) => `https://wx1.sinaimg.cn/large/${i}.jpg`);
  const row: ItemRow = {
    ...feedRow, channel: "weibo", author: "账号名",
    media: urls.map((url, i) => ({ kind: "image", url, ...(i === 1 ? { width: 800, height: 600 } : {}) })),
  };
  assert.deepEqual(toFeedItemSummary(row).weibo, {
    author: "账号名",
    media: urls.slice(0, 3).map((url, i) => ({
      kind: "image", url: proxiedImage(url, "card"), fullUrl: proxiedImage(url, "full"), srcSet: proxiedImageSet(url, "card"),
      alt: null, poster: null, ...(i === 1 ? { width: 800, height: 600 } : {}),
    })),
  });
  assert.deepEqual(toFeedItemSummary({ ...row, suppress_original: true }).weibo, { author: "账号名" });
});

test("selected feed cards prefer declared covers, then media wide enough for a hot card", () => {
  const declared = "https://example.org/cover.jpg";
  const fallback = "https://example.org/wide.jpg";
  const row: ItemRow = {
    ...feedRow, cover: { url: declared, width: null, height: null, alt: null }, media: [
      { kind: "video", url: "https://example.org/video.mp4", width: 800 },
      { kind: "image", url: "https://example.org/narrow.jpg", width: 479 },
      { kind: "image", url: fallback, width: 480 },
      { kind: "image", url: "https://example.org/later.jpg", width: 1200 },
    ],
  };
  const cover = (url: string) => ({ url: proxiedImage(url, "thumb"), srcSet: proxiedImageSet(url, "hero") });
  assert.deepEqual(toFeedItemSummary(row).cover, cover(declared));
  assert.deepEqual(toFeedItemSummary({ ...row, cover: null }).cover, cover(fallback));
  assert.deepEqual(toFeedItemSummary({ ...row, cover: null, media: [{ kind: "image", url: fallback }] }).cover, cover(fallback));
  assert.equal(toFeedItemSummary({ ...row, selected: false }).cover, undefined);
  assert.equal(toFeedItemSummary({ ...row, suppress_original: true }).cover, undefined);
  const weiboImage = "https://wx1.sinaimg.cn/large/post.jpg";
  const weibo = toFeedItemSummary({ ...row, channel: "weibo", media: [{ kind: "image", url: weiboImage }] });
  assert.deepEqual(weibo.cover, { url: proxiedImage(weiboImage, "card"), srcSet: proxiedImageSet(weiboImage, "card") });
});

test("source tier and event ownership are separate; mentions of an entity do not establish authority", () => {
  const row = { body_mode: "full" as const, score: 70, timeline_at: now, source_tier: "T2", publisher_role: null, owner_entity_id: null, fact_subject: "Tesla" };
  const org = { ...row, source_tier: "T1_5", publisher_role: "organization", owner_entity_id: "tesla", score: 60 };
  const person = { ...org, publisher_role: "person", score: 90 };
  assert.equal(holdSeatRepresentative([person, org]), person, "both parties involved, so the better report stands");
  const first = { ...row, source_tier: "T1", score: 40, first_party: false };
  assert.equal(holdSeatRepresentative([org, first]), org, "the party involved outranks a first-hand source carrying a weaker report");
  // 占位标准（站长 2026-11-29、12-02 定）：当事人 > 最全 > 权威媒体 > 发布早，同级再比全文、分数。
  const rank = representativePriority;
  for (const subject of [null, "Databricks", "Tesla合作伙伴", "Sam Altman (@sama)"]) {
    assert.equal(rank({ ...org, fact_subject: subject }), 3, String(subject));
  }
  assert.equal(rank({ ...org, fact_subject: "FSD" }), 0, "exact configured product alias");
  assert.equal(rank({ ...org, fact_subject: "Tesla / NIO" }), 0, "explicit co-subject list");
  assert.equal(rank({ ...org, owner_entity_id: "xpeng", fact_subject: "小鹏汽车公司" }), 0, "the company under another of its own names");
  assert.equal(rank({ ...org, owner_entity_id: "catl", fact_subject: "Bosch + CATL" }), 0);
  assert.equal(rank({ ...org, owner_entity_id: "huawei", fact_subject: "引望" }), 0, "the company under a newer name");
  assert.equal(rank({ ...org, owner_entity_id: "huawei", fact_subject: "HIMA" }), 0, "the company's alliance name");
  assert.equal(rank({ ...org, owner_entity_id: "nio", fact_subject: "ONVO" }), 0, "the company's sub-brand");
  assert.equal(rank({ ...org, fact_subject: "Tesla + " }), 3, "incomplete subject list is not evidence");
  assert.equal(rank({ ...org, owner_entity_id: null }), 3);
  assert.equal(rank({ ...org, owner_entity_id: "unregistered-org", fact_subject: "unregistered-org" }), 3, "equal unknown strings are not verified identity");
  assert.equal(rank({ ...org, fact_subject: "Tesla + unregistered-org" }), 3, "an unrecognized co-subject is not silently accepted");
  assert.equal(rank({ ...row, first_party: true } as typeof row), 3, "the first_party flag never elevates a source");

  const outlet = { ...row, source_id: "web-autohome-original" };
  const scoop = { ...row, source_id: "mp-some-blogger", timeline_at: new Date(now.getTime() - 7_200_000) };
  const confirmed = { ...row, source_id: "web-some-outlet", fuller_source: true };
  assert.equal(rank(outlet), 2, "a listed authority outlet sits below the fuller account");
  assert.equal(rank(scoop), 3, "a scoop from an unlisted source is an ordinary report");
  assert.equal(rank(confirmed), 1, "the fuller account sits above the authority list");
  assert.equal(holdSeatRepresentative([outlet, scoop]), outlet, "with nothing else known, the trusted outlet outranks the earlier scoop");
  const restating = { ...outlet, restates_others: true };
  assert.equal(rank(restating), 3, "a trusted outlet passing on someone else's sources is an ordinary report");
  assert.equal(holdSeatRepresentative([scoop, restating]), scoop, "so it does not take the scoop's card");
  assert.equal(holdSeatRepresentative([outlet, confirmed]), confirmed, "surer sources outrank the authority list");
  for (const source_id of ["mp-zhiyuchelian", "weibo-7942993129", "weibopage-7942993129"]) {
    const preferred = { ...row, source_id };
    assert.equal(rank(preferred), 2, `${source_id} is a preferred outlet`);
    assert.equal(holdSeatRepresentative([scoop, preferred]), preferred, `${source_id} can lead an otherwise equal event`);
    assert.equal(holdSeatRepresentative([preferred, confirmed]), confirmed, `${source_id} still yields to a fuller report`);
    assert.equal(rank({ ...preferred, restates_others: true }), 3, `${source_id} cannot borrow authority for a retelling`);
  }
  const pressRow = { channel: "news", source_id: "mp-some-outlet", storyPress: false };
  for (const source_id of ["weibo-7942993129", "weibopage-7942993129"]) {
    assert.deepEqual(seatCandidates([pressRow, { channel: "weibo", source_id, storyPress: true }]).map((r) => r.source_id),
      [pressRow.source_id, source_id], `${source_id} stays in the same-fact race instead of folding to the press`);
  }
  assert.deepEqual(seatCandidates([pressRow, { channel: "weibo", source_id: "weibo-some-account", storyPress: true }]).map((r) => r.source_id),
    [pressRow.source_id], "ordinary Weibo reports still fold to the press");
  assert.equal(holdSeatRepresentative([org, confirmed]), org, "the party involved outranks the fuller account");
  const later = { ...confirmed, timeline_at: new Date(now.getTime() + 3_600_000) };
  assert.equal(holdSeatRepresentative([scoop, later]), later, "a fuller account takes the card from an earlier scoop");
  const retelling = { ...later, restates_others: true };
  assert.equal(rank(retelling), 3, "judged both fuller and restating, it is read as restating");
  assert.equal(holdSeatRepresentative([scoop, retelling]), scoop, "so it does not take the card from the earlier report (2026-12-08: a 50-point post over four 58–60 point reports)");
  // 最全轨的同秒并列同样要有确定的胜负（2026-12-13 席位震荡的余项）：时间并列按 article_id，
  // 结算、重算与日检读到的持卡人才一致，不随输入行序翻。
  const fullTieA = { ...confirmed, article_id: "art-a", timeline_at: now };
  const fullTieB = { ...confirmed, article_id: "art-b", timeline_at: now };
  assert.equal(holdSeatRepresentative([fullTieA, fullTieB]), fullTieA, "fuller-track ties break by article id");
  assert.equal(holdSeatRepresentative([fullTieB, fullTieA]), fullTieA, "the same fuller-track winner whichever order the rows come in");
  const fullEarly = { ...confirmed, article_id: "art-e", timeline_at: now };
  const fullLate = { ...confirmed, article_id: "art-f", timeline_at: new Date(now.getTime() + 60_000) };
  assert.equal(holdSeatRepresentative([fullLate, fullEarly]), fullLate, "within the fuller track the later report still wins on time");
  assert.equal(holdSeatRepresentative([fullEarly, fullLate]), fullLate, "…whichever order the rows come in");
  // 查询漏了编号或历史行没有编号时，比较器拿不到可比较的并列键：回退为保持输入行序的先者
  //（与改动前一致，不该抛错也不该翻面）。
  const noIdA = { ...confirmed, timeline_at: now };
  const noIdB = { ...confirmed, timeline_at: now };
  assert.equal(holdSeatRepresentative([noIdA, noIdB]), noIdA, "without article ids the first row still wins the tie");
  assert.equal(holdSeatRepresentative([noIdB, noIdA]), noIdB, "…and the fallback keeps following the input order");
  // 兜底轨（剩余普通报道）里粉丝多的账号拿卡：KOL、大V 替代小卡拉米（站长 2026-12-13）。
  // 没有粉丝数的（历史条目、普通媒体）排在有数的后面，同数按发布早；当事人与权威两轨不受影响。
  const nobody = { ...scoop, author_followers: 20_000 };
  const bigv = { ...scoop, timeline_at: new Date(now.getTime() + 3_600_000), author_followers: 2_000_000 };
  assert.equal(holdSeatRepresentative([nobody, bigv]), bigv, "a KOL takes the card from the earlier small account");
  const echo = { ...bigv, restates_others: true };
  assert.equal(holdSeatRepresentative([echo, nobody]), nobody, "a large account repeating a smaller one does not take its card");
  assert.equal(holdSeatRepresentative([nobody, echo]), nobody);
  const earlierEcho = { ...nobody, restates_others: true };
  assert.equal(holdSeatRepresentative([echo, earlierEcho]), earlierEcho, "when all reports restate, the earliest wins regardless of following");
  assert.equal(holdSeatRepresentative([earlierEcho, echo]), earlierEcho);
  const smallv = { ...bigv, author_followers: 800_000 };
  assert.equal(holdSeatRepresentative([bigv, smallv]), bigv, "more followers wins within the leftover track");
  const tie = { ...bigv, timeline_at: scoop.timeline_at };
  assert.equal(holdSeatRepresentative([bigv, tie]), tie, "equal followings fall back to who reported first");
  const media = { ...scoop, author_followers: null, timeline_at: new Date(now.getTime() + 3_600_000) };
  assert.equal(holdSeatRepresentative([scoop, media]), scoop, "two accounts without followings keep the earlier report");
  assert.equal(holdSeatRepresentative([bigv, media]), bigv, "an account without a follower count ranks behind one that has it");
  assert.equal(holdSeatRepresentative([outlet, bigv]), outlet, "the authority track is untouched by followings");
  assert.equal(holdSeatRepresentative([org, bigv]), org, "the party track is untouched by followings");
  // 同秒并列（同账号一次扫描写的两帖）必须定序：按 article_id，与读回的行序无关（fact 12335 震荡实录）。
  const tieA = { ...bigv, article_id: "a1", author_followers: null };
  const tieB = { ...bigv, article_id: "b2", author_followers: null };
  assert.equal(holdSeatRepresentative([tieA, tieB]), tieA, "equal timestamps fall back to the article id");
  assert.equal(holdSeatRepresentative([tieB, tieA]), tieA, "the tie is settled the same whatever the input order");
});

test("an entity answers to each of its names, whatever the case or spacing; a sentence naming it is not a name", () => {
  // The lookup reads an index built once, because a timeline read asks for every selected report; it answers
  // as a search through every name of every entity does (that search is repeated here as the reference).
  const names = new Map(Object.entries(ENTITIES).map(([id, entity]) => [id, [id, ...entityNames(entity)]] as const));
  const norm = (text: string) => text.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, "");
  const reference = (name: string) => {
    const owners = [...names].filter(([, aliases]) => aliases.some((alias) => norm(alias) === norm(name))).map(([id]) => id);
    return owners.length > 1 ? null : owners[0] ?? null;
  };
  for (const [id, aliases] of names) {
    for (const alias of aliases) assert.equal(entityIdentity(alias), reference(alias), `${id}: ${alias}`);
    assert.equal(entityIdentity(`  ${aliases[1]!.toUpperCase()}  `), reference(aliases[1]!), "case and spacing do not matter");
    assert.equal(entityIdentity(`${aliases[1]!} 发新车`), null, "a sentence is not a name");
  }
  assert.equal(entityIdentity("  "), null);
  assert.equal(entityIdentity(null), null);
});

test("mentions cannot choose a timeline origin, anchor, representative, or a latest-progress link", async () => {
  const organization = await source("organization", "T1_5", "tesla", "organization");
  const media = await source("media", "T2");
  const t1 = await source("t1", "T1");
  const g = await story();
  const official = await report(organization, g, { title: "Dots 正式发布", hours: 3, score: 65 });
  const latest = await report(media, g, { title: "Dots 后续更新", hours: 2, score: 90 });
  const earlyMention = await report(t1, g, { title: "EARLY ROUNDUP", hours: 90, role: "mention" });
  const lateMention = await report(t1, g, { title: "LATEST ROUNDUP", hours: 1, role: "mention" });
  await report(t1, g, { title: "未入选官网稿", hours: 4, selected: false, score: 30 });
  const q = { channel: "all" as const, category: null, tag: key, now };
  const timeline = await loadTimeline(q);
  const card = timeline.cards.find(c => c.key === `f${g.factId}`)!;
  assert.equal(card.item.id, official);
  assert.equal(card.anchorAt, at(3).toISOString());
  assert.ok(timeline.cards.some(c => c.key === `a${earlyMention}`) && timeline.cards.some(c => c.key === `a${lateMention}`), "a stale mention projection stays an independent selected article");
  assert.equal((await loadStoryFollowups(g.storyPublicId, now))!.items[0]!.representative.id, official);
  const group = await loadGroupReports({ factPublicId: g.factPublicId, channel: "all", category: null, tag: key }, now);
  assert.equal(group?.reports.length, 3, "only primary/report members are same-fact reports");
  const detail = (await loadStoryDetail(g.storyId, now))!;
  assert.equal(detail.developments[0]!.representative.id, official, "unselected T1 cannot enter the selected representative pool");
  assert.equal(detail.firstReportAt, at(4).toISOString());
  assert.deepEqual(detail.latestReport, { id: latest });
  assert.equal(detail.latest, "Dots 后续更新");
  assert.equal(detail.officialReports.length, 1, "only tier T1 has the first-party label");
  assert.equal(detail.developments[0]!.representative.source.firstParty, false);
  const edition = await candidates(at(100), now);
  assert.equal(edition.find((c) => c.factId === g.factPublicId)?.itemId, official, "report editions use the same authority within their own time window");
  assert.equal(edition.find((c) => c.itemId === official)?.firstParty, false);
  assert.equal(edition.find((c) => c.itemId === earlyMention)?.factId, null, "a related roundup stays independent in reports");
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${latest}`;
  const after = (await loadStoryDetail(g.storyId, now))!;
  assert.equal(after.latestReport!.id, official);
  assert.equal(after.latest, "Dots 正式发布");
  assert.equal((await v1Story(g.storyId))!.story.latest, after.latest);
  const firstParty = await loadTimeline({ ...q, channel: "firstParty" });
  assert.ok(!firstParty.cards.some(c => c.item.id === official), "a stale true projection flag cannot put T1_5 into first-party channel");
});

// The detail's group badge and its expanded report list must count the same evidence, even while
// an old projection still points to a fact after a report became a mention or composite.
test("item detail counts the same fact evidence as its expanded group", async () => {
  const s = await source("detail-count", "T1");
  const other = await source("detail-count-other", "T2");
  const g = await story();
  const main = await report(s, g, { title: "事件原始报道", hours: 3 });
  const supplement = await report(other, g, { title: "事件补充报道", hours: 2 });
  await report(other, g, { title: "只提及该事件", hours: 1, role: "mention" });
  const composite = await report(other, g, { title: "多个事件的综合稿", hours: 1 });
  await sql`UPDATE analyses SET output = output || '{"scope":"composite"}'::jsonb WHERE article_id = ${composite}`;
  const detail = await loadItemDetail(main, "zh", now);
  assert.equal(detail.kind, "found");
  if (detail.kind !== "found") return;
  const expanded = (await loadGroupReports({ factPublicId: g.factPublicId, channel: "all", category: null, tag: null }, now))!;
  assert.equal(expanded.reports.length, 2);
  assert.equal(detail.item.group!.reportCount, expanded.reports.length);
  assert.equal(detail.item.group!.additionalSourceCount, 1);
  assert.deepEqual(detail.item.storyReports.map(r => r.id), [supplement]);
  assert.equal(detail.item.storyReportCount, 1);
});

test("item detail prioritizes current first-party sources and limits copies to public event reports", async () => {
  const media = await source("detail-press", "T2");
  const issuer = await source("detail-issuer", "T1");
  const signal = await source("detail-signal", "T1");
  const g = await story();
  const main = await report(media, g, { title: "原始报道", hours: 10 });
  const first = await report(issuer, g, { title: "一手公告", hours: 12, selected: false });
  await sql`UPDATE sources SET name = '公告方（后台备注）' WHERE id = ${issuer}`;
  await sql`UPDATE publications SET summary = '公告的公开摘要', published_at = NULL,
    url = 'https://m.weibo.cn/u/1670183810?weibo_post=89a2b251#89a2b251' WHERE article_id = ${first}`;
  const corrected = await report(media, g, { title: "已更正的报道", hours: 1 });
  await sql`INSERT INTO editorial_overrides (article_id, fields, reason) VALUES
    (${corrected}, ${sql.json({ publicCorrections: [{ at: now.toISOString(), note: "更正日期" }] })}, '内部理由')`;
  for (let i = 2; i <= 8; i++) await report(media, g, { title: `跟进报道 ${i}`, hours: i });
  await report(signal, g, { title: "只计热度", hours: 1 });
  await sql`UPDATE sources SET participation_mode = 'hot_signal' WHERE id = ${signal}`;
  await report(issuer, g, { title: "尚未到公开时间", hours: -1 });
  const withdrawn = await report(issuer, g, { title: "已撤下", hours: 1 });
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${withdrawn}`;

  const detail = await loadItemDetail(main, "zh", now);
  assert.equal(detail.kind, "found");
  if (detail.kind !== "found") return;
  assert.equal(detail.item.storyReportCount, 9);
  assert.equal(detail.item.storyReports.length, 8);
  const [official, correction] = detail.item.storyReports;
  assert.deepEqual(official, {
    id: first, title: "一手公告", summary: "公告的公开摘要", sourceName: "公告方", firstParty: true, selected: false,
    originalUrl: "https://m.weibo.cn/u/1670183810", publishedAt: null, timelineAt: at(12).toISOString(),
  });
  assert.equal(correction!.id, corrected);
  assert.equal(correction!.firstParty, false);
  assert.equal(correction!.summary, null);
  assert.equal(correction!.publishedAt, at(1).toISOString());
  assert.equal(correction!.originalUrl, `https://example.org/${corrected}`);
});

test("an article without a licensed body can use a current event digest, never raw evidence or a stale digest", async () => {
  const media = await source("article-overview", "T2");
  const g = await story();
  const main = await report(media, g, { title: "首条消息", hours: 2 });
  const account = await source("article-overview-account", "T2");
  const other = await report(account, g, { title: "补充消息", hours: 1 });
  await sql`UPDATE articles SET body_html='<p>站外版权原稿</p>', body_text='站外版权原稿' WHERE id=${main}`;
  await sql`UPDATE publications SET channel='weibo', summary='短帖全文' WHERE article_id=${other}`;
  await composeStoryDigest(g.storyId);
  const read = async () => {
    const result = await loadItemDetail(main, "zh", now);
    assert.equal(result.kind, "found");
    return result.item;
  };
  const calls = provider.hits();
  const item = await read();
  assert.equal(item.body, null);
  assert.equal(item.storyDigest?.text, (await loadStoryDetail(g.storyId, now))!.digest);
  assert.equal(item.storyDigest?.reportCount, 2);
  assert.ok(item.storyDigest?.updatedAt);
  assert.doesNotMatch(JSON.stringify(item), /站外版权原稿|短帖全文|Tasks consume usage/);
  await sql`UPDATE publications SET visibility='summary-only' WHERE article_id=${main}`;
  const limited = await read();
  assert.equal(limited.storyDigest, undefined);
  assert.deepEqual(limited.storyReports, []);
  await sql`UPDATE publications SET visibility='public' WHERE article_id=${main}`;
  await sql`UPDATE sources SET participation_mode='hot_signal' WHERE id=${account}`;
  assert.equal((await read()).storyDigest, undefined, "a heat-only source cannot keep the old overview visible");
  await sql`UPDATE sources SET participation_mode='editorial' WHERE id=${account}`;
  await sql`UPDATE publications SET suppress_original=true WHERE article_id=${other}`;
  const suppressed = await read();
  assert.equal(suppressed.storyReports[0]!.originalUrl, null);
  assert.equal(suppressed.storyDigest, undefined);
  await sql`UPDATE publications SET suppress_original=false WHERE article_id=${other}`;
  await sql`INSERT INTO editorial_overrides (article_id, fields, reason) VALUES
    (${other}, ${sql.json({ publicCorrections: [{ at: now.toISOString(), note: "补充更正" }] })}, '更正')`;
  assert.equal((await read()).storyDigest, undefined, "a correction note alone can invalidate the overview");
  await sql`DELETE FROM editorial_overrides WHERE article_id=${other}`;
  assert.deepEqual((await read()).storyDigest, item.storyDigest);
  await sql`UPDATE publications SET summary='更正后的数字' WHERE article_id=${other}`;
  assert.equal((await read()).storyDigest, undefined);
  await sql`UPDATE publications SET summary='短帖全文', visibility='withdrawn' WHERE article_id=${other}`;
  const after = await read();
  assert.equal(after.storyDigest, undefined);
  assert.equal(after.storyReportCount, 0);
  assert.equal(provider.hits(), calls, "reading never writes an overview");
});

test("purchase terms keep conflicting amounts and deadlines tied to current evidence for the same fact", async () => {
  const g = await story("新车上市");
  const official = await source("车企公告（内部标记）", "T1");
  const media = await source("汽车报道", "T2");
  await sql`UPDATE sources SET site_fulltext=false WHERE id IN (${official}, ${media})`;
  const main = await report(official, g, { title: "新车上市权益公布", hours: 6 });
  const other = await report(media, g, { title: "购车补贴详情", hours: 1 });
  const [another] = await sql`INSERT INTO facts (public_id, story_id, title)
    VALUES (${randomUUID()}, ${g.storyId}, '另一车型') RETURNING id`;
  const unrelated = await report(media, { ...g, factId: Number(another!.id) }, { title: "另一车型上市", hours: 2 });
  const loan = "3年10万元免息或5000元置换补贴二选一。";
  async function evidence(id: string, quotes: string[]) {
    const body = "未授权的报道正文。" + quotes.join("");
    await sql`UPDATE articles SET body_status='ok', body_text=${body}, body_html=${"<p>" + body + "</p>"} WHERE id=${id}`;
    await sql`UPDATE analyses SET output=${sql.json({ fact: { conditions: quotes.map(quote => ({ quote })) } })}
      WHERE article_id=${id}`;
  }
  await evidence(main, ["支付1000元订金抵5000元购车款，截至2027年1月31日。", loan]);
  await evidence(other, ["支付2000元订金抵8000元购车款，截至2027年2月28日。", loan]);
  await evidence(unrelated, ["支付3000元订金抵9000元购车款，截至2027年3月31日。"]);
  const read = async () => {
    const result = await loadItemDetail(main, "zh", now);
    assert.equal(result.kind, "found");
    return result.item;
  };
  const calls = provider.hits();
  const item = await read();
  const first = { name: "车企公告", url: `https://example.org/${main}`, publishedAt: at(6).toISOString() };
  const second = { name: "汽车报道", url: `https://example.org/${other}`, publishedAt: at(1).toISOString() };
  const deposit = { text: "订金 1000 元抵 5000 元，截止日期为 2027 年 1 月 31 日", sources: [first] };
  const choice = "3 年免息额度 10 万元，与 5000 元置换补贴不可同享";
  assert.deepEqual(item.purchaseTerms, [
    deposit,
    { text: "订金 2000 元抵 8000 元，截止日期为 2027 年 2 月 28 日", sources: [second] },
    { text: choice, sources: [first, second] },
  ]);
  assert.equal(item.body, null);
  assert.doesNotMatch(JSON.stringify(item), /未授权的报道正文|支付\d+元订金|3年10万元免息|内部标记/);
  const onlyFirst = [deposit, { text: choice, sources: [first] }];
  await sql`INSERT INTO editorial_overrides (article_id,fields,reason) VALUES
    (${other}, ${sql.json({ publicCorrections: [{ at: now.toISOString(), note: "金额更正" }] })}, '审核')`;
  assert.deepEqual((await read()).purchaseTerms, onlyFirst);
  await sql`DELETE FROM editorial_overrides WHERE article_id=${other}`;
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${other}`;
  assert.deepEqual((await read()).purchaseTerms, onlyFirst);
  await sql`UPDATE articles SET body_text=${loan} WHERE id=${main}`;
  assert.deepEqual((await read()).purchaseTerms, [{ text: choice, sources: [first] }], "missing deposit evidence drops just that term");
  await sql`UPDATE publications SET suppress_original=true WHERE article_id=${main}`;
  assert.equal((await read()).purchaseTerms, undefined);
  assert.equal(provider.hits(), calls);
});

test("briefs expose verified facts only for the exact original material, analysis and public copy", async () => {
  const media = await source("detail-facts", "T2");
  await sql`UPDATE sources SET site_fulltext=false WHERE id=${media}`;
  const title = "车企公布交付安排";
  const id = await report(media, await story(title), { title, hours: 3 });
  const bodyText = "未授权的原文。本次交付将率先在全国十二座城市展开。";
  const detailFacts = ["首批交付覆盖十二座城市。"];
  const hash = detailFactsHash({ title, bodyText, url: `https://example.org/${id}`, publishedAt: at(3), publicationTime: null }, detailFacts);
  await sql`UPDATE articles SET body_status='ok', body_text=${bodyText}, body_html=${"<p>" + bodyText + "</p>"} WHERE id=${id}`;
  await sql`UPDATE analyses SET output=output || ${sql.json({ detailFacts, detailFactsHash: hash })} WHERE article_id=${id}`;
  const read = async () => {
    const result = await loadItemDetail(id, "zh", now);
    assert.equal(result.kind, "found");
    return result.item;
  };
  const item = await read();
  assert.deepEqual(item.detailFacts, detailFacts);
  assert.equal(item.body, null);
  const exported = await exportMarkdown(id);
  assert.ok(exported);
  for (const text of [JSON.stringify(item), exported.body]) {
    assert.doesNotMatch(text, /未授权的原文|率先在全国|Tasks consume usage/);
    assert.ok(!text.includes(hash));
  }
  await sql`UPDATE articles SET body_text='原稿已经改写' WHERE id=${id}`;
  assert.equal((await read()).detailFacts, undefined, "a source edit can precede the revision update");
  await sql`UPDATE articles SET body_text=${bodyText}, published_at=${at(4)} WHERE id=${id}`;
  await sql`UPDATE publications SET published_at=${at(4)} WHERE article_id=${id}`;
  assert.equal((await read()).detailFacts, undefined, "date corrections do not require a revision bump");
  await sql`UPDATE articles SET published_at=${at(3)} WHERE id=${id}`;
  await sql`UPDATE publications SET published_at=${at(3)}, summary='编辑修订后的摘要' WHERE article_id=${id}`;
  assert.equal((await read()).detailFacts, undefined);
  await sql`UPDATE publications SET summary=${title} WHERE article_id=${id}`;
  assert.deepEqual((await read()).detailFacts, detailFacts);
  await sql`INSERT INTO editorial_overrides (article_id,fields,reason) VALUES
    (${id}, ${sql.json({ publicCorrections: [{ at: now.toISOString(), note: "交付范围更正" }] })}, '审核')`;
  assert.equal((await read()).detailFacts, undefined);
  await sql`DELETE FROM editorial_overrides WHERE article_id=${id}`;
  await sql`UPDATE analyses SET output=output || ${sql.json({ detailFacts: ["首批交付覆盖十六座城市。"] })} WHERE article_id=${id}`;
  assert.equal((await read()).detailFacts, undefined, "a reused hash cannot validate different lines");
});

// A newer archive report may remain readable without qualifying as news. It cannot become the
// machine-only latest development while the website points at a different report; archive-only
// stories still need one shared readable fallback.
test("website and machine stories choose the same latest development and archive fallback", async () => {
  const s = await source("latest-scope", "T1");
  const g = await story();
  const news = await report(s, g, { title: "仍然公开的最近进展", hours: 3, selected: false });
  const archive = await report(s, g, { title: "未进入公开列表的近期归档稿", hours: 1, selected: false });
  await sql`UPDATE publications SET eligible = false WHERE article_id = ${archive}`;
  for (const [expectedId, expectedTitle, expectedHours] of [[news, "仍然公开的最近进展", 3], [archive, "未进入公开列表的近期归档稿", 1]] as const) {
    const site = (await loadStoryDetail(g.storyId, now))!;
    const api = (await v1Story(g.storyId))!.story;
    assert.equal(site.latest, expectedTitle);
    assert.equal(site.latestReport!.id, expectedId);
    assert.equal(site.latestAt, at(expectedHours).toISOString());
    assert.equal(api.latest, site.latest);
    assert.equal(api.latestAt, site.latestAt);
    assert.equal(site.reportCount, 2);
    assert.equal(api.reportCount, 2);
    await sql`UPDATE publications SET eligible = false WHERE article_id = ${news}`;
  }
});

/** Minutes, by the database's clock, until each of the story's waiting digests is due. */
const waitingDigests = async (storyId: number) => (await sql<{ minutes: number }[]>`
  SELECT extract(epoch FROM start_after - now()) / 60 AS minutes FROM pgboss.job
  WHERE name = ${QUEUES.digest} AND data->>'storyId' = ${String(storyId)} AND state = 'created' ORDER BY start_after`).map((j) => j.minutes);
/** What the worker owes the story a minute from now: [the digests then due, the model calls running them took]. */
const runDueDigests = async (storyId: number) => {
  await sql`UPDATE pgboss.job SET start_after = now() WHERE name = ${QUEUES.digest} AND data->>'storyId' = ${String(storyId)}
    AND state = 'created' AND start_after <= now() + interval '70 seconds'`;
  const due = await sql<{ data: { storyId: number; automatic?: boolean } }[]>`DELETE FROM pgboss.job WHERE name = ${QUEUES.digest} AND data->>'storyId' = ${String(storyId)}
    AND state = 'created' AND start_after <= now() RETURNING data`;
  const calls = provider.hits();
  for (const row of due) await runDigestJob(row.data);
  return [due.length, due.length ? provider.hits() - calls : 0] as const;
};

// A burst of reports costs one rewrite. Only a digest that still stands — readers keep seeing it —
// holds the next rewrite back; the first digest, one that lost its evidence and a regroup are written at once.
test("the rewrite grouping asks for waits only while the story's digest still stands", async () => {
  const s = await source("digest-debounce", "T1");
  const g = await story();
  const main = await report(s, g, { title: "事件原始报道", hours: 3 });
  const key = `story:${g.storyId}`;
  const waiting = () => waitingDigests(g.storyId);
  const runDue = () => runDueDigests(g.storyId);
  /** The story has exactly one waiting rewrite, due within the minute. */
  const atOnce = async (why: string) => {
    const [minutes, extra] = await waiting();
    assert.ok(minutes > -1 && minutes <= 1.5 && extra === undefined, `${why}: due in ${minutes} minutes`);
  };

  await enqueueDigest(g.storyId);
  await atOnce("a story's first digest is written at once");
  assert.deepEqual(await runDue(), [1, 1]);
  assert.ok((await storyTexts([g.storyId], now)).get(g.storyId)!.digest, "the digest stands: its report is still public evidence");

  await report(s, g, { title: "事件补充报道", hours: 1 });
  await enqueueDigest(g.storyId);
  const [minutes] = await waiting();
  assert.ok(minutes! > 29 && minutes <= 30, `a digest written just now holds the next rewrite back for half an hour, not ${minutes} minutes`);
  await enqueueDigest(g.storyId);
  assert.equal((await waiting()).length, 1, "a second report of the same story adds no second waiting rewrite");
  assert.deepEqual(await runDue(), [0, 0], "nothing is due yet: the burst has cost no rewrite");

  assert.ok(await enqueue(QUEUES.digest, { storyId: g.storyId }, { singletonKey: key }), "an editor's own change to the story is not held behind it");
  assert.deepEqual(await runDue(), [1, 1], "the editor's rewrite runs now");
  await sql`UPDATE pgboss.job SET start_after = now() WHERE name = ${QUEUES.digest} AND data->>'storyId' = ${String(g.storyId)} AND state = 'created'`;
  assert.deepEqual(await runDue(), [1, 0], "the rewrite that was held back then finds the digest already current and costs no call");

  await report(s, g, { title: "临近半小时结束时的报道", hours: 1 });
  await sql`UPDATE stories SET digest_updated_at = now() - interval '29.5 minutes' WHERE id = ${g.storyId}`;
  await enqueueDigest(g.storyId);
  await atOnce("a report arriving as the half hour runs out is written within the minute");
  await enqueueDigest(g.storyId);
  assert.equal((await waiting()).length, 1, "reports of one story leave one waiting rewrite, whichever side of the minute they fall on");
  assert.deepEqual(await runDue(), [1, 1]);

  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${main}`;
  assert.equal((await storyTexts([g.storyId], now)).get(g.storyId)!.digest, null, "the digest lost the evidence it was written from");
  await enqueueDigest(g.storyId);
  await atOnce("a digest that lost its evidence is written again at once");
  assert.deepEqual(await runDue(), [1, 1]);
  await sql`UPDATE publications SET visibility = 'public' WHERE article_id = ${main}`;

  await sql`UPDATE stories SET digest_updated_at = now() - interval '31 minutes' WHERE id = ${g.storyId}`;
  await enqueueDigest(g.storyId);
  await atOnce("so is one whose last rewrite was half an hour ago");
  await sql`DELETE FROM pgboss.job WHERE name = ${QUEUES.digest} AND data->>'storyId' = ${String(g.storyId)} AND state = 'created'`;
  await sql`UPDATE stories SET digest_updated_at = now() WHERE id = ${g.storyId}`;
  await enqueueDigest(g.storyId, true);
  await atOnce("and one an editor asked for by regrouping, whatever the digest's age");
});

// Every rewrite of a big story sends all of its reports, so its digest waits longer: the reports of two
// hours go into one rewrite. The wait is told by the digest's own size and counts from its last rewrite.
test("a digest written from eleven reports or more holds the next rewrite back for two hours, a smaller one for half an hour", async () => {
  const s = await source("digest-big", "T1");
  const big = await story();
  const small = await story();
  for (let i = 0; i < 10; i++) {
    await report(s, big, { title: `大事件的第 ${i + 1} 篇报道`, hours: 12 - i });
    await report(s, small, { title: `小事件的第 ${i + 1} 篇报道`, hours: 12 - i });
  }
  await report(s, big, { title: "大事件的第 11 篇报道", hours: 1 });
  assert.equal((await composeStoryDigest(big.storyId)).updated, true);
  assert.equal((await composeStoryDigest(small.storyId)).updated, true);

  await report(s, big, { title: "大事件两小时里到的报道", hours: 0.5 });
  await enqueueDigest(big.storyId);
  await enqueueDigest(small.storyId);
  const [bigWait] = await waitingDigests(big.storyId);
  const [smallWait] = await waitingDigests(small.storyId);
  assert.ok(bigWait! > 118 && bigWait! <= 120, `a digest written from eleven reports holds the next rewrite back for two hours, not ${bigWait} minutes`);
  assert.ok(smallWait! > 28 && smallWait! <= 30, `one written from ten holds it back for half an hour, not ${smallWait} minutes`);

  await sql`UPDATE stories SET digest_updated_at = now() - interval '100 minutes' WHERE id = ${big.storyId}`;
  await sql`DELETE FROM pgboss.job WHERE name = ${QUEUES.digest} AND data->>'storyId' = ${String(big.storyId)} AND state = 'created'`;
  await enqueueDigest(big.storyId);
  const [rest] = await waitingDigests(big.storyId);
  assert.ok(rest! > 18 && rest! <= 20.5, `the two hours count from the last rewrite: twenty minutes remain, not ${rest}`);

  await report(s, small, { title: "小事件的第 11 篇报道", hours: 0.5 });
  assert.equal((await composeStoryDigest(small.storyId)).updated, true, "the small story is rewritten with its eleventh report");
  await enqueueDigest(small.storyId);
  assert.ok((await waitingDigests(small.storyId)).at(-1)! > 118, "and its next rewrite is held back for two hours from then on");
});

// The queue holds one waiting job per key. A job an earlier digest left waiting — up to two hours out —
// neither holds back a rewrite that is due now nor stands in for one a later digest asks for.
test("a rewrite an earlier digest left waiting does not hold back a later one", async () => {
  const s = await source("digest-stale", "T1");
  const g = await story();
  const main = await report(s, g, { title: "事件的原始报道", hours: 3 });
  for (let i = 1; i <= 10; i++) await report(s, g, { title: `事件的第 ${i + 1} 篇报道`, hours: 2 });
  assert.equal((await composeStoryDigest(g.storyId)).updated, true);
  const waiting = () => waitingDigests(g.storyId);
  const runDue = () => runDueDigests(g.storyId);

  await report(s, g, { title: "两小时里到的第一篇报道", hours: 0.5 });
  await enqueueDigest(g.storyId);
  assert.ok((await waiting())[0]! > 118, "the rewrite waits for the digest's two hours");

  // The evidence under the digest changes (a corrected report): what the next report asks for is due now.
  await sql`UPDATE publications SET summary = '更正后的摘要' WHERE article_id = ${main}`;
  assert.equal((await storyTexts([g.storyId], now)).get(g.storyId)!.digest, null, "the digest no longer stands");
  await report(s, g, { title: "更正之后到的报道", hours: 0.25 });
  await enqueueDigest(g.storyId);
  let due = await waiting();
  assert.equal(due.length, 2, `the rewrite due now is asked for beside the one still waiting: ${due} minutes`);
  assert.ok(due[0]! > -1 && due[0]! <= 1.5, `it is due within the minute, not in ${due[0]} minutes`);
  assert.ok(due[1]! > 118, "and the earlier one is still where it was");
  assert.deepEqual(await runDue(), [1, 1], "the rewrite due now is written");
  assert.ok((await storyTexts([g.storyId], now)).get(g.storyId)!.digest, "the story has a digest again");
  // The job the earlier digest left finds the digest current and costs nothing.
  await sql`UPDATE pgboss.job SET start_after = now() WHERE name = ${QUEUES.digest} AND data->>'storyId' = ${String(g.storyId)} AND state = 'created'`;
  assert.deepEqual(await runDue(), [1, 0]);

  // An editor rewrites the digest while a rewrite is waiting; a report arriving late in the newer digest's
  // two hours is told from that digest, not from the moment the earlier one had left.
  await report(s, g, { title: "编辑改写之前到的报道", hours: 0.2 });
  await enqueueDigest(g.storyId);
  assert.ok((await waiting())[0]! > 118);
  assert.ok(await enqueue(QUEUES.digest, { storyId: g.storyId }, { singletonKey: `story:${g.storyId}` }), "the editor's rewrite is not held behind it");
  assert.deepEqual(await runDue(), [1, 1]);
  await sql`UPDATE stories SET digest_updated_at = now() - interval '115 minutes' WHERE id = ${g.storyId}`;
  await report(s, g, { title: "两小时快结束时到的报道", hours: 0.1 });
  await enqueueDigest(g.storyId);
  due = await waiting();
  assert.equal(due.length, 2, `a rewrite is asked for under the newer digest: ${due} minutes`);
  assert.ok(due[0]! > 3 && due[0]! <= 5.5, `due in five minutes, not in ${due[0]} minutes`);
  assert.ok(due[1]! > 117, "and the job the earlier digest left is still waiting on its own");
});

test("routine digests wait for more coverage or a new fact and regrouping keeps all the public evidence", async () => {
  const s = await source("digest-routine", "T2");
  const g = await story();
  const ordinary = { selected: false, score: 18 };
  const a = await report(s, g, { ...ordinary, title: "普通报道", hours: 3 });
  await report(s, g, { ...ordinary, title: "普通报道的跟进", hours: 2 });
  await enqueueDigest(g.storyId);
  assert.deepEqual(await runDueDigests(g.storyId), [1, 0], "the second report of the same fact costs no call");
  const detail = (await loadStoryDetail(g.storyId, now))!;
  assert.equal(detail.reportCount, 2);
  assert.ok(detail.excerpt);
  assert.equal(detail.latest, "普通报道的跟进");

  await enqueueDigest(g.storyId, true);
  assert.deepEqual(await runDueDigests(g.storyId), [1, 1], "the editor can ask for this story now");
  await report(s, g, { ...ordinary, title: "又一家转述", hours: 1 });
  const auto = () => composeStoryDigest(g.storyId, { automatic: true });
  assert.deepEqual(await auto(), { updated: false });
  assert.ok((await loadStoryDetail(g.storyId, now))!.digest, "a still supported digest remains visible");

  await sql`UPDATE publications SET summary = '更正后的普通报道' WHERE article_id = ${a}`;
  assert.equal((await auto()).updated, true, "a correction never waits for a larger event");
  assert.ok(digestPrompt.includes("更正后的普通报道"));
  await report(s, g, { ...ordinary, title: "后来入选", hours: 0.5, selected: true });
  assert.equal((await auto()).updated, true, "a selected report brings the story back immediately");
  assert.ok(digestPrompt.includes("后来入选"));
});

test("a daily highlight candidate outside the selection still gets product classification with its digest", async () => {
  const s = await source("digest-high-score", "T2");
  const g = await story();
  await report(s, g, { selected: false, title: "高分候选", hours: 2, score: 78 });
  await report(s, g, { selected: false, title: "低分跟进", hours: 1, score: 9 });
  await enqueueDigest(g.storyId);
  assert.deepEqual(await runDueDigests(g.storyId), [1, 1]);
});

test("a tight month keeps the story readable and a later selection still gets its digest", async () => {
  const s = await source("digest-tight", "T2");
  const g = await story();
  const ids = [];
  for (let i = 0; i < 3; i++) {
    ids.push(await report(s, g, { title: `报道 ${i}`, hours: 4 - i, selected: false, score: 10 }));
  }
  await sql`UPDATE publications SET summary = NULL WHERE article_id = ${ids[0]!}`;
  const month = beijingDate(now).slice(0, 7);
  await sql`INSERT INTO settings (key, value) VALUES
    ('cost.hardCap', ${sql.json({ monthlyCNY: 2000, usdCny: 6.7 })}),
    ('cost.hardCap.opening', ${sql.json({ month, cny: 1920 })})`;
  try {
    await enqueueDigest(g.storyId);
    assert.deepEqual(await runDueDigests(g.storyId), [1, 0]);
    const detail = (await loadStoryDetail(g.storyId, now))!;
    assert.equal(detail.reportCount, 3);
    assert.equal(detail.excerpt?.text, "报道 2");
    assert.equal(detail.excerpt?.sourceName, "digest-tight");
  } finally {
    await sql`DELETE FROM settings WHERE key IN ('cost.hardCap', 'cost.hardCap.opening')`;
  }
  await report(s, g, { title: "新增精选报道", hours: 1 });
  await enqueueDigest(g.storyId);
  assert.deepEqual(await runDueDigests(g.storyId), [1, 1]);
});

test("only routine digests wait for the cheaper window, then give way as the monthly budget gets tight", () => {
  const three = ["a","b","c"].map(id => ({ id, fact_id: 1 }));
  const more = [...three, { id: "d", fact_id: 2 }];
  const normal = { conserve: false, tight: false, peak: false };
  const conserve = { ...normal, conserve: true };
  const deferred = routineDigestTime(21, three, [], { ...normal, peak: true }, new Date("2026-12-15T10:20:00+08:00"));
  assert.ok(deferred instanceof Date && deferred >= new Date("2026-12-15T12:00:00+08:00") && deferred < new Date("2026-12-15T12:15:00+08:00"));
  assert.equal(routineDigestTime(21, three, [], normal, now), "write");
  assert.equal(routineDigestTime(21, three, [], conserve, now), "skip");
  assert.equal(routineDigestTime(21, more, ["a","b","c"], conserve, now), "write");
  assert.equal(routineDigestTime(21, more, ["a","b","c"], { ...conserve, tight: true }, now), "skip");
});

// One report that was not selected does not make an event read as one: its page opens with that report's
// own summary, and no digest is written until a second report or a selected one joins it.
test("a story told by one report that was not selected gets no digest until a second report or a selected one joins it", async () => {
  const s = await source("digest-unselected", "T1");
  const g = await story();
  await report(s, g, { title: "唯一的一篇报道", hours: 3, selected: false });
  const calls = provider.hits();
  assert.deepEqual(await composeStoryDigest(g.storyId), { updated: false });
  assert.equal(provider.hits(), calls, "no model call");
  const page = (await loadStoryDetail(g.storyId, now))!;
  assert.equal(page.digest, null);
  assert.deepEqual(page.excerpt, { text: "唯一的一篇报道", sourceName: "digest-unselected" }, "the page opens with the report's own summary");

  await report(s, g, { title: "第二篇报道", hours: 1, selected: false });
  assert.equal((await composeStoryDigest(g.storyId)).updated, true, "two reports make an event");
  assert.ok((await loadStoryDetail(g.storyId, now))!.digest);

  const picked = await story();
  await report(s, picked, { title: "入选的报道", hours: 2 });
  assert.equal((await composeStoryDigest(picked.storyId)).updated, true, "so does a selected report");

  const asked = await story();
  await report(s, asked, { title: "编辑要求写综述的报道", hours: 2, selected: false });
  assert.equal((await rewriteStoryDigest(asked.storyId, "测试", "tester")).updated, true, "an editor's rewrite is written as asked");
  assert.equal(provider.hits(), calls + 3);
});

// The rule holds back a new call only. A digest already paid for is set back without one when the evidence
// it was written from returns, and a report that becomes selected with no grouping after it (a source
// published again) asks for its story's digest itself.
test("a digest already paid for is set back without a call, and a report selected outside grouping asks for its story's digest", async () => {
  const s = await source("digest-kept", "T1");
  const g = await story();
  const only = await report(s, g, { title: "入选后又撤下的报道", hours: 2 });
  assert.equal((await composeStoryDigest(g.storyId)).updated, true, "a selected report alone is written");
  // What an earlier digest comes to under the rule: one report outside the selection, since corrected.
  await sql`UPDATE publications SET selected = false, summary = '更正后的摘要' WHERE article_id = ${only}`;
  const calls = provider.hits();
  assert.deepEqual(await composeStoryDigest(g.storyId), { updated: true }, "none is written; the one readers no longer see is cleared");
  assert.equal((await sql`SELECT digest FROM stories WHERE id = ${g.storyId}`)[0]!.digest, null);
  assert.equal(provider.hits(), calls, "without a call");
  await sql`UPDATE publications SET summary = ${"入选后又撤下的报道"} WHERE article_id = ${only}`;
  assert.equal((await composeStoryDigest(g.storyId)).updated, true, "the same evidence returns: the saved digest is set back");
  assert.equal(provider.hits(), calls, "still without a call");
  assert.equal((await loadStoryDetail(g.storyId, now))!.digest, "Dots 的对话可用，但自主执行任务仍然消耗额度。");

  const turned = await story();
  const late = await report(s, turned, { title: "后来才入选的报道", hours: 2, selected: false });
  await sql`UPDATE articles SET grouping_status = 'complete' WHERE id = ${late}`;
  await sql`UPDATE analyses SET selected = true WHERE article_id = ${late}`;
  await publishArticle(late, { now: at(1) });
  const owed = await sql<{ story_id: string }[]>`SELECT data->>'storyId' AS story_id FROM pgboss.job
    WHERE name = ${QUEUES.digest} AND data->>'storyId' = ${String(turned.storyId)} AND state = 'created'`;
  assert.equal(owed.length, 1, "the digest is asked for once");
  assert.equal((await composeStoryDigest(Number(owed[0]!.story_id))).updated, true, "and written: the report is selected now");
  assert.equal(provider.hits(), calls + 1);
  assert.ok((await loadStoryDetail(turned.storyId, now))!.digest);
});

test("digest input excludes mentions and preserves scoped conditions", async () => {
  const s = await source("digest", "T1");
  const g = await story();
  const main = await report(s, g, { title: "Dots 任务仍计费用量", hours: 5 });
  const mention = await report(s, g, { title: "MENTION MUST NOT ENTER DIGEST", hours: 1, role: "mention" });
  const composite = await report(s, g, { title: "COMPOSITE WAITING FOR GROUP CLEANUP", hours: 1 });
  await sql`UPDATE analyses SET output=output || '{"scope":"composite"}'::jsonb WHERE article_id=${composite}`;
  assert.equal((await candidates(at(100), now)).find((c) => c.itemId === composite)?.factId, null, "known composites cannot occupy a report's fact before projection repair");
  assert.equal((await composeStoryDigest(g.storyId)).updated, true);
  assert.ok(digestPrompt.includes("Tasks consume usage.") && digestPrompt.includes("自主执行任务消耗额度"));
  assert.ok(!digestPrompt.includes(mention) && !digestPrompt.includes("MENTION MUST NOT ENTER DIGEST"));
  assert.ok(!digestPrompt.includes(composite), "known composite input is excluded before its stale hard membership is cleaned");
  const calls = provider.hits();
  assert.equal((await composeStoryDigest(g.storyId)).updated, false);
  assert.equal(provider.hits(), calls);
  await sql`UPDATE facts SET conditions='仅自主任务消耗额度，对话不消耗' WHERE id=${g.factId}`;
  assert.equal((await composeStoryDigest(g.storyId)).updated, true, "changed conditions invalidate the saved inputs hash");
  assert.ok(digestPrompt.includes("仅自主任务消耗额度，对话不消耗"));
  const [version] = await sql`SELECT article_ids FROM story_digests WHERE story_id=${g.storyId} ORDER BY version DESC LIMIT 1`;
  assert.deepEqual(version!.article_ids, [main]);
  const remaining = await report(s, g, { title: "保留的后续报道", hours: 2 });
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${main}`;
  const publicStory = (await loadStoryDetail(g.storyId, now))!;
  assert.equal(publicStory.digest, null, "a saved digest loses its withdrawn evidence before any model refresh");
  assert.equal(publicStory.latestReport!.id, remaining);
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id IN ${sql([remaining, composite])}`;
  assert.equal(await v1Story(g.storyId), null, "mentions alone cannot supply an event or invent required v1 latest/time fields");
  const beforeClear = provider.hits();
  assert.equal((await composeStoryDigest(g.storyId)).updated, true);
  assert.equal(provider.hits(), beforeClear, "clearing an empty story does not call a model");
  const [cleared] = await sql`SELECT digest FROM stories WHERE id=${g.storyId}`;
  assert.equal(cleared!.digest, null);
});

test("a long story stores and checks only the reports sent to the digest writer", async () => {
  const s = await source("digest-selection", "T2");
  const g = await story();
  const ids: string[] = [];
  for (let i = 1; i <= 45; i++) {
    ids.push(await report(s, g, { title: `第 ${i} 篇报道`, hours: 46 - i }));
  }
  const latestVersion = async () => (await sql`
    SELECT article_ids, inputs_hash, report_hashes, version FROM story_digests
    WHERE story_id = ${g.storyId} ORDER BY version DESC LIMIT 1`)[0]!;
  const receipts = async () => (await sql`
    SELECT id FROM receipts WHERE purpose = 'story_digest' AND subject = ${`story:${g.storyId}@40`} ORDER BY id`).map(r => r.id);
  async function verifyInputs() {
    const saved = await latestVersion();
    const selection = digestSelection((await digestReports(sql, [g.storyId])).sort(byReportTime));
    assert.deepEqual([...digestPrompt.matchAll(/报道 (evidence-[^｜]+)｜/g)].map(match => match[1]), ids.slice(-40));
    assert.deepEqual(saved.article_ids, ids.slice(-40).sort());
    assert.equal(saved.inputs_hash, digestInputsHash(selection));
    assert.deepEqual(saved.report_hashes, Object.fromEntries(selection.map(r => [r.id, digestReportHash(r)])));
  }

  assert.equal((await composeStoryDigest(g.storyId)).updated, true);
  await verifyInputs();
  const originalReports = await digestReports(sql, [g.storyId]);
  await sql`UPDATE story_digests SET article_ids = ${[...ids].sort()}, inputs_hash = ${digestInputsHash(originalReports)}, report_hashes = NULL
    WHERE story_id = ${g.storyId}`;
  assert.equal((await composeStoryDigest(g.storyId)).updated, true, "a legacy long story is rewritten once");
  assert.doesNotMatch(digestPrompt, /^【已更正】/m, "legacy versions have no per-report baseline");
  await verifyInputs();
  assert.deepEqual(await composeStoryDigest(g.storyId), { updated: false });

  const saved = await latestVersion();
  const paid = await receipts();
  const calls = provider.hits();
  const initialDigest = (await storyTexts([g.storyId])).get(g.storyId)!.digest;
  assert.ok(initialDigest);
  await sql`UPDATE publications SET summary = '更正了一条未选取的旧报道' WHERE article_id = ${ids[2]!}`;
  assert.deepEqual(await composeStoryDigest(g.storyId), { updated: false });
  assert.equal(provider.hits(), calls);
  assert.deepEqual(await receipts(), paid);
  assert.equal((await latestVersion()).version, saved.version);
  assert.equal((await storyTexts([g.storyId])).get(g.storyId)!.digest, initialDigest);

  await sql`UPDATE publications SET summary = '更正了最新报道的摘要' WHERE article_id = ${ids[44]!}`;
  assert.equal((await storyTexts([g.storyId])).get(g.storyId)!.digest, null);
  assert.equal((await composeStoryDigest(g.storyId)).updated, true);
  assert.equal(provider.hits(), calls + 1);
  assert.deepEqual(digestPrompt.match(/^【已更正】报道 .+$/gm)?.map(line => line.split("｜")[0]), [`【已更正】报道 ${ids[44]}`]);
  assert.match(digestPrompt, /更正了最新报道的摘要/);
  assert.equal((await storyTexts([g.storyId])).get(g.storyId)!.digest, initialDigest);
  await verifyInputs();
});

// A prompt change reaches a story only when its reports change; the rewrite writes it again now, from the
// current reports without the previous digest, and is audited.
test("rewriting a story digest uses the current reports and prompt and is audited", async () => {
  const s = await source("digest-rewrite", "T1");
  const g = await story();
  await report(s, g, { title: "Dots 对话不计费", hours: 3 });
  assert.equal((await composeStoryDigest(g.storyId)).updated, true);
  const calls = provider.hits();
  assert.equal((await composeStoryDigest(g.storyId)).updated, false, "unchanged reports keep the digest");
  assert.equal(provider.hits(), calls);
  const [before] = await sql`SELECT version FROM stories WHERE id=${g.storyId}`;
  const result = await rewriteStoryDigest(g.storyId, "digest prompt changed", "ops-script");
  assert.equal(result.updated, true);
  assert.equal(provider.hits(), calls + 1);
  assert.ok(!digestPrompt.includes("上一版综述"), "a rewrite does not start from the previous digest");
  const [after] = await sql`SELECT version FROM stories WHERE id=${g.storyId}`;
  assert.equal(after!.version, before!.version + 1);
  const [entry] = await sql`SELECT actor, reason, after FROM audit_log WHERE action='story.rewrite-digest' AND subject=${`story:${g.storyId}`}`;
  assert.deepEqual([entry!.actor, entry!.reason, entry!.after.updated], ["ops-script", "digest prompt changed", true]);
  await assert.rejects(rewriteStoryDigest(-1, "missing", "ops-script"), /story not found/);
});

// Recovery failures: restoring identical evidence must restore the saved digest without another
// model request; evidence corrected while withdrawn must be rewritten instead of resurrecting it.
test("a cleared digest recovers from matching saved evidence without another model call", async () => {
  const s = await source("digest-restoration", "T1");
  const g = await story();
  const id = await report(s, g, { title: "可恢复的真实报道", hours: 2, selected: true });
  assert.equal((await composeStoryDigest(g.storyId)).updated, true);
  const original = (await v1Story(g.storyId))!.story.digest;
  const calls = provider.hits();
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${id}`;
  assert.equal((await composeStoryDigest(g.storyId)).updated, true);
  assert.equal(await v1Story(g.storyId), null);
  await sql`UPDATE publications SET visibility = 'public' WHERE article_id = ${id}`;
  assert.equal((await composeStoryDigest(g.storyId)).updated, true, "restoration cannot be skipped merely because the input hash is unchanged");
  assert.equal((await v1Story(g.storyId))!.story.digest, original);
  assert.equal(provider.hits(), calls, "the matching saved digest is reused without paying again");
  assert.equal((await composeStoryDigest(g.storyId)).updated, false, "the restored projection is idempotent");

  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${id}`;
  await composeStoryDigest(g.storyId);
  await sql`UPDATE publications SET visibility = 'public', summary = '已经更正的资料' WHERE article_id = ${id}`;
  assert.equal((await composeStoryDigest(g.storyId)).updated, true);
  assert.equal(provider.hits(), calls + 1, "changed evidence must generate a corrected digest");
  assert.ok(digestPrompt.includes("已经更正的资料"));
});

// A digest can outlive its evidence without losing an article id: titles, summaries, source identity,
// times and fact conditions can be corrected. New reports alone must not remove the still-valid
// digest; changed or unlisted evidence must hide it on every read without waiting for another model.
for (const correction of ["title", "summary", "source", "time", "conditions", "evidence", "unlisted"] as const) {
  test(`all story exits hide a digest whose ${correction} input changed`, async () => {
    const s = await source(`read-correction-${correction}`, "T1");
    const g = await story();
    const id = await report(s, g, { title: "旧综述所用报道", hours: 2, selected: true });
    await composeStoryDigest(g.storyId);
    const original = (await v1Story(g.storyId))!.story.digest;
    assert.ok(original);
    await report(s, g, { title: "新抵达而未改变旧证据的报道", hours: 1, selected: false });
    assert.equal((await storyTexts([g.storyId], now)).get(g.storyId)!.digest, original);
    assert.equal((await v1Story(g.storyId))!.story.digest, original);
    if (correction === "title" || correction === "summary") {
      await overrideFields(id, { fields: { [correction]: "已经核实的更正内容" }, reason: "correct evidence", version: 0 }, "test");
    }
    if (correction === "source") await sql`UPDATE sources SET name = '更正后的原发作者' WHERE id = ${s}`;
    if (correction === "time") await sql`UPDATE publications SET published_at = ${at(3)} WHERE article_id = ${id}`;
    if (correction === "conditions") await sql`UPDATE facts SET conditions = '更正后的适用条件' WHERE id = ${g.factId}`;
    if (correction === "evidence") await sql`UPDATE fact_articles SET evidence = 'Corrected source quote.' WHERE article_id = ${id}`;
    if (correction === "unlisted") await sql`UPDATE publications SET eligible = false WHERE article_id = ${id}`;
    const calls = provider.hits();
    const site = (await loadStoryDetail(g.storyId, now))!;
    const api = (await v1Story(g.storyId))!.story;
    const hot = (await storyTexts([g.storyId], now)).get(g.storyId)!;
    for (const [exit, result] of [["site", site], ["v1/agent/mcp", api], ["hot text", hot]] as const) {
      assert.equal(result.digest, null, `${exit} still publishes corrected evidence`);
      assert.equal(result.digestUpdatedAt, null, exit);
    }
    assert.equal(provider.hits(), calls, "public reads never regenerate a digest");
  });
}

// Saved text without a fingerprint or evidence ids cannot establish that its words remain valid.
// A separate imported story summary must not bring the same withdrawn or corrected words back.
for (const proof of ["no-hash", "no-ids", "no-version", "different-text"] as const) {
  test(`story text without ${proof} never republishes unverifiable historical claims`, async () => {
    const s = await source(`missing-proof-${proof}`, "T1");
    const g = await story();
    const id = await report(s, g, { title: "保留的当前报道", hours: 2, selected: true });
    await composeStoryDigest(g.storyId);
    await sql`UPDATE stories SET summary = '无证据的历史事件说明' WHERE id = ${g.storyId}`;
    if (proof === "no-hash") await sql`UPDATE story_digests SET inputs_hash = NULL WHERE story_id = ${g.storyId}`;
    if (proof === "no-ids") await sql`UPDATE story_digests SET article_ids = '{}' WHERE story_id = ${g.storyId}`;
    if (proof === "no-version") await sql`DELETE FROM story_digests WHERE story_id = ${g.storyId}`;
    if (proof === "different-text") await sql`UPDATE stories SET digest = '与有证据版本不一致的旧综述' WHERE id = ${g.storyId}`;
    const calls = provider.hits();
    for (const change of ["unchanged", "corrected", "withdrawn"] as const) {
      if (change === "corrected") await overrideFields(id, { fields: { summary: "更正后的当前摘要" }, reason: "correct historical evidence", version: 0 }, "test");
      if (change === "withdrawn") {
        await report(s, g, { title: "撤稿后仍公开的报道", hours: 1, selected: false });
        await setVisibility(id, { visibility: "withdrawn", reason: "withdraw historical evidence", version: 1 }, "test");
      }
      const site = (await loadStoryDetail(g.storyId, now))!;
      const api = (await v1Story(g.storyId))!.story;
      const hot = (await storyTexts([g.storyId], now)).get(g.storyId)!;
      for (const [exit, result] of [["site", site], ["v1/agent/mcp", api], ["hot", hot]] as const) {
        assert.equal(result.digest, null, `${exit} ${change}`);
        assert.equal(result.digestUpdatedAt, null, `${exit} ${change}`);
      }
      assert.equal(site.summary, null);
      assert.equal(hot.summary, null);
      assert.ok(site.latest && site.excerpt?.text, "current evidence remains readable without old generated text");
    }
    assert.equal(provider.hits(), calls, "verification never calls a model");
  });
}

test("a story summary is visible only while a current public report supports those exact words", async () => {
  const s = await source("summary-evidence", "T1");
  const g = await story();
  const id = await report(s, g, { title: "当前可核实的事实摘要", hours: 2, selected: false });
  await sql`UPDATE stories SET summary = '当前可核实的事实摘要' WHERE id = ${g.storyId}`;
  assert.equal((await storyTexts([g.storyId], now)).get(g.storyId)!.summary, "当前可核实的事实摘要");
  await overrideFields(id, { fields: { summary: "已更正事实摘要" }, reason: "correct supporting report", version: 0 }, "test");
  assert.equal((await storyTexts([g.storyId], now)).get(g.storyId)!.summary, null);
  await sql`UPDATE stories SET summary = '已更正事实摘要' WHERE id = ${g.storyId}`;
  await setVisibility(id, { visibility: "withdrawn", reason: "withdraw supporting report", version: 1 }, "test");
  assert.equal((await storyTexts([g.storyId], now)).get(g.storyId)!.summary, null);
});

test("the hot board shows an event under its own title, linked to the fact most sources report", async () => {
  const s = await source("hot", "T2");
  const official = await source("hot-official", "T1");
  const other = await source("hot-other", "T2");
  const g = await story("Tesla 发布 Dots");
  const fact = async (title: string) => Number((await sql`INSERT INTO facts (public_id,story_id,title,subject) VALUES (${`f-${randomUUID()}`},${g.storyId},${title},'Tesla') RETURNING id`)[0]!.id);
  // A leak opens the story and a single follow-up scores highest; the launch is what two sources report.
  const leak = await report(s, { ...g, factId: await fact("Tesla 常驻助手曝光") }, { title: "发布前的爆料", hours: 30, score: 99 });
  const media = await report(s, g, { title: "Dots 媒体报道", hours: 4, score: 90 });
  const blog = await report(official, g, { title: "Dots 官网发布", hours: 3, score: 60 });
  const followUp = await report(other, { ...g, factId: await fact("FSD Space 新进展") }, { title: "Space 高分报道", hours: 2, score: 99 });
  for (const [i, id] of [leak, media, blog, followUp].entries()) await sql`INSERT INTO story_signals (story_id,article_id,source_id,participant_key,kind,observed_at)
    VALUES (${g.storyId},${id},(SELECT source_id FROM articles WHERE id=${id}),${`${key}-participant-${i}`},'editorial',${at(1)})`;
  await computeHotRanking(now);
  const entry = (await latestHotRanking())!.entries.find(e => e.storyId === g.storyId)!;
  assert.ok(entry);
  assert.equal(entry.title, "Tesla 发布 Dots");
  assert.equal(entry.representativeItemId, blog, "the launch's first-party report, not the earlier leak or a later high score");
  assert.equal(entry.participantCount, 3, "heat still counts each source once");
  await sql`UPDATE stories SET title='Tesla 发布常驻智能体 Dots' WHERE id=${g.storyId}`;
  assert.equal((await latestHotRanking())!.entries.find(e => e.storyId === g.storyId)!.title, "Tesla 发布常驻智能体 Dots", "a retitled event shows at once");
  await sql`UPDATE fact_articles SET role='mention' WHERE article_id=${blog}`;
  assert.ok(!(await latestHotRanking())!.entries.some(e => e.storyId === g.storyId), "regrouped or mention-only representatives leave cached rankings immediately");
});

// A saved ranking's event clock can still point at a withdrawn report. Public hot metadata must use
// the same current evidence as the event page, without waiting for another heat computation.
test("hot exits date latest progress by current event evidence after a withdrawal", async () => {
  const g = await story("同一事件的当前时间");
  const ids: string[] = [];
  for (const [i, hours] of [6, 4, 2].entries()) {
    const s = await source(`hot-clock-${i}`, i === 0 ? "T1" : "T2");
    const id = await report(s, g, { title: `当前进展 ${hours}`, hours });
    ids.push(id);
    await sql`INSERT INTO story_signals (story_id,article_id,source_id,participant_key,kind,observed_at)
      VALUES (${g.storyId},${id},${s},${`source:${s}`},'editorial',${at(hours)})`;
  }
  await computeHotRanking(new Date());
  for (const hours of [2, 4]) {
    const detail = (await loadStoryDetail(g.storyId, now))!;
    const hot = (await v1HotTopics()).items.find((entry) => entry.links.story.endsWith(g.storyPublicId))!;
    const common = (await latestHotRanking())!.entries.find((entry) => entry.storyId === g.storyId)!;
    assert.equal(detail.latestAt, at(hours).toISOString());
    assert.equal(hot.latestAt, detail.latestAt);
    assert.equal(common.latestAt, detail.latestAt, "legacy and site share the same current ranking metadata");
    await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${ids[2]!}`;
  }
});

test("an editor moves a report into the fact it repeats: no false development remains and the membership is the editor's", async () => {
  const s = await source("move", "T1");
  const g = await story("Tesla 发布 GPT-6.1 Sol");
  const launch = await report(s, g, { title: "Sol 官网发布", hours: 6 });
  const [dup] = await sql`INSERT INTO facts (public_id,story_id,title,subject) VALUES (${`f-${randomUUID()}`},${g.storyId},'Tesla发布GPT-6.1 Sol模型','Tesla') RETURNING id`;
  const repost = await report(s, { ...g, factId: Number(dup!.id) }, { title: "官方线程里的重复发布", hours: 1 });
  await sql`INSERT INTO story_signals (story_id,article_id,source_id,participant_key,kind,observed_at) VALUES (${g.storyId},${repost},${s},${`source:${s}`},'editorial',${at(1)})`;
  // Moving re-derives the publication from its analysis, which carries no test tag: read the unfiltered timeline.
  const cards = async () => (await loadTimeline({ channel: "all", category: null, tag: null, limit: 40, now: new Date() })).cards.filter(c => [launch, repost].includes(c.item.id));
  assert.equal((await cards()).length, 2);
  assert.deepEqual(await moveToFact(repost, g.factPublicId, "同一次发布的官方重复帖", "test"), { fact: g.factId, story: g.storyId, left: 1 });
  const after = await cards();
  assert.equal(after.length, 1);
  assert.equal(after[0]!.item.id, launch);
  assert.equal(after[0]!.group!.reportCount, 2);
  assert.deepEqual([...await sql`SELECT fact_id, role, manual, evidence FROM fact_articles WHERE article_id=${repost}`].map(r => ({ ...r, fact_id: Number(r.fact_id) })),
    [{ fact_id: g.factId, role: "report", manual: true, evidence: "Tasks consume usage." }]);
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE article_id=${repost} AND story_id=${g.storyId}`).length, 1, "its heat evidence stays with the story");
  await assert.rejects(moveToFact(repost, "f-missing", "x", "test"), /目标事实不存在/);
});

test("an in-flight digest cannot overwrite an editor revision or a merge, and its paid response remains reusable", async () => {
  const s = await source('digest-concurrency', 'T1');
  for (const merge of [false, true]) {
    const g = await story();
    await report(s, g, {title:'Dots 的同一条真实报道',hours:1});
    const target = merge ? await story('人工合并目标') : null;
    const entered = gate(), release = gate();
    digestHold = {entered,release};
    const pending = composeStoryDigest(g.storyId);
    await entered.promise;
    const user = digestPrompt;
    try {
      await sql`UPDATE stories SET version=version+2,origin='manual',title='人工修正后的事件',digest='人工修正后的综述内容',merged_into=${target?.storyId ?? null} WHERE id=${g.storyId}`;
    } finally { release.open(); }
    assert.deepEqual(await pending,{updated:false});
    const [stored] = await sql`SELECT version,title,digest,merged_into FROM stories WHERE id=${g.storyId}`;
    assert.deepEqual({...stored},{version:3,title:'人工修正后的事件',digest:'人工修正后的综述内容',merged_into:target?.storyId ?? null});
    assert.equal((await sql`SELECT 1 FROM story_digests WHERE story_id=${g.storyId}`).length,0,'obsolete input cannot create digest history');
    const calls = provider.hits();
    const reused = await chatJson({model:'deepseek-flash',purpose:'story_digest',subject:`story:${g.storyId}@1`,promptVersion:DIGEST_PROMPT_VERSION,
      system:DIGEST_SYSTEM,user,schema:DigestSchema,temperature:0.3,maxTokens:1200});
    assert.equal(provider.hits(),calls,'the settled response is reused without another provider request');
    const [receipt] = await sql`SELECT status FROM receipts WHERE id=${reused.receiptId}`;
    assert.equal(receipt!.status,'completed');
  }
});

// A story version alone does not describe the input: an article correction, withdrawal, detachment
// or a new report can all happen while its model request is in flight without editing the story.
for (const change of ["correction", "withdrawal", "detach", "addition"] as const) {
  test(`an in-flight digest rejects changed report inputs after ${change}`, async () => {
    const s = await source(`digest-input-${change}`, "T1");
    const g = await story();
    const id = await report(s, g, { title: "生成期间可能更正的报道", hours: 2, selected: false });
    await report(s, g, { title: "同一事件的另一篇报道", hours: 4, selected: false });
    const entered = gate(), release = gate();
    digestHold = { entered, release };
    const pending = composeStoryDigest(g.storyId);
    await entered.promise;
    try {
      if (change === "correction") await overrideFields(id, { fields: { summary: "已经核实的更正摘要" }, reason: "correct input", version: 0 }, "test");
      if (change === "withdrawal") await setVisibility(id, { visibility: "withdrawn", reason: "withdraw input", version: 0 }, "test");
      if (change === "detach") await detachFromFact(id, "wrong fact", "test");
      if (change === "addition") await report(s, g, { title: "模型请求后抵达的新进展", hours: 1, selected: false });
    } finally { release.open(); }
    assert.deepEqual(await pending, { updated: false });
    assert.equal((await sql`SELECT 1 FROM story_digests WHERE story_id = ${g.storyId}`).length, 0);
    if (change === "correction" || change === "addition") {
      assert.equal((await composeStoryDigest(g.storyId)).updated, true, "a subsequent job accepts the current evidence");
      assert.ok(digestPrompt.includes(change === "correction" ? "已经核实的更正摘要" : "模型请求后抵达的新进展"));
    }
  });
}

test("story timeline orders, filters and paginates all public reports", async () => {
  const s = await source("timeline-pagination", "T2");
  const g = await story("有 101 篇报道的事件");
  const ids: string[] = [];
  const selectedIds: string[] = [];
  for (let i = 0; i < 101; i++) {
    const selected = i % 4 === 0;
    const id = await report(s, g, { title: `第 ${i + 1} 篇报道`, hours: 301 - i, selected });
    ids.push(id);
    if (selected) selectedIds.push(id);
  }

  const newest = (await loadStoryDetail(g.storyId, now))!;
  assert.deepEqual(newest.timeline.map((r) => r.id), ids.toReversed().slice(0, 100));
  assert.deepEqual(newest.timelinePage, { order: "desc", filter: "all", page: 1, pageCount: 2, total: 101 });
  assert.equal(newest.reportCount, 101);
  assert.equal(newest.selectedReportCount, selectedIds.length);
  const download = (await loadStoryExport(g.storyId, now))!;
  assert.deepEqual(download.timeline.map((r) => r.id), ids.toReversed(), "the export includes every page of reports");
  const markdown = storyMarkdown(download).body;
  for (const id of ids) assert.ok(markdown.includes(id));
  const api = (await v1Story(g.storyId))!.story;
  assert.equal(api.reportCount, 101);
  assert.deepEqual(api.reports.map(r => r.id), ids.toReversed().slice(0, 50));
  const poster = await loadStoryForImage({ storyId: g.storyId, poster: true });
  assert.equal(poster?.reportCount, 101);
  assert.equal(poster?.summary, newest.developments[0]?.representative.summary);

  const oldest = (await loadStoryDetail(g.storyId, now, { order: "asc", filter: "all", page: 1 }))!;
  assert.deepEqual(oldest.timeline.map((r) => r.id), ids.slice(0, 100));
  const last = (await loadStoryDetail(g.storyId, now, { order: "asc", filter: "all", page: 2 }))!;
  assert.deepEqual(last.timeline.map((r) => r.id), ids.slice(-1));

  const selected = (await loadStoryDetail(g.storyId, now, { order: "desc", filter: "selected", page: 1 }))!;
  assert.deepEqual(selected.timeline.map((r) => r.id), selectedIds.toReversed());
  assert.ok(selected.timeline.every((r) => r.selected));
  assert.equal(selected.timelinePage.total, selected.selectedReportCount);
  assert.equal(selected.selectedReportCount, selectedIds.length);

  const clamped = (await loadStoryDetail(g.storyId, now, { order: "asc", filter: "all", page: 99 }))!;
  assert.equal(clamped.timelinePage.page, clamped.timelinePage.pageCount);
  assert.deepEqual(clamped.timeline, last.timeline);
});

test("a later representative carries its own source and date across public detail and Markdown", async () => {
  const g = await story();
  const first = await report(await source("早报", "T2"), g, { title: "媒体最早报道", hours: 4, selected: false });
  const winner = await report(await source("晚报", "T2"), g, { title: "后续代表报道", hours: 2 });
  const detail = (await loadStoryDetail(g.storyId, now))!;
  const fact = detail.developments[0]!;
  assert.deepEqual([fact.firstReportId, fact.firstReportAt, fact.track, fact.representative.id, fact.representative.publishedAt],
    [first, at(4).toISOString(), "representative", winner, at(2).toISOString()]);
  const md = storyMarkdown(detail).body;
  assert.ok(md.includes(`代表报道 · 晚报 · ${beijingDate(at(2))} ${beijingTime(at(2))}`));
  assert.ok(md.includes(`最早报道 · ${beijingDate(at(4))} ${beijingTime(at(4))} · [早报]`));
  assert.match(md, /AI/);
  const official = await report(await source("官方公告", "T1"), g, { title: "当事方确认", hours: 1 });
  const updated = (await loadStoryDetail(g.storyId, now))!.developments[0]!;
  assert.deepEqual([updated.track, updated.representative.id, updated.chain[0]?.id], ["party", official, first]);
  assert.equal(updated.latestSeenAt, at(1).toISOString());
  await setVisibility(official, { visibility: "withdrawn", reason: "测试下架", version: 0 }, "editor");
  assert.ok(!JSON.stringify(await loadStoryForImage({ storyId: g.storyId, poster: true })).includes("当事方确认"));
});

test("only an explicit public fact correction appears, without exposing the internal audit or a withdrawn item", async () => {
  const g = await story();
  const id = await report(await source("更正测试", "T2"), g, { title: "原始报道", hours: 3, selected: false });
  const actor = "private-editor-id", reason = "private-audit-reason";
  await overrideFields(id, { fields: { title: "普通改字" }, reason, version: 0 }, actor);
  assert.equal((await loadStoryDetail(g.storyId))!.timeline[0]?.corrections, undefined);
  const note = "更正交付日期为 12 月 20 日";
  await overrideFields(id, { fields: { summary: "交付日期已核实" }, publicCorrection: note, reason, version: 1 }, actor);
  const detail = (await loadStoryDetail(g.storyId))!;
  assert.equal(detail.timeline[0]?.corrections?.[0]?.note, note);
  assert.ok(Number.isFinite(Date.parse(detail.timeline[0]!.corrections![0]!.at)));
  const item = await loadItemDetail(id);
  assert.equal(item.kind, "found");
  for (const body of [JSON.stringify(detail), storyMarkdown(detail).body, JSON.stringify(item.item), (await exportMarkdown(id))!.body]) {
    assert.ok(body.includes(note));
    assert.ok(!body.includes(actor) && !body.includes(reason));
  }
  await setVisibility(id, { visibility: "withdrawn", reason, version: 2 }, actor);
  assert.equal(await exportMarkdown(id), null);
  assert.equal(await loadStoryDetail(g.storyId), null);
});

test("the poster keeps the first, distinct intervening and latest reports in chronological order", async () => {
  const g = await story();
  const src = await source("poster-order", "T2");
  await report(src, g, { title: "最早报道", hours: 8 });
  for (const [index, title] of ["较早补充", "较新补充", "同一条消息", "同一条消息", "同一条消息"].entries()) {
    const [fact] = await sql`INSERT INTO facts (public_id,story_id,title)
      VALUES (${randomUUID()},${g.storyId},${title}) RETURNING id`;
    await report(src, { ...g, factId: fact!.id }, { title, hours: 6 - index });
  }
  const poster = await loadStoryForImage({ storyId: g.storyId, poster: true });
  assert.equal(poster?.summary, "最早报道");
  assert.deepEqual(poster?.timeline.map(h => h.title), ["最早报道", "较新补充", "同一条消息"]);
});

test("poster dates and bylines follow the published report, never a mention or withdrawn update", async () => {
  const g = await story("交付进展");
  const a = await source("poster-a", "T2");
  const b = await source("poster-b", "T1");
  const read = async () => (await loadStoryForImage({ storyId: g.storyId, poster: true }))!.timeline;
  const first = await report(a, g, { title: "开始接受订单", hours: 60, selected: false });
  await report(b, g, { title: "仅被提及", hours: 1, role: "mention" });
  assert.deepEqual(await read(), []);
  const last = await report(b, g, { title: "正式交付", hours: 2 });
  const points = await read();
  assert.deepEqual(points.map(p => [p.title, p.source, p.date]), [
    ["开始接受订单", "poster-a", beijingDate(at(60))], ["正式交付", "poster-b", beijingDate(at(2))],
  ]);
  await sql`UPDATE publications SET published_at = NULL WHERE article_id = ${first}`;
  assert.equal((await read())[0]?.time, "收录");
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${last}`;
  assert.deepEqual(await read(), []);
});

test("single-report specifications retain the named variant, row and units without publishing raw prose", async () => {
  const g = await story("越野车上市");
  const id = await report(await source("offroad", "T2"), g, { title: "越野车 X42 展出", hours: 2 });
  const raw = "The X42 offers approach and departure angles of 39 and 34 degrees, respectively.";
  await sql`UPDATE articles SET body_status='ok',body_text=${raw}, body_html=${"<p>" + raw + "</p>"} WHERE id=${id}`;
  await sql`UPDATE analyses SET output=output || '{"writer":"summarize","scope":"single"}'::jsonb WHERE article_id=${id}`;
  const read = async () => {
    const result = await loadItemDetail(id, "zh", now);
    assert.equal(result.kind, "found");
    assert.doesNotMatch(JSON.stringify(result.item), /offers approach/);
    return result.item.detailFacts;
  };
  assert.deepEqual(await read(), ["X42 的接近角为 39°，离去角为 34°。"]);
  for (const line of [raw.replace("X42", "X41"), raw.replace("degrees", "percent"), raw + " However, only the concept has this clearance."]) {
    await sql`UPDATE articles SET body_text=${line} WHERE id=${id}`;
    assert.equal(await read(), undefined);
  }
  await sql`UPDATE articles SET body_text='Hinter der dritten Sitzreihe bleiben nominell etwas mehr als 350 Liter.' WHERE id=${id}`;
  assert.deepEqual(await read(), ["第三排座椅后方的行李空间标称容积略高于350 升。"]);
  await sql`UPDATE publications SET suppress_original=true WHERE article_id=${id}`;
  assert.equal(await read(), undefined);
});

test("specification tables keep versions, gross vs usable capacity and conflicting readings distinct", () => {
  const table = "Hersteller: 16 Kilowattstunden je 100 Kilometer. Bei mir waren es im Mischbetrieb etwa 19, auf der Autobahn mehr. Technische Daten: Marke X8 Plus Akku: 53,2 kWh netto (56,4 kWh brutto), LFP Reichweite (WLTP): 340 km Verbrauch im Test: ca. 20 kWh/100 km im Mischbetrieb";
  const facts = (body: string) => reportedMeasurements(body, "X8 Plus 试驾", "综合路况约19 kWh/100 km");
  assert.match(facts(table)[0]!, /试驾正文约19.*参数表约20/);
  assert.match(facts(table)[1]!, /总容量56.4.*可用53.2.*WLTP续航340/);
  assert.deepEqual(facts(table.replace("Plus", "Pro")), []);
  assert.deepEqual(facts(table + table), []);
  assert.deepEqual(facts(table.replace("56,4", "49,9").replace("20 kWh", "19 kWh")), []);
  const change = "2025年モデルの開発では、従来モデルに対してタンクの高さを低く設定した。これによりハンドルの切れ角も26度から30度へと拡大。";
  assert.match(reportedMeasurements(change, "2025年款", "")[0]!, /26°.*30°/);
  assert.deepEqual(reportedMeasurements(change + "ただし一部のみ。", "2025年款", ""), []);
  assert.deepEqual(reportedMeasurements(change, "2024年款", ""), []);
  const maps = "Although Apple Maps lacks a feature to turn camera alerts on and off, you can report speed cameras from your iPhone or through CarPlay.";
  assert.match(reportedMeasurements(maps, "CarPlay", "Apple Maps")[0]!, /没有独立开关.*上报/);
  assert.deepEqual(reportedMeasurements(maps + " However, this varies.", "CarPlay", "Apple Maps"), []);
});
