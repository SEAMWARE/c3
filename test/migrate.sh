#!/usr/bin/env bash
#
# migrate.sh - Operate's Migrate (src/migrate.c): what c3 writes and runs, with a reader and a coraine-import of the
# test's own (they record their arguments; the readers' and the importer's work is coraine's, tested there):
#
#   - GET /api/run/migrate: the readers found ($C3_MIGRATE_DIR), python3 with pymongo
#   - an installation's own python (<prefix>/libexec/venv, the Homebrew formula's) taken before the one in $PATH
#   - a scan: the @context c3 writes (the user's file inlined, the terms added), rename.json, the reader's options
#   - the tenants: renames (both readers), --tenantMax the target's (42 for corDB, 63 - 18 - len(--dbName) for mongoc);
#     Orion-LD's scan
#   - what is refused: a source that is none, a long name that is no IRI, Orion-LD with terms, a target in RAM only
#   - a migration: the backup (corDB's directory copied), the export, coraine-import with the target's store options,
#     the target's settings after (its default user @context, the NGSIv2 API), the target held against a start
#     meanwhile and let go after
#   - GET /api/run/migrate/target: an empty corDB holds no data, one written holds some
#
# Copyright 2026 Seamware
# SPDX-License-Identifier: Apache-2.0
#
#   test/migrate.sh [<c3 binary>]     default ./c3; port 7923 (C3_TEST_PORT_L)
#
# Exit 0 and "migrate: ok", or 1 and what failed.
#
set -u
C3=${1:-./c3}
P=${C3_TEST_PORT_L:-7923}
DIR=$(mktemp -d)
pid=

finish() { [ -n "$pid" ] && kill "$pid" 2>/dev/null; wait 2>/dev/null; rm -rf "$DIR"; }
trap finish EXIT

RUN="$DIR/data/c3/run"
TOOLS="$DIR/tools"
mkdir -p "$DIR/bin" "$TOOLS" "$DIR/py/pymongo"

#
# python3 finds a pymongo (the readers' check), the reader records its arguments and writes what it is asked for
#
touch "$DIR/py/pymongo/__init__.py"
cat > "$TOOLS/orionExport.py" <<'EOF'
import json, sys, time, os
args = sys.argv[1:]
with open(os.environ['MIG_RECORD'] + '/reader.args', 'a') as f:
    f.write(json.dumps(sys.argv) + '\n')
out = args[args.index('--out') + 1]
if '--scan' in args:
    rep = {'source': 'orion', 'tenants': {'': {'entities': 2, 'tenantName': {'valid': True, 'renamedTo': None},
                                               'entityTypes': {'Air-Sensor': {'count': 2, 'longName': None, 'needsOne': False, 'validName': False, 'renamedTo': None}}},
                                          'a.b': {'entities': 1, 'tenantName': {'valid': False, 'renamedTo': None}}}}
    open(out, 'w').write(json.dumps(rep))
else:
    time.sleep(float(os.environ.get('MIG_SLOW', '0')))
    open(out, 'w').write('{"kind": "header"}\n')
print('orionExport: 2 entity', file=sys.stderr)
EOF
cp "$TOOLS/orionExport.py" "$TOOLS/orionldExport.py"
printf '#!/bin/sh\necho "coraine 0.10.0"\n' > "$DIR/bin/coraine"
cat > "$DIR/bin/coraine-import" <<EOF
#!/bin/sh
printf '%s\n' "\$@" > "$DIR/import.args"
d=\$(awk 'p { print; exit } \$0 == "--dbDir" { p = 1 }' "$DIR/import.args")
[ -n "\$d" ] && mkdir -p "\$d/_" && echo x > "\$d/_/log-000000.cor"
echo "  entities  2 imported,  0 refused" >&2
EOF
chmod +x "$DIR/bin/coraine" "$DIR/bin/coraine-import"

#
# Two brokers kept, stopped: t1 corDB on disk, r1 in RAM only
#
python3 - "$DIR/c3.json" <<'EOF'
import json, sys
b = {"from": "installed", "where": "native", "set": "cordb", "store": "corDB", "dbDir": True, "history": "corDB", "healthPort": 0, "grace": 30}
json.dump({"run": {"brokers": [dict(b, name="t1", port=39831), dict(b, name="r1", port=39832, store="ramDB", dbDir=False, history="none"),
                               dict(b, name="m-1", port=39833, set="mongoc-timescale", store="mongoc", dbDir=False, history="timescale")]}}, open(sys.argv[1], "w"))
EOF

cat > "$DIR/user.jsonld" <<'EOF'
{ "@context": { "ex": "https://example.org/", "Room": "ex:Room" } }
EOF

