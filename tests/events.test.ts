// Event grouping invariants: an editor's decision made while the model is deciding stands; a
// revision keeps its membership without asking the model; an explicit regroup drops the automatic
// membership at once and decides again; a story's root is its earliest fact that still holds reports;
// two stories a report ties together merge only when both models see one story in their roots.
import { embeddingsStub, gate, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { detachFromFact, moveToFact, requestRegroup } from "@aihot/backend/events/corrections";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { consolidate, consolidateProductKeys, healApprovedMerges, linkRelatedStories, liveStory, reconcileSplitStories } from "@aihot/backend/events/consolidate";
import { groupArticle } from "@aihot/backend/events/group";
import { mergeFactInto, mergeStoryInto, MergeBudgetExceeded } from "@aihot/backend/events/merge";
import { reportText } from "@aihot/backend/events/relate";
import { candidateViews, recallFacts } from "@aihot/backend/events/recall";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { publishArticle } from "@aihot/backend/publication/publish";
import { resolveStory } from "@aihot/backend/publication/stories";

const T = tag();
const SOURCE = `test-events-${T}`;
const FACT_TITLE = `测试事件${T}发布新模型`;

// The model calls the first candidate the same occurrence (and, asked about a pair, agrees), but
// only once the test lets it answer; the same stub serves the judge and the review model.
let hold = gate();
let asked = gate();
type Rel = "SAME_OCCURRENCE" | "SAME_STORY" | "UNRELATED" | "ROUNDUP";
let relation: Rel = "SAME_OCCURRENCE";
/** What the pair prompt answers when it differs from the batch answer. */
let pairRelation: Rel | null = null;
/** Answer every candidate of a batch prompt, not only the first. */
let answerAll = false;
let pairHook: ((user: string) => Rel | null) | null = null;
const provider = await stub(async (_hit, req) => {
  asked.open();
  await hold.promise;
  const body = JSON.parse(req.body) as { messages: Array<{ content: string }> };
  const user = body.messages[1]!.content;
  const pair = user.includes("报道 A");
  const ids = [...user.matchAll(/【候选 (C\d+)】/g)].map((m) => m[1]!);
  const pairRel = pair ? (pairHook?.(user) ?? pairRelation ?? relation) : null;
  const answer = pair
    ? { a: "发布", b: "发布", relation: pairRel, difference: "", confidence: 0.95 }
    : { query: "发布新模型", decisions: ids.map((id, index) => ({ id, relation: answerAll || index === 0 ? relation : "UNRELATED", confidence: 0.95, note: "" })), selection: { addsValue: true, reason: "fixture news" } };
  return { id: "stub", choices: [{ message: { content: JSON.stringify(answer) } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } };
});
for (const name of ["DEEPSEEK", "XIAOMI_MIMO"]) {
  process.env[`${name}_BASE_URL`] = `${provider.url}/v1`;
  process.env[`${name}_API_KEY`] = "test-key";
}
const embeddings = await embeddingsStub();

let storyId: number;
let factId: number;

/**
 * A text that shares no character with any other report of the run: the embeddings stub compares
 * character pairs, and sixteen random capitals shared enough pairs with an earlier test's report now
 * and then to be recalled. CJK Extension A, which no fixed text here uses, each character drawn once.
 */
const drawn = new Set<number>();
function randomText() {
  // 412 texts is all the pool holds, for the whole file: a fixture that draws more must be given fixed texts.
  if (drawn.size >= 0x19c0) throw new Error("randomText: the pool of 6,592 characters is used up; give the fixture a fixed text");
  const chars: number[] = [];
  while (chars.length < 16) {
    const c = 0x3400 + Math.floor(Math.random() * 0x19c0);
    if (drawn.has(c)) continue;
    drawn.add(c);
    chars.push(c);
  }
  return String.fromCharCode(...chars);
}

async function report(suffix: string, title = FACT_TITLE, summary = "摘要", publishedAt = new Date()) {
  const { articleId } = await upsertMaterial({
    sourceId: SOURCE, url: `https://example.com/events-${T}-${suffix}`, title: `Model launch ${T} ${suffix}`, bodyText: "A new model.", bodyStatus: "ok", via: "fetch", publishedAt,
  });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
            VALUES (${articleId}, 1, 'rule', 'pass', 'new-car', ${title}, ${summary}, 80, false, ${sql.json({ fact: { title, subject: "测试", action: "发布", object: "模型" } })})`;
  await publishArticle(articleId);
  return articleId;
}

async function setScope(articleId: string, scope: "single" | "composite", fact: Record<string, unknown> | null = null) {
  await sql`UPDATE analyses SET output = output || ${sql.json({ scope, ...(fact ? { fact } : {}) } as never)} WHERE article_id = ${articleId}`;
}

before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, next_fetch_at) VALUES (${SOURCE}, 'Test events', 'rss', 'T1', 'editorial', '2100-01-01')`;
  // An existing fact with one report: the candidate every later report meets.
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${randomUUID()}, ${FACT_TITLE}, now(), now()) RETURNING id`;
  storyId = story!.id;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`f-${T}`}, ${storyId}, ${FACT_TITLE}) RETURNING id`;
  factId = fact!.id;
  const first = await report("first");
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${factId}, ${first}, 'report')`;
  await sql`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at)
            VALUES (${storyId}, ${first}, ${`source:${SOURCE}`}, ${SOURCE}, 'editorial', now())`;
});
after(async () => {
  await provider.close();
  await embeddings.close();
  await stopBoss();
  await closeDb();
});

const newFact = async (story?: number) => {
  const storyOf = story ?? (await sql<{ id: number }[]>`INSERT INTO stories (public_id, title) VALUES (${randomUUID()}, ${T}) RETURNING id`)[0]!.id;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${randomUUID()}, ${storyOf}, ${T}) RETURNING id`;
  return { fact: fact!.id, story: storyOf };
};
const member = async (fact: number, role = "report", manual = false) => {
  const id = await report(randomText(), randomText());
  await sql`INSERT INTO fact_articles (fact_id, article_id, role, manual) VALUES (${fact}, ${id}, ${role}, ${manual})`;
  return id;
};
const signalIn = (story: number, id: string) =>
  sql`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at) VALUES (${story}, ${id}, ${`source:${SOURCE}`}, ${SOURCE}, 'editorial', now())`;

test("merging facts moves reports, roles, heat and attached posts, and an emptied story's address follows", async () => {
  const into = await newFact();
  const from = await newFact();
  const stay = await member(into.fact, "primary");
  const moved = await member(from.fact, "primary");
  await signalIn(from.story, moved);
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${into.fact}, ${moved}, 'mention')`;
  const post = await report(randomText(), randomText());
  await signalIn(from.story, post);
  await sql`INSERT INTO grouping_decisions (article_id, fact_id, story_id, verdict) VALUES (${post}, ${from.fact}, ${from.story}, 'signal')`;

  assert.deepEqual(await mergeFactInto(from.fact, into.fact, "test", "grouping"), { moved: 1 });

  const roles = await sql<{ article_id: string; role: string }[]>`SELECT article_id, role FROM fact_articles WHERE fact_id = ${into.fact} ORDER BY role`;
  assert.deepEqual(roles.map((r) => [r.article_id, r.role]).sort(), [[moved, "report"], [stay, "primary"]].sort(), "one primary per fact; a moved report is no longer a mere mention");
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE fact_id = ${from.fact}`).length, 0);
  const [published] = await sql<{ fact_id: number; story_id: number }[]>`SELECT fact_id, story_id FROM publications WHERE article_id = ${moved}`;
  assert.deepEqual([Number(published!.fact_id), Number(published!.story_id)], [into.fact, into.story]);
  const [emptied] = await sql<{ merged_into: number | null }[]>`SELECT merged_into FROM stories WHERE id = ${from.story}`;
  assert.equal(Number(emptied!.merged_into), into.story);
  for (const id of [moved, post]) assert.equal((await sql`SELECT 1 FROM story_signals WHERE story_id = ${into.story} AND article_id = ${id}`).length, 1, "heat follows");
  const [decision] = await sql<{ fact_id: number; story_id: number }[]>`SELECT fact_id, story_id FROM grouping_decisions WHERE article_id = ${post}`;
  assert.deepEqual([Number(decision!.fact_id), Number(decision!.story_id)], [into.fact, into.story], "recall finds the post's fact through its decision");
});

test("what the judge found about a report's sources moves with it when its fact merges, and adds to what the surviving fact held", async () => {
  const into = await newFact();
  const from = await newFact();
  await member(into.fact, "primary");
  const moved = await member(from.fact);
  const upgraded = await member(from.fact);
  await sql`UPDATE fact_articles SET fuller_source = true, restates_others = true WHERE fact_id = ${from.fact} AND article_id = ${moved}`;
  await sql`UPDATE fact_articles SET fuller_source = true WHERE fact_id = ${from.fact} AND article_id = ${upgraded}`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role, restates_others) VALUES (${into.fact}, ${upgraded}, 'mention', true)`;
  assert.deepEqual(await mergeFactInto(from.fact, into.fact, "test", "grouping"), { moved: 2 });
  const rows = await sql`SELECT article_id, role, fuller_source, restates_others FROM fact_articles WHERE fact_id = ${into.fact} AND article_id IN (${moved}, ${upgraded})`;
  assert.deepEqual(rows.map((r) => [r.article_id, r.role, r.fuller_source, r.restates_others]).sort(),
    [[moved, "report", true, true], [upgraded, "report", true, true]].sort(), "a moved report keeps its findings; one the surviving fact only mentioned arrives as a report with both sides' findings");
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE fact_id = ${from.fact}`).length, 0);
});

