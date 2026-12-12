-- What readers did on the site, as the pages reported it: one row per page view, time on a page, outbound click
-- or site search. Kept 30 days (the privacy notice says so) and left out of backups; the day's counts
-- (analytics_daily) outlast them. An address is never written: only a hash that changes every day.
CREATE TABLE IF NOT EXISTS analytics_events (
  id         uuid PRIMARY KEY,
  day        date NOT NULL,
  at         timestamptz NOT NULL,
  hour       smallint NOT NULL,
  kind       smallint NOT NULL,
  visitor    bytea NOT NULL,
  session    bytea,
  nav        uuid,
  path       text NOT NULL,
  ptype      text,
  nav_kind   smallint,
  ref_group  text,
  ref_host   text,
  target     text,
  ms         integer,
  device     text,
  browser    text,
  bver       text,
  os         text,
  app        text,
  lang       text,
  screen     text,
  country    text,
  region     text,
  city       text,
  isp        text
)
