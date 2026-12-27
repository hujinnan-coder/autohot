#!/bin/sh
# Check the exact image before replacing any running service, including on rollback.
set -eu
dir=$(cd "$(dirname "$0")" && pwd)
[ "$#" -gt 0 ] || { echo "请指定本地候选镜像或镜像 ID" >&2; exit 2; }
for image do
  id=$(docker image inspect --format '{{.Id}}' "$image")
  echo "$image $id"
  docker run --rm --read-only --network none --pull never \
    --mount "type=bind,src=$dir/check-retired.mjs,dst=/check-retired.mjs,readonly" \
    --entrypoint node "$id" /check-retired.mjs
done