test("an editor placing a report in a fact keeps what the judge found about its sources, the same fact included", async () => {
  const into = await newFact();
  const from = await newFact();
  await member(into.fact, "primary");
  const placed = await member(from.fact);
  await sql`UPDATE fact_articles SET fuller_source = true WHERE article_id = ${placed}`;
  // The target fact only mentioned the report, and had found it restating.
  await sql`INSERT INTO fact_articles (fact_id, article_id, role, restates_others) VALUES (${into.fact}, ${placed}, 'mention', true)`;
  const publicId = async (id: number) => (await sql<{ public_id: string }[]>`SELECT public_id FROM facts WHERE id = ${id}`)[0]!.public_id;
  const rows = async () => (await sql`SELECT fact_id, manual, role, fuller_source, restates_others FROM fact_articles WHERE article_id = ${placed}`)
    .map((r) => [Number(r.fact_id), r.manual, r.role, r.fuller_source, r.restates_others]);
  await moveToFact(placed, await publicId(into.fact), "test", "test-editor");
  assert.deepEqual(await rows(), [[into.fact, true, "report", true, true]], "the placement carries the findings from each row the report had");
  await moveToFact(placed, await publicId(into.fact), "test", "test-editor");
  assert.deepEqual(await rows(), [[into.fact, true, "report", true, true]], "placing it in the same fact again does not reset them");
});

test("a post regrouped elsewhere stays where it went when its old fact merges", async () => {
  const into = await newFact();
  const from = await newFact();
  const sibling = await newFact(from.story);
  await signalIn(from.story, await member(sibling.fact));
  const post = await report(randomText(), randomText());
  await signalIn(from.story, post);
  await sql`INSERT INTO grouping_decisions (article_id, fact_id, story_id, verdict) VALUES (${post}, ${from.fact}, ${from.story}, 'signal')`;
  await sql`INSERT INTO grouping_decisions (article_id, fact_id, story_id, verdict) VALUES (${post}, ${sibling.fact}, ${from.story}, 'signal')`;
  await signalIn(from.story, await member(from.fact));
  await mergeFactInto(from.fact, into.fact, "test", "grouping");
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE story_id = ${from.story} AND article_id = ${post}`).length, 1, "its heat stays with the fact it belongs to now");
  const decisions = await sql<{ fact_id: number }[]>`SELECT fact_id FROM grouping_decisions WHERE article_id = ${post} ORDER BY id`;
  assert.deepEqual(decisions.map((d) => Number(d.fact_id)), [from.fact, sibling.fact], "only a current attachment moves");

  const again = await newFact(from.story);
  await signalIn(from.story, await member(again.fact));
  const placed = await report(randomText(), randomText());
  await signalIn(from.story, placed);
  await sql`INSERT INTO grouping_decisions (article_id, fact_id, story_id, verdict) VALUES (${placed}, ${again.fact}, ${from.story}, 'signal')`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role, manual) VALUES (${sibling.fact}, ${placed}, 'report', true)`;
  await mergeFactInto(again.fact, into.fact, "test", "grouping");
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE story_id = ${from.story} AND article_id = ${placed}`).length, 1, "a post an editor placed keeps its heat where they put it");
});

test("a merged fact's story keeps its address and its other facts when other reports remain", async () => {
  const into = await newFact();
  const from = await newFact();
  const sibling = await newFact(from.story);
  const left = await member(sibling.fact);
  await signalIn(from.story, left);
  const moved = await member(from.fact);
  await signalIn(from.story, moved);
  await mergeFactInto(from.fact, into.fact, "test", "grouping");
  const [story] = await sql<{ merged_into: number | null }[]>`SELECT merged_into FROM stories WHERE id = ${from.story}`;
  assert.equal(story!.merged_into, null);
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE story_id = ${from.story} AND article_id = ${left}`).length, 1);
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE story_id = ${from.story} AND article_id = ${moved}`).length, 0);
});

test("grouping merges no fact holding an editor's placement, nor one being corrected at that moment", async () => {
  const into = await newFact();
  const placed = await newFact();
  await member(placed.fact, "report", true);
  assert.equal(await mergeFactInto(placed.fact, into.fact, "test", "grouping"), null);
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE fact_id = ${placed.fact}`).length, 1);

  const from = await newFact();
  const elsewhere = await newFact();
  const contested = await member(from.fact);
  let merging: Promise<unknown>;
  await sql.begin(async (tx) => {
    await tx`SELECT 1 FROM articles WHERE id = ${contested} FOR UPDATE`;
    await tx`DELETE FROM fact_articles WHERE article_id = ${contested}`;
    await tx`INSERT INTO fact_articles (fact_id, article_id, role, manual) VALUES (${elsewhere.fact}, ${contested}, 'report', true)`;
    merging = mergeFactInto(from.fact, into.fact, "test", "grouping");
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  await merging!;
  const memberships = await sql<{ fact_id: number }[]>`SELECT fact_id FROM fact_articles WHERE article_id = ${contested}`;
  assert.deepEqual(memberships.map((m) => Number(m.fact_id)), [elsewhere.fact], "the correction stands, and the report sits in one fact");
});

test("a merge that fails part-way leaves everything where it was, and can run again", async () => {
  const into = await newFact();
  const from = await newFact();
  const moved = await member(from.fact);
  await sql.unsafe(`CREATE FUNCTION test_fail_publication() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'publication failed'; END $$ LANGUAGE plpgsql`);
  await sql.unsafe(`CREATE TRIGGER test_fail_publication BEFORE UPDATE ON publications FOR EACH ROW WHEN (OLD.article_id = '${moved}') EXECUTE FUNCTION test_fail_publication()`);
  try {
    await assert.rejects(mergeFactInto(from.fact, into.fact, "test", "grouping"), /publication failed/);
    assert.equal((await sql`SELECT 1 FROM fact_articles WHERE fact_id = ${from.fact} AND article_id = ${moved}`).length, 1);
    assert.equal((await sql`SELECT 1 FROM fact_articles WHERE fact_id = ${into.fact}`).length, 0);
    const [story] = await sql<{ merged_into: number | null }[]>`SELECT merged_into FROM stories WHERE id = ${from.story}`;
    assert.equal(story!.merged_into, null);
  } finally {
    await sql.unsafe(`DROP TRIGGER test_fail_publication ON publications`);
    await sql.unsafe(`DROP FUNCTION test_fail_publication`);
  }
  assert.deepEqual(await mergeFactInto(from.fact, into.fact, "test", "grouping"), { moved: 1 });
  const [published] = await sql<{ fact_id: number }[]>`SELECT fact_id FROM publications WHERE article_id = ${moved}`;
  assert.equal(Number(published!.fact_id), into.fact);
});

test("a story merge rolls back membership, heat and public projections when republication fails, then can retry", async () => {
  const from = await newFact();
  const into = await newFact();
  const moved = await member(from.fact);
  await signalIn(from.story, moved);
  await publishArticle(moved);
  await sql.unsafe(`CREATE FUNCTION test_fail_story_publication() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'publication failed'; END $$ LANGUAGE plpgsql`);
  await sql.unsafe(`CREATE TRIGGER test_fail_story_publication BEFORE UPDATE ON publications FOR EACH ROW WHEN (OLD.article_id = '${moved}') EXECUTE FUNCTION test_fail_story_publication()`);
  const location = async () => {
    const [row] = await sql`SELECT f.story_id AS membership, p.story_id AS publication, s.merged_into,
      (SELECT story_id FROM story_signals WHERE article_id = ${moved}) AS heat
      FROM facts f JOIN publications p ON p.article_id = ${moved} JOIN stories s ON s.id = ${from.story} WHERE f.id = ${from.fact}`;
    return { ...row };
  };
  try {
    await assert.rejects(mergeStoryInto(from.story, into.story, "test", "grouping"), /publication failed/);
    assert.deepEqual(await location(), { membership: from.story, publication: from.story, merged_into: null, heat: from.story });
    assert.equal((await sql`SELECT 1 FROM story_aliases WHERE story_id = ${into.story}`).length, 0);
  } finally {
    await sql.unsafe(`DROP TRIGGER test_fail_story_publication ON publications`);
    await sql.unsafe(`DROP FUNCTION test_fail_story_publication`);
  }
  assert.deepEqual(await mergeStoryInto(from.story, into.story, "test", "grouping"), { moved: 1 });
  assert.deepEqual(await location(), { membership: into.story, publication: into.story, merged_into: into.story, heat: into.story });
});

