#!/bin/sh
# The order-path benchmark in one command, from the repository root:
#   sh scripts/bench/order-path/bench.sh [suffix]
# Makes a fresh database ${BENCH_DB_PREFIX:-commerce_t_bench1_}<suffix> (default: the time now) with CREATE DATABASE and seeds it (setup.ts), starts the bench server
# (server.ts), runs the load at concurrency 16 (30 s warm-up, 3 x 60 s) and at concurrency 1 (10 s warm-up, 3 x 30 s), traces one shopper of each
# kind on the large shop and on a small non-Latin shop and explains their SQL (explain.ts), repeats the concurrency-16 load over two server processes
# (3 x 30 s, an experiment), then profiles a separate concurrency-16 run (its latency is not reported: the profiler slows the server). Everything lands in scripts/bench/order-path/results/<suffix>/; tables.md is the summary.
# Needs Postgres on 127.0.0.1:5432 (user postgres, password dev), psql, and `pnpm install --frozen-lockfile`. Never drops a database.
set -eu
SUFFIX="${1:-$(date -u +%Y%m%d%H%M%S)}"
HERE=scripts/bench/order-path
OUT="$HERE/results/$SUFFIX"
PORT="${BENCH_PORT:-4931}"
export DATABASE_URL="postgres://postgres:dev@127.0.0.1:5432/${BENCH_DB_PREFIX:-commerce_t_bench1_}$SUFFIX"
export LC_ALL=C.UTF-8
mkdir -p "$OUT"

{
  echo "commit $(git rev-parse HEAD)"
  echo "started $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "cores $(nproc); $(grep -m1 'model name' /proc/cpuinfo)"
  free -m
  echo "uptime: $(uptime)"
  echo "node $(node --version)"
  psql "${DATABASE_URL%/*}/postgres" -Atc "select version(); show shared_buffers; show max_connections; show work_mem"
} > "$OUT/host.txt"

node "$HERE/setup.ts" | tee "$OUT/setup.txt"

SERVERS=""
# start_server <log name> <port> [node flags...]
start_server() {
  name=$1; port=$2; shift 2
  BENCH_PORT="$port" node "$@" "$HERE/server.ts" > "$OUT/server-$name.log" 2>&1 &
  SERVERS="$SERVERS $!"
  i=0; until curl -sf "http://127.0.0.1:$port/health" > /dev/null; do i=$((i + 1)); [ "$i" -lt 60 ] || { echo "server did not start"; exit 1; }; sleep 1; done
}
stop_servers() { for pid in $SERVERS; do kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; done; SERVERS=""; }
trap stop_servers EXIT
# BENCH_QUICK=1 shortens every run, to check the script itself; its numbers are not a result.
if [ -n "${BENCH_QUICK:-}" ]; then W16=5 S16=10 W1=3 S1=5 WP=3 SP=5 S2=5; else W16=30 S16=60 W1=10 S1=30 WP=10 SP=30 S2=30; fi

start_server plain "$PORT"
node "$HERE/run.ts" --base "http://127.0.0.1:$PORT" --concurrency 16 --warmup "$W16" --seconds "$S16" --runs 3 --out "$OUT/c16" | tee "$OUT/c16.txt"
node "$HERE/run.ts" --base "http://127.0.0.1:$PORT" --concurrency 1 --warmup "$W1" --seconds "$S1" --runs 3 --out "$OUT/c1" | tee "$OUT/c1.txt"
for shop in 0 1; do
  node "$HERE/run.ts" --base "http://127.0.0.1:$PORT" --trace --shop "$shop" --out "$OUT/trace"
  node "$HERE/explain.ts" "$OUT/trace/trace-shop$shop.json" > "$OUT/explain-shop$shop.txt"
done

# Experiment, not the product's configuration: the same load split over two server processes (8 workers each), to test whether one process's event
# loop is the limit. Each process has its own pool of 10 and its own FakeStripe; a worker keeps one process for all its shoppers.
start_server second "$((PORT + 1))"
node "$HERE/run.ts" --base "http://127.0.0.1:$PORT,http://127.0.0.1:$((PORT + 1))" --concurrency 16 --warmup "$WP" --seconds "$S2" --runs 3 --out "$OUT/c16-two-processes" | tee "$OUT/c16-two-processes.txt"
stop_servers

start_server profiled "$PORT" --cpu-prof "--cpu-prof-dir=$OUT/prof"
node "$HERE/run.ts" --base "http://127.0.0.1:$PORT" --concurrency 16 --warmup "$WP" --seconds "$SP" --runs 1 --out "$OUT/profiled" | tee "$OUT/profiled.txt"
stop_servers
node "$HERE/profile-top.ts" "$OUT"/prof/*.cpuprofile 40 > "$OUT/profile.txt"

echo "finished $(date -u +%Y-%m-%dT%H:%M:%SZ); uptime: $(uptime)" >> "$OUT/host.txt"
node "$HERE/report.ts" "$OUT" > "$OUT/tables.md"
echo "wrote $OUT/tables.md"
