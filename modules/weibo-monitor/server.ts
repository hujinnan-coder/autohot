import { defineServerModule } from "@aihot/backend/modules";
import { checkWeiboLinks } from "./backend/link-check.ts";
import { resolvePendingWeiboLinks } from "./backend/resolve-links.ts";
import { scanDueAccounts } from "./backend/scan.ts";

// Jina reads work with or without its API key: with one the paid tier is used, without it the
// free anonymous tier (20 RPM) — so the key must not gate the schedule.
export default defineServerModule({
  name: "weibo-monitor",
  schedules: [{
    name: "weibo-monitor.scan",
    cron: "*/10 * * * *",
    when: () => process.env.COLLECT_ENABLED === "true",
    run: () => scanDueAccounts(),
  }, {
    name: "weibo-monitor.resolve-links",
    cron: "17,47 * * * *",
    when: () => process.env.COLLECT_ENABLED === "true",
    run: resolvePendingWeiboLinks,
  }, {
    // 每天 19:00：精选里的微博原帖被作者删除或改成受限可见，这条报道下架（站长 2026-12-03）。
    name: "weibo-monitor.link-check",
    cron: "0 19 * * *",
    missed: "once",
    when: () => process.env.COLLECT_ENABLED === "true",
    run: () => checkWeiboLinks(),
  }],
});