test("old story addresses and grouping targets reach the survivor after a long sequence of merges", async () => {
  const first = await newFact();
  const moved = await member(first.fact);
  await publishArticle(moved);
  await sql`INSERT INTO grouping_decisions (article_id, fact_id, story_id, verdict) VALUES (${moved}, ${first.fact}, ${first.story}, 'same-fact')`;
  const [original] = await sql<{ public_id: string }[]>`SELECT public_id FROM stories WHERE id = ${first.story}`;
  const alias = randomUUID();
  await sql`INSERT INTO story_aliases (public_id, story_id) VALUES (${alias}, ${first.story})`;
  let last = first;
  for (let i = 0; i < 24; i++) {
    const next = await newFact();
    assert.deepEqual(await mergeStoryInto(last.story, next.story, "test", "test-editor"), { moved: 1 });
    last = next;
  }
  const [survivor] = await sql<{ public_id: string }[]>`SELECT public_id FROM stories WHERE id = ${last.story}`;
  for (const publicId of [original!.public_id, alias]) assert.deepEqual(await resolveStory(publicId), { kind: "merged", target: survivor!.public_id });
  assert.deepEqual(await resolveStory(survivor!.public_id), { kind: "found", storyId: last.story, publicId: survivor!.public_id });
  assert.equal(await liveStory(first.story), last.story);
  const [publication] = await sql`SELECT story_id FROM publications WHERE article_id = ${moved}`;
  assert.equal(publication!.story_id, last.story);
  const [decision] = await sql`SELECT story_id FROM grouping_decisions WHERE article_id = ${moved}`;
  assert.equal(decision!.story_id, last.story);
});

test("successive fact merges send redirects, aliases and decisions straight to the survivor", async () => {
  const a = await newFact();
  const b = await newFact();
  const c = await newFact();
  const aReport = await member(a.fact, "primary");
  const bReport = await member(b.fact, "primary");
  await member(c.fact, "primary");
  await sql`INSERT INTO grouping_decisions (article_id, fact_id, story_id, verdict)
            VALUES (${aReport}, ${a.fact}, ${a.story}, 'same-fact'), (${bReport}, ${b.fact}, ${b.story}, 'same-fact')`;
  const [earlier] = await sql<{ id: number; public_id: string }[]>`INSERT INTO stories (public_id, title, merged_into)
            VALUES (${randomUUID()}, ${T}, ${a.story}) RETURNING id, public_id`;
  const [oldest] = await sql<{ id: number; public_id: string }[]>`INSERT INTO stories (public_id, title, merged_into)
            VALUES (${randomUUID()}, ${T}, ${earlier!.id}) RETURNING id, public_id`;
  const alias = randomUUID();
  await sql`INSERT INTO story_aliases (public_id, story_id)
            VALUES (${earlier!.public_id}, ${a.story}), (${oldest!.public_id}, ${earlier!.id}), (${alias}, ${b.story})`;
  const oldStories = [a.story, b.story, earlier!.id, oldest!.id];
  const oldAddresses = await sql<{ public_id: string }[]>`SELECT public_id FROM stories WHERE id IN ${sql(oldStories)}`;
  const publicIds = [...oldAddresses.map(r => r.public_id), alias];

  assert.deepEqual(await mergeFactInto(a.fact, b.fact, "test", "test-editor"), { moved: 1 });
  assert.deepEqual(await mergeFactInto(b.fact, c.fact, "test", "test-editor"), { moved: 2 });

  const redirects = await sql`SELECT merged_into FROM stories WHERE id IN ${sql(oldStories)}`;
  assert.deepEqual(redirects.map(r => r.merged_into), oldStories.map(() => c.story));
  const aliases = await sql`SELECT story_id FROM story_aliases WHERE public_id = ANY(${publicIds}::uuid[])`;
  assert.deepEqual(aliases.map(r => r.story_id), publicIds.map(() => c.story));
  const decisions = await sql`SELECT fact_id, story_id FROM grouping_decisions WHERE article_id IN (${aReport}, ${bReport})`;
  assert.deepEqual(decisions.map(r => [r.fact_id, r.story_id]), [[c.fact, c.story], [c.fact, c.story]]);
  // An emptied fact follows its reports, so lookups on older decisions still find the story.
  const facts = await sql`SELECT story_id FROM facts WHERE id IN (${a.fact}, ${b.fact}) ORDER BY id`;
  assert.deepEqual(facts.map(r => r.story_id), [a.story, b.story].map(() => c.story));
});

test("explicitly insufficient original material cannot found an event or retain an automatic fact", async () => {
  const id = await report("title-only");
  await sql`UPDATE articles SET body_text = NULL, excerpt = NULL WHERE id = ${id}`;
  await sql`UPDATE analyses SET output = ${sql.json({ scope: "unknown", fact: null })} WHERE article_id = ${id}`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${factId}, ${id}, 'report')`;
  await publishArticle(id);
  const hits = provider.hits();
  assert.equal((await groupArticle(id)).verdict, "standalone");
  assert.equal(provider.hits(), hits, "known missing material needs no paid identity judgement");
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE article_id = ${id}`).length, 0);
  const [publication] = await sql`SELECT fact_id, story_id FROM publications WHERE article_id = ${id}`;
  assert.deepEqual({ ...publication }, { fact_id: null, story_id: null });
});

test("a detach made while the model is deciding the report's fact stands", async () => {
  const id = await report("race");
  const grouping = groupArticle(id);
  await Promise.race([asked.promise, grouping.then(() => assert.fail("grouping ended without asking the model"))]);
  await detachFromFact(id, "wrong fact", "test");
  hold.open();
  const result = await grouping;

  assert.equal(result.verdict, "manual");
  const memberships = await sql`SELECT fact_id FROM fact_articles WHERE article_id = ${id}`;
  assert.equal(memberships.length, 0, "the report is not attached again");
  const signals = await sql`SELECT story_id FROM story_signals WHERE article_id = ${id}`;
  assert.equal(signals.length, 0, "no heat evidence is written back to the story");
  const [publication] = await sql<{ fact_id: number | null; story_id: number | null }[]>`SELECT fact_id, story_id FROM publications WHERE article_id = ${id}`;
  assert.deepEqual({ ...publication }, { fact_id: null, story_id: null }, "it is shown on its own");
});

test("a report joins the fact the model names, and a revision keeps that membership without asking again", async () => {
  hold = gate();
  hold.open();
  const id = await report("second");
  const first = await groupArticle(id);
  assert.equal(first.verdict, "same-fact");
  assert.equal(first.factId, factId);
  const hits = provider.hits();

  // A revision sends the report through grouping again: nothing to decide, nothing to pay.
  const again = await groupArticle(id);
  assert.equal(again.verdict, "kept");
  assert.equal(again.factId, factId);
  assert.equal(provider.hits(), hits, "the model is not asked about a report that already has its fact");
  const memberships = await sql<{ fact_id: number }[]>`SELECT fact_id FROM fact_articles WHERE article_id = ${id}`;
  assert.deepEqual(memberships.map((m) => Number(m.fact_id)), [factId]);
  const [publication] = await sql<{ fact_id: number | null; story_id: number | null }[]>`SELECT fact_id, story_id FROM publications WHERE article_id = ${id}`;
  assert.deepEqual({ fact_id: Number(publication!.fact_id), story_id: Number(publication!.story_id) }, { fact_id: factId, story_id: storyId });
});

test("a second report of the same fact joins the existing event and leaves the first one attached", async () => {
  // Sequential membership and idempotency only. The test does not exercise locks or cross-article
  // concurrency. Facts and stories have no unique constraint to stop two workers founding one event.
  hold = gate();
  hold.open();
  const factsBefore = (await sql`SELECT count(*)::int AS n FROM facts WHERE story_id = ${storyId}`)[0]!.n;
  const storiesBefore = (await sql`SELECT count(*)::int AS n FROM stories`)[0]!.n;

  const a = await report("seat-a");
  assert.equal((await groupArticle(a)).verdict, "same-fact");
  const b = await report("seat-b");
  assert.equal((await groupArticle(b)).verdict, "same-fact");

  assert.equal((await sql`SELECT count(*)::int AS n FROM facts WHERE story_id = ${storyId}`)[0]!.n, factsBefore);
  assert.equal((await sql`SELECT count(*)::int AS n FROM stories`)[0]!.n, storiesBefore);
  const memberships = async (id: string) =>
    (await sql<{ fact_id: number }[]>`SELECT fact_id FROM fact_articles WHERE article_id = ${id}`).map((m) => Number(m.fact_id));
  assert.deepEqual(await memberships(b), [factId]);
  assert.deepEqual(await memberships(a), [factId]);
  // publishArticle re-elects the representative for the whole fact, so a later report can take the
  // seat. It also realigns sort_at with the timeline. report() seeds selected as false, so checking
  // it would prove nothing.
  const [pub] = await sql<{ fact_id: number | null; story_id: number | null }[]>`SELECT fact_id, story_id FROM publications WHERE article_id = ${a}`;
  assert.deepEqual({ fact_id: Number(pub!.fact_id), story_id: Number(pub!.story_id) }, { fact_id: factId, story_id: storyId });

  const hits = provider.hits();
  const again = await groupArticle(a);
  assert.equal(again.verdict, "kept");
  assert.equal(again.factId, factId);
  assert.equal(provider.hits(), hits);
  assert.deepEqual(await memberships(a), [factId], "a repeat pass does not attach it twice");
});

