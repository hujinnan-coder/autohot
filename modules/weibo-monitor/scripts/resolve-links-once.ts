// 在 worker 容器的仓库根目录运行：node modules/weibo-monitor/scripts/resolve-links-once.ts
import { closeDb } from "@aihot/backend/db";
import { resolvePendingWeiboLinks } from "../backend/resolve-links.ts";

const attemptedAuthors = new Set<string>();
const total = { resolved: 0, authors: 0, skipped: 0, failed: 0 };

try {
  while (attemptedAuthors.size < 999) {
    const batch = await resolvePendingWeiboLinks({ maxAuthors: 999 - attemptedAuthors.size }, attemptedAuthors);
    total.resolved += batch.resolved;
    total.authors += batch.authors;
    total.skipped += batch.skipped;
    total.failed += batch.failed;
    if (!batch.authors) {
      if (batch.failed) process.exitCode = 1;
      break;
    }
    console.log("微博真链接回填进度", total);
  }
  console.log("微博真链接回填汇总", total);
} finally {
  await closeDb();
}
