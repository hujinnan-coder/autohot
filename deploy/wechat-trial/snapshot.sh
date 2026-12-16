#!/bin/sh
set -eu
umask 077
cd /opt/autohot-wx-trial
test -e state/started || exit 0
test ! -e reference/finished || exit 0
if test -e state/complete; then
  touch reference/finished
  systemctl disable --now autohot-wx-check.timer
  exit 0
fi
start=$(cat state/started)
case "$start" in ''|*[!0-9]*) exit 1;; esac
docker exec -i aihot-db-1 sh -c 'psql -qX -v ON_ERROR_STOP=1 -v trial_start="$1" -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At' sh "$start" < reference.sql > reference/next
chown 1000:1000 reference/next
mv -f reference/next reference/paid