test("an explicit regroup drops the automatic membership and decides again", async () => {
  hold = gate();
  hold.open();
  const id = await report("third");
  assert.equal((await groupArticle(id)).verdict, "same-fact");

  await requestRegroup(id, `third-${T}`);
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE article_id = ${id}`).length, 0, "until it is decided again it is evidence for no fact");
  // The same candidates and text reuse the paid verdict (receipts); the decision is still made again.
  const regrouped = await groupArticle(id);
  assert.equal(regrouped.verdict, "same-fact");
  assert.equal(regrouped.factId, factId);
  const decisions = await sql<{ verdict: string }[]>`SELECT verdict FROM grouping_decisions WHERE article_id = ${id} ORDER BY id`;
  assert.deepEqual(decisions.map((d) => d.verdict), ["same-fact", "same-fact"], "an explicit regroup decides again");
  const memberships = await sql<{ fact_id: number }[]>`SELECT fact_id FROM fact_articles WHERE article_id = ${id}`;
  assert.equal(memberships.length, 1, "the report has exactly one membership after the regroup");
  const signals = await sql<{ story_id: number }[]>`SELECT story_id FROM story_signals WHERE article_id = ${id}`;
  assert.deepEqual(signals.map((s) => Number(s.story_id)), [storyId]);
});

test("a development attaches to the story's earliest fact that still holds reports", async () => {
  hold = gate();
  hold.open();
  const text = randomText();
  // A story whose first fact was emptied (a regroup, a detach, or a merge carried it over).
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${randomUUID()}, ${text}, now(), now()) RETURNING id`;
  await sql`INSERT INTO facts (public_id, story_id, title) VALUES (${`fe-${T}`}, ${story!.id}, 'emptied')`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`fr-${T}`}, ${story!.id}, ${text}) RETURNING id`;
  const first = await report("root", text, text);
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${first}, 'report')`;

  relation = "SAME_STORY";
  try {
    const development = await report("development", text, text);
    const result = await groupArticle(development);
    assert.equal(result.verdict, "new-fact-in-story");
    assert.equal(result.storyId, Number(story!.id));
  } finally {
    relation = "SAME_OCCURRENCE";
  }
});


/** A story whose only fact holds one report with the given text, published at `publishedAt`. */
async function storyWithRoot(text: string, suffix: string, publishedAt = new Date()) {
  const [story] = await sql<{ id: number; public_id: string }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${randomUUID()}, ${text}, now(), now()) RETURNING id, public_id`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`fs-${suffix}-${T}`}, ${story!.id}, ${text}) RETURNING id`;
  const article = await report(suffix, text, text, publishedAt);
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${article}, 'report')`;
  return { storyId: Number(story!.id), publicId: String(story!.public_id), factId: Number(fact!.id), articleId: article };
}

// Failure cases before changing the writer: a merge during judgement can strand either a signal or
// a newly created fact; a signal-only detach can leave evidence because it has no fact membership.
for (const relationToRoot of ["SAME_OCCURRENCE", "SAME_STORY"] as const) {
  test(`a ${relationToRoot} decision made before a merge is retried without writing into the retired story`, async () => {
    const text = randomText();
    const from = await storyWithRoot(text, `merge-race-${relationToRoot}`);
    const into = await storyWithRoot(randomText(), `merge-target-${relationToRoot}`);
    const id = await report(`merge-query-${relationToRoot}`, text, text);
    relation = relationToRoot;
    hold = gate(); asked = gate();
    const pending = groupArticle(id);
    await Promise.race([asked.promise, pending.then(() => assert.fail("expected a model decision"))]);
    try {
      await mergeStoryInto(from.storyId, into.storyId, "editor merge during grouping", "test-editor");
    } finally { hold.open(); }
    try {
      await assert.rejects(pending, /changed.*retry/i);
      assert.equal((await sql`SELECT 1 FROM facts WHERE story_id = ${from.storyId}`).length, 0);
      assert.equal((await sql`SELECT 1 FROM story_signals WHERE story_id = ${from.storyId}`).length, 0);
      const retried = await groupArticle(id);
      assert.equal(retried.storyId, into.storyId);
      assert.equal((await sql`SELECT 1 FROM story_signals WHERE article_id = ${id} AND story_id = ${into.storyId}`).length, 1);
    } finally { relation = "SAME_OCCURRENCE"; }
  });
}

test("detaching a discussion post removes its signal even though it has no fact membership", async () => {
  const root = await storyWithRoot(randomText(), "signal-detach-root");
  await sql`UPDATE articles SET identity_key = 'x:999000111' WHERE id = ${root.articleId}`;
  const source = `${SOURCE}-discussion`;
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode) VALUES (${source},'Discussion','x_search','T2','hot_signal')`;
  const { articleId } = await upsertMaterial({ sourceId: source, url: "https://x.com/example/status/999000112", title: "Reaction",
    publishedAt: new Date(), bodyText: "Reaction", bodyStatus: "ok", via: "fetch",
    xPost: { tweetId: "999000112", handle: "example", authorName: "Example", text: "Reaction", replyTo: "999000111" } });
  assert.equal((await groupArticle(articleId, { signalOnly: true })).storyId, root.storyId);
  await detachFromFact(articleId, "unrelated reaction", "test-editor");
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE article_id = ${articleId}`).length, 0);
  assert.equal((await groupArticle(articleId, { signalOnly: true })).verdict, "manual");
});

test("a manual detach during a discussion judgement wins just as it does for an editorial report", async () => {
  // The post shares most of a story's wording: recalled, but not close enough to attach without a judgement.
  const text = randomText() + randomText();
  await storyWithRoot(text, "signal-race-root");
  const reaction = text.slice(0, 26) + randomText().slice(0, 6);
  const source = `${SOURCE}-discussion-race`;
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode) VALUES (${source},'Discussion race','rss','T2','hot_signal')`;
  const { articleId } = await upsertMaterial({ sourceId: source, url: `https://example.org/${source}`, title: reaction,
    publishedAt: new Date(), bodyText: reaction, bodyStatus: "ok", via: "fetch" });
  hold = gate(); asked = gate();
  const pending = groupArticle(articleId, { signalOnly: true });
  await Promise.race([asked.promise, pending.then(() => assert.fail("expected a signal judgement"))]);
  try {
    await detachFromFact(articleId, "unrelated reaction", "test-editor");
  } finally { hold.open(); }
  assert.equal((await pending).verdict, "manual");
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE article_id = ${articleId}`).length, 0);
});

// Facts store date-only input at Beijing midnight: a UTC conversion must not shift it a day back,
// and a malformed or impossible model date must neither abort grouping nor silently roll forward.
test("fact dates survive candidate recall without a timezone shift and invalid dates stay unknown", async () => {
  hold = gate(); hold.open();
  for (const date of ["2026-09-30", "2026-13-01", "2026-02-30"]) {
    const text = randomText();
    const id = await report(`fact-date-${date}`, text, text);
    await sql`UPDATE analyses SET output = jsonb_set(output, '{fact,occurredAt}', ${sql.json(date)}) WHERE article_id = ${id}`;
    const grouped = await groupArticle(id);
    const [candidate] = await candidateViews([{ factId: grouped.factId!, storyId: grouped.storyId!, factTitle: text, score: 1 }]);
    assert.equal(candidate!.report.frame!.occurredAt, date === "2026-09-30" ? date : null);
  }
});

test("a composite first, with no candidates, stays standalone and cannot become the later single report's root", async () => {
  hold = gate(); hold.open();
  const text = randomText();
  const composite = await report("composite-first", text, text);
  await setScope(composite, "composite");
  const hits = provider.hits();
  const first = await groupArticle(composite);
  assert.deepEqual(first, { verdict: "roundup" });
  assert.equal(provider.hits(), hits, "without candidates no identity call is needed");
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE article_id = ${composite}`).length, 0);

  const single = await report("single-after-composite", text, text);
  await setScope(single, "single");
  const second = await groupArticle(single);
  assert.equal(second.verdict, "new-story");
  assert.equal(provider.hits(), hits, "the composite is not recalled as a fact");
  assert.equal((await sql`SELECT 1 FROM story_signals WHERE article_id = ${composite}`).length, 0);
});

test("a composite arriving after independent products only mentions them even when the model calls both the same occurrence", async () => {
  hold = gate(); hold.open();
  const text = randomText();
  const one = await storyWithRoot(`${text}甲`, "composite-product-a");
  const two = await storyWithRoot(`${text}乙`, "composite-product-b");
  const id = await report("composite-last", text, text);
  await setScope(id, "composite");
  answerAll = true;
  try {
    const hits = provider.hits();
    assert.deepEqual(await groupArticle(id), { verdict: "roundup" });
    assert.equal(provider.hits() - hits, 1, "one batch call, no pair review or consolidation");
    const memberships = await sql<{ fact_id: number; role: string }[]>`SELECT fact_id, role FROM fact_articles WHERE article_id = ${id} ORDER BY fact_id`;
    assert.deepEqual(memberships.map((r) => [Number(r.fact_id), r.role]), [[one.factId, "mention"], [two.factId, "mention"]]);
    assert.equal((await sql`SELECT 1 FROM story_signals WHERE article_id = ${id}`).length, 0);
    assert.equal((await sql`SELECT 1 FROM stories WHERE id IN (${one.storyId}, ${two.storyId}) AND merged_into IS NOT NULL`).length, 0);
    const [p] = await sql`SELECT fact_id, story_id FROM publications WHERE article_id = ${id}`;
    assert.deepEqual({ ...p }, { fact_id: null, story_id: null });
  } finally { answerAll = false; }
});

test("a newly identified composite loses automatic membership and cannot serve as an old root or redirect bridge", async () => {
  hold = gate(); hold.open();
  const text = randomText();
  const old = await storyWithRoot(text, "old-composite-root");
  await setScope(old.articleId, "composite");
  const actual = await storyWithRoot(text, "actual-product-root");
  const hits = provider.hits();
  assert.deepEqual(await consolidate([old.storyId, actual.storyId]), []);
  assert.equal(provider.hits(), hits, "known composite is not root evidence even before repair");
  const result = await groupArticle(old.articleId);
  assert.equal(result.verdict, "roundup", "a normal grouping pass does not keep a newly identified composite");
  const memberships = await sql<{ fact_id: number; role: string }[]>`SELECT fact_id, role FROM fact_articles WHERE article_id = ${old.articleId}`;
  assert.deepEqual(memberships.map((r) => [Number(r.fact_id), r.role]), [[actual.factId, "mention"]]);
  const [story] = await sql`SELECT merged_into FROM stories WHERE id = ${old.storyId}`;
  assert.equal(story!.merged_into, null, "removing a composite does not redirect its empty story into one mentioned product");
});