MIG_RECORD="$DIR" PYTHONPATH="$DIR/py" C3_MIGRATE_DIR="$TOOLS" XDG_DATA_HOME="$DIR/data" PATH="$DIR/bin:$PATH" \
  "$C3" --port "$P" --no-browser --config "$DIR/c3.json" > "$DIR/c3.log" 2>&1 &
pid=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$P/" && break; sleep 0.1; done

rc=0
fail() { echo "migrate: $*"; rc=1; }

# req <method> <path> <body or ''> - the status; the answer in $DIR/body
req() {
  if [ -n "$3" ]; then curl -s -o "$DIR/body" -w '%{http_code}' -X "$1" -H 'Content-Type: application/json' -d "$3" "http://127.0.0.1:$P$2"
  else                 curl -s -o "$DIR/body" -w '%{http_code}' -X "$1" "http://127.0.0.1:$P$2"; fi
}
# check <python expression on d (the answer) or on the file f> <what>
check() { python3 -c "import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if ($1) else 1)" "$DIR/body" || fail "$2: $(head -c 400 "$DIR/body")"; }
fcheck() { python3 -c "import json,sys; f=json.load(open(sys.argv[1])); sys.exit(0 if ($2) else 1)" "$1" 2>/dev/null || fail "$3: $(head -c 400 "$1" 2>/dev/null)"; }
lastArgs() { tail -1 "$DIR/reader.args"; }

#
# What a migration needs here
#
[ "$(req GET /api/run/migrate '')" = 200 ] || fail "GET /api/run/migrate"
check "d['tools']['dir'] == '$TOOLS' and d['tools']['pymongo'] is True and d['job'] is None" "the readers and pymongo found"

[ "$(req GET '/api/run/migrate/target?name=t1' '')" = 200 ] && check "d['hasData'] is False and d['tenantMax'] == 42" "t1 holds no data yet, a corDB target takes tenant names of 42"
[ "$(req GET '/api/run/migrate/target?name=m-1' '')" = 200 ] && check "d['tenantMax'] == 45 - len('c3_m_1')" "a mongoc target: 63 - 18 - len(--dbName c3_m_1)"

#
# A scan with answers: the files c3 writes, the reader's options
#
ASK='{"source": "orion", "mongo": "mongodb://127.0.0.1:1", "db": "orion", "target": "t1", "context": "'"$DIR/user.jsonld"'",
      "terms": {"AirSensor": "https://example.org/AirSensor"}, "rename": {"entityTypes": {"Air-Sensor": "AirSensor"}, "tenants": {"a.b": "a_b"}},
      "relationships": ["refRoom", "refBuilding"], "idRule": "urn:ngsi-ld:{type}:{id}", "tenants": ["", "t2"]'
got=$(req POST /api/run/migrate/scan "$ASK}")
[ "$got" = 200 ] || fail "scan: HTTP $got: $(head -c 300 "$DIR/body")"
check "d['exitCode'] == 0 and d['scan']['tenants']['']['entities'] == 2 and d['scan']['tenants']['a.b']['tenantName']['valid'] is False and d['context'].endswith('/t1/migrate/context.jsonld')" "the scan's answer"
fcheck "$RUN/t1/migrate/context.jsonld" "f['@context'][0] == {'ex': 'https://example.org/', 'Room': 'ex:Room'} and f['@context'][1] == {'AirSensor': 'https://example.org/AirSensor'}" \
  "the @context c3 writes: the user's file inlined, the terms added"
fcheck "$RUN/t1/migrate/rename.json" "f == {'entityTypes': {'Air-Sensor': 'AirSensor'}, 'tenants': {'a.b': 'a_b'}}" "rename.json"
python3 - "$(lastArgs)" "$RUN" <<'EOF' || fail "the reader's options: $(lastArgs)"
import json, sys
a = json.loads(sys.argv[1]); run = sys.argv[2]
o = lambda k: a[a.index(k) + 1] if k in a else None
assert a[0].endswith('orionExport.py'), a
assert o('--mongo') == 'mongodb://127.0.0.1:1' and o('--db') == 'orion' and o('--tenants') == 'default,t2'
assert o('--context') == run + '/t1/migrate/context.jsonld' and o('--rename') == run + '/t1/migrate/rename.json'
assert o('--relationships') == 'refRoom,refBuilding' and o('--idRule') == 'urn:ngsi-ld:{type}:{id}'
assert '--scan' in a and '--vocab' not in a and o('--out') == run + '/t1/migrate/scan.json' and o('--tenantMax') == '42'
EOF

