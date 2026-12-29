// Merging stories: facts and heat evidence move into the surviving story, and the old
// public id keeps answering as an alias. Editors merge from the admin; grouping merges when two
// stories turn out to be one (consolidate in group.ts). Merging facts: one happening that grew two
// facts becomes one, so its reports share one card (cards.ts).
import { sql, type Tx } from "../db.ts";
import { audit } from "../audit.ts";
import { enqueue, QUEUES } from "../jobs/queue.ts";
import { republishTx, DeferredSeats } from "../publication/publish.ts";

/** The moves of a story merge, in the caller's transaction. Null when missing/already merged, or when grouping would change an editor-confirmed identity. */
async function mergeStoryTx(tx: Tx, fromId: number, intoId: number, actor: string): Promise<true | null> {
  const [from] = await tx<{ public_id: string; merged_into: number | null; origin: string }[]>`SELECT public_id, merged_into, origin FROM stories WHERE id = ${fromId} FOR UPDATE`;
  const [into] = await tx<{ merged_into: number | null; origin: string }[]>`SELECT merged_into, origin FROM stories WHERE id = ${intoId} FOR UPDATE`;
  if (!from || !into || from.merged_into || into.merged_into) return null;
  if (actor === "grouping" && (from.origin === "manual" || into.origin === "manual")) return null;
  // Follow existing redirects back to their old addresses so even a legacy chain becomes single-hop.
  const redirected = await tx<{ id: number }[]>`
    WITH RECURSIVE predecessors(id) AS (
      SELECT ${fromId}::bigint
      UNION ALL
      SELECT s.id FROM stories s JOIN predecessors p ON s.merged_into = p.id
    )
    UPDATE stories SET merged_into = ${intoId}, updated_at = now(),
           version = version + CASE WHEN id = ${fromId} THEN 1 ELSE 0 END
    WHERE id IN (SELECT id FROM predecessors) RETURNING id`;
  const oldStoryIds = redirected.map(({ id }) => id);
  await tx`UPDATE grouping_decisions d SET story_id = ${intoId}
           FROM facts f WHERE f.story_id = ${fromId} AND d.fact_id = f.id AND d.story_id = ANY(${oldStoryIds}::bigint[])`;
  await tx`UPDATE facts SET story_id = ${intoId}, updated_at = now() WHERE story_id = ${fromId}`;
  // A report with evidence in both stories keeps one row: (story, article) is unique.
  await tx`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at)
           SELECT ${intoId}, article_id, participant_key, source_id, kind, observed_at FROM story_signals WHERE story_id = ${fromId}
           ON CONFLICT (story_id, article_id) DO NOTHING`;
  await tx`DELETE FROM story_signals WHERE story_id = ${fromId}`;
  await tx`UPDATE stories SET version = version + 1, updated_at = now(),
             latest_at = greatest(latest_at, (SELECT latest_at FROM stories WHERE id = ${fromId})),
             first_report_at = least(first_report_at, (SELECT first_report_at FROM stories WHERE id = ${fromId}))
           WHERE id = ${intoId}`;
  await tx`UPDATE story_aliases SET story_id = ${intoId} WHERE story_id = ANY(${oldStoryIds}::bigint[])`;
  await tx`INSERT INTO story_aliases (public_id, story_id) VALUES (${from.public_id}, ${intoId})
           ON CONFLICT (public_id) DO UPDATE SET story_id = EXCLUDED.story_id`;
  return true;
}

/** A merge that ran past the budget its caller gave it. Nothing of it remains: it rolled back whole. */
export class MergeBudgetExceeded extends Error {
  code = "merge-budget";
  constructor(fromId: number, intoId: number, budgetMs: number) {
    super(`story merge ${fromId} into ${intoId} ran past its ${budgetMs} ms budget and was rolled back`);
  }
}

/**
 * Null when missing/already merged, or when grouping would change an editor-confirmed identity.
 * With `budgetMs`, for a caller that must not hold the ledger long: no statement of the merge waits
 * longer than a quarter of the budget (15 s at most) for a lock another transaction holds, and once the
 * republishing has run the budget the merge stops and rolls back whole. Before batched settlement,
 * a 1,188-report line ran 24 minutes on 12-26 while source scheduling waited on its row locks.
 */