test("composite classification never deletes an editor's explicit membership", async () => {
  const kept = await storyWithRoot(randomText(), "manual-composite");
  await sql`UPDATE fact_articles SET manual = true WHERE article_id = ${kept.articleId}`;
  await setScope(kept.articleId, "composite");
  const hits = provider.hits();
  await requestRegroup(kept.articleId, `manual-composite-${T}`);
  assert.deepEqual(await groupArticle(kept.articleId), { verdict: "manual", factId: kept.factId });
  assert.equal(provider.hits(), hits);
  assert.equal((await sql`SELECT 1 FROM fact_articles WHERE article_id = ${kept.articleId} AND manual`).length, 1);
});

test("ROUNDUP answers describe a pair, not the single query's identity; grounded conditions reach its new fact", async () => {
  hold = gate(); hold.open();
  const text = randomText();
  await storyWithRoot(text, "roundup-pair-candidate");
  const id = await report("single-roundup-pair", text, text);
  await setScope(id, "single", { title: text, subject: "测试", action: "发布", object: "模型", evidence: "A new model.", conditions: [{ text: "仅预览用户", quote: "Preview users only." }] });
  relation = "ROUNDUP";
  try {
    const result = await groupArticle(id);
    assert.equal(result.verdict, "new-story", "candidate roundup relation cannot reclassify the query");
    const [fact] = await sql`SELECT conditions FROM facts WHERE id = ${result.factId!}`;
    assert.equal(fact!.conditions, "仅预览用户");
    const [membership] = await sql`SELECT role, evidence FROM fact_articles WHERE article_id = ${id}`;
    assert.equal(membership!.role, "primary", "T1 comes from tier");
    assert.equal(membership!.evidence, "A new model.\nPreview users only.");
  } finally { relation = "SAME_OCCURRENCE"; }
});

test("a story's root is the fact reported first, not the one with the lowest number", async () => {
  hold = gate();
  hold.open();
  const early = randomText(), late = randomText();
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${randomUUID()}, ${early}, now(), now()) RETURNING id`;
  // Created first (lower id), reported later: a fact carried over from a merged or imported story.
  const [later] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`ft-late-${T}`}, ${story!.id}, ${late}) RETURNING id`;
  const [first] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`ft-early-${T}`}, ${story!.id}, ${early}) RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${later!.id}, ${await report("late-fact", late, late)}, 'report')`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${first!.id}, ${await report("early-fact", early, early, new Date(Date.now() - 2 * 3600_000))}, 'report')`;

  // A development of the fact reported first joins the story through it.
  relation = "SAME_STORY";
  try {
    const result = await groupArticle(await report("follow-up", early, early));
    assert.equal(result.verdict, "new-fact-in-story");
    assert.equal(result.storyId, Number(story!.id));
  } finally {
    relation = "SAME_OCCURRENCE";
  }
});

test("two stories a report ties together merge when both models see one story in their roots", async () => {
  hold = gate();
  hold.open();
  const text = randomText();
  // Published a minute apart: which story is older does not depend on the VM's clock never stepping back.
  const older = await storyWithRoot(`${text}甲`, "older", new Date(Date.now() - 120_000));
  const newer = await storyWithRoot(`${text}乙`, "newer", new Date(Date.now() - 60_000));
  relation = "SAME_STORY";
  answerAll = true;
  try {
    const result = await groupArticle(await report("bridge", text, text));
    assert.equal(result.verdict, "new-fact-in-story");
    assert.deepEqual(result.consolidated?.map((c) => [c.from, c.into, c.merge]), [[newer.storyId, older.storyId, true]]);
    assert.equal(result.storyId, older.storyId, "the report ends up in the surviving story");
    const [merged] = await sql<{ merged_into: number | null }[]>`SELECT merged_into FROM stories WHERE id = ${newer.storyId}`;
    assert.equal(Number(merged!.merged_into), older.storyId);
    const [alias] = await sql<{ story_id: number }[]>`SELECT story_id FROM story_aliases WHERE public_id = ${newer.publicId}`;
    assert.equal(Number(alias!.story_id), older.storyId, "the merged story's public id keeps answering");
  } finally {
    relation = "SAME_OCCURRENCE";
    answerAll = false;
  }
});

test("editor-confirmed identities skip automatic comparison and merging, while explicit editor merges work", async () => {
  const one = await storyWithRoot(randomText(), "manual-one");
  const two = await storyWithRoot(randomText(), "manual-two");
  await sql`UPDATE stories SET origin = 'manual' WHERE id = ${one.storyId}`;
  const hits = provider.hits();
  assert.deepEqual(await consolidate([one.storyId, two.storyId]), []);
  assert.equal(provider.hits(), hits, "no paid comparison can undo an editor-confirmed identity");
  assert.equal(await mergeStoryInto(one.storyId, two.storyId, "automatic", "grouping"), null);
  assert.equal(await mergeStoryInto(two.storyId, one.storyId, "automatic", "grouping"), null);
  assert.ok(await mergeStoryInto(two.storyId, one.storyId, "editor explicitly confirmed", "test-editor"));
  const [merged] = await sql`SELECT merged_into FROM stories WHERE id = ${two.storyId}`;
  assert.equal(Number(merged!.merged_into), one.storyId);
});

test("an editor identity correction during comparison prevents merging and is not reported as a successful merge", async () => {
  const one = await storyWithRoot(randomText(), "manual-race-one");
  const two = await storyWithRoot(randomText(), "manual-race-two");
  hold = gate(); asked = gate();
  const pending = consolidate([one.storyId, two.storyId]);
  await Promise.race([asked.promise, pending.then(() => assert.fail("comparison ended without asking"))]);
  await sql`UPDATE stories SET origin = 'manual' WHERE id = ${one.storyId}`;
  hold.open();
  const result = await pending;
  assert.equal(result.length, 1);
  assert.equal(result[0]!.merge, false);
  const rows = await sql`SELECT merged_into FROM stories WHERE id IN (${one.storyId}, ${two.storyId})`;
  assert.deepEqual(rows.map((row) => row.merged_into), [null, null]);
});

test("two stories stay apart when their roots are different events, whatever the report ties them with", async () => {
  hold = gate();
  hold.open();
  const text = randomText();
  const one = await storyWithRoot(`${text}甲`, "one", new Date(Date.now() - 120_000));
  const two = await storyWithRoot(`${text}乙`, "two", new Date(Date.now() - 60_000));
  relation = "SAME_STORY";
  pairRelation = "UNRELATED";
  answerAll = true;
  try {
    const result = await groupArticle(await report("comparison", text, text));
    assert.deepEqual(result.consolidated?.map((c) => [c.from, c.into, c.merge, c.second]), [[two.storyId, one.storyId, false, null]]);
    const rows = await sql<{ merged_into: number | null }[]>`SELECT merged_into FROM stories WHERE id IN (${one.storyId}, ${two.storyId})`;
    assert.deepEqual(rows.map((r) => r.merged_into), [null, null]);
  } finally {
    relation = "SAME_OCCURRENCE";
    pairRelation = null;
    answerAll = false;
  }
});

// A burst split: two live stories of one product whose roots differ (a teaser, guess-the-price posts)
// while both lines gather selected reports. The sweep only reads the selected flag it selects on.
async function splitPair(key: string, suffix: string, filler = 8, selected = 2, olderFiller = filler) {
  // The line's reports are published, never grouped, so the embeddings stub never compares them: fixed
  // texts, not randomText(). A pair used to draw forty of the pool's 412 texts, and the test that drew
  // past the end hung the whole file instead of failing (12-22).
  const text = (label: string) => `车型清扫夹具 ${T} ${suffix} ${label}`;
  const older = await storyWithRoot(randomText(), `key-old-${suffix}`, new Date(Date.now() - 86_400_000));
  const newer = await storyWithRoot(randomText(), `key-new-${suffix}`);
  for (const [story, bulkCount] of [[older, olderFiller], [newer, filler]] as const) {
    await sql`UPDATE stories SET product_key = ${key} WHERE id = ${story.storyId}`;
    // storyWithRoot publishes before its membership exists: republish so the publication carries the story.
    await publishArticle(story.articleId);
    for (const n of Array.from({ length: selected }, (_, i) => i + 1)) {
      const article = await report(`${suffix}-${story.factId}-sel${n}`, text(`精选 ${story.factId}-${n}`), text(`精选摘要 ${story.factId}-${n}`));
      await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${story.factId}, ${article}, 'report')`;
      await sql`UPDATE analyses SET selected = true WHERE article_id = ${article}`;
      await publishArticle(article);
    }
    // The publish pipeline withholds selected on an ungrouped article; the sweep only reads the flag.
    await sql`UPDATE publications SET selected = true WHERE story_id = ${story.storyId}`;
    for (const n of Array.from({ length: bulkCount }, (_, i) => i)) {
      // Filler reports only bulk the line up (the sweep asks ten reports of a line): unselected, but
      // public and evidence, as most burst reports are. Published after the selected update above.
      const fillerId = await report(`${suffix}-${story.factId}-bulk${n}`, text(`填充 ${story.factId}-${n}`), text(`填充摘要 ${story.factId}-${n}`));
      await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${story.factId}, ${fillerId}, 'report')`;
      await publishArticle(fillerId);
    }
  }
  return { older, newer };
}

