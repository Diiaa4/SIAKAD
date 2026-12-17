# Uji Kegagalan

Jalankan dengan cluster 3 shard aktif:

```bash
docker compose --env-file .env.3shard up -d --build
bash scripts/uji-kegagalan.sh
```

Skrip mereset data (`POST /admin/reseed?confirm=yes`), menjalankan seluruh
skenario, dan menyimpan log ke `results/uji-kegagalan-<waktu>.log`. Contoh
output lengkap ada di [`contoh-output-uji-kegagalan.txt`](contoh-output-uji-kegagalan.txt).

Routing dengan 3 shard (`id % 3`): mahasiswa 7, 10, 13, 16 → shard2;
mahasiswa 9, 12, 15 → shard1; kelas 121, 124 → shard2; kelas 122, 125 → shard3;
kelas 123, 126 → shard1. Kelas 121 berkuota 1.

## A. Transaksi normal

| # | Skenario | Hasil yang diharapkan | Hasil |
|---|---|---|---|
| A1 | KRS mhs 7 (shard2) ke kelas 123 (shard1) | 2PC, `COMMITTED`, HTTP 201, terisi kelas bertambah | ✅ |
| A2 | KRS mhs 9 (shard1) ke kelas 126 (shard1) | otomatis 1PC lokal | ✅ |
| A3 | Kelas 121 (kuota 1) diambil dua mahasiswa | yang kedua HTTP 409 "Kelas penuh", kedua shard di-rollback, KRS tidak tercatat | ✅ |

## B. Kegagalan di tengah 2PC

| # | Skenario | Hasil yang diharapkan | Hasil |
|---|---|---|---|
| B1 | `?simulate=fail_prepare` — peserta vote NO | `ABORTED`, terisi kelas tidak berubah | ✅ |
| B2 | `?simulate=crash_after_prepare` — koordinator crash sebelum keputusan | `IN_DOUBT`; `pg_prepared_xacts` berisi gid di 2 shard; transaksi lain ke kelas yang sama **terblokir** lalu 504; recovery → `ROLLBACK PREPARED` (presumed abort) | ✅ |
| B3 | `?simulate=crash_after_decision` — crash setelah log COMMIT | sebelum recovery terisi belum berubah; recovery → `COMMIT PREPARED`; KRS tercatat | ✅ |
| B4 | `?simulate=exit_after_decision` — proses aplikasi benar-benar mati | koneksi HTTP putus; Docker me-restart container; recovery saat startup meng-COMMIT | ✅ |
| B5 | shard2 dimatikan di jeda fase 2 (`?delay_commit_ms=4000`) | `COMMIT_PENDING` (HTTP 202); setelah shard2 hidup, recovery berkala meng-COMMIT; tidak ada transaksi prepared tersisa | ✅ |

## C. Kegagalan node (shard2 mati)

| # | Operasi | Hasil yang diharapkan | Pilihan CAP | Hasil |
|---|---|---|---|---|
| C1 | `GET /customers/7` (di shard2) | 503 cepat (circuit breaker, tanpa menunggu timeout) | C | ✅ |
| C2 | `GET /customers/6` (shard1) | 200 | — | ✅ |
| C3 | `GET /customers` | 200, `partial: true`, `shards_failed: ["shard2"]` | A | ✅ |
| C4 | `GET /products` | 200, `failovers: 1` saat round-robin mengarah ke shard2 | A | ✅ |
| C5 | `GET /stats/prodi` / `?partial=true` | 503 / 200 dengan total 2000 dan penanda parsial | C / A | ✅ |
| C6 | 2PC yang melibatkan shard2 | 503, `ABORTED` | C | ✅ |
| C7 | 2PC shard1 + shard3 | `COMMITTED` | — | ✅ |
| C8 | `POST /matakuliah` (write-all) | 503, `ABORTED` | C | ✅ |
| C9 | `POST /mahasiswa` | 201, ditempatkan di shard yang hidup | A | ✅ |

## D. Pemulihan

Setelah shard2 hidup kembali: `/health` 3/3 UP, `GET /customers/7` kembali
200, dan `POST /matakuliah` yang tadi ditolak kini `COMMITTED` di 3 shard
(jumlah mata kuliah 43 di setiap shard).

## Uji manual tambahan

```bash
# matikan shard tertentu
docker compose stop shard3
curl -s localhost:3000/health
docker compose start shard3

# lihat transaksi prepared & log koordinator
curl -s localhost:3000/admin/2pc

# masuk ke shard dan lihat transaksi prepared secara langsung
docker exec -it siakad-shard2 psql -U siakad -c "SELECT gid, prepared FROM pg_prepared_xacts;"
```
