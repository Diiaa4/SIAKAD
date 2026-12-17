# SIAKAD Terdistribusi

Aplikasi web **Sistem Informasi Akademik** di atas **database terdistribusi**:
3 shard PostgreSQL 16 dan aplikasi Node.js/Express yang melakukan routing
shard, scatter-gather, agregasi lintas shard, serta transaksi lintas shard
dengan **Two-Phase Commit (2PC)** beserta recovery-nya. Semua komponen
dijalankan dengan Docker Compose dan bisa diganti ke konfigurasi 1, 2, atau
3 shard untuk benchmark.

| Kebutuhan tugas | Lokasi |
|---|---|
| 1. ≥ 3 shard dengan Docker Compose | [`docker-compose.yml`](docker-compose.yml), `.env.1shard` / `.env.2shard` / `.env.3shard` |
| 2. Strategi fragmentasi & alokasi + justifikasi | [`docs/ARSITEKTUR.md`](docs/ARSITEKTUR.md) §3–4, [`src/schema.js`](src/schema.js) |
| 3. Query satu shard, scatter-gather, agregasi lintas shard | [`src/server.js`](src/server.js), [`src/shards.js`](src/shards.js), [`docs/ARSITEKTUR.md`](docs/ARSITEKTUR.md) §5 |
| 4. Transaksi lintas shard (2PC) + penanganan kegagalan | [`src/twopc.js`](src/twopc.js), `POST /krs`, [`docs/ARSITEKTUR.md`](docs/ARSITEKTUR.md) §6 |
| 5. Uji kegagalan node + analisis CAP/PACELC per fitur | [`scripts/uji-kegagalan.sh`](scripts/uji-kegagalan.sh), [`docs/UJI-KEGAGALAN.md`](docs/UJI-KEGAGALAN.md), [`docs/ARSITEKTUR.md`](docs/ARSITEKTUR.md) §7 |
| 6–7. Benchmark autocannon 1 vs 2 vs 3 shard | [`scripts/benchmark.sh`](scripts/benchmark.sh), [`docs/BENCHMARK.md`](docs/BENCHMARK.md) |

## Arsitektur singkat

```mermaid
flowchart LR
  C[Client / autocannon] -->|HTTP :3000| A[siakad-app<br/>Node.js + Express<br/>router shard, scatter-gather,<br/>koordinator 2PC]
  A --> S1[(shard1<br/>id % 3 = 0)]
  A --> S2[(shard2<br/>id % 3 = 1)]
  A --> S3[(shard3<br/>id % 3 = 2)]
  A -.-> L[[2pc-log.jsonl<br/>volume]]
```

* **Di-shard** (hash `id % N`): `mahasiswa` (kunci `id`), `krs` (kunci `mahasiswa_id`, co-located dengan mahasiswa), `kelas` (kunci `id`).
* **Direplikasi ke semua shard**: `prodi`, `dosen`, `matakuliah` (kecil, sering di-JOIN, jarang ditulis; ditulis dengan write-all 2PC).
* **Transaksi lintas shard**: mengambil kelas = `kelas.terisi + 1` (shard kelas) + `INSERT krs` (shard mahasiswa), atomik dengan 2PC.

Penjelasan lengkap ada di [`docs/ARSITEKTUR.md`](docs/ARSITEKTUR.md).

## Struktur repositori

```
.
├── docker-compose.yml        # 3 shard PostgreSQL + app (profil untuk 1/2/3 shard)
├── .env, .env.1shard, .env.2shard, .env.3shard
├── Dockerfile
├── public/                 # tampilan web: index.html, style.css, app.js
├── src/
│   ├── server.js             # endpoint REST
│   ├── shards.js             # routing, scatter-gather, failover replika, circuit breaker
│   ├── twopc.js              # koordinator 2PC + log + recovery
│   ├── schema.js             # DDL per shard
│   ├── seed.js, seed-data.js # seeding data deterministik & distribusi ke shard
│   ├── config.js, errors.js
├── scripts/
│   ├── uji-kegagalan.sh      # uji 2PC & kegagalan node otomatis
│   ├── benchmark.sh          # benchmark 1/2/3 shard dengan autocannon
│   └── bench-report.js       # ringkasan Markdown dari hasil autocannon
├── docs/                     # arsitektur, CAP/PACELC, uji kegagalan, benchmark
└── results/                  # output benchmark & uji (dibuat saat dijalankan)
```

## Prasyarat (WSL)