test("a lost story review leaves its pair unmerged and the product sweep continues to the next pair", async (t) => {
  hold.open();
  const other = await splitPair(randomText(), "after-unknown"), lost = await splitPair(randomText(), "unknown-review");
  relation = "SAME_OCCURRENCE";
  const fetch = globalThis.fetch;
  const requests = t.mock.method(globalThis, "fetch", fetch);
  requests.mock.mockImplementationOnce(async () => { throw new DOMException("lost response", "TimeoutError"); }, 1);
  const run = await consolidateProductKeys();
  const [receipt] = await sql`SELECT id FROM receipts WHERE status='unknown' AND purpose='group_story_review'
    AND subject=${`story:${lost.newer.storyId}:${lost.older.storyId}`}`;
  assert.ok(receipt);
  assert.ok(run.skipped >= 1);
  assert.deepEqual(run.blockedReceipts, [receipt.id]);
  assert.equal(await liveStory(lost.newer.storyId), lost.newer.storyId);
  assert.equal(await liveStory(other.newer.storyId), other.older.storyId);
  const hits = provider.hits();
  assert.deepEqual((await consolidateProductKeys()).blockedReceipts, [receipt.id]);
  assert.equal(provider.hits(), hits);
});

test("the product-key sweep merges a burst-split pair on SAME_OCCURRENCE from both models, into the line opened first", async () => {
  const { older, newer } = await splitPair(`key-merge-${T}`, "merge");
  // The new line took in an older report, so by first_report_at it looks the elder one: the way round
  // still follows the lines' order of opening.
  await sql`UPDATE stories SET first_report_at = now() - interval '3 days' WHERE id = ${newer.storyId}`;
  relation = "SAME_OCCURRENCE";
  pairRelation = "SAME_OCCURRENCE";
  try {
    const run = await consolidateProductKeys();
    const done = run.results.find((r) => r.from === newer.storyId && r.into === older.storyId);
    assert.ok(done, `the split pair is examined (pairs=${run.pairs}, results=${JSON.stringify(run.results)})`);
    assert.equal(done!.merge, true);
    assert.equal(done!.first, "SAME_OCCURRENCE");
    const [row] = await sql<{ merged_into: number | null }[]>`SELECT merged_into FROM stories WHERE id = ${newer.storyId}`;
    assert.equal(row!.merged_into, older.storyId);
    const [kept] = await sql<{ merged_into: number | null }[]>`SELECT merged_into FROM stories WHERE id = ${older.storyId}`;
    assert.equal(kept!.merged_into, null);
  } finally {
    relation = "SAME_OCCURRENCE";
    pairRelation = null;
  }
});

test("the product-key sweep keeps teaser→launch lines apart: SAME_STORY does not merge", async () => {
  const { older, newer } = await splitPair(randomText(), "dev");
  relation = "SAME_STORY";
  pairRelation = "SAME_STORY";
  try {
    const run = await consolidateProductKeys();
    const done = run.results.find((r) => r.from === newer.storyId && r.into === older.storyId);
    assert.ok(done, `the pair is examined (pairs=${run.pairs}, results=${JSON.stringify(run.results)})`);
    assert.equal(done!.merge, false);
    assert.equal(done!.first, "SAME_STORY");
    assert.equal(done!.second, null, "no review is paid once the first pass declines");
    const [row] = await sql<{ merged_into: number | null }[]>`SELECT merged_into FROM stories WHERE id = ${newer.storyId}`;
    assert.equal(row!.merged_into, null);
  } finally {
    relation = "SAME_OCCURRENCE";
    pairRelation = null;
  }
});

test("a blocked story verdict leaves the pair untouched and the sweep continues without another purchase", async () => {
  const other = await splitPair(randomText(), "ok");
  const { older, newer } = await splitPair(randomText(), "held");
  pairRelation = "SAME_STORY";
  try {
    await consolidateProductKeys();
    const [held] = await sql<{ id: number }[]>`UPDATE receipts SET status = 'unknown', error = 'timeout'
      WHERE purpose = 'group_story' AND subject = ${`story:${older.storyId}:${newer.storyId}`} RETURNING id`;
    assert.ok(held);
    for (let i = 0; i < 2; i++) {
      const run = await consolidateProductKeys();
      assert.ok(run.blockedReceipts.includes(held.id));
      assert.ok(run.results.some(r => r.from === other.newer.storyId));
      assert.ok(!run.results.some(r => r.from === newer.storyId));
    }
    const [row] = await sql`SELECT status,attempts FROM receipts WHERE id = ${held.id}`;
    assert.deepEqual([row!.status, row!.attempts, await liveStory(newer.storyId)], ["unknown", 1, newer.storyId]);
  } finally {
    pairRelation = null;
  }
});

test("the product-key sweep leaves stories of different products alone", async () => {
  const a = await storyWithRoot(randomText(), "diff-a");
  const b = await storyWithRoot(randomText(), "diff-b");
  // Two different keys: no pair shares one, so nothing about these two is ever compared.
  await sql`UPDATE stories SET product_key = ${randomText()} WHERE id = ${a.storyId}`;
  await sql`UPDATE stories SET product_key = ${randomText()} WHERE id = ${b.storyId}`;
  const run = await consolidateProductKeys();
  assert.equal(run.results.filter((r) => [a.storyId, b.storyId].includes(r.from) || [a.storyId, b.storyId].includes(r.into)).length, 0);
});

test("the product-key sweep pairs two lines on their combined fresh selections, one line's being stale", async () => {
  // 赛豆案（12-22）：爆发的报道摊在两条线上，被复核清卡的一条线新鲜精选为 0——合计口径才接得住。
  relation = "SAME_STORY";
  try {
    const { older, newer } = await splitPair(randomText(), "combined");
    await sql`UPDATE publications SET selected = false WHERE story_id = ${older.storyId}`;
    const run = await consolidateProductKeys();
    const done = run.results.find(r => r.from === newer.storyId && r.into === older.storyId);
    assert.ok(done, `combined selections still carry the pair (pairs=${run.pairs}, results=${JSON.stringify(run.results)})`);
    assert.equal(done!.merge, false, "the stub answers SAME_STORY: examined, not merged");
  } finally {
    relation = "SAME_OCCURRENCE";
  }
});

test("the product-key sweep does not look at pairs whose combined selections are under the bar", async () => {
  const { older, newer } = await splitPair(randomText(), "below");
  await sql`UPDATE publications SET selected = false WHERE story_id IN (${older.storyId}, ${newer.storyId})`;
  const run = await consolidateProductKeys();
  assert.ok(!run.results.some(r => (r.from === newer.storyId && r.into === older.storyId)
    || (r.from === older.storyId && r.into === newer.storyId)));
});

test("the product-key sweep pairs a drifted key when one name contains the other (12-22 赛豆：赛豆AIVA ME7 / AIVA ME7)", async () => {
  const base = randomText();
  const { older, newer } = await splitPair(`测试车型${base}`, "drift");
  // 老线的 key 带了品牌词：互为包含算一对。判定桩答 SAME_STORY——被检视、不并，正是「阶段推进」的预期。
  await sql`UPDATE stories SET product_key = ${`赛豆测试车型${base}`} WHERE id = ${older.storyId}`;
  relation = "SAME_STORY";
  try {
    const run = await consolidateProductKeys();
    const done = run.results.find(r => [older.storyId, newer.storyId].includes(r.from) && [older.storyId, newer.storyId].includes(r.into));
    assert.ok(done, `the drifted pair is examined (pairs=${run.pairs}, results=${JSON.stringify(run.results)})`);
    assert.equal(done!.merge, false, "the stub answers SAME_STORY: examined, not merged");
  } finally {
    relation = "SAME_OCCURRENCE";
  }
});

test("the product-key sweep does not widen a key shorter than four characters into other products", async () => {
  // 「问界M7」「江铃M7」「长城M7」的 key 只有车系号时不能靠包含关系泛配。
  relation = "SAME_STORY";
  try {
    const { older } = await splitPair("M7", "short");
    const other = await storyWithRoot(randomText(), "short-other");
    await sql`UPDATE stories SET product_key = '东风M7' WHERE id = ${other.storyId}`;
    const run = await consolidateProductKeys();
    const touched = run.results.some(r => (r.from === other.storyId && r.into === older.storyId)
      || (r.from === older.storyId && r.into === other.storyId));
    assert.equal(touched, false, `the short key is not widened into the other product (results=${JSON.stringify(run.results)})`);
  } finally {
    relation = "SAME_OCCURRENCE";
  }
});

