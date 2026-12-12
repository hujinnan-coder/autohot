-- A day as counted: one row per thing counted (dim) and its value (key), with the page views, readers and visits
-- behind it. A page's row also carries its reading time and the original links followed from it; the total row
-- its bounced visits and their length.
CREATE TABLE IF NOT EXISTS analytics_daily (
  day         date NOT NULL,
  dim         text NOT NULL,
  key         text NOT NULL,
  pv          integer NOT NULL DEFAULT 0,
  uv          integer NOT NULL DEFAULT 0,
  sessions    integer NOT NULL DEFAULT 0,
  bounced     integer NOT NULL DEFAULT 0,
  duration_ms bigint NOT NULL DEFAULT 0,
  dwell_ms    bigint NOT NULL DEFAULT 0,
  dwell_n     integer NOT NULL DEFAULT 0,
  outbound    integer NOT NULL DEFAULT 0,
  PRIMARY KEY (day, dim, key)
)
