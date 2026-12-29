-- Same URL prefixes as articles_media_urls_idx for the Chinese reading view.
CREATE INDEX CONCURRENTLY IF NOT EXISTS translations_media_urls_idx ON translations USING gin (
  string_to_array(regexp_replace(regexp_replace(
    replace(body_html, '&amp;', '&'),
    '("https?://[^"]+)"|[^"]+|"', '\1', 'gi'),
    '("[^"]{180})[^"]+', '\1', 'g'), '"')
) WHERE lang = 'zh' AND body_html IS NOT NULL;
