#!/usr/bin/env bash
#
# liveWsPath.sh - the broker WebSocket of live values (live.c) at /ngsi-ld/ex/v1/ws (coraine 0.11 on) and, for a
# broker before 0.11, at /ngsi-ld/v1/ws: a fake broker that upgrades only one of them, and a page watching it.
#
# Copyright 2026 Seamware
# SPDX-License-Identifier: Apache-2.0
#
#   test/liveWsPath.sh [<c3 binary>]     default ./c3; ports 7923 (C3_TEST_PORT_L), the fake broker's free
#
# Each fake broker logs the WebSocket requests it got ("GET <path> <status>"); the checks:
#   new broker (ex/ only)  - two watches: ex/ upgraded both times, the old path never asked
#   old broker (v1/ only)  - first watch: ex/ refused (404), then v1/ upgraded; second watch (same c3): v1/ at once
#   no ws at all           - both refused once, the watch over HTTP; a second watch asks neither again
# and each watch that got its WebSocket ends {"mode": "ws", "subscription": "urn:fake:sub"}.
#
# Exit 0 and "liveWsPath: ok", or 1 and what failed. Needs python3 and node (its WebSocket, 22 on).
#
set -u
if ! command -v node > /dev/null || [ "$(node -e 'console.log(typeof WebSocket)' 2>/dev/null)" != function ]; then
  echo "liveWsPath: no node with a WebSocket (22 on) on this machine - not run, noted"
  exit 0
fi
C3=${1:-./c3}
P=${C3_TEST_PORT_L:-7923}
DIR=$(mktemp -d)
pids=()

finish() { for p in ${pids[@]+"${pids[@]}"}; do kill "$p" 2>/dev/null; done; wait 2>/dev/null; rm -rf "$DIR"; }
trap finish EXIT

cat > "$DIR/broker.py" << 'EOF'
# fake broker: argv[1] = port, argv[2] = the path it upgrades ("none": none), argv[3] = its log
import base64, hashlib, json, socket, struct, sys, threading
port, wsPath, logFile = int(sys.argv[1]), sys.argv[2], sys.argv[3]

def log(line):
    with open(logFile, "a") as f:
        f.write(line + "\n")

def frame(text):
    b = text.encode()
    head = bytes([0x81]) + (bytes([len(b)]) if len(b) < 126 else bytes([126]) + struct.pack(">H", len(b)))
    return head + b

def readFrame(c):
    def n(k):
        d = b""
        while len(d) < k:
            x = c.recv(k - len(d))
            if not x:
                raise EOFError
            d += x
        return d
    h = n(2)
    ln = h[1] & 0x7f
    if ln == 126: ln = struct.unpack(">H", n(2))[0]
    elif ln == 127: ln = struct.unpack(">Q", n(8))[0]
    mask = n(4) if h[1] & 0x80 else b"\0\0\0\0"
    data = bytes(b ^ mask[i % 4] for i, b in enumerate(n(ln)))
    return h[0] & 0x0f, data

