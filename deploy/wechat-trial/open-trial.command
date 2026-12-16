#!/bin/zsh
set -eu
url=http://127.0.0.1:18948
if ! /usr/bin/curl -fsS --max-time 4 "$url/status" 2>/dev/null | /usr/bin/grep -q '"summary"'; then
  /usr/bin/ssh -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=45 -o ServerAliveCountMax=3 -o ConnectTimeout=15 -fNT -L 127.0.0.1:18948:127.0.0.1:18948 autohot-server
fi
/usr/bin/open "$url/report"
