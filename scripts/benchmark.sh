#!/usr/bin/env bash
# Benchmark autocannon untuk konfigurasi 1, 2, dan 3 shard.
# Jalankan dari root repo:  bash scripts/benchmark.sh
# Hasil mentah  : results/bench-<N>shard-<skenario>.json
# Ringkasan     : results/RINGKASAN-BENCHMARK.md
#
# Variabel opsional:
#   CONFIGS="1 2 3"   konfigurasi yang diuji
#   DURATION=15       durasi tiap skenario (detik)
#   CONNECTIONS=20    koneksi paralel autocannon
#   CLUSTER_UP=<skrip>  ganti cara menyalakan cluster (default Docker Compose);
#                       skrip dipanggil dengan argumen jumlah shard.

set -euo pipefail
cd "$(dirname "$0")/.."
CONFIGS=${CONFIGS:-"1 2 3"}
DURATION=${DURATION:-15}
CONNECTIONS=${CONNECTIONS:-20}
BASE=${BASE:-http://localhost:3000}
mkdir -p results

declare -A SCEN=( [single-shard]="/customers/7" [scatter-gather]="/customers" [replicated]="/products" )
ORDER="single-shard scatter-gather replicated"

cluster_up() {
  local n=$1
  if [ -n "${CLUSTER_UP:-}" ]; then "$CLUSTER_UP" "$n"; return; fi
  echo ">> menyalakan cluster $n shard (Docker Compose)"
  docker compose --env-file .env.3shard down -v --remove-orphans >/dev/null 2>&1 || true
  docker compose --env-file ".env.${n}shard" up -d --build
}

wait_ready() {
  echo -n ">> menunggu aplikasi siap"
  for _ in $(seq 1 120); do
    if curl -sf "$BASE/customers/7" >/dev/null 2>&1; then echo " OK"; return 0; fi
    echo -n "."; sleep 1
  done
  echo; echo "Aplikasi tidak siap"; exit 1
}

for n in $CONFIGS; do
  cluster_up "$n"
  wait_ready
  actual=$(curl -s "$BASE/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).shard_count))')
  [ "$actual" = "$n" ] || { echo "Shard aktif ($actual) != $n"; exit 1; }
  for name in $ORDER; do
    url="$BASE${SCEN[$name]}"
    echo ">> [$n shard] warm-up $url"
    npx --yes autocannon -c "$CONNECTIONS" -d 3 "$url" >/dev/null 2>&1
    echo ">> [$n shard] npx autocannon -c $CONNECTIONS -d $DURATION $url"
    npx --yes autocannon -c "$CONNECTIONS" -d "$DURATION" --json "$url" > "results/bench-${n}shard-${name}.json" 2>/dev/null
    node -e 'const r=require(process.argv[1]);console.log(`   req/s=${r.requests.average}  avg=${r.latency.average} ms  p99=${r.latency.p99} ms  non2xx=${r.non2xx} errors=${r.errors}`)' "$PWD/results/bench-${n}shard-${name}.json"
  done
done

node scripts/bench-report.js results > results/RINGKASAN-BENCHMARK.md
echo; cat results/RINGKASAN-BENCHMARK.md