test("the product-key sweep compares the line opened last first, whatever the age of its reports", async () => {
  // 12-22→25：每轮只看 10 对、按老线最早报道的时间排前，够条件的 97 对里 87 对一次没被看过——新劈开的线排不进来。
  relation = "SAME_STORY";
  try {
    const early = await splitPair(`key-order-${T}-early`, "order-early");
    const late = await splitPair(`key-order-${T}-late`, "order-late");
    // The pair opened last carries the older reports: first_report_at moves back whenever an older
    // report joins a line (group.ts), so by report age this pair would be compared last.
    await sql`UPDATE stories SET first_report_at = now() - interval '3 days' WHERE id = ${late.older.storyId}`;
    await sql`UPDATE stories SET first_report_at = now() - interval '2 days' WHERE id = ${late.newer.storyId}`;
    const run = await consolidateProductKeys();
    const examined = run.results.map((r) => r.from);
    assert.ok(examined.includes(early.newer.storyId) && examined.includes(late.newer.storyId), `both pairs are examined (pairs=${run.pairs}, results=${JSON.stringify(run.results)})`);
    assert.ok(examined.indexOf(late.newer.storyId) < examined.indexOf(early.newer.storyId), `the line opened last is compared first (results=${JSON.stringify(run.results)})`);
  } finally {
    relation = "SAME_OCCURRENCE";
  }
});

test("the product-key sweep bounds oversize by the dissolving line's reports, and merges a stub into a heavy line without republishing the line", async () => {
  relation = "SAME_OCCURRENCE";
  pairRelation = "SAME_OCCURRENCE";
  try {
    const light = await splitPair(`key-weight-${T}-light`, "weight-light");
    // Dissolving line carries 255 articles (>250), target line is light: inline merge still waits.
    const heavy = await splitPair(`key-weight-${T}-heavy`, "weight-heavy", 251, 2, 4);
    // Absorbing a 2-article stub into a 30-article main line only republishes the 2 moving articles.
    const stub = await splitPair(`key-weight-${T}-stub`, "weight-stub", 0, 2, 28);
    const targetArticles = (await sql<{ article_id: string; revision: number }[]>`
      SELECT article_id, revision FROM publications WHERE story_id = ${stub.older.storyId}`).map((r) => `${r.article_id}:${r.revision}`).sort();
    const run = await consolidateProductKeys({ overnight: false });
    const big = run.results.find((r) => r.from === heavy.newer.storyId && r.into === heavy.older.storyId);
    assert.ok(big, `the heavy pair is examined (pairs=${run.pairs}, results=${JSON.stringify(run.results.length)})`);
    assert.deepEqual([big.first, big.second, big.oversize, big.overran, big.merge, big.deferred], ["SAME_OCCURRENCE", "SAME_OCCURRENCE", true, false, false, false]);
    const heavyRows = await sql<{ merged_into: number | null }[]>`SELECT merged_into FROM stories WHERE id = ${heavy.newer.storyId}`;
    assert.deepEqual(heavyRows.map((r) => r.merged_into), [null]);
    const queued = await sql<{ from_story: number }[]>`SELECT from_story FROM story_merge_queue WHERE from_story = ${heavy.newer.storyId} AND into_story = ${heavy.older.storyId}`;
    assert.equal(queued.length, 1, "the double-approved heavy pair got a retry ticket instead of vanishing");

    const stubRow = run.results.find((r) => r.from === stub.newer.storyId && r.into === stub.older.storyId);
    assert.deepEqual(stubRow && [stubRow.oversize, stubRow.merge], [false, true], "stub into heavy line merges inline");
    const afterTarget = (await sql<{ article_id: string; revision: number }[]>`
      SELECT article_id, revision FROM publications WHERE article_id = ANY(${targetArticles.map((x) => x.split(":")[0]!)}) ORDER BY article_id`).map((r) => `${r.article_id}:${r.revision}`).sort();
    assert.deepEqual(afterTarget, targetArticles.sort(), "the surviving line's original reports were not republished for a stub merge");
    const stubPublished = await sql<{ story_id: number | null }[]>`SELECT p.story_id FROM publications p JOIN articles a ON a.id = p.article_id WHERE p.story_id = ${stub.newer.storyId}`;
    assert.equal(stubPublished.length, 0, "moved reports now project to the surviving story");
    assert.deepEqual([run.results.find((r) => r.from === light.newer.storyId)].map((r) => [r?.oversize, r?.merge]), [[false, true]], "a light pair is merged as before");
  } finally {
    relation = "SAME_OCCURRENCE";
    pairRelation = null;
  }
});

test("a story merge on a budget rolls back whole when it overruns, gives up on a lock it would wait for, and goes through with room", async () => {
  // 12-26：合并不设上限时一笔跑了 24 分钟，别的任务排队等它的行锁。
  const one = await storyWithRoot(randomText(), "budget-one");
  const two = await storyWithRoot(randomText(), "budget-two");
  const extra = await report("budget-extra", randomText(), randomText());
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${two.factId}, ${extra}, 'report')`;
  await assert.rejects(mergeStoryInto(two.storyId, one.storyId, "overruns", "test-editor", { budgetMs: 1 }), MergeBudgetExceeded);
  let rows = await sql`SELECT merged_into FROM stories WHERE id IN (${one.storyId}, ${two.storyId})`;
  assert.deepEqual(rows.map((r) => r.merged_into), [null, null], "nothing of it remains");

  // A lock another transaction holds: the merge waits a quarter of its budget for it, and no longer.
  const held = gate();
  const release = gate();
  const holder = sql.begin(async (tx) => {
    await tx`SELECT 1 FROM stories WHERE id = ${two.storyId} FOR UPDATE`;
    held.open();
    await release.promise;
  });
  await held.promise;
  try {
    await assert.rejects(mergeStoryInto(two.storyId, one.storyId, "waits", "test-editor", { budgetMs: 4000 }), /statement timeout/);
  } finally {
    release.open();
    await holder;
  }
  rows = await sql`SELECT merged_into FROM stories WHERE id IN (${one.storyId}, ${two.storyId})`;
  assert.deepEqual(rows.map((r) => r.merged_into), [null, null]);

  // With room to finish, the same merge goes through.
  assert.ok(await mergeStoryInto(two.storyId, one.storyId, "fits", "test-editor", { budgetMs: 60_000 }));
  const [merged] = await sql`SELECT merged_into FROM stories WHERE id = ${two.storyId}`;
  assert.equal(Number(merged!.merged_into), one.storyId);
});

test("the product-key sweep merges up to its per-run cap, and the next run merges the deferred pair without buying the passes again", async () => {
  relation = "SAME_OCCURRENCE";
  pairRelation = "SAME_OCCURRENCE";
  try {
    const one = await splitPair(`key-cap-${T}-one`, "cap-one");
    const two = await splitPair(`key-cap-${T}-two`, "cap-two");
    const three = await splitPair(`key-cap-${T}-three`, "cap-three");
    const four = await splitPair(`key-cap-${T}-four`, "cap-four");
    // Cap is 3 per run: the four created last in id order go first (b DESC), so `one` waits for next hour.
    const mineIds = new Set([one.newer.storyId, two.newer.storyId, three.newer.storyId, four.newer.storyId]);
    const first = await consolidateProductKeys({ overnight: false });
    const mine = first.results.filter((r) => mineIds.has(r.from));
    const mergedMine = mine.filter((r) => r.merge);
    assert.equal(mergedMine.length, 3, `three merged under cap (mine=${JSON.stringify(mine)})`);
    const deferredOne = mine.find((r) => r.from === one.newer.storyId);
    assert.deepEqual([deferredOne?.merge, deferredOne?.deferred], [false, true]);
    let rows = await sql`SELECT id, merged_into FROM stories WHERE id IN (${one.newer.storyId}, ${two.newer.storyId}) ORDER BY id`;
    assert.deepEqual([
      rows.find((row) => Number(row.id) === one.newer.storyId)!.merged_into,
      Number(rows.find((row) => Number(row.id) === two.newer.storyId)!.merged_into),
    ], [null, two.older.storyId], "one waits, two merges");

    // Changing one title (not the pair's representatives) must leave both paid inputs unchanged.
    const untouched = await sql<{ article_id: string }[]>`SELECT article_id FROM publications WHERE story_id = ${one.newer.storyId} ORDER BY timeline_at ASC LIMIT 1`;
    await sql`UPDATE publications SET title = title || ' 补充' WHERE article_id = ${untouched[0]!.article_id}`;
    const bought = provider.hits();
    const second = await consolidateProductKeys({ overnight: false });
    const next = second.results.find((r) => r.from === one.newer.storyId);
    assert.ok(next?.merge && !next.deferred, `the pair left for later is merged next (results=${JSON.stringify(second.results.filter(r => mineIds.has(r.from)))})`);
    assert.equal(provider.hits(), bought, "both passes were judged the run before");
    rows = await sql`SELECT id, merged_into FROM stories WHERE id = ${one.newer.storyId}`;
    assert.ok(rows[0]!.merged_into !== null);
  } finally {
    relation = "SAME_OCCURRENCE";
    pairRelation = null;
  }
});

test("consolidate falls back to bridging facts when the two story roots differ, and queues/retries failed approved merges", async () => {
  hold = gate(); hold.open();
  const older = await storyWithRoot("ROOT_TAG_甲 漠河目击尊界测试车", "bridge-root-a", new Date(Date.now() - 120_000));
  const newer = await storyWithRoot("ROOT_TAG_乙 WIPO专利公布报道", "bridge-root-b", new Date(Date.now() - 60_000));
  const [factB] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${randomUUID()}, ${older.storyId}, 'BRIDGE_A_TAG 尊界SUV专利图曝光') RETURNING id`;
  const artB = await report("bridge-fact-a", "BRIDGE_A_TAG 尊界SUV专利图曝光", "SugarDesign曝光尊界SUV新专利图，天地门与C型灯", new Date(Date.now() - 30_000));
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${Number(factB!.id)}, ${artB}, 'report')`;
  const [factB2] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${randomUUID()}, ${newer.storyId}, 'BRIDGE_B_FACT 华为WIPO专利DM243607') RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${Number(factB2!.id)}, ${await report("bridge-fact-b", "BRIDGE_B_TAG 华为WIPO专利DM243607公布", "WIPO公布华为大型SUV外观专利DM/243607，或为尊界旗舰SUV")}, 'report')`;
  pairHook = (user) => user.includes("ROOT_TAG") ? "UNRELATED" : "SAME_OCCURRENCE";
  try {
    const result = await consolidate([older.storyId, newer.storyId], { bridgeFactIds: [Number(factB!.id), Number(factB2!.id)] });
    assert.deepEqual(result.map((c) => [c.from, c.into, c.merge]), [[newer.storyId, older.storyId, true]]);
    assert.equal((await sql<{ merged_into: number | null }[]>`SELECT merged_into FROM stories WHERE id = ${newer.storyId}`)[0]!.merged_into, older.storyId);

    // Queue self-healing: an approved pair that failed to merge retries from story_merge_queue without model calls.
    const hFrom = await storyWithRoot("HEAL_Q_FROM_TAG", "heal-from");
    const hInto = await storyWithRoot("HEAL_Q_INTO_TAG", "heal-into");
    await sql`INSERT INTO story_merge_queue (from_story, into_story, reason) VALUES (${hFrom.storyId}, ${hInto.storyId}, 'test queued')`;
    const hitsBefore = provider.hits();
    const healed = await healApprovedMerges({ limit: 20 });
    assert.equal(provider.hits(), hitsBefore, "healing queued merges buys no model calls");
    assert.ok(healed.items.some((i) => i.from === hFrom.storyId && i.into === hInto.storyId && i.merge));
    assert.equal((await sql<{ merged_into: number | null }[]>`SELECT merged_into FROM stories WHERE id = ${hFrom.storyId}`)[0]!.merged_into, hInto.storyId);
  } finally {
    pairHook = null;
  }
});

