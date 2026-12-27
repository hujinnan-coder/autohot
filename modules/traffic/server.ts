// 流量：读者在站里做了什么。页面走 CDN 缓存，源站看不到读者的页面请求，所以由页面自己说"我被打开了"
// （web/tracker.js → POST /api/site/track）；接口类出口（API、RSS、MCP…）的应答在 api 里按小时计数。
// 原始上报留 30 天，每天滚动聚合成按维度的计数（analytics_daily）；后台页在 /admin/traffic。
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { adminHandler } from "@aihot/api/routes/admin-auth";
import { defineServerModule } from "@aihot/backend/modules";
import { addDays, beijingDate, beijingMidnight, isValidDate } from "@aihot/contracts/time";
import { geoReady } from "./backend/geo.ts";
import { API_DAYS, beaconRoute, flushTraffic, noteApiAnswer, pendingDays, rollupDay, trafficRetention } from "./backend/collect.ts";
import { trafficAlerts, trafficFollowUps } from "./backend/alerts.ts";
import { apiUsage, audience, browsers, overview, pages, sources, status } from "./backend/read.ts";

const range = z.object({ days: z.coerce.number().int().min(1).max(90).default(7) });
// Historical exports must fit entirely within the retained HTTP window.
const apiRange = range.extend({ to: z.string().refine(isValidDate).optional() }).refine(({ days, to }) => {
  if (!to) return true;
  const today = beijingDate(new Date());
  return to <= today && to >= addDays(today, days - API_DAYS);
});
const day = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isValidDate).default(() => beijingDate(new Date())) });
const one = day.extend({ page: z.string().min(1).max(200).optional() });

export default defineServerModule({
  name: "traffic",
  http(app: FastifyInstance) {
    // The page's own report: answered at once with nothing to read, written shortly after.
    app.post("/api/site/track", { bodyLimit: 16 * 1024 }, beaconRoute);
    app.get("/api/admin/traffic/overview", adminHandler(async (req) => overview(range.parse(req.query).days)));
    app.get("/api/admin/traffic/pages", adminHandler(async (req) => { const q = one.parse(req.query); return pages(q.date, q.page ?? null); }));
    app.get("/api/admin/traffic/sources", adminHandler(async (req) => sources(day.parse(req.query).date)));
    app.get("/api/admin/traffic/audience", adminHandler(async (req) => audience(day.parse(req.query).date)));
    app.get("/api/admin/traffic/browsers", adminHandler(async (req) => browsers(range.parse(req.query).days)));
    app.get("/api/admin/traffic/api", adminHandler(async (req) => {
      const { days, to } = apiRange.parse(req.query);
      return apiUsage(days, to ? beijingMidnight(to) : new Date());
    }));
    app.get("/api/admin/traffic/status", adminHandler(async () => status()));
    // What is waiting is written before the app goes; a failure here must not keep it from closing.
    app.addHook("onClose", async () => { await flushTraffic().catch(() => {}); });
    void geoReady();
  },
  on: {
    requestAnswered: (req, reply, path) => { noteApiAnswer(req, reply, path); },
    exitServed: (exit, req, reply) => {
      if (exit !== "mcp" || !reply) return;
      // A close without finish may never reach Fastify's onResponse.
      reply.raw.once("close", () => {
        if (!reply.raw.writableFinished) noteApiAnswer(req, reply, "/api/mcp", new Date(), true);
      });
    },
  },
  schedules: [
    // Every quarter of an hour the days whose reports are still arriving (today, plus yesterday in the half hour
    // after midnight) are counted again, so a day nobody looks at still ends counted; the page reads the day afresh.
    { name: "traffic.rollup", cron: "*/15 * * * *", missed: "once", run: async () => { const days = await pendingDays(); for (const d of days) await rollupDay(d); return { days }; } },
  ],
  retention: trafficRetention,
  alerts: trafficAlerts,
  followUps: trafficFollowUps,
});
