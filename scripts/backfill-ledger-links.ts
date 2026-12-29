// 一次性同步精选账本中的旧链接。默认干跑，只输出数量与样例。
// 用法：node --env-file=.env scripts/backfill-ledger-links.ts [--apply] [--limit=N]
import { sql, closeDb } from "../packages/backend/src/db.ts";
import { readerWeiboLink } from "../packages/backend/src/publication/links.ts";
import { publishArticle } from "../packages/backend/src/publication/publish.ts";
import { installModules } from "../packages/backend/src/modules.ts";
import { SELECTION_POLICY_MODULE, SERVER_MODULES } from "@aihot/site/modules/server";

const apply = process.argv.includes("--apply");
const limitIndex = process.argv.indexOf("--limit");
const limitArg = limitIndex >= 0 ? process.argv[limitIndex + 1] ?? "" : process.argv.find(arg => arg.startsWith("--limit="))?.slice("--limit=".length);
const limit = limitArg === undefined ? undefined : Number(limitArg);
if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("--limit must be a positive integer");
installModules([...SERVER_MODULES, ...SELECTION_POLICY_MODULE]);

try {
  // last_seq is the article's latest ledger entry. A removal has no link to update.
  const rows = await sql<{ article_id: string; url: string; original: string | null }[]>`
    SELECT p.article_id, p.url, l.payload #>> '{links,original}' AS original
    FROM selected_state st JOIN selected_ledger l ON l.seq = st.last_seq
    JOIN publications p ON p.article_id = st.article_id
    WHERE l.op = 'upsert' ORDER BY p.article_id`;
  const changed = rows.filter(row => row.original !== readerWeiboLink(row.url));
  const batch = changed.slice(0, limit);
  console.log(`articles with a ledger link drift: ${changed.length} / ${rows.length}`);
  if (!apply) {
    for (const row of batch.slice(0, 30)) console.log(`  ${row.article_id}: ${row.original} -> ${readerWeiboLink(row.url)}`);
  } else {
    let done = 0;
    for (const row of batch) {
      await publishArticle(row.article_id);
      done += 1;
      if (done % 100 === 0) console.log(`  republished ${done}/${batch.length}`);
    }
    console.log(`done: ${done} articles republished`);
  }
} finally {
  await closeDb();
}
