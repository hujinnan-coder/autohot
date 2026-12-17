-- One trial, one supported feed. A rollback or manual override is permanent for this trial.
INSERT INTO settings(key,value,updated_by)
SELECT 'wechat.trial.20261231.ggfeed','{"mode":"armed"}'::jsonb,'autohot-wx-review'
FROM sources
WHERE id='mp-c2214cb9a8f6' AND kind='mp_account' AND enabled AND health='ok'
  AND config->>'ghid'='gh_c2214cb9a8f6' AND interval_minutes=720
  AND last_ok_at>now()-interval '14 hours'
  AND now()>=timestamptz '2026-12-31 18:00:00+08' AND now()<timestamptz '2027-01-01 00:00:00+08'
ON CONFLICT (key) DO NOTHING
RETURNING key;
