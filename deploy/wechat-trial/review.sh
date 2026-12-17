#!/bin/bash
set -euo pipefail
cd /opt/autohot-wx-trial
start=$(cat state/started)
[[ "$start" == 1797450306 ]]
data=$(docker exec -i aihot-db-1 sh -c 'psql -qX -v ON_ERROR_STOP=1 -v trial_start="$1" -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At' sh "$start" < review.sql)
[[ -n "$data" ]]

docker run -i --rm --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user 1000:1000 --memory 320m --cpus 0.4 \
  -v "$PWD/code:/app/deploy/wechat-trial:ro" -v "$PWD/state:/state" -v "$PWD/reference:/reference:ro" \
  --entrypoint node autohot-wx-public:20261217 /app/deploy/wechat-trial/review.mjs "$@" <<< "$data"
