# Benchmark 1 vs 2 vs 3 Shard

## Cara menjalankan

```bash
bash scripts/benchmark.sh
```

Untuk setiap konfigurasi (1, 2, 3 shard), skrip:
1. `docker compose down -v` lalu `docker compose --env-file .env.<N>shard up -d --build` (data di-seed ulang, identik antar konfigurasi);
2. menunggu aplikasi siap dan memastikan jumlah shard aktif = N;
3. menjalankan warm-up 3 detik, kemudian tiga perintah dari soal:

```bash
npx autocannon -c 20 -d 15 http://localhost:3000/customers/7   # query satu shard
npx autocannon -c 20 -d 15 http://localhost:3000/customers     # scatter-gather
npx autocannon -c 20 -d 15 http://localhost:3000/products      # tabel tereplikasi
```

Hasil mentah tersimpan di `results/bench-<N>shard-<skenario>.json`, dan
ringkasan (req/s, latensi rata-rata, p99, perbandingan terhadap 1 shard)
dibuat otomatis di `results/RINGKASAN-BENCHMARK.md`.

Pemetaan endpoint: `/customers` = data mahasiswa (tabel ter-shard),
`/products` = katalog mata kuliah (tabel tereplikasi). Nama endpoint
dipertahankan sesuai perintah benchmark pada soal.

| Endpoint | Yang terjadi per request | Jumlah query DB per request |
|---|---|---|
| `/customers/7` | routing `7 % N` → satu shard, JOIN lokal dengan `prodi` | 1 |
| `/customers` | scatter ke semua shard (`LIMIT 20` masing-masing), merge-sort | N |
| `/products` | baca 42 baris dari satu replika (round-robin) | 1 |

## Hasil referensi

> Angka di bawah adalah hasil uji coba pada lingkungan pengembangan
> (2 vCPU, RAM 8 GB, Linux; ketiga PostgreSQL, aplikasi, dan autocannon di
> satu mesin, tanpa Docker). **Ganti dengan hasil dari laptop Anda sendiri**
> (WSL + Docker) dengan menyalin isi `results/RINGKASAN-BENCHMARK.md`. Angka
> mutlak akan berbeda, tetapi polanya seharusnya serupa.

| Skenario | Metrik | 1 shard | 2 shard | 3 shard |
|---|---|---:|---:|---:|
| `GET /customers/7` (single-shard) | Requests/sec | 5.511 | 5.402 | 5.634 |
| | Latensi rata-rata (ms) | 3,13 | 3,20 | 3,05 |
| | Latensi p99 (ms) | 9 | 9 | 8 |
| `GET /customers` (scatter-gather) | Requests/sec | 3.996 | 2.231 (−44,2%) | 1.549 (−61,2%) |
| | Latensi rata-rata (ms) | 4,51 | 8,47 | 12,42 |
| | Latensi p99 (ms) | 12 | 18 | 23 |
| `GET /products` (replika) | Requests/sec | 3.990 | 4.089 | 3.778 |
| | Latensi rata-rata (ms) | 4,52 | 4,40 | 4,80 |
| | Latensi p99 (ms) | 12 | 11 | 11 |

Semua skenario: 0 error, 0 respons non-2xx.

## Analisis

**1. Query satu shard (`/customers/7`) — datar (±2%).**
Berapa pun jumlah shard, setiap request tetap menyentuh tepat satu shard dan
satu query terindeks primary key. Bottleneck-nya adalah proses Node.js dan
CPU bersama, bukan database, sehingga menambah shard di mesin yang sama tidak
menaikkan throughput. Pola akses inilah yang paling diuntungkan sharding
ketika shard berada di mesin terpisah: beban terbagi rata tanpa biaya koordinasi.

**2. Scatter-gather (`/customers`) — makin lambat seiring bertambahnya shard.**
Setiap request menjadi N query paralel ditambah merge-sort di koordinator
(*fan-out amplification*): 1 → 2 → 3 shard berarti 1 → 2 → 3 query per
request. Latensi request ditentukan oleh shard **paling lambat**, sehingga
p99 naik (12 → 18 → 23 ms). Karena semua shard berbagi CPU yang sama, tidak
ada kapasitas tambahan yang mengimbangi kerja tambahan tersebut; throughput
turun kira-kira sebanding dengan jumlah query per request (−44% dan −61%).
Inilah alasan desain ini menghindari scatter-gather di jalur yang sering
dipakai dan menempatkan data yang sering dibaca bersama di satu shard (co-location `krs`).

**3. Tabel tereplikasi (`/products`) — datar.**
Setiap request dilayani oleh satu replika; menambah shard hanya menambah
pilihan replika. Di satu mesin tidak ada kenaikan, tetapi di mesin terpisah
throughput baca akan berskala hampir linear dengan jumlah replika, dengan
biaya di sisi tulis (write-all 2PC ke N shard).

**4. Mengapa 3 shard tidak lebih cepat di laptop?**
Sharding menambah **kapasitas** (CPU, RAM, I/O, dan ukuran data per node)
hanya bila shard berjalan di mesin yang berbeda. Di satu laptop, ketiga
container berebut core yang sama, ditambah overhead jaringan Docker,
sehingga yang terukur terutama biaya koordinasinya. Manfaat yang tetap
terlihat di satu mesin adalah isolasi kegagalan: saat satu shard mati, 2/3
data tetap dapat dilayani (lihat [UJI-KEGAGALAN.md](UJI-KEGAGALAN.md)).
Perbaikan untuk scatter-gather: cache hasil halaman pertama, membatasi
fan-out dengan filter berbasis kunci shard, atau *read model*/materialized
view hasil agregasi.

## Tips agar hasil di WSL stabil

* Tutup aplikasi berat lain; jalankan benchmark minimal 2 kali dan pakai hasil yang stabil.
* Simpan repo di filesystem Linux (`~/...`), bukan di `/mnt/c/...`.
* Atur resource WSL di `%UserProfile%\.wslconfig` bila perlu, misalnya:
  ```ini
  [wsl2]
  memory=6GB
  processors=4
  ```
