#!/usr/bin/env bash
# Uji transaksi lintas shard (2PC) dan kegagalan node.
# Prasyarat: cluster 3 shard sudah jalan:
#   docker compose --env-file .env.3shard up -d --build
# Jalankan: bash scripts/uji-kegagalan.sh
# Output juga disimpan ke results/uji-kegagalan-<waktu>.log
#
# Perintah mematikan/menyalakan shard bisa diganti lewat env (default: Docker Compose):
#   STOP_SHARD2="docker compose --env-file .env.3shard stop shard2"
#   START_SHARD2="docker compose --env-file .env.3shard start shard2"

set -u
cd "$(dirname "$0")/.."
BASE=${BASE:-http://localhost:3000}
STOP_SHARD2=${STOP_SHARD2:-"docker compose --env-file .env.3shard stop shard2"}
START_SHARD2=${START_SHARD2:-"docker compose --env-file .env.3shard start shard2"}
mkdir -p results
LOG="results/uji-kegagalan-$(date +%Y%m%d-%H%M%S).log"
exec > >(tee "$LOG") 2>&1

H='Content-Type: application/json'
step() { printf '\n\033[1;36m=== %s ===\033[0m\n' "$*"; }
note() { printf '\033[0;33m# %s\033[0m\n' "$*"; }
req() { # req METHOD PATH [JSON]
  local m=$1 p=$2 b=${3:-}
  printf '\033[1m%s %s\033[0m %s\n' "$m" "$p" "$b"
  if [ -n "$b" ]; then
    curl -s -m 20 -X "$m" -H "$H" -d "$b" -w '\n  -> HTTP %{http_code}, %{time_total}s\n' "$BASE$p" | cut -c1-600
  else
    curl -s -m 20 -X "$m" -w '\n  -> HTTP %{http_code}, %{time_total}s\n' "$BASE$p" | cut -c1-600
  fi
}
kelas() { curl -s "$BASE/kelas/$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const d=JSON.parse(s).data;console.log(`  kelas ${d.id}: terisi ${d.terisi}/${d.kuota}`)})'; }
punya_krs() { curl -s "$BASE/mahasiswa/$1/krs" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const n=JSON.parse(s).data.filter(x=>x.kelas_id=='"$2"').length;console.log(`  mahasiswa '"$1"' punya KRS kelas '"$2"': ${n?"YA":"TIDAK"}`)})'; }
wait_up() { for _ in $(seq 1 60); do curl -s -o /dev/null -f "$BASE/health" && return 0; sleep 1; done; echo "app tidak kembali"; }

N=$(curl -s "$BASE/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).shard_count))')
if [ "$N" != "3" ]; then echo "Skrip ini mengasumsikan 3 shard (sekarang: ${N:-tidak terhubung})."; exit 1; fi

step "0. Reset data & cek routing"
req POST "/admin/reseed?confirm=yes"
note "Dengan 3 shard (id % 3): mhs 7,10,13,16 -> shard2 | mhs 9,12,15 -> shard1"
note "kelas 121,124 -> shard2 | 122,125 -> shard3 | 123,126 -> shard1 | kelas 121 kuota 1"
req GET /health

step "A1. KRS lintas shard -> 2PC (mhs 7 @shard2, kelas 123 @shard1)"
req POST /krs '{"mahasiswa_id":7,"kelas_id":123}'
kelas 123

step "A2. KRS satu shard -> 1PC lokal (mhs 9 @shard1, kelas 126 @shard1)"
req POST /krs '{"mahasiswa_id":9,"kelas_id":126}'

step "A3. Kelas penuh -> abort, kedua shard di-rollback"
req POST /krs '{"mahasiswa_id":12,"kelas_id":121}'
req POST /krs '{"mahasiswa_id":15,"kelas_id":121}'
kelas 121; punya_krs 15 121

step "B1. Peserta vote NO saat PREPARE -> global ABORT"
req POST "/krs?simulate=fail_prepare" '{"mahasiswa_id":10,"kelas_id":125}'
kelas 125; punya_krs 10 125

step "B2. Koordinator crash SEBELUM keputusan (in-doubt) -> recovery ROLLBACK"
req POST "/krs?simulate=crash_after_prepare" '{"mahasiswa_id":10,"kelas_id":125}'
req GET "/admin/2pc?n=3"
note "Transaksi lain pada baris kelas yang sama terblokir oleh lock milik transaksi in-doubt (sifat blocking 2PC):"
req POST /krs '{"mahasiswa_id":13,"kelas_id":125}'
req POST "/admin/2pc/recover?force=true"
kelas 125; punya_krs 10 125

step "B3. Koordinator crash SETELAH keputusan COMMIT -> recovery COMMIT"
req POST "/krs?simulate=crash_after_decision" '{"mahasiswa_id":10,"kelas_id":125}'
kelas 125
req POST "/admin/2pc/recover?force=true"
kelas 125; punya_krs 10 125

step "B4. Proses koordinator benar-benar mati setelah keputusan (container restart otomatis)"
req POST "/krs?simulate=exit_after_decision" '{"mahasiswa_id":13,"kelas_id":122}'
note "menunggu aplikasi hidup kembali; recovery saat startup menyelesaikan transaksi..."
sleep 3; wait_up
kelas 122; punya_krs 13 122

step "B5. Shard2 mati di FASE 2 (setelah keputusan COMMIT) -> COMMIT_PENDING -> selesai saat shard hidup"
( curl -s -m 30 -X POST -H "$H" -d '{"mahasiswa_id":16,"kelas_id":125}' "$BASE/krs?delay_commit_ms=4000" > /tmp/siakad-b5.json ) &
B5_PID=$!
sleep 1.5; note "mematikan shard2: $STOP_SHARD2"; eval "$STOP_SHARD2" >/dev/null 2>&1
wait "$B5_PID"; cut -c1-600 /tmp/siakad-b5.json; echo
note "menyalakan shard2: $START_SHARD2"; eval "$START_SHARD2" >/dev/null 2>&1
note "menunggu recovery berkala (interval 10 s)..."; sleep 18
req GET "/admin/2pc?n=4"
punya_krs 16 125; kelas 125

step "C. Kegagalan node: shard2 dimatikan"
eval "$STOP_SHARD2" >/dev/null 2>&1; sleep 2
req GET /health
note "C1 single-shard, kunci di shard2 -> tidak tersedia (CP)"
req GET /customers/7
note "C2 single-shard, kunci di shard lain -> tetap jalan"
req GET /customers/6
note "C3 scatter-gather daftar -> hasil parsial + daftar shard gagal (AP)"
req GET "/customers?limit=5"
note "C4 tabel replika -> failover ke replika lain (AP)"
req GET /products
req GET /products
note "C5 agregasi lintas shard default strict -> 503; ?partial=true -> parsial"
req GET /stats/prodi
req GET "/stats/prodi?partial=true"
note "C6 2PC yang melibatkan shard2 -> ditolak/abort (CP)"
req POST /krs '{"mahasiswa_id":7,"kelas_id":126}'
note "C7 2PC antar shard yang hidup -> tetap jalan"
req POST /krs '{"mahasiswa_id":15,"kelas_id":122}'
note "C8 tulis tabel replika (write-all) -> ditolak (CP)"
req POST /matakuliah '{"kode":"TI901","nama":"Cloud Computing","sks":3,"semester":7,"prodi_id":1}'
note "C9 insert mahasiswa baru -> diarahkan ke shard yang hidup"
req POST /mahasiswa '{"nim":"263051019999","nama":"Mahasiswa Baru","email":"baru@student.ummi.ac.id","prodi_id":1,"angkatan":2026}'

step "D. Shard2 dinyalakan kembali"
eval "$START_SHARD2" >/dev/null 2>&1; sleep 5
req GET /health
req GET /customers/7
req POST /matakuliah '{"kode":"TI901","nama":"Cloud Computing","sks":3,"semester":7,"prodi_id":1}'

printf '\nSelesai. Log tersimpan di %s\n' "$LOG"
