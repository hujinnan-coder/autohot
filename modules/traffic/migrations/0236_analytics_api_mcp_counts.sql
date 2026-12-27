-- Only MCP rows carry counters. NULL leaves historical hours and older writers unclassified.
ALTER TABLE analytics_api_hourly ADD COLUMN IF NOT EXISTS mcp_counts jsonb