# A scan without the renames: no rename.json of the scan before is left
req POST /api/run/migrate/scan '{"source": "orion", "mongo": "mongodb://127.0.0.1:1", "target": "t1", "vocab": true}' > /dev/null
[ -e "$RUN/t1/migrate/rename.json" ] && fail "a scan without renames left the earlier rename.json"
[ -e "$RUN/t1/migrate/context.jsonld" ] && fail "a scan without a @context left the earlier context.jsonld"
lastArgs | grep -q '"--vocab"' || fail "--vocab not passed: $(lastArgs)"

# Orion-LD: its scan too, the tenants' renames its only ones; into a mongoc target its --tenantMax
got=$(req POST /api/run/migrate/scan '{"source": "orionld", "mongo": "mongodb://127.0.0.1:1", "target": "m-1", "rename": {"tenants": {"a.b": "a_b"}}}')
[ "$got" = 200 ] || fail "an Orion-LD scan: HTTP $got: $(head -c 300 "$DIR/body")"
check "d['scan'] is not None and 'a.b' in d['scan']['tenants']" "an Orion-LD scan's tenants"
fcheck "$RUN/m-1/migrate/rename.json" "f == {'tenants': {'a.b': 'a_b'}}" "Orion-LD's rename.json: the tenants"
python3 - "$(lastArgs)" "$RUN" <<'PY' || fail "the Orion-LD reader's options: $(lastArgs)"
import json, sys
a = json.loads(sys.argv[1]); run = sys.argv[2]
o = lambda k: a[a.index(k) + 1] if k in a else None
assert a[0].endswith('orionldExport.py') and '--scan' in a and o('--troe') == 'none' and o('--tenantMax') == str(45 - len('c3_m_1'))
assert o('--rename') == run + '/m-1/migrate/rename.json' and o('--out') == run + '/m-1/migrate/scan.json' and '--context' not in a
PY

#
# Refused
#
expect400() { local got; got=$(req POST /api/run/migrate/scan "$1"); [ "$got" = 400 ] || fail "$2: HTTP $got, not 400: $(head -c 200 "$DIR/body")"; }
expect400 '{"source": "orion2", "mongo": "mongodb://h", "target": "t1"}'                                   'a source that is none'
expect400 '{"source": "orion", "mongo": "mongodb://h", "target": "t1", "terms": {"x": "no iri"}}'           'a long name that is no IRI'
expect400 '{"source": "orionld", "mongo": "mongodb://h", "target": "t1", "terms": {"x": "https://e/x"}}'    'Orion-LD with terms'
expect400 '{"source": "orionld", "mongo": "mongodb://h", "target": "t1", "rename": {"attributeNames": {"a-b": "ab"}}}' 'Orion-LD with a name renamed'
expect400 '{"source": "orion", "mongo": "mongodb://h", "target": "t1", "rename": {"services": {"a": "b"}}}'   'a rename of something unknown'
expect400 '{"source": "orion", "mongo": "http://h", "target": "t1"}'                                       'a MongoDB URI that is none'
got=$(req POST /api/run/migrate/start '{"source": "orion", "mongo": "mongodb://h", "target": "t1"}')
[ "$got" = 400 ] || fail "a start without the backup's answer: HTTP $got"
got=$(req POST /api/run/migrate/start '{"source": "orion", "mongo": "mongodb://h", "target": "r1", "backup": "empty"}')
[ "$got" = 409 ] && grep -q "RAM only" "$DIR/body" || fail "a target in RAM only: HTTP $got: $(head -c 200 "$DIR/body")"

#
# A migration into t1 - corDB written first (a backup has something to copy), the export slow: t1 is held meanwhile
#
mkdir -p "$RUN/t1/data/_" && echo snapshot > "$RUN/t1/data/_/snap-000001.cor"
[ "$(req GET '/api/run/migrate/target?name=t1' '')" = 200 ] && check "d['hasData'] is True" "t1 holds data"

kill "$pid"; wait "$pid" 2>/dev/null
MIG_SLOW=2 MIG_RECORD="$DIR" PYTHONPATH="$DIR/py" C3_MIGRATE_DIR="$TOOLS" XDG_DATA_HOME="$DIR/data" PATH="$DIR/bin:$PATH" \
  "$C3" --port "$P" --no-browser --config "$DIR/c3.json" > "$DIR/c3.log" 2>&1 &
pid=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$P/" && break; sleep 0.1; done

