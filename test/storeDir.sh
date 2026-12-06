#!/usr/bin/env bash
#
# storeDir.sh - Operate's Current state DB reaches the broker's command line: POST /api/run/command (nothing run).
# corDB is on disk: it always gets a --dbDir - c3's <run>/<name>/data natively, the directory chosen, a container's
# /data on its volume - even when asked without one (a broker kept by an older c3, "dbDir": false: coraine after
# 0.9.1 has no corDB in RAM, and its default /var/lib/coraine/db is not a user's to write). ramDB and mongoc get
# none. c3's run directory carries a .trackerignore (a desktop's file indexer reads corDB's snapshots under $HOME).
#
# Copyright 2026 Seamware
# SPDX-License-Identifier: Apache-2.0
#
#   test/storeDir.sh [<c3 binary>]     default ./c3; port 7920 (C3_TEST_PORT_J)
#
# Exit 0 and "storeDir: ok", or 1 and what failed.
#
set -u
C3=${1:-./c3}
P=${C3_TEST_PORT_J:-7920}
DIR=$(mktemp -d)
pid=

finish() { [ -n "$pid" ] && kill "$pid" 2>/dev/null; wait 2>/dev/null; rm -rf "$DIR"; }
trap finish EXIT

# A coraine in $PATH, whatever the machine has: the command line is the one asked for, nothing is run
mkdir "$DIR/bin"
printf '#!/bin/sh\necho "coraine 0.9.1"\n' > "$DIR/bin/coraine"
chmod +x "$DIR/bin/coraine"

XDG_DATA_HOME="$DIR/data" PATH="$DIR/bin:$PATH" "$C3" --port "$P" --no-browser --config "$DIR/c3.json" > "$DIR/c3.log" 2>&1 &
pid=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$P/" && break; sleep 0.1; done

RUN="$DIR/data/c3/run"
rc=0
# expect <store> <dbDir> <dbPath> <where> <check> <what> - <check> a python expression on the answer: a the argv,
# o(opt) the value after an option (None: not there)
expect() {
  local from=installed img=
  [ "$4" = container ] && { from=image; img=',"image":"quay.io/seamware/coraine:0.9.1"'; }
  local body='{"name":"s1","from":"'"$from"'"'"$img"',"where":"'"$4"'","store":"'"$1"'","dbDir":'"$2"',"dbPath":"'"$3"'","history":"none","port":39802,"healthPort":0}'
  local got; got=$(curl -s -o "$DIR/body" -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d "$body" "http://127.0.0.1:$P/api/run/command")
  if [ "$got" != 200 ]; then echo "storeDir: $6: HTTP $got: $(head -c 300 "$DIR/body")"; rc=1; return; fi
  if [ "$4" = container ] && grep -q '"problem": "install docker' "$DIR/body"; then    # no container engine here (a macOS runner)
    echo "storeDir: $6: no docker or podman on this machine - noted"; return
  fi
  python3 -c "
import json,sys
d=json.load(open(sys.argv[1])); a=d['argv']
def o(opt): return a[a.index(opt)+1] if opt in a else None
sys.exit(0 if ($5) else 1)" "$DIR/body" || { echo "storeDir: $6: $(head -c 600 "$DIR/body")"; rc=1; }
}

expect corDB true  ''          native    "o('--database') == 'corDB' and o('--dbDir') == '$RUN/s1/data'"   'corDB: c3 own directory'
expect corDB false ''          native    "o('--database') == 'corDB' and o('--dbDir') == '$RUN/s1/data'"   'corDB asked without a directory: still on disk'
expect corDB false '/srv/cdb'  native    "o('--dbDir') == '/srv/cdb'"                                     'corDB: the directory chosen'
expect corDB false ''          container "o('--dbDir') == '/data' and 'c3-broker-s1:/data' in a"          'corDB in a container: its volume'
expect ramDB true  ''          native    "o('--database') == 'ramDB' and o('--dbDir') is None"            'ramDB: no directory'

[ -f "$RUN/.trackerignore" ] || { echo "storeDir: no $RUN/.trackerignore"; rc=1; }

[ $rc = 0 ] && echo "storeDir: ok" || cat "$DIR/c3.log"
exit $rc
