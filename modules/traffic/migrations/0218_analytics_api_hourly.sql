-- The api's own answers, counted per hour: by exit (the API, the feeds, MCP…), path, status and the kind of
-- client that asked. Made of counts in memory, so no request waits on a write.
CREATE TABLE IF NOT EXISTS analytics_api_hourly (
  hour    timestamptz NOT NULL,
  exit    text NOT NULL,
  path    text NOT NULL,
  status  text NOT NULL,
  client  text NOT NULL,
  browser text NOT NULL,
  hits    integer NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, exit, path, status, client, browser)
)
