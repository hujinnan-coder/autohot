#!/bin/sh
set -eu
umask 077
cd /opt/autohot-wx-trial
test -e state/started || exit 0
test ! -e reference/finished || exit 0
docker exec -i aihot-db-1 sh -c 'psql -qX -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At' < reference.sql > reference/next
test -s reference/next
chown 1000:1000 reference/next
mv -f reference/next reference/paid
if test -e state/complete; then
  docker compose stop rss
  touch reference/finished
  systemctl disable --now autohot-wx-check.timer
fi
