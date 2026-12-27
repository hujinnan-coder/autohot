import { looseQuery, sendProblem } from "@aihot/api/http/respond";
import { siteHandler } from "@aihot/api/routes/site";
import { defineServerModule } from "@aihot/backend/modules";
import { findTopic, loadFollowingItems } from "@aihot/backend/publication/topics";
import type { FollowingFeed } from "./feed.ts";

const MAX_SLUGS = 30;
const MAX_PAGES = 10;

export default defineServerModule({
  name: "following",
  http(app) {
    app.get("/api/site/following/feed", siteHandler(async (req, reply) => {
      const q = looseQuery(req);
      const slugs = [...new Set((q.slugs ?? "").split(",").map(s => s.trim()).filter(Boolean))]
        .filter(slug => findTopic(slug) !== null);
      const pages = Math.min(Math.max(Math.trunc(Number(q.pages)) || 1, 1), MAX_PAGES);
      if (slugs.length > MAX_SLUGS) {
        return sendProblem(req, reply, { status: 400, code: "bad_request", detail: `slugs 最多 ${MAX_SLUGS} 个` });
      }

      const { items, hasMore } = await loadFollowingItems(slugs, pages);
      // A known topic counts even if it has no reports yet.
      const served = slugs.length;
      return reply.header("Cache-Control", "public, max-age=30, s-maxage=30").send({ items, hasMore, served } satisfies FollowingFeed);
    }));
  },
});
