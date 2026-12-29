// Signed image proxy. Only addresses this site signed are served; a missing, wrong or expired signature
// is refused without any upstream fetch, so the proxy can never serve as a free image host.
// Validate before reading prepared bytes or returning 304; calculate a fresh
// remaining lifetime on every request so the CDN never inherits an aged HTTP response's max-age.
import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { enqueue, QUEUES } from "@aihot/backend/jobs/queue";
import { ImageQueueFull } from "@aihot/backend/media/gate";
import { ImageBudgetExceeded, produceAvif, produceImage, remainingFailureSeconds } from "@aihot/backend/media/images";
import { AVIF_MODE_SUFFIX } from "@aihot/contracts/site";
import { LONGEST_CACHE_SECONDS, X_VIDEO_MODE, verifyProxyRequest } from "@aihot/backend/media/imgproxy";
import { avatarMode, publicMedia } from "@aihot/backend/publication/media";
import { etagMatches, looseQuery, QueryError } from "../http/respond.ts";

function imageCacheControl(exp: string, limit: number): string {
  const remaining = Math.min(limit, Number(exp) - Math.floor(Date.now() / 1000));
  return remaining > 0 ? `public, max-age=${remaining}, s-maxage=${remaining}` : "no-store";
}

export function registerMedia(app: FastifyInstance) {
  app.get("/api/img-proxy", async (req, reply) => {
    // A query string the parser refuses (a NUL byte, an unknown key) is a malformed request, not a server error.
    let q: Record<string, string>;
    try {
      q = looseQuery(req);
    } catch (error) {
      if (error instanceof QueryError) {
        return reply.code(400).header("Cache-Control", "no-store").header("X-Img-Proxy-Sig", "invalid").type("text/plain; charset=utf-8").send("invalid query\n");
      }
      throw error;
    }
    const verdict = verifyProxyRequest({ u: q.u, mode: q.mode, exp: q.exp, sig: q.sig });
    if (!verdict.ok) {
      const malformed = verdict.reason === "missing" || verdict.reason === "bad-url";
      return reply.code(malformed ? 400 : 403)
        .header("Cache-Control", "no-store")
        .header("X-Img-Proxy-Sig", verdict.reason === "expired" ? "expired" : "invalid")
        .type("text/plain; charset=utf-8").send(malformed ? "invalid query\n" : "forbidden\n");
    }
    reply.header("X-Img-Proxy-Sig", "valid");
    const allowed = async () => {
      try {
        if (await publicMedia(verdict.url, verdict.mode)) return true;
        reply.code(410).header("Cache-Control", "no-store").send();
      } catch (error) {
        req.log.warn({ err: error }, "img-proxy visibility unavailable");
        reply.code(503).header("Cache-Control", "no-store").header("Retry-After", "60").send();
      }
      return false;
    };
    if (!await allowed()) return reply;
    try {
      const { body, type, pendingAnimation, pendingAvif } = await (verdict.avif ? produceAvif : produceImage)(verdict.url, verdict.mode);
      const pending = pendingAnimation || pendingAvif;
      let queued = false;
      if (pending) {
        try {
          // Readers can arrive before selection, so article preparation alone is insufficient.
          // A null id means a job with this singleton key is already queued.
          const key = createHash("sha256").update(`${verdict.mode}${pendingAvif ? AVIF_MODE_SUFFIX : ""}|${verdict.url}`).digest("hex");
          await enqueue(QUEUES.prepareMedia, { url: verdict.url, mode: verdict.mode, ...(pendingAvif ? { format: "avif" as const } : {}) }, { singletonKey: `rendition:${key}` });
          queued = true;
        } catch (error) {
          req.log.warn({ err: error }, "img-proxy preparation enqueue failed");
        }
      }
      // A validator describes the actual representation, including a GIF replaced by prepared WebP.
      // It is deliberately checked after signature verification and image preparation.
      const etag = `"${createHash("sha256").update(type).update("\0").update(body).digest("hex")}"`;
      // A withdrawal can commit during a cold fetch or a queue wait. Recheck before
      // issuing any bytes or validator. Only avatars can skip future revalidation.
      if (!await allowed()) return reply;
      const cache = avatarMode(verdict.mode) ? imageCacheControl(q.exp!, pending ? 600 : LONGEST_CACHE_SECONDS)
        : "public, no-cache, max-age=0, s-maxage=0, must-revalidate";
      reply
        .header("Content-Type", type)
        .header("Cache-Control", pending && !queued ? "no-store" : cache)
        .header("ETag", etag)
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox");
      if (etagMatches(req.headers["if-none-match"], etag)) return reply.code(304).send();
      if (verdict.mode === X_VIDEO_MODE) {
        reply.header("Accept-Ranges", "bytes");
        // Safari probes the first two bytes before requesting the media. Serve single ranges from
        // the same cached representation, so seeks don't fetch the upstream MP4 again.
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
        const ifRange = req.headers["if-range"];
        if (range && (range[1] || range[2]) && (!ifRange || ifRange === etag)) {
          const start = range[1] ? Number(range[1]) : Math.max(0, body.length - Number(range[2]));
          const end = range[1] && range[2] ? Math.min(body.length - 1, Number(range[2])) : body.length - 1;
          if (start > end) return reply.code(416).header("Cache-Control", "no-store").header("Content-Range", `bytes */${body.length}`).send();
          return reply.code(206).header("Content-Range", `bytes ${start}-${end}/${body.length}`).send(body.subarray(start, end + 1));
        }
      }
      return reply.send(body);
    } catch (error) {
      const image = { host: new URL(verdict.url).hostname, imageKey: createHash("sha256").update(verdict.url).digest("hex"), mode: q.mode };
      if (error instanceof ImageBudgetExceeded || error instanceof ImageQueueFull) {
        req.log.warn({ ...image, status: 503, reason: error instanceof ImageQueueFull ? "queue" : "budget", err: error }, "img-proxy busy");
        return reply.code(503).header("Retry-After", "60").header("Cache-Control", "no-store").type("text/plain; charset=utf-8").send("Image proxy is busy; try again later");
      }
      req.log.warn({ ...image, status: 502, err: error }, "img-proxy upstream failed");
      return reply.code(502).header("Cache-Control", imageCacheControl(q.exp!, remainingFailureSeconds(verdict.url, error))).type("text/plain; charset=utf-8").send("Upstream image unavailable");
    }
  });
}
