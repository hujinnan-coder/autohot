import { GAP_LABELS, type DailyGapReview, type GapLabel } from "@aihot/contracts/admin";
import { isValidDate } from "@aihot/contracts/time";
import { audit, Conflict } from "../audit.ts";
import { sql, type Db } from "../db.ts";
import { currentSignals } from "../events/hot.ts";
import { evidenceCondition, selectedCondition } from "../publication/scope.ts";
import { citedIn } from "../reports/edition.ts";

const invalid = () => Object.assign(new Error("请核对日报日期、事件和复盘结果。"), { statusCode: 400 });
const subject = (date: string, story: string) => `daily-gap:${date}:${story}`;

// Highlight for review only. These words never influence eligibility, heat, or selection.
function focusOf(text: string) {
  if (/召回|recall\b/i.test(text)) return "召回";
  if (/立案|监管.{0,8}调查|缺陷调查|监管问询|调查.{0,8}缺陷|investigation\b/i.test(text)) return "监管调查";
  if (/断供|停供|停产|停工|停线|供应中断|生产中断|production halt/i.test(text)) return "供应与停产";
  return null;
}

/** Actual issue windows, with current attribution and withdrawals. Do not read the
 * published heat board: a story with no selected item cannot have reached it. */
export async function dailyGaps(requested?: string, db: Db = sql): Promise<DailyGapReview> {
  if (requested !== undefined && !isValidDate(requested)) throw invalid();
  const editions = (await db<{ key: string }[]>`
    SELECT key FROM reports WHERE kind = 'daily' ORDER BY key DESC LIMIT 21`).map(r => r.key);
  const date = requested ?? editions[0];
  if (!date) return { date: null, editions, items: [] };
  if (!editions.includes(date)) throw invalid();
  const [issue] = await db<{ window_start: Date; window_end: Date; content: Record<string, any> }[]>`
    SELECT window_start, window_end, content FROM reports WHERE kind = 'daily' AND key = ${date}`;
  if (!issue) throw new Conflict("日报已更新，请重新选择日期。");
  const cited = [...citedIn(issue.content), ...(issue.content.picks ?? [])];
  const ids = cited.map(e => e.itemId).filter(Boolean);
  const stories = cited.map(e => e.storyPublicId).filter(Boolean);
  const facts = cited.map(e => e.factId).filter(Boolean);
  const rows = await db<{
    story: string; title: string; participants: number; id: string; source: string; headline: string;
  }[]>`
    WITH heard AS (
      SELECT DISTINCT ON (sig.story_id, sig.participant_key)
        sig.story_id, sig.article_id, sig.kind, sig.observed_at, sig.participant_key
      FROM ${currentSignals()} sig JOIN articles a ON a.id = sig.article_id
      WHERE sig.observed_at >= ${issue.window_start} AND sig.observed_at < ${issue.window_end}
        AND NOT a.backfill
      ORDER BY sig.story_id, sig.participant_key, (sig.kind = 'editorial') DESC, sig.observed_at, sig.article_id
    ), candidates AS (
      SELECT story_id, count(*)::int AS participants FROM heard GROUP BY story_id
      HAVING count(*) >= 3 AND bool_or(kind = 'editorial')
    ), covered AS (
      SELECT p.story_id FROM publications p WHERE p.article_id = ANY(${ids}::text[])
      UNION SELECT f.story_id FROM facts f WHERE f.public_id::text = ANY(${facts}::text[])
      UNION SELECT f.story_id FROM facts f JOIN publications p ON p.fact_id = f.id
        WHERE p.article_id = ANY(${ids}::text[])
    )
    SELECT st.public_id::text AS story, st.title, c.participants, a.id, s.name AS source, coalesce(p.title, a.title) AS headline
    FROM candidates c JOIN stories st ON st.id = c.story_id AND st.merged_into IS NULL
    JOIN heard h ON h.story_id = st.id JOIN articles a ON a.id = h.article_id JOIN sources s ON s.id = a.source_id
    LEFT JOIN publications p ON p.article_id = a.id
    WHERE NOT (st.public_id::text = ANY(${stories}::text[]))
      AND NOT EXISTS (SELECT 1 FROM covered WHERE covered.story_id = st.id)
      AND NOT EXISTS (SELECT 1 FROM publications p WHERE p.story_id = st.id
        AND ${selectedCondition(issue.window_end)} AND p.visible_after < ${issue.window_end})
      AND NOT EXISTS (
        SELECT 1 FROM facts f JOIN fact_articles fa ON fa.fact_id = f.id
        JOIN publications p ON p.article_id = fa.article_id
        WHERE f.story_id = st.id AND ${evidenceCondition()} AND ${selectedCondition(issue.window_end)}
          AND p.visible_after < ${issue.window_end})
    ORDER BY c.participants DESC, st.public_id, (h.kind = 'editorial') DESC, h.observed_at, a.id`;
  const groups = Map.groupBy(rows, row => row.story);
  const marks = groups.size ? await db<{ subject: string; id: number; label: GapLabel }[]>`
    SELECT DISTINCT ON (subject) subject, id, after->>'label' AS label FROM audit_log
    WHERE action = 'daily.review' AND subject = ANY(${[...groups.keys()].map(s => subject(date, s))}::text[])
    ORDER BY subject, id DESC` : [];
  const decisions = new Map(marks.map(m => [m.subject, m]));
  const items = Array.from(groups, ([story, signals]) => {
    const { title, participants } = signals[0]!;
    const mark = decisions.get(subject(date, story));
    return {
      story, title, participants,
      focus: focusOf([title, ...signals.map(s => s.headline)].join("\n")),
      reports: signals.slice(0, 3).map(s => ({ id: s.id, title: s.headline, source: s.source })),
      label: mark?.label ?? GAP_LABELS[0], version: mark?.id ?? 0,
    };
  });
  items.sort((a, b) => Number(!!b.focus) - Number(!!a.focus));
  return { date, editions, items };
}

// Only the annotation is persisted. Serialise competing edits on this issue and
// re-check membership, so a stale browser cannot classify an unrelated event.
export async function markDailyGap(input: { date?: string; story?: string; label?: GapLabel; version?: number }, actor: string) {
  const { date, story, label, version } = input;
  if (typeof date !== "string" || !isValidDate(date) || typeof story !== "string" || !story ||
      !label || !GAP_LABELS.includes(label) || !Number.isSafeInteger(version)) throw invalid();
  return sql.begin(async tx => {
    await tx`SELECT id FROM reports WHERE kind = 'daily' AND key = ${date} FOR UPDATE`;
    const row = (await dailyGaps(date, tx)).items.find(i => i.story === story);
    if (!row || row.version !== version) throw new Conflict("候选或复盘结果已更新，请刷新后核对。");
    if (row.label !== label) {
      await audit(actor, "daily.review", subject(date, story), "日报补漏复盘", { label: row.label }, { label }, { db: tx });
    }
    return { label };
  });
}
