// node scripts/republish-all-editorial.ts [--apply]
// 默认只读统计全部编辑类信源和已有发布记录。显式执行会重算公开结果、席位和同步流水。
//
// 队列路径（jobs/publication.ts）在每个信源的 reduced > 0 时重排热榜。
// 本脚本在全部信源处理完之后重排一次，热榜同样反映最终状态，也省去逐源重排。
// sourceRepublished 仍与队列一致，在每个有投影的信源处理完后发出。
import { closeDb, sql } from "@aihot/backend/db";
import { computeHotRanking } from "@aihot/backend/events/hot";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { emit, installModules } from "@aihot/backend/modules";
import { republishSource } from "@aihot/backend/publication/publish";
import { SELECTION_POLICY_MODULE, SERVER_MODULES } from "@aihot/site/modules/server";

async function republishAllEditorial() {
  installModules([...SERVER_MODULES, ...SELECTION_POLICY_MODULE]);
  const sources = await sql<{ id: string }[]>`SELECT id FROM sources WHERE participation_mode = 'editorial'`;
  let reduced = 0;
  for (const s of sources) {
    const r = await republishSource(s.id);
    reduced += r.reduced;
    if (r.total > 0) await emit("sourceRepublished", { sourceId: s.id });
    console.log(s.id, r);
  }
  // 撤回发生后立即更新热榜，避免仍引用旧条目直到下一次定时重排。
  if (reduced > 0) await computeHotRanking();
}

const args = process.argv.slice(2);
try {
  if (args.length === 0) {
    const [scope] = await sql<{ sources: number; publications: number }[]>`
      SELECT count(DISTINCT s.id) AS sources, count(p.article_id) AS publications
      FROM sources s LEFT JOIN publications p ON p.source_id = s.id
      WHERE s.participation_mode = 'editorial'`;
    console.log(`只读预览，全部 ${scope!.sources} 个编辑类信源，需重算 ${scope!.publications} 条发布记录。执行请加 --apply。`);
  } else if (args.length === 1 && args[0] === "--apply") {
    await republishAllEditorial();
  } else {
    throw new Error("用法：node scripts/republish-all-editorial.ts [--apply]");
  }
} finally {
  await stopBoss();
  await closeDb();
}
