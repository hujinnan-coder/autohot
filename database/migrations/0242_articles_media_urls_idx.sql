-- Candidates only. Keep bounded prefixes of quoted HTTP(S) URLs, never the text
-- of an article or an unbounded GIN key. publication/media.ts checks the full URL.
CREATE INDEX CONCURRENTLY IF NOT EXISTS articles_media_urls_idx ON articles USING gin (
  string_to_array(regexp_replace(regexp_replace(
    media::text || coalesce((cover->'url')::text, '') || coalesce((x_post->'media')::text, '') ||
    replace(coalesce(body_html, '') || coalesce(x_article->>'html', ''), '&amp;', '&'),
    '("https?://[^"]+)"|[^"]+|"', '\1', 'gi'),
    '("[^"]{180})[^"]+', '\1', 'g'), '"')
);
