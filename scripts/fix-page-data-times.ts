// 一次性（站长 2026-12-04 报 易车乘联会稿显示 00:00）：把「列表只给日期被补成午夜」的文章时间
// 修成页面嵌入式 JSON 里的精确发布时间。拉作者页原文 → 按 URL 尾段配对 publishTimestamp →
// 命中的改 published_at/timeline_at/publication_time 并逐篇重发布；未命中的保持原状不编造。
// 用法：node scripts/fix-page-data-times.ts <sourceId> <listingUrl> [--apply]
import { sql, closeDb } from "../packages/backend/src/db.ts";
import { republishTx } from "../packages/backend/src/publication/publish.ts";
import { installModules } from "../packages/backend/src/modules.ts";
import { SELECTION_POLICY_MODULE, SERVER_MODULES } from "@aihot/site/modules/server";
import { BEIJING_TIMEZONE, beijingIso } from "@aihot/contracts/time";
import { guardedFetch } from "../packages/backend/src/lib/http-fetch.ts";

const sourceId = process.argv[2]!;
const listingUrl = process.argv[3]!;
const apply = process.argv.includes("--apply");
installModules([...SERVER_MODULES, ...SELECTION_POLICY_MODULE]);

const [source] = await sql<{ config: { publishedAtUtcOffset?: string } }[]>`SELECT config FROM sources WHERE id = ${sourceId}`;
if (!source) { console.error("no source"); process.exit(1); }

// 与 applyPageDataTimes 相同的配对（解码转义段 → 时间戳锚分段 → URL 尾段）。
function buildMap(pages: string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const html of pages) {
    const text = html.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => { try { return decodeURIComponent(run); } catch { return run; } });
    const tsRe = /\\?"publishTimestamp\\?":\s*(\d{13})/g;
    const anchors = [...text.matchAll(tsRe)];
    const urlRe = /\\?"(?:newsUrl|mLinkUrl|contentUrl)\\?":\s*\\?"([^"]{5,160}?\.html?)\\?"/;
    for (let i = 0; i < anchors.length; i++) {
      const end = i + 1 < anchors.length ? anchors[i + 1]!.index! : Math.min(text.length, anchors[i]!.index! + 60_000);
      const url = urlRe.exec(text.slice(anchors[i]!.index!, end));
      if (!url) continue;
      const tail = url[1]!.replace(/\\/g, "").split("/").pop()!.replace(/\.html?$/, "");
      if (tail) map.set(tail, Number(anchors[i][1]!));
    }
  }
  return map;
}

const pages: string[] = [];
const joiner = listingUrl.includes("?") ? "&" : "?";
for (const page of ["", ...[2, 3, 4].map((n) => `${joiner}page=${n}`)]) {
  try {
    const res = await guardedFetch(`${listingUrl}${page}`, { headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" }, timeoutMs: 25_000 });
    if (res.status === 200) pages.push(res.text());
  } catch (error) { console.log(`  page ${page || 1} fetch failed: ${String(error).slice(0, 80)}`); }
}
const map = buildMap(pages);
console.log(`page data entries: ${map.size}`);

const stuck = await sql<{ id: string; url: string; title: string; published_at: Date }[]>`
  SELECT a.id, a.url, a.title, a.published_at FROM articles a
  WHERE a.source_id = ${sourceId} AND a.published_at IS NOT NULL
    AND (a.published_at AT TIME ZONE ${BEIJING_TIMEZONE})::time = '00:00:00'
    AND a.published_at > now() - interval '3 days'
  ORDER BY a.published_at`;
console.log(`candidates: ${stuck.length}`);

let fixed = 0;
let missed = 0;
for (const a of stuck) {
  const tail = a.url.split("/").pop()!.replace(/\.html?$/, "");
  const ts = map.get(tail);
  if (ts === undefined) { missed += 1; console.log(`  miss ${a.id} ${a.title.slice(0, 30)}`); continue; }
  const at = new Date(ts);
  const beijing = beijingIso(at).slice(0, 19).replace("T", " ");
  if (apply) {
    await sql`UPDATE articles SET published_at = ${at}, timeline_at = ${at}, publication_time = ${beijing}, updated_at = now() WHERE id = ${a.id}`;
    await sql.begin((tx) => republishTx(tx, a.id));
  }
  fixed += 1;
  console.log(`  ${a.id}: ${a.published_at.toISOString()} → ${at.toISOString()} (${a.title.slice(0, 24)})`);
}
console.log(`${apply ? "fixed" : "would fix"}: ${fixed}, missed: ${missed}`);
await closeDb();
process.exit(0);
