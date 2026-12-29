// External collection reports (POST /api/ingest/items). Same identity rules and timeline
// rule as every other entrance: old or future-dated items and explicit backfill never count as
// today's news and are never pushed. Unknown sources are created isolated, awaiting an operator.
import { sql, type Tx } from "../db.ts";
import { upsertMaterial, type MediaItem } from "../content/materials.ts";
import { queueProcessing } from "../jobs/content.ts";
import { readPublicationDate } from "../sources/dates.ts";
import { normalizeUrl } from "../lib/url.ts";

export const MAX_ITEMS = 50;

export class IngestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface ItemIn {
  title?: unknown;
  url?: unknown;
  publishedAt?: unknown;
  author?: unknown;
  bodyText?: unknown;
  media?: unknown;
  raw?: { _aihot?: { backfill?: boolean; baseline?: boolean } } & Record<string, unknown>;
}

/** A worker collector supplies its transaction to store plain text on an existing external source. */
export async function ingestItems(
  body: { sourceId?: unknown; sourceName?: unknown; items?: unknown },
  { collectorTx }: { collectorTx?: Tx } = {},
): Promise<{ ok: true; created: number }> {
  const sourceId = typeof body.sourceId === "string" ? body.sourceId.trim() : "";
  const items = Array.isArray(body.items) ? (body.items as ItemIn[]) : [];
  if (!sourceId || !items.length) throw new IngestError(400, "sourceId and items[] required");
  if (items.length > MAX_ITEMS) throw new IngestError(413, `items[] exceeds max ${MAX_ITEMS} per request`);

  const db = collectorTx ?? sql;
  const [source] = collectorTx ? await collectorTx<{ id: string }[]>`
    SELECT id FROM sources WHERE id = ${sourceId} AND kind = 'external' AND enabled FOR NO KEY UPDATE` : await sql<{ id: string }[]>`
    INSERT INTO sources (id, name, kind, config, tier, participation_mode, interval_minutes, enabled, health, tags)
    VALUES (${sourceId.slice(0, 120)}, ${typeof body.sourceName === "string" && body.sourceName.trim() ? body.sourceName.trim().slice(0, 200) : sourceId.slice(0, 120)},
            'external', '{}'::jsonb, 'T2', 'isolated', 1440, true, 'ok', ${["ingest:auto-created"]})
    ON CONFLICT (id) DO UPDATE SET last_ok_at = now() WHERE sources.enabled
    RETURNING id`;
  if (!source) throw new IngestError(409, collectorTx ? "external source unavailable" : "source paused");

  // 微博主页只显示年月日的旧帖属于北京时间。外部推送无时区时仍按 UTC 读。
  const utcOffset = collectorTx && /^weibopage-\d+$/.test(sourceId) ? "+08:00" : "+00:00";
  const seen = new Set<string>();
  let created = 0;
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    const title = typeof it.title === "string" ? it.title.trim() : "";
    const rawUrl = typeof it.url === "string" ? it.url.trim() : "";
    if (!title || !rawUrl) continue;
    const url = normalizeUrl(rawUrl);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const publication = readPublicationDate(typeof it.publishedAt === "string" ? it.publishedAt : null, utcOffset);
    const flags = it.raw?._aihot ?? {};
    const media: MediaItem[] = [];
    if (Array.isArray(it.media)) {
      for (const entry of it.media) {
        if (entry?.kind !== "image" || typeof entry.url !== "string") continue;
        const image = URL.parse(entry.url);
        if (!image || !/^https?:$/.test(image.protocol) || !image.hostname.endsWith(".sinaimg.cn")) continue;
        media.push({ url: image.href, kind: "image" });
        if (media.length === 9) break;
      }
    }
    const res = await upsertMaterial({
      sourceId: source.id,
      // Normalize only for deduplication. Ownership needs the reported origin (including www and
      // scheme), and upsertMaterial already applies the common normalized identity rule.
      url: rawUrl,
      title,
      author: typeof it.author === "string" ? it.author.slice(0, 200) : null,
      bodyText: collectorTx && typeof it.bodyText === "string" ? it.bodyText : undefined,
      media: media.length ? media : undefined,
      ...publication,
      raw: it.raw ?? null,
      via: "ingest",
      backfill: flags.backfill ? "reported-backfill" : flags.baseline ? "reported-baseline" : null,
    }, db);
    if (res.created) created += 1;
    if (res.created || res.revised || res.processingNeeded) await queueProcessing(res.articleId, { db: collectorTx });
  }
  await db`UPDATE sources SET last_fetch_at = now(), last_ok_at = now() WHERE id = ${source.id}`;
  await db`INSERT INTO ingest_events (client, kind, status, summary) VALUES ('ingest-items', 'items', 'ok', ${db.json({ sourceId: source.id, received: items.length, created })})`;
  return { ok: true, created };
}
