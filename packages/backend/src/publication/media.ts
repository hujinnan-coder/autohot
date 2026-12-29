// A signature belongs to the upstream URL, not to an article. Resolve its current
// displays in one snapshot, including legacy links, without a second publication ledger.
import { ABOUT } from "@aihot/site";
import { hasPicture } from "../content/cover.ts";
import type { MediaItem } from "../content/materials.ts";
import { sql } from "../db.ts";
import { bodyReferencesMedia } from "../media/imgproxy.ts";
import { RESPONSIVE_MODES } from "../media/renditions.ts";
import { loadMakerAvatar } from "../site/contact.ts";
import { cardImage, feedPictures, isChineseBody, showsPost, type ItemRow } from "./items.ts";
import { storyReportCondition } from "./scope.ts";

// Match 0242/0243. The GIN indexes store only the first 180 characters of each
// quoted URL. A prefix collision or a matching href alone never grants access.
function mentions(raw: ReturnType<typeof sql>, url: string) {
  return sql`string_to_array(regexp_replace(regexp_replace(${raw},
    '("https?://[^"]+)"|[^"]+|"', '\\1', 'gi'),
    '("[^"]{180})[^"]+', '\\1', 'g'), '"') @> ARRAY[left(${url}, 180)]`;
}

interface Display extends Pick<ItemRow, "channel" | "body_mode" | "selected" | "language" | "cover"> {
  eligible: boolean;
  story_id: number | null;
  media: MediaItem[];
  post_media: MediaItem[] | null;
  body_html: string | null;
  body_text: string | null;
  tr_html: string | null;
}

function signedFor(src: string | null | undefined, url: string) {
  return !!src && src.startsWith(`/api/img-proxy?u=${encodeURIComponent(url)}&`);
}

function displays(row: Display, url: string): boolean {
  const post = showsPost(row);
  if (post && row.post_media?.some(m => m.url === url || m.poster === url)) return true;
  if (row.body_mode === "full" && row.body_html) {
    if (!post && row.cover?.url === url && !hasPicture(row.body_html)) return true;
    if (bodyReferencesMedia(row.body_html, url)) return true;
    if (row.tr_html && !isChineseBody(row) && bodyReferencesMedia(row.tr_html, url)) return true;
  }
  // Summary cards can still show the first three Weibo pictures and selected
  // covers. Hot stories and report leads can borrow a listed report's picture.
  if (!row.eligible || (row.channel === "x" && !post)) return false;
  if (row.selected || row.channel === "weibo") {
    const { weiboMedia, cover } = feedPictures(row);
    if (signedFor(cover?.url, url) || weiboMedia.some(m => signedFor(m.url, url) || signedFor(m.poster, url))) return true;
  }
  if (row.story_id !== null && row.media.find(cardImage)?.url === url) return true;
  return row.body_mode === "full" && row.media.find(m => m?.kind === "image" && (m.width ?? 800) >= 480)?.url === url;
}

export function avatarMode(mode: string): boolean {
  return (RESPONSIVE_MODES.avatar as readonly string[]).includes(mode);
}

/** Check before fetching and again after slow preparation, including disk hits and 304s. */
export async function publicMedia(url: string, mode: string): Promise<boolean> {
  // Source and author icons are signed separately from article pictures.
  if (avatarMode(mode)) return true;
  if (mode === "thumb" && ABOUT.maker?.avatarSourceId && signedFor(await loadMakerAvatar(), url)) return true;
  // Keep the translation with its own candidate, and look up each publication
  // by key. A plain join on the estimated number of GIN hits scanned the
  // translations table for every thumbnail, even when just one article matched.
  const candidates = sql<Display[]>`
    WITH candidates AS (
      SELECT id, NULL::text AS tr_html, NULL::int AS revision FROM articles WHERE ${mentions(sql`
        media::text || coalesce((cover->'url')::text, '') || coalesce((x_post->'media')::text, '') ||
        replace(coalesce(body_html, '') || coalesce(x_article->>'html', ''), '&amp;', '&')`, url)}
      UNION ALL
      SELECT article_id, body_html, revision FROM translations WHERE lang = 'zh' AND body_html IS NOT NULL
        AND ${mentions(sql`replace(body_html, '&amp;', '&')`, url)}
    )
    SELECT d.*, c.tr_html FROM candidates c
    CROSS JOIN LATERAL (
      SELECT p.channel, p.selected, p.eligible, p.story_id, a.cover, a.media, a.language,
        CASE WHEN s.site_fulltext THEN p.body_mode ELSE 'summary' END AS body_mode,
        a.x_post->'media' AS post_media,
        CASE WHEN s.site_fulltext AND p.body_mode = 'full'
          THEN CASE WHEN p.channel = 'x' THEN a.x_article->>'html' ELSE a.body_html END END AS body_html,
        CASE WHEN c.tr_html IS NOT NULL
          THEN CASE WHEN p.channel = 'x' THEN a.x_article->>'text' ELSE a.body_text END END AS body_text
      FROM publications p JOIN sources s ON s.id = p.source_id JOIN articles a ON a.id = p.article_id
      WHERE p.article_id = c.id AND ${storyReportCondition(new Date())} AND NOT p.suppress_original
        AND (c.revision IS NULL OR c.revision >= a.revision)
      LIMIT 1
    ) d`;
  // A shared manufacturer picture can occur on hundreds of pages. Stop at the
  // first display without reading the remaining bodies into the API process.
  for await (const rows of candidates.cursor(8)) {
    if (rows.some(row => displays(row, url))) return true;
  }
  return false;
}