test("reconcileSplitStories merges cross-key bridge pairs even when one story has no product_key", async () => {
  hold = gate(); hold.open();
  const key = `cross-bridge-${T}`;
  const a = await storyWithRoot(`${key} 尊界专利图线`, "cb-a", new Date(Date.now() - 100_000));
  const b = await storyWithRoot(`${key} WIPO专利线`, "cb-b", new Date(Date.now() - 50_000));
  await sql`UPDATE stories SET product_key = ${key} WHERE id = ${a.storyId}`;
  // b has product_key NULL: consolidateProductKeys never sees it, reconcileSplitStories bridge path does.
  const shared = `${key} BRIDGE_TEXT_TAG 同一批专利图曝光与官方公布`;
  for (const [ownFact, targetFact] of [[a.factId, b.factId], [b.factId, a.factId]] as const) {
    for (let n = 0; n < 2; n++) {
      const r = await report(`cb-${ownFact}-${targetFact}-${n}`, `${shared} ${ownFact}-${targetFact}-${n}`, shared);
      await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${ownFact}, ${r}, 'report')`;
      await sql`INSERT INTO grouping_decisions (article_id, fact_id, story_id, verdict, candidates)
        VALUES (${r}, ${ownFact}, ${ownFact === a.factId ? a.storyId : b.storyId}, 'new-fact-in-story', ${sql.json([{ id: targetFact, score: 0.85, relation: "SAME_STORY", confidence: 0.86 }])})`;
    }
  }
  pairHook = (user) => user.includes(key) ? "SAME_OCCURRENCE" : "UNRELATED";
  try {
    const run = await reconcileSplitStories({ bridgePairs: 80, recallPairs: 0, mergeLimit: 20 });
    assert.ok(run.results.some((r) => r.kind === "bridge" && r.from === b.storyId && r.into === a.storyId && r.merge),
      `bridge pair merged (results=${JSON.stringify(run.results.filter(x => x.from === b.storyId || x.into === a.storyId))})`);
    assert.equal((await sql<{ merged_into: number | null }[]>`SELECT merged_into FROM stories WHERE id = ${b.storyId}`)[0]!.merged_into, a.storyId);
  } finally {
    pairHook = null;
  }
});
test("a story whose reports all moved away keeps its address: it redirects to where the last one went", async () => {
  hold = gate();
  hold.open();
  const text = randomText();
  const old = await storyWithRoot(text, "moving");
  // A second report of the old story, about something no other report mentions.
  const other = randomText();
  const staying = await report("staying", other, other);
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${old.factId}, ${staying}, 'report')`;
  // With the decision that put it there, as grouping records one with every membership it writes.
  await sql`INSERT INTO grouping_decisions (article_id, fact_id, story_id, verdict) VALUES (${staying}, ${old.factId}, ${old.storyId}, 'same-fact')`;
  const target = await storyWithRoot(text, "target");

  // The first report moves to the story it belongs to; the old story still has a report and stays.
  await requestRegroup(old.articleId, `moving-${T}`);
  const moved = await groupArticle(old.articleId);
  assert.equal(moved.verdict, "same-fact");
  assert.equal(moved.storyId, target.storyId);
  assert.equal(moved.redirected, undefined);

  // The last one leaves too: the old story redirects to where it went.
  await requestRegroup(staying, `staying-${T}`);
  const last = await groupArticle(staying);
  assert.equal(last.verdict, "new-story");
  assert.deepEqual(last.redirected, [old.storyId]);
  const [alias] = await sql<{ story_id: number }[]>`SELECT story_id FROM story_aliases WHERE public_id = ${old.publicId}`;
  assert.equal(Number(alias!.story_id), last.storyId, "the old public id answers with the story its last report went to");
});

test("stories that reports keep tying together without merging list each other as related", async () => {
  hold = gate();
  hold.open();
  const text = randomText();
  const one = await storyWithRoot(`${text}甲`, "related-one");
  const two = await storyWithRoot(`${text}乙`, "related-two");
  const links = async () =>
    (await sql<{ story_id: number; other_id: number; relation: string }[]>`
      SELECT story_id, other_id, relation FROM story_links WHERE story_id IN (${one.storyId}, ${two.storyId}) ORDER BY story_id`)
      .map((l) => [Number(l.story_id), Number(l.other_id), l.relation]);
  // Each report is a development of both stories; their roots are different events, so they stay apart.
  relation = "SAME_STORY";
  pairRelation = "UNRELATED";
  answerAll = true;
  try {
    await groupArticle(await report("tie-one", text, text));
    await linkRelatedStories();
    assert.deepEqual(await links(), [], "one report is not enough");

    await groupArticle(await report("tie-two", text, text));
    await linkRelatedStories();
    assert.deepEqual(await links(), [[one.storyId, two.storyId, "related"], [two.storyId, one.storyId, "related"]]);
  } finally {
    relation = "SAME_OCCURRENCE";
    pairRelation = null;
    answerAll = false;
  }
});

test("recall keeps cached and newly loaded reports attached to their own facts", async () => {
  const first = await newFact(), second = await newFact(first.story), third = await newFact(first.story);
  const oldTitle = randomText(), newTitle = randomText(), otherTitle = randomText();
  const shared = await report("cached-shared", oldTitle, oldTitle);
  const other = await report("cached-other", otherTitle, otherTitle);
  await sql`INSERT INTO fact_articles (fact_id, article_id, role)
    VALUES (${first.fact}, ${shared}, 'primary'), (${second.fact}, ${shared}, 'report'), (${third.fact}, ${other}, 'primary')`;
  const matches = async (title: string) => {
    const rows = await recallFacts(randomUUID(), reportText(title, title), 0.95, 1000);
    return new Set(rows.filter(r => r.storyId === first.story).map(r => r.factId));
  };
  assert.deepEqual(await matches(oldTitle), new Set([first.fact, second.fact]));
  // Only the shared report changes. The other one must still match from the same batch.
  await sql`UPDATE publications SET title = ${newTitle}, summary = ${newTitle}, revision = revision + 1
    WHERE article_id = ${shared}`;
  assert.deepEqual(await matches(otherTitle), new Set([third.fact]));
  assert.deepEqual(await matches(newTitle), new Set([first.fact, second.fact]));
  assert.deepEqual(await matches(oldTitle), new Set());
});

test("recall follows a same-revision re-evaluation of a shared report before its first publication", async () => {
  const first = await newFact(), second = await newFact(first.story);
  const { articleId } = await upsertMaterial({
    sourceId: SOURCE, url: `https://example.com/events-${T}-unpublished`, title: randomText(), publishedAt: new Date(), via: "fetch",
  });
  await sql`INSERT INTO fact_articles (fact_id, article_id, role)
    VALUES (${first.fact}, ${articleId}, 'primary'), (${second.fact}, ${articleId}, 'report')`;
  const analyze = (title: string) => sql`INSERT INTO analyses (article_id, input_revision, origin, title_zh, output)
    VALUES (${articleId}, 1, 'rule', ${title}, ${sql.json({ scope: "single" })})`;
  const matches = async (title: string) => {
    const rows = await recallFacts(randomUUID(), reportText(title, null), 0.95, 1000);
    return new Set(rows.filter(r => r.storyId === first.story).map(r => r.factId));
  };
  const original = randomText(), revised = randomText();
  const both = new Set([first.fact, second.fact]);
  await analyze(original);
  assert.deepEqual(await matches(original), both);
  await analyze(revised);
  assert.deepEqual(await matches(original), new Set());
  assert.deepEqual(await matches(revised), both);
});