got=$(req POST /api/run/migrate/start "$ASK"', "backup": "now"}')
[ "$got" = 202 ] || fail "start: HTTP $got: $(head -c 300 "$DIR/body")"
sleep 0.5
got=$(req POST /api/run/brokers/t1/start '')
[ "$got" = 409 ] && grep -q "a migration writes into" "$DIR/body" || fail "t1 started while a migration writes into it: HTTP $got: $(head -c 200 "$DIR/body")"
got=$(req POST /api/run/migrate/scan '{"source": "orion", "mongo": "mongodb://h", "target": "t1"}')
[ "$got" = 409 ] || fail "a second scan while a migration runs: HTTP $got"

for _ in $(seq 1 100); do
  req GET /api/run/migrate '' > /dev/null
  python3 -c "import json,sys; sys.exit(0 if json.load(open(sys.argv[1]))['job']['state'] != 'running' else 1)" "$DIR/body" && break
  sleep 0.1
done
check "d['job']['state'] == 'done' and d['job']['exportStatus'] == 0 and d['job']['importStatus'] == 0 and d['busy'] is False" "the migration done"
check "d['job']['backup'] is not None and '/t1/backups/' in d['job']['backup']" "the backup's directory"
BK=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['job']['backup'])" "$DIR/body")
[ "$(cat "$BK/corDB/_/snap-000001.cor" 2>/dev/null)" = snapshot ] || fail "the backup holds no copy of corDB's directory: $(ls -R "$BK" 2>&1 | head)"

python3 - "$(lastArgs)" "$RUN" <<'EOF' || fail "the export's options: $(lastArgs)"
import json, sys
a = json.loads(sys.argv[1]); run = sys.argv[2]
o = lambda k: a[a.index(k) + 1] if k in a else None
assert '--scan' not in a and o('--out') == run + '/t1/migrate/stream.ndjson' and o('--context') == run + '/t1/migrate/context.jsonld'
EOF
python3 - "$DIR/import.args" "$RUN" <<'EOF' || fail "coraine-import's options: $(tr '\n' ' ' < "$DIR/import.args")"
import sys
a = open(sys.argv[1]).read().split('\n'); run = sys.argv[2]
o = lambda k: a[a.index(k) + 1] if k in a else None
assert o('--database') == 'corDB' and o('--dbDir') == run + '/t1/data' and o('--troe') == 'corDB' and o('--file') == run + '/t1/migrate/stream.ndjson', a
EOF

# The target after: its default user @context and the NGSIv2 API (kept in c3.json), not held any more
[ "$(req GET /api/run '')" = 200 ]
check "[b for b in d['brokers'] if b['name'] == 't1' and b['def']['ngsiv2'] is True and b['def']['userContext'] == '$RUN/t1/migrate/context.jsonld' and not b['busy'] and not b['migrating']]" \
  "t1's settings after the migration"
fcheck "$DIR/c3.json" "[b for b in f['run']['brokers'] if b['name'] == 't1' and b['ngsiv2'] is True]" "t1's settings kept in c3.json"
[ "$(req GET /api/run/migrate/log '')" = 200 ] && grep -q "migration into 't1' done" "$DIR/body" || fail "the migration's log: $(tail -3 "$DIR/body")"
grep -q "mongodb://127.0.0.1:1" "$DIR/body" || fail "the reader's command is not in the log"

#
# Installed (Homebrew): the pages in <prefix>/share/c3/www, c3's own python in <prefix>/libexec/venv - taken before $PATH's
#
kill "$pid"; wait "$pid" 2>/dev/null
PFX="$DIR/prefix"
mkdir -p "$PFX/share/c3" "$PFX/libexec/venv/bin"
WWW=$(cd "$(dirname "$C3")" && pwd)/www
[ -d "$WWW" ] || WWW=$(cd "$(dirname "$C3")/../share/c3" 2>/dev/null && pwd)/www
ln -s "$WWW" "$PFX/share/c3/www"
ln -s "$(command -v python3)" "$PFX/libexec/venv/bin/python3"
PYTHONPATH="$DIR/py" C3_MIGRATE_DIR="$TOOLS" XDG_DATA_HOME="$DIR/data" PATH="$DIR/bin:$PATH" \
  "$C3" --port "$P" --no-browser --www "$PFX/share/c3/www" --config "$DIR/c3.json" > "$DIR/c3.log" 2>&1 &
pid=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$P/" && break; sleep 0.1; done
[ "$(req GET /api/run/migrate '')" = 200 ] && check "d['tools']['python'] == '$PFX/libexec/venv/bin/python3' and d['tools']['pymongo'] is True" \
  "an installation's own python (<prefix>/libexec/venv) before \$PATH's"

[ $rc = 0 ] && echo "migrate: ok" || cat "$DIR/c3.log"
exit $rc
