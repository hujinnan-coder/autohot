import type { AdminFigureReview } from "@aihot/contracts/admin";
import { checkFigures } from "@aihot/industry/figure-check";
import { sql } from "../db.ts";
import { MAX_BODY_CHARS } from "../editorial/writing.ts";
import { selectedCondition } from "../publication/scope.ts";

// 只在后台按需核对当前公开版本。编辑修正、撤稿、换版立即生效，不留原文副本。
export async function reviewFigures(id?: string, now = new Date()): Promise<AdminFigureReview> {
  const rows = await sql<Array<{
    id: string; title: string; summary: string | null; reason: string | null; source: string; original: string;
  }>>`
    SELECT p.article_id AS id, p.title, p.summary, p.reason, s.name AS source,
      left(concat_ws(E'\\n', a.title, a.body_text, a.excerpt, a.x_post->>'text', a.x_post->'quoted'->>'text',
        a.x_article->>'title', a.x_article->>'text'), ${MAX_BODY_CHARS}) AS original
    FROM publications p JOIN articles a ON a.id = p.article_id JOIN sources s ON s.id = p.source_id
    JOIN analyses an ON an.id = p.analysis_id AND an.article_id = a.id AND an.input_revision = a.revision
    WHERE ${selectedCondition(now)} AND p.eligible AND NOT p.suppress_original
      AND ${id ? sql`p.article_id = ${id}` : sql`p.visible_after > ${new Date(now.getTime() - 86_400_000)}`}
    ORDER BY p.visible_after DESC, p.article_id`;
  const items = rows.flatMap(row => {
    const issues = checkFigures(row, row.original);
    return issues.length ? [{ id: row.id, title: row.title, source: row.source, issues }] : [];
  });
  return { checked: rows.length, items };
}
