#!/usr/bin/env bash
# Evidence capture while a PERSISTENT failure is live. Run BEFORE restarting anything.
# Steps are ordered from non-invasive to state-changing. Steps 3 and 4 are candidate
# recoveries; the output records which step (if any) brought the main app back.
#
# bin/trial.mjs runs this automatically on every PERSISTENT* verdict (and once per run in
# --baseline mode against a healthy JVM, for heap-dump comparison).
#
# Usage:
#   ./bin/forensics.sh [--out DIR] [--baseline] [--no-heap]
#
#   --out DIR    Output directory (default: results/forensics-<timestamp>).
#   --baseline   Healthy-JVM capture: thread dumps + heap dump only (no state changes).
#   --no-heap    Skip the heap dump.
#
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT=""
BASELINE=false
HEAP=true

while [ $# -gt 0 ]; do
	case "$1" in
		--out) OUT="$2"; shift 2 ;;
		--baseline) BASELINE=true; shift ;;
		--no-heap) HEAP=false; shift ;;
		*) echo "Unknown argument: $1"; exit 1 ;;
	esac
done

OUT="${OUT:-$ROOT/results/forensics-$(date -u +%Y-%m-%dT%H-%M-%SZ)}"
BASE="http://127.0.0.1:8090"
mkdir -p "$OUT"
cd "$ROOT"

echo "Writing to $OUT"

main_check() {
	# $1 = label
	curl -s -D - -o /dev/null --max-time 30 "$BASE/" \
		| tr -d '\r' \
		| grep -i -E '^(HTTP/|x-repro-)' \
		> "$OUT/main-$1.txt"
	echo "main [$1]: $(head -1 "$OUT/main-$1.txt") $(grep -i 'x-repro-error-msg' "$OUT/main-$1.txt")"
}

# Java is NOT PID 1 (PID 1 is the startup shell). "[r]unwar" avoids matching the sh -c itself.
PID="$(docker compose exec -T cfml sh -c "pgrep -f '[r]unwar.Start' | head -1" | tr -d '\r\n')"

if [ -z "$PID" ]; then
	echo "No runwar JVM found in the cfml container."
	exit 1
fi

echo "JVM pid: $PID"
echo "$PID" > "$OUT/jvm-pid.txt"

# 1. Non-invasive capture.
main_check "01-before"

for i in 1 2 3; do
	docker compose exec -T cfml jcmd "$PID" Thread.print -l > "$OUT/thread-dump-$i.txt" 2>&1
	[ "$i" -lt 3 ] && sleep 1
done
echo "thread dumps: 3"

docker compose exec -T cfml jcmd "$PID" VM.system_properties > "$OUT/vm-system-properties.txt" 2>&1
docker compose exec -T cfml jcmd "$PID" GC.class_histogram > "$OUT/class-histogram.txt" 2>&1

if $HEAP; then
	# Written inside the container, then copied out (the cfml container has no results mount).
	docker compose exec -T cfml sh -c "rm -f /tmp/heap.hprof && jcmd $PID GC.heap_dump /tmp/heap.hprof" > "$OUT/heap-dump.log" 2>&1
	docker compose cp cfml:/tmp/heap.hprof "$OUT/heap.hprof" > /dev/null 2>&1
	docker compose exec -T cfml rm -f /tmp/heap.hprof
	echo "heap dump: $(du -h "$OUT/heap.hprof" 2>/dev/null | cut -f1)"
fi

docker compose exec -T cfml sh -c 'tar -C $LIB_DIR/serverHome/WEB-INF/cfusion -cf - logs lib/neo-datasource.xml lib/neo-runtime.xml 2>/dev/null' > "$OUT/cf-logs-and-neo.tar"

if $BASELINE; then
	echo "Done (baseline). Evidence in $OUT"
	exit 0
fi

docker compose logs --no-color --timestamps cfml > "$OUT/docker-cfml.log"
grep -o 'REPRO {.*' "$OUT/docker-cfml.log" | sed 's/^REPRO //' > "$OUT/events.ndjson"

# 2. Different app name, same datasource definition and name.
curl -s --max-time 30 "$BASE/forensics/index.cfm" > "$OUT/forensics-default.json"
echo "forensics default: $(cat "$OUT/forensics-default.json")"

main_check "02-after-forensics-app"

# 3. Touch the main Application.cfc (forces recompile; development profile).
touch "$ROOT/cfml/app/wwwroot/Application.cfc"
sleep 1
main_check "03-after-touch"

# 4. applicationStop() on the main application (same app name, from a sub-folder).
curl -s --max-time 30 "$BASE/forensics/stop/index.cfm" > "$OUT/stop.json"
echo "stop: $(cat "$OUT/stop.json")"
main_check "04-after-applicationStop"

echo "Done. Evidence in $OUT"