1. **WSL 2** dengan distro Ubuntu.
2. **Docker**, salah satu:
   * Docker Desktop untuk Windows dengan *Settings → Resources → WSL integration* diaktifkan untuk distro Ubuntu, **atau**
   * Docker Engine langsung di dalam WSL (`sudo apt install docker.io docker-compose-v2`, lalu `sudo usermod -aG docker $USER` dan buka ulang terminal).
3. **Node.js ≥ 18 dan npm** di WSL (untuk `npx autocannon` dan skrip). Contoh dengan nvm:
   ```bash
   curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
   source ~/.bashrc && nvm install 22
   ```
4. `curl` dan `git`.

Cek:

```bash
docker version && docker compose version && node -v && npm -v
```

> Simpan repo di filesystem Linux (mis. `~/siakad-terdistribusi`), bukan di
> `/mnt/c/...`, supaya Docker lebih cepat dan skrip `.sh` tidak bermasalah
> dengan line ending Windows.

## Cara menjalankan

```bash
git clone https://github.com/Diiaa4/SIAKAD.git siakad-terdistribusi
cd siakad-terdistribusi
npm install                 # hanya untuk autocannon lokal (opsional, npx juga bisa)

# Jalankan 3 shard + aplikasi
docker compose --env-file .env.3shard up -d --build

# Tunggu sampai log menampilkan "SIAKAD Terdistribusi siap"
docker compose logs -f app
```

Saat pertama kali start, aplikasi membuat skema di tiap shard dan mengisi
data contoh (3.000 mahasiswa, ±23.500 KRS, 126 kelas, 42 mata kuliah).

### Membuka aplikasi web

Buka **http://localhost:3000** di browser Windows (Chrome/Edge/Firefox). Port
3000 dari WSL otomatis bisa diakses dari Windows.

| Menu | Isi | Konsep yang diperlihatkan |
|---|---|---|
| Dashboard | status tiap shard, jumlah data per shard, mahasiswa per prodi, sebaran nilai, top IPK | agregasi lintas shard, health check |
| Mahasiswa | daftar + filter prodi/angkatan, cari ID, detail profil & transkrip, tambah mahasiswa | scatter-gather, query satu shard, co-location |
| Kelas | kuota & terisi tiap kelas, tombol **Ambil** | scatter-gather |
| Mata Kuliah | katalog + form tambah | baca replika + failover, write-all 2PC |
| Ambil / Drop KRS | form transaksi + pilihan simulasi kegagalan, visual tahap 2PC | 2PC / 1PC, penanganan kegagalan |
| Monitor 2PC | transaksi in-doubt per shard, log koordinator, tombol recovery | recovery 2PC |

Saat sebuah shard dimatikan (`docker compose stop shard2`), tampilan menunjukkan
shard yang DOWN, hasil parsial diberi label kuning, dan data yang tidak tersedia
menampilkan pesan 503 — cocok untuk demo uji kegagalan.

![Dashboard](docs/tampilan-dashboard.png)

Cek via terminal (opsional):

```bash
curl -s localhost:3000/health
curl -s localhost:3000/customers/7
```

### Ganti konfigurasi jumlah shard

```bash
docker compose --env-file .env.3shard down -v            # hentikan semua & hapus data
docker compose --env-file .env.1shard up -d --build      # 1 shard
# atau
docker compose --env-file .env.2shard up -d --build      # 2 shard
```

File env mengatur `COMPOSE_PROFILES` (container shard yang dinyalakan) dan
`SHARD_URLS` (shard yang dipakai aplikasi). Bila jumlah shard berubah tanpa
menghapus volume, aplikasi mendeteksinya lewat tabel `cluster_meta` dan
otomatis melakukan seeding ulang.

### Menghentikan

```bash
docker compose --env-file .env.3shard down        # simpan data
docker compose --env-file .env.3shard down -v     # hapus data juga
```

## Endpoint

