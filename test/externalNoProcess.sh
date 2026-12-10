#!/usr/bin/env bash
#
# externalNoProcess.sh - GET /api/run/external?port= for a port nothing listens on: {"running": null}, and nothing of an
# uninitialised Launch freed (it was, and c3 died of it - "free(): invalid pointer" - when the page asked about a broker
# that did not run). Under valgrind when there is one: no uninitialised value used, no invalid free.
#
# Copyright 2026 Seamware
# SPDX-License-Identifier: Apache-2.0
#
#   test/externalNoProcess.sh [<c3 binary>]     default ./c3; port 7922 (C3_TEST_PORT_K)
#
# Exit 0 and "externalNoProcess: ok", or 1 and what failed.
#
set -u
C3=${1:-./c3}
P=${C3_TEST_PORT_K:-7922}
DIR=$(mktemp -d)
pid=

finish() { [ -n "$pid" ] && kill "$pid" 2>/dev/null; wait 2>/dev/null; rm -rf "$DIR"; }
trap finish EXIT

VG=()
if command -v valgrind > /dev/null; then
  VG=(valgrind --quiet --log-file="$DIR/vg.log")
else
  echo "externalNoProcess: no valgrind on this machine - the uninitialised free is not looked for, only the answer - noted"
fi

XDG_DATA_HOME="$DIR/data" ${VG[@]+"${VG[@]}"} "$C3" --port "$P" --no-browser --config "$DIR/c3.json" > "$DIR/c3.log" 2>&1 &
pid=$!
for _ in $(seq 1 200); do curl -s -o /dev/null "http://127.0.0.1:$P/" && break; sleep 0.1; done

# A port nothing listens on
free=$(python3 -c "import socket; s=socket.socket(); s.bind(('127.0.0.1', 0)); print(s.getsockname()[1]); s.close()")

rc=0
for _ in 1 2 3; do
  got=$(curl -s -o "$DIR/body" -w '%{http_code}' "http://127.0.0.1:$P/api/run/external?port=$free")
  if [ "$got" != 200 ] || ! python3 -c "import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if d['running'] is None and d['port'] == $free else 1)" "$DIR/body"; then
    echo "externalNoProcess: HTTP $got: $(head -c 300 "$DIR/body")"
    rc=1
    break
  fi
done

kill -0 "$pid" 2>/dev/null || { echo "externalNoProcess: c3 died: $(tail -2 "$DIR/c3.log")"; rc=1; }
kill "$pid" 2>/dev/null
wait "$pid" 2>/dev/null
pid=

if [ ${#VG[@]} -gt 0 ] && grep -q "uninitialised\|Invalid free" "$DIR/vg.log"; then
  echo "externalNoProcess: valgrind:"
  grep -A6 "uninitialised\|Invalid free" "$DIR/vg.log" | head -20
  rc=1
fi

[ $rc = 0 ] && echo "externalNoProcess: ok" || cat "$DIR/c3.log"
exit $rc
