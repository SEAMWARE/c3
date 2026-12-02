#!/usr/bin/env bash
#
# historyChoice.sh - Operate's History DB reaches the broker's command line: POST /api/run/command (nothing run) for
# each --troe c³ offers - none and corDB need no service; timescale the TimescaleDB container, its --troeName
# c3_<name>_h; mongoc the MongoDB container (the store mongoc's), the same --troeName, never the store's --dbName -
# and a history c³ does not know refused with the choices.
#
# Copyright 2026 Seamware
# SPDX-License-Identifier: Apache-2.0
#
#   test/historyChoice.sh [<c3 binary>]     default ./c3; port 7919 (C3_TEST_PORT_I)
#
# Exit 0 and "historyChoice: ok", or 1 and what failed.
#
set -u
C3=${1:-./c3}
P=${C3_TEST_PORT_I:-7919}
DIR=$(mktemp -d)
pid=

finish() { [ -n "$pid" ] && kill "$pid" 2>/dev/null; wait 2>/dev/null; rm -rf "$DIR"; }
trap finish EXIT

# A coraine in $PATH, whatever the machine has: the command line of the installed coraine is the one asked for,
# and nothing is run (a CI runner has none)
mkdir "$DIR/bin"
printf '#!/bin/sh\necho "coraine 0.8.0"\n' > "$DIR/bin/coraine"
chmod +x "$DIR/bin/coraine"

PATH="$DIR/bin:$PATH" "$C3" --port "$P" --no-browser --config "$DIR/c3.json" > "$DIR/c3.log" 2>&1 &
pid=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$P/" && break; sleep 0.1; done

rc=0
# expect <store> <history> <status> <check> <what>
#   200: <check> a python expression on the answer: a the argv, o(opt) the value after an option (None: not there),
#        s the services' kinds
#   4xx: <check> text the refusal's detail holds
expect() {
  local body='{"name":"h1","from":"installed","where":"native","store":"'"$1"'","dbDir":false,"history":"'"$2"'","port":39801,"healthPort":0}'
  local got; got=$(curl -s -o "$DIR/body" -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d "$body" "http://127.0.0.1:$P/api/run/command")
  if [ "$got" != "$3" ]; then echo "historyChoice: $5: HTTP $got, not $3: $(head -c 300 "$DIR/body")"; rc=1; return; fi
  if [ "$got" = 200 ]; then
    python3 -c "
import json,sys
d=json.load(open(sys.argv[1])); a=d['argv']; s=[x['service'] for x in d['services']]
def o(opt): return a[a.index(opt)+1] if opt in a else None
sys.exit(0 if ($4) else 1)" "$DIR/body" || { echo "historyChoice: $5: $(head -c 600 "$DIR/body")"; rc=1; }
  elif ! grep -q -F -- "$4" "$DIR/body"; then
    echo "historyChoice: $5: HTTP $got, but not for '$4': $(head -c 300 "$DIR/body")"; rc=1
  fi
}

expect ramDB  none      200 "a[0] == '$DIR/bin/coraine' and o('--troe') == 'none' and s == [] and o('--troeHost') is None"                            'none: no service'
expect ramDB  timescale 200 "o('--troe') == 'timescale' and s == ['timescale'] and o('--troeName') == 'c3_h1_h'"        'timescale: its container, c3_<name>_h'
expect ramDB  mongoc    200 "o('--troe') == 'mongoc' and s == ['mongo'] and o('--troeHost') == '127.0.0.1' and o('--troePort') is not None and o('--troeName') == 'c3_h1_h' and o('--troeUser') is None" \
                                                                                                                          'mongoc: the MongoDB container, c3_<name>_h'
expect mongoc mongoc    200 "s == ['mongo'] and o('--dbName') == 'c3_h1' and o('--troeName') == 'c3_h1_h' and o('--dbPort') == o('--troePort')" \
                                                                                                                          'mongoc on mongoc: one MongoDB, two names'
expect ramDB  influx    400 'none, corDB, timescale or mongoc'                                                            'a history c3 does not know'

[ $rc = 0 ] && echo "historyChoice: ok" || cat "$DIR/c3.log"
exit $rc