def serve(c):
    try:
        req = b""
        while b"\r\n\r\n" not in req:
            x = c.recv(4096)
            if not x:
                return
            req += x
        lines = req.split(b"\r\n\r\n")[0].decode().split("\r\n")
        method, path = lines[0].split(" ")[0:2]
        hdrs = {l.split(":", 1)[0].strip().lower(): l.split(":", 1)[1].strip() for l in lines[1:] if ":" in l}
        upgrade = hdrs.get("upgrade", "").lower() == "websocket"
        if upgrade and path == wsPath:
            log("GET %s 101" % path)
            acc = base64.b64encode(hashlib.sha1((hdrs["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
            c.sendall(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                       "Sec-WebSocket-Accept: %s\r\nSec-WebSocket-Protocol: ngsi-ld.json\r\n\r\n" % acc).encode())
            c.sendall(frame(json.dumps({"metadata": {"connection": "fake-connection"}})))
            while True:
                op, data = readFrame(c)
                if op == 8:
                    return
                if op != 1:
                    continue
                md = json.loads(data).get("metadata", {})
                if "requestId" in md:
                    st = 201 if md.get("method") == "POST" else 204
                    c.sendall(frame(json.dumps({"metadata": {"requestId": md["requestId"], "status": st, "Location": "urn:fake:sub"}})))
            return
        if upgrade:
            log("GET %s 404" % path)
        body = b'{"type": "https://uri.etsi.org/ngsi-ld/errors/ResourceNotFound", "title": "no such path"}'
        c.sendall(b"HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s" % (len(body), body))
    except (EOFError, OSError, ValueError, KeyError):
        pass
    finally:
        c.close()

s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", port))
s.listen(16)
while True:
    c, _ = s.accept()
    threading.Thread(target=serve, args=(c,), daemon=True).start()
EOF

cat > "$DIR/page.mjs" << 'EOF'
// a page: watch argv[3] for type T, print the last status once it settles (ws with a subscription, http, or 8 s)
const [c3Port, broker] = process.argv.slice(2);
const ws = new WebSocket(`ws://127.0.0.1:${c3Port}/api/live`);
let last = null;
const done = (code) => { console.log(JSON.stringify(last)); ws.close(); setTimeout(() => process.exit(code), 100); };
const timer = setTimeout(() => done(0), 8000);
ws.onopen = () => ws.send(JSON.stringify({ op: 'watch', broker, tenant: '', types: ['T'] }));
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.op !== 'status') return;
  last = { mode: m.mode, subscription: m.subscription, why: m.why };
  if ((m.mode === 'ws' && m.subscription) || m.mode === 'http') { clearTimeout(timer); done(0); }
};
ws.onerror = (e) => { last = { error: String(e.message || e) }; clearTimeout(timer); done(1); };
EOF

freePort() { python3 -c "import socket; s=socket.socket(); s.bind(('127.0.0.1', 0)); print(s.getsockname()[1]); s.close()"; }

startBroker() {   # name path -> sets port in $DIR/<name>.port
  local port
  port=$(freePort)
  python3 "$DIR/broker.py" "$port" "$2" "$DIR/$1.log" &
  pids+=($!)
  : > "$DIR/$1.log"
  echo "$port" > "$DIR/$1.port"
  for _ in $(seq 1 50); do python3 -c "import socket,sys; socket.create_connection(('127.0.0.1', int(sys.argv[1])), 1)" "$port" 2>/dev/null && break; sleep 0.1; done
}

XDG_DATA_HOME="$DIR/data" "$C3" --port "$P" --no-browser --config "$DIR/c3.json" > "$DIR/c3.log" 2>&1 &
pids+=($!)
for _ in $(seq 1 200); do curl -s -o /dev/null "http://127.0.0.1:$P/" && break; sleep 0.1; done

startBroker new /ngsi-ld/ex/v1/ws
startBroker old /ngsi-ld/v1/ws
startBroker none none

rc=0
check() {   # what got want
  if [ "$2" != "$3" ]; then
    echo "liveWsPath: $1:"
    echo "  got:  $2"
    echo "  want: $3"
    rc=1
  fi
}

watchOnce() {   # name -> the page's last status
  node "$DIR/page.mjs" "$P" "http://127.0.0.1:$(cat "$DIR/$1.port")"
}

WS='{"mode":"ws","subscription":"urn:fake:sub","why":""}'

for b in new old none; do
  s1=$(watchOnce $b)
  s2=$(watchOnce $b)
  log=$(tr '\n' ' ' < "$DIR/$b.log")
  echo "liveWsPath: $b broker: [$log] first $s1 second $s2"
  case $b in
    new)  check "new broker, requests" "$log" "GET /ngsi-ld/ex/v1/ws 101 GET /ngsi-ld/ex/v1/ws 101 "
          check "new broker, first watch" "$s1" "$WS"; check "new broker, second watch" "$s2" "$WS" ;;
    old)  check "old broker, requests" "$log" "GET /ngsi-ld/ex/v1/ws 404 GET /ngsi-ld/v1/ws 101 GET /ngsi-ld/v1/ws 101 "
          check "old broker, first watch" "$s1" "$WS"; check "old broker, second watch" "$s2" "$WS" ;;
    none) check "no-ws broker, requests" "$log" "GET /ngsi-ld/ex/v1/ws 404 GET /ngsi-ld/v1/ws 404 "
          check "no-ws broker, first watch mode" "$(echo "$s1" | python3 -c 'import json,sys; print(json.load(sys.stdin)["mode"])')" "http" ;;
  esac
done

kill -0 "${pids[0]}" 2>/dev/null || { echo "liveWsPath: c3 died: $(tail -2 "$DIR/c3.log")"; rc=1; }

[ $rc = 0 ] && echo "liveWsPath: ok" || tail -20 "$DIR/c3.log"
exit $rc