| Method | Path | Pola | Keterangan |
|---|---|---|---|
| GET | `/` | — | tampilan web (HTML) |
| GET | `/api/info` | — | info aplikasi & daftar endpoint (JSON) |
| GET | `/health` | semua shard | status UP/DOWN, jumlah baris, transaksi prepared per shard |
| GET | `/mahasiswa/:id` · alias `/customers/:id` | **single-shard** | profil mahasiswa + nama prodi (JOIN lokal dengan tabel replika) |
| GET | `/mahasiswa` · alias `/customers` | **scatter-gather** | `?limit=20&offset=0&prodi_id=&angkatan=&partial=true` |
| GET | `/mahasiswa/:id/krs` | single-shard | KRS + nilai, JOIN lokal `krs ⋈ matakuliah` |
| POST | `/mahasiswa` | single-shard | `{nim, nama, email, prodi_id, angkatan}`, ditempatkan round-robin |
| GET | `/matakuliah` · alias `/products` | **baca replika** | round-robin + failover |
| POST | `/matakuliah` | write-all **2PC** | `{kode, nama, sks, semester, prodi_id}` |
| GET | `/kelas`, `/kelas/:id` | scatter / single | kuota & terisi |
| POST | `/krs` | **2PC lintas shard** (1PC bila satu shard) | `{mahasiswa_id, kelas_id}` |
| DELETE | `/krs/:mahasiswaId/:kelasId` | 2PC | drop mata kuliah |
| GET | `/stats/prodi` | **agregasi lintas shard** | jumlah, rata-rata IPK (ΣSUM/ΣCOUNT), min/max per prodi; `?partial=true` |
| GET | `/stats/top-ipk?n=10` | top-N lintas shard | |
| GET | `/stats/sebaran-nilai` | agregasi lintas shard | jumlah per nilai huruf |
| GET | `/admin/2pc` | — | transaksi prepared per shard + ekor log koordinator |
| POST | `/admin/2pc/recover?force=true` | — | selesaikan transaksi in-doubt sekarang |
| POST | `/admin/reseed?confirm=yes` | — | hapus & isi ulang data semua shard |

Parameter simulasi kegagalan 2PC pada `POST /krs` dan `POST /matakuliah`:
`?simulate=fail_prepare | crash_after_prepare | crash_after_decision | exit_after_decision`,
serta `?delay_commit_ms=4000` (jeda sebelum fase 2).

Contoh:

```bash
# transaksi lintas shard: mahasiswa 7 (shard2) mengambil kelas 123 (shard1)
curl -s -X POST localhost:3000/krs -H 'Content-Type: application/json' \
     -d '{"mahasiswa_id":7,"kelas_id":123}'

# agregasi lintas shard
curl -s localhost:3000/stats/prodi
```

## Uji kegagalan

```bash
docker compose --env-file .env.3shard up -d --build
bash scripts/uji-kegagalan.sh
```

Mencakup: 2PC normal, kelas penuh, peserta vote NO, koordinator crash
sebelum/sesudah keputusan, proses aplikasi mati lalu restart, shard mati di
fase 2, dan perilaku setiap endpoint saat shard2 mati serta setelah pulih.
Hasil dan analisis CAP/PACELC: [`docs/UJI-KEGAGALAN.md`](docs/UJI-KEGAGALAN.md)
dan [`docs/ARSITEKTUR.md`](docs/ARSITEKTUR.md) §7.

## Benchmark

```bash
bash scripts/benchmark.sh          # ±3 menit; menjalankan 1, 2, lalu 3 shard
cat results/RINGKASAN-BENCHMARK.md
```

Atau manual per konfigurasi (setelah `up` dengan file env yang sesuai):

```bash
npx autocannon -c 20 -d 15 http://localhost:3000/customers/7
npx autocannon -c 20 -d 15 http://localhost:3000/customers
npx autocannon -c 20 -d 15 http://localhost:3000/products
```

Tabel requests/sec, latensi rata-rata, dan p99 untuk 1/2/3 shard beserta
analisisnya ada di [`docs/BENCHMARK.md`](docs/BENCHMARK.md).

## Troubleshooting

| Masalah | Solusi |
|---|---|
| `permission denied ... docker.sock` | `sudo usermod -aG docker $USER`, tutup & buka ulang terminal WSL (atau jalankan Docker Desktop). |
| `port is already allocated` (3000/5433–5435) | Hentikan proses/container lain yang memakai port itu, atau ubah mapping port di `docker-compose.yml`. |
| `bad interpreter: /bin/bash^M` | Repo ter-clone dengan line ending Windows: `sed -i 's/\r$//' scripts/*.sh`, atau clone ulang dari dalam WSL. |
| App terus "menunggu shard" | `docker compose ps` untuk memastikan container shard *healthy*; pastikan file env sesuai dengan shard yang dinyalakan. |
| Hasil benchmark naik-turun | Tutup aplikasi berat lain, jalankan ulang, lihat tips di `docs/BENCHMARK.md`. |

## Teknologi

Node.js 22, Express 4, node-postgres, PostgreSQL 16 (`PREPARE TRANSACTION`),
Docker Compose, autocannon.