export async function mergeStoryInto(fromId: number, intoId: number, reason: string, actor: string, opts: { budgetMs?: number } = {}): Promise<{ moved: number } | null> {
  if (fromId === intoId) throw new Error("cannot merge a story into itself");
  return sql.begin(async (tx) => {
    const waitMs = opts.budgetMs ? Math.min(15_000, Math.floor(opts.budgetMs / 4)) : 0;
    if (waitMs > 0) await tx`SELECT set_config('statement_timeout', ${`${waitMs}ms`}, true)`;
    // Locks in mergeFactInto's order, facts, then their reports, then the stories: corrections and
    // grouping take an article's row lock before its story's, a single publication before its fact's
    // seat, and each republication below holds its seat until commit. NO KEY UPDATE leaves the key
    // share a new membership takes on its fact free.
    await tx`SELECT 1 FROM facts WHERE story_id IN (${fromId}, ${intoId}) ORDER BY id FOR NO KEY UPDATE`;
    const ids = (await tx<{ article_id: string }[]>`SELECT DISTINCT fa.article_id FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id WHERE f.story_id IN (${fromId}, ${intoId})`).map((r) => r.article_id);
    await tx`SELECT 1 FROM articles WHERE id = ANY(${ids}) ORDER BY id FOR UPDATE`;
    // Only reports on facts that actually move from `from` (plus any projection still pointing at
    // `from`) need republishing. Reports already on `into` keep their fact and story; their seats and
    // ledger rows are settled through DeferredSeats (seatFacts includes their fact and sibling Weibo
    // facts). Republishing both whole lines made absorbing a 2-report stub into a 1,188-report line
    // run 24 minutes (12-26) and pushed every main-line merge past KEY_MERGE_REPORTS.
    const moving = (await tx<{ article_id: string }[]>`
      SELECT DISTINCT fa.article_id FROM fact_articles fa JOIN facts f ON f.id = fa.fact_id WHERE f.story_id = ${fromId}
      UNION
      SELECT p.article_id FROM publications p WHERE p.story_id = ${fromId}`).map((r) => r.article_id).sort();
    if (!(await mergeStoryTx(tx, fromId, intoId, actor))) return null;
    const articles = moving.map((article_id) => ({ article_id }));
    const budget = opts.budgetMs;
    const deadline = budget ? Date.now() + budget : Infinity;
    const checkBudget = budget ? () => {
      if (Date.now() > deadline) throw new MergeBudgetExceeded(fromId, intoId, budget);
    } : undefined;
    // A republication settles the seats of its fact, reading every report of it: a merge moves hundreds of
    // reports of the same few facts (227 on 2026-12-26), so the facts are settled once at the end.
    const deferred = new DeferredSeats();
    for (const a of articles) {
      checkBudget?.();
      await republishTx(tx, a.article_id, { deferSeats: deferred });
    }
    await deferred.settle(tx, checkBudget);
    await enqueue(QUEUES.digest, { storyId: intoId }, { singletonKey: `story:${intoId}` }, tx);
    await audit(actor, "story.merge", `story:${fromId}`, reason, null, { into: intoId }, { db: tx });
    checkBudget?.();
    return { moved: articles.length };
  });
}

/**
 * The reports of a fact move into the fact that holds the same news, and the posts attached to it
 * follow; the emptied fact stays behind without reports, as it does after a manual move. One
 * transaction, so a failure leaves no public projection pointing at an emptied fact. Null when either
 * is missing, or when an editor placed a report in the fact: grouping does not change a confirmed identity.
 */
