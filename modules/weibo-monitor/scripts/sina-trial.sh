#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
[[ "${COLLECT_ENABLED:-}" == true ]] || { echo "Sina trial collection is disabled" >&2; exit 1; }
start=$(python3 -c 'import json
t = json.load(open("config.json"))["start"]
if type(t) is not int or not 0 < t < 2**53: raise SystemExit("Invalid trial start")
print(t)')
end=$(((start+999)/1000+604800))
while true; do
  now=$(date +%s)
  ids=$(python3 -c 'import json;print(json.dumps([a["uid"] for a in json.load(open("config.json"))["accounts"]]))')
  docker exec -i aihot-db-1 psql -X -qAt -U aihot -d aihot -v ON_ERROR_STOP=1 -v start="$start" -v ids="$ids" > reference.tmp <<'SQL'
BEGIN READ ONLY;
SET LOCAL statement_timeout='10s';
WITH ids AS (SELECT jsonb_array_elements_text(:'ids'::jsonb) AS uid)
SELECT json_build_object(
  'start', :'start'::bigint,
  'sources', (SELECT json_agg(json_build_object('uid', ids.uid, 'enabled', coalesce(s.enabled AND s.kind='external'
                AND EXISTS (SELECT 1 FROM weibo_monitor_due d WHERE d.source_id=s.id), false)))
              FROM ids LEFT JOIN sources s ON s.id='weibopage-'||ids.uid),
  'rows', (SELECT coalesce(json_agg(row_to_json(r)), '[]'::json) FROM (
  SELECT ids.uid, substring(a.url from '/status/([0-9]+)') AS mid,
    floor(extract(epoch FROM a.discovered_at)*1000)::bigint AS seen,
    floor(extract(epoch FROM a.published_at)*1000)::bigint AS published,
    -- Match publication/scope.ts:selectedCondition, capped at the original trial deadline.
    coalesce(p.visibility='public' AND p.selected
      AND p.visible_after <= least(statement_timestamp(), to_timestamp((:'start'::bigint + 604800000) / 1000.0))
      AND p.source_id NOT IN (SELECT id FROM sources WHERE participation_mode='isolated'), false) AS selected,
    ARRAY(SELECT m->>'url' FROM jsonb_array_elements(a.media::jsonb) m WHERE m->>'kind'='image' AND m->>'url' IS NOT NULL) AS images,
    coalesce(a.raw ? 'weibo_repost',false) AS repost, length(coalesce(a.body_text,'')) AS length
  FROM ids JOIN articles a ON a.source_id='weibopage-'||ids.uid
  LEFT JOIN publications p ON p.article_id=a.id
  WHERE NOT a.backfill AND a.discovered_at >= to_timestamp(:'start'::bigint / 1000.0)
    AND a.discovered_at < to_timestamp((:'start'::bigint + 604800000) / 1000.0)
) r));
ROLLBACK;
SQL
  chmod 644 reference.tmp
  mv reference.tmp reference.json
  rc=0
  docker run --rm --init --env COLLECT_ENABLED --name autohot-sina-trial --read-only --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --pids-limit 40 --cpus 0.30 --memory 256m \
    -v "$PWD/config.json:/config.json:ro" -v "$PWD/reference.json:/reference.json:ro" -v "$PWD/state:/trial" \
    --entrypoint node autohot-sina-trial:seven-days modules/weibo-monitor/scripts/sina-trial.ts || rc=$?
  if ((rc!=0 && rc!=75)); then exit "$rc"; fi
  if ((now>=end)); then break; fi
  due=$((now+480))
  if ((rc==75)); then
    due=$(python3 -c 'import json;print((json.load(open("state/blocked-until.json"))+999)//1000)')
  fi
  if ((due>end)); then due=$end; fi
  seconds=$((due-$(date +%s)))
  if ((seconds>0)); then sleep "$seconds"; fi
done
