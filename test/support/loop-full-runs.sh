#!/usr/bin/env bash
# Loops full test runs with complete logs until one fails, to catch the rare flaky run
# (phase 2 T3: a worker killed with SIGKILL, or several files timing out together).
# Local only: never run this in CI, which has a monthly minute limit.
#
#   pnpm test:loop [max-runs]        stop at the first failing run (default 200 runs)
#   KEEP_GOING=1 pnpm test:loop      record every failure and keep looping
#
# The stack must be up (pnpm infra:up), and nothing else may run tests against it meanwhile.
# Logs go to .flaky-runs/<started-at>/: runs.tsv has one line per run, and each failing run
# keeps a folder with the vitest output, per-file timings, Postgres log, container and host
# samples, and the kernel and system journal for the run's time window.
set -uo pipefail

MAX_RUNS="${1:-200}"
KEEP_GOING="${KEEP_GOING:-0}"
RUN_TIMEOUT=600 # seconds; a normal run takes about 20

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT" || exit 1
OUT=".flaky-runs/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT"
printf 'run\tstarted\tseconds\texit\tverdict\tdetail\n' > "$OUT/runs.tsv"

psql_admin() { docker compose exec -T db-test psql -U watheeq -d postgres -qAt -c "$1"; }

# Make Postgres say what it waits on: lock waits over deadlock_timeout (1 s) and any statement
# slower than 1 s. Reset on exit so the local server goes back to its normal logging.
psql_admin "ALTER SYSTEM SET log_lock_waits = on" &&
  psql_admin "ALTER SYSTEM SET log_min_duration_statement = 1000" &&
  psql_admin "SELECT pg_reload_conf()" > /dev/null || {
  echo "Cannot reach Postgres; start the stack with pnpm infra:up" >&2
  exit 1
}

SAMPLERS=()
stop_samplers() {
  for pid in "${SAMPLERS[@]}"; do kill "$pid" 2> /dev/null; done
  wait "${SAMPLERS[@]}" 2> /dev/null
  SAMPLERS=()
}
cleanup() {
  stop_samplers
  psql_admin "ALTER SYSTEM RESET log_lock_waits" > /dev/null
  psql_admin "ALTER SYSTEM RESET log_min_duration_statement" > /dev/null
  psql_admin "SELECT pg_reload_conf()" > /dev/null
}
trap cleanup EXIT
trap 'exit 130' INT TERM

failures=0
for ((run = 1; run <= MAX_RUNS; run++)); do
  dir="$OUT/run-$(printf %03d "$run")"
  mkdir -p "$dir"
  started_epoch=$(date +%s)
  started_iso=$(date -Iseconds)

  # Container CPU and memory every 2 s; host memory and pressure every second.
  (while :; do
    docker stats --no-stream --format '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}' |
      sed "s/^/$(date +%T)\t/"
    sleep 2
  done) > "$dir/containers.log" 2>&1 &
  SAMPLERS+=($!)
  (while :; do
    printf '%s\t%s\t%s\n' "$(date +%T)" \
      "$(awk '/MemAvailable/ {print $2 " kB available"}' /proc/meminfo)" \
      "$(head -1 /proc/pressure/memory)"
    sleep 1
  done) > "$dir/host.log" 2>&1 &
  SAMPLERS+=($!)

  # vitest is called directly, not through pnpm, so pnpm's own checks are not part of the run.
  # --trace-exit prints a stack whenever the process calls process.exit, which explains a run
  # that ends without a word (run 23 of the first loop: exit 1 after one second, no output).
  NODE_OPTIONS="--trace-exit --trace-uncaught" \
    timeout --signal=TERM "$RUN_TIMEOUT" node_modules/.bin/vitest run \
    --reporter=default --reporter=json --outputFile.json="$dir/timings.json" \
    > "$dir/vitest.log" 2>&1
  code=$?
  seconds=$(($(date +%s) - started_epoch))
  stop_samplers

  detail=""
  grep -q 'Test Files' "$dir/vitest.log" || detail="ended before any test ran"
  if grep -q 'SIGKILL' "$dir/vitest.log"; then detail="worker SIGKILL"; fi
  if grep -q 'timed out in' "$dir/vitest.log"; then detail="${detail:+$detail, }timeout"; fi
  [[ $code -eq 124 ]] && detail="${detail:+$detail, }run exceeded ${RUN_TIMEOUT}s"

  if [[ $code -eq 0 && -z "$detail" ]]; then
    verdict=pass
    rm -rf "$dir"
  else
    verdict=FAIL
    failures=$((failures + 1))
    docker compose logs --no-color --timestamps --since "$started_iso" > "$dir/compose.log" 2>&1
    journalctl -k --since "@$started_epoch" --no-pager > "$dir/kernel.log" 2>&1
    journalctl --since "@$started_epoch" --no-pager -p warning > "$dir/journal.log" 2>&1
    # Anything else touching the test databases at the same moment would explain a lot.
    ps -eo pid,lstart,args | grep -E 'vitest|node|postgres' | grep -v grep > "$dir/processes.log"
    psql_admin "SELECT datname FROM pg_database ORDER BY 1" > "$dir/databases.log" 2>&1
  fi
  printf '%d\t%s\t%d\t%d\t%s\t%s\n' "$run" "$started_iso" "$seconds" "$code" "$verdict" \
    "$detail" >> "$OUT/runs.tsv"
  echo "run $run/$MAX_RUNS: $verdict in ${seconds}s ${detail}"

  if [[ $verdict == FAIL && $KEEP_GOING != 1 ]]; then
    echo "Stopped at the first failure; logs in $dir"
    exit 1
  fi
done

echo "$((run - 1)) runs, $failures failed; summary in $OUT/runs.tsv"
[[ $failures -eq 0 ]]