export async function mergeFactInto(fromId: number, intoId: number, reason: string, actor: string,
  trigger?: { articleId: string; verify: (tx: Tx) => Promise<void> }): Promise<{ moved: number } | null> {
  if (fromId === intoId) throw new Error("cannot merge a fact into itself");
  return sql.begin(async (tx) => {
    const facts = await tx<{ id: number; story_id: number | null }[]>`SELECT id, story_id FROM facts WHERE id IN (${fromId}, ${intoId}) ORDER BY id FOR UPDATE`;
    const fromStory = facts.find((f) => Number(f.id) === fromId)?.story_id ?? null;
    const intoStory = facts.find((f) => Number(f.id) === intoId)?.story_id ?? null;
    if (facts.length < 2 || !intoStory) return null;
    // Corrections hold the article's row lock: take it before reading who belongs here or who placed them.
    const ids = (await tx<{ article_id: string }[]>`SELECT article_id FROM fact_articles WHERE fact_id = ${fromId}`).map((r) => r.article_id);
    // A report may bridge two facts before joining either. Include it in the ordered lock set,
    // never in the rows to move, and reject a stale bridge before it changes other articles.
    await tx`SELECT 1 FROM articles WHERE id = ANY(${trigger ? [...ids, trigger.articleId] : ids}) ORDER BY id FOR UPDATE`;
    await trigger?.verify(tx);
    const [placed] = await tx`SELECT 1 FROM fact_articles WHERE fact_id = ${fromId} AND manual LIMIT 1`;
    if (placed) return null;
    const [primary] = await tx`SELECT 1 FROM fact_articles WHERE fact_id = ${intoId} AND role = 'primary' LIMIT 1`;
    // A report mentioned by the surviving fact becomes its report; a fact keeps one primary. What the judge
    // found about a report's sources moves with it, and adds to what the surviving fact already held.
    const moved = await tx<{ article_id: string; role: string }[]>`
      WITH gone AS (DELETE FROM fact_articles WHERE fact_id = ${fromId} AND article_id = ANY(${ids}) RETURNING article_id, role, evidence, fuller_source, restates_others, created_at),
      arrived AS (
        INSERT INTO fact_articles (fact_id, article_id, role, evidence, fuller_source, restates_others, created_at)
        SELECT ${intoId}, article_id, CASE WHEN role = 'primary' AND ${!!primary} THEN 'report' ELSE role END, evidence, fuller_source, restates_others, created_at FROM gone
        ON CONFLICT (fact_id, article_id) DO UPDATE SET
          role = CASE WHEN fact_articles.role = 'mention' AND EXCLUDED.role <> 'mention' THEN EXCLUDED.role ELSE fact_articles.role END,
          evidence = CASE WHEN fact_articles.role = 'mention' AND EXCLUDED.role <> 'mention' THEN coalesce(fact_articles.evidence, EXCLUDED.evidence) ELSE fact_articles.evidence END,
          fuller_source = fact_articles.fuller_source OR EXCLUDED.fuller_source,
          restates_others = fact_articles.restates_others OR EXCLUDED.restates_others
        WHERE (fact_articles.role = 'mention' AND EXCLUDED.role <> 'mention')
           OR (NOT fact_articles.fuller_source AND EXCLUDED.fuller_source)
           OR (NOT fact_articles.restates_others AND EXCLUDED.restates_others))
      SELECT article_id, role FROM gone`;
    // Editorial grouping decisions for the moved reports also move to the surviving fact so
    // related-story evidence stays anchored to the live fact_articles row.
    if (moved.length) {
      await tx`
        WITH latest AS (
          SELECT DISTINCT ON (d.article_id) d.id, d.fact_id FROM grouping_decisions d
          WHERE d.article_id = ANY(${moved.map((m) => m.article_id)}::text[]) AND d.verdict <> 'kept'
          ORDER BY d.article_id, d.id DESC
        )
        UPDATE grouping_decisions d SET fact_id = ${intoId}, story_id = ${intoStory}
        FROM latest WHERE d.id = latest.id AND latest.fact_id = ${fromId}`;
    }
    // Recall finds an attached post's fact through its latest attaching decision; a post regrouped or placed by an editor since belongs elsewhere.
    const posts = await tx<{ article_id: string }[]>`
      WITH latest AS (
        SELECT DISTINCT ON (d.article_id) d.id, d.fact_id FROM grouping_decisions d
        WHERE d.verdict IN ('signal', 'signal-native')
          AND d.article_id IN (SELECT article_id FROM grouping_decisions WHERE fact_id = ${fromId} AND verdict IN ('signal', 'signal-native'))
          AND NOT EXISTS (SELECT 1 FROM fact_articles m WHERE m.article_id = d.article_id AND m.manual)
        ORDER BY d.article_id, d.id DESC)
      UPDATE grouping_decisions d SET fact_id = ${intoId}, story_id = ${intoStory} FROM latest WHERE d.id = latest.id AND latest.fact_id = ${fromId} RETURNING d.article_id`;
    if (fromStory && fromStory !== intoStory) {
      const evidence = [...moved.filter((m) => m.role !== "mention").map((m) => m.article_id), ...posts.map((p) => p.article_id)];
      // A report with evidence in both stories keeps one row: (story, article) is unique.
      await tx`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at)
               SELECT ${intoStory}, article_id, participant_key, source_id, kind, observed_at FROM story_signals WHERE story_id = ${fromStory} AND article_id = ANY(${evidence})
               ON CONFLICT (story_id, article_id) DO NOTHING`;
      await tx`DELETE FROM story_signals WHERE story_id = ${fromStory} AND article_id = ANY(${evidence})`;
      await tx`UPDATE stories SET updated_at = now(),
                 latest_at = greatest(latest_at, (SELECT max(observed_at) FROM story_signals WHERE story_id = ${intoStory})),
                 first_report_at = least(first_report_at, (SELECT min(observed_at) FROM story_signals WHERE story_id = ${intoStory}))
               WHERE id = ${intoStory}`;
      const [left] = await tx`SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id WHERE f.story_id = ${fromStory} AND fa.role IN ('primary', 'report') LIMIT 1`;
      if (left) {
        // The emptied fact now stands for intoStory so candidate lookups on older decisions follow it there.
        await tx`UPDATE facts SET story_id = ${intoStory}, updated_at = now() WHERE id = ${fromId}`;
        await enqueue(QUEUES.digest, { storyId: fromStory }, { singletonKey: `story:${fromStory}` }, tx);
      } else if (await mergeStoryTx(tx, fromStory, intoStory, actor)) {
        await audit(actor, "story.merge", `story:${fromStory}`, `报道已全部并入另一个事实，旧地址跳到报道所在事件（事实 ${fromId}）`, null, { into: intoStory }, { db: tx });
      }
    }
    // The moved reports are republished in this one transaction: the seats of their facts (before and after
    // the move) are settled once at its end, not once per report.
    const deferred = new DeferredSeats();
    for (const { article_id } of moved) await republishTx(tx, article_id, { deferSeats: deferred });
    await deferred.settle(tx);
    await enqueue(QUEUES.digest, { storyId: intoStory }, { singletonKey: `story:${intoStory}` }, tx);
    await audit(actor, "fact.merge", `fact:${fromId}`, reason, null, { into: intoId, moved: moved.length }, { db: tx });
    return { moved: moved.length };
  });
}
