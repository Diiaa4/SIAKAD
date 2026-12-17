# Arsitektur, Fragmentasi, dan Alokasi

## 1. Gambaran umum

```
                    ┌──────────────────────────────────────────┐
  client /          │  siakad-app (Node.js + Express)          │
  autocannon ──────►│  - router shard   (id % N)               │
  :3000             │  - scatter-gather + merge agregat        │
                    │  - koordinator 2PC + log keputusan (WAL) │
                    │  - recovery in-doubt (startup + 10 s)    │
                    └───────┬───────────────┬───────────────┬──┘
                            │               │               │
                 ┌──────────▼───┐  ┌────────▼─────┐  ┌──────▼───────┐
                 │ shard1 (PG16)│  │ shard2 (PG16)│  │ shard3 (PG16)│
                 │ id % 3 == 0  │  │ id % 3 == 1  │  │ id % 3 == 2  │
                 │ + replika    │  │ + replika    │  │ + replika    │
                 └──────────────┘  └──────────────┘  └──────────────┘
```

Setiap shard adalah instance PostgreSQL 16 mandiri (container terpisah) dengan
skema yang sama. Aplikasi adalah satu-satunya komponen yang tahu letak data
(*application-level sharding*). `max_prepared_transactions=100` diaktifkan agar
shard bisa menjadi peserta 2PC (`PREPARE TRANSACTION`).

## 2. Skema domain (SIAKAD)

| Tabel | Isi | Jumlah baris (seed) | Jenis |
|---|---|---:|---|
| `prodi` | program studi | 5 | **Replikasi penuh** |
| `dosen` | dosen pengampu | 30 | **Replikasi penuh** |
| `matakuliah` | katalog mata kuliah | 42 | **Replikasi penuh** |
| `mahasiswa` | data mahasiswa + IPK | 3.000 | **Fragmentasi horizontal**, kunci `id` |
| `krs` | kartu rencana studi + nilai | ±23.500 | **Fragmentasi horizontal turunan**, kunci `mahasiswa_id` |
| `kelas` | kelas yang dibuka + kuota/terisi | 126 | **Fragmentasi horizontal**, kunci `id` |

Data di-generate secara deterministik (PRNG ber-seed), sehingga konfigurasi
1, 2, dan 3 shard memuat data logis yang identik — syarat agar benchmark adil.

## 3. Strategi fragmentasi dan justifikasinya

### 3.1 `mahasiswa` — horizontal, hash `id % N`

* **Pola akses dominan**: portal mahasiswa membuka profil/KRS berdasarkan id
  mahasiswa → query hampir selalu punya kunci shard → cukup ke satu shard.
* **Tabel terbesar dan terus tumbuh** setiap angkatan baru, jadi tabel inilah
  yang perlu dibagi.
* **Hash, bukan range**: fragmentasi *range* berdasarkan angkatan akan
  membuat shard angkatan terbaru menjadi *hot spot* (mahasiswa baru paling
  aktif di masa KRS). Fragmentasi berdasarkan `prodi_id` juga ditolak karena
  ukuran prodi tidak seimbang (551–647 mahasiswa) dan jumlah prodi (5) tidak
  habis dibagi jumlah shard. Hash modulo memberi distribusi merata — terbukti
  1000/1000/1000 baris pada 3 shard (`GET /health`).
* **Id baru tetap konsisten dengan routing**: tiap shard memakai sequence
  `START i INCREMENT N`, sehingga shard *i* hanya membagikan id dengan
  `id % N == i`. Mahasiswa baru ditempatkan round-robin ke shard yang hidup.

### 3.2 `krs` — horizontal turunan (co-location) dengan `mahasiswa`

* Kunci shard `krs.mahasiswa_id`, jadi seluruh KRS seorang mahasiswa berada di
  shard yang sama dengan baris mahasiswanya (*derived horizontal fragmentation*).
* Dampaknya: lihat KRS, cek batas 24 SKS, dan hitung IPK adalah **query satu
  shard** dengan JOIN lokal `mahasiswa ⋈ krs ⋈ matakuliah`, tanpa join lintas jaringan.

### 3.3 `kelas` — horizontal, hash `id % N`

* Kolom `terisi` pada kelas adalah *hot row* saat "perang KRS". Menyebar kelas
  ke beberapa shard membagi beban tulis counter ini.
* Konsekuensinya: mahasiswa dan kelas yang diambilnya bisa berada di shard
  berbeda, sehingga pengambilan KRS menjadi **transaksi lintas shard** —
  diselesaikan dengan 2PC (bagian 5). Ini dipilih secara sadar sebagai kasus
  transaksi terdistribusi yang realistis.
* Alternatif yang ditolak: mereplikasi `kelas` ke semua shard membuat setiap
  pengambilan KRS menjadi *write-all* ke N shard (lebih mahal daripada 2PC ke
  2 shard) dan memperbesar kontensi.

### 3.4 `prodi`, `dosen`, `matakuliah` — replikasi penuh

* Kecil (puluhan baris), jarang berubah, tetapi dibutuhkan di hampir setiap
  JOIN (nama prodi pada profil, SKS pada KRS, nama mata kuliah pada transkrip).
* Dengan salinan di setiap shard, semua JOIN tetap lokal.
* Penulisan (jarang) dilakukan *write-all* secara sinkron dengan 2PC, sehingga
  semua salinan identik. Pembacaan dilayani satu replika (round-robin) dengan
  failover ke replika lain bila shard mati.

### 3.5 Syarat kebenaran fragmentasi

* **Kelengkapan**: setiap baris masuk ke tepat satu fragmen karena `id % N`
  terdefinisi untuk semua id.
* **Rekonstruksi**: tabel global = `UNION ALL` dari semua fragmen (itulah yang
  dilakukan scatter-gather).
* **Disjoint**: `id % N` menghasilkan satu nilai, sehingga fragmen tidak beririsan.

## 4. Alokasi (3 shard)

| Shard | mahasiswa | krs | kelas | prodi / dosen / matakuliah |
|---|---|---|---|---|
| shard1 | `id % 3 = 0` (1000) | milik mahasiswa shard1 | `id % 3 = 0` (42) | salinan penuh |
| shard2 | `id % 3 = 1` (1000) | milik mahasiswa shard2 | `id % 3 = 1` (42) | salinan penuh |
| shard3 | `id % 3 = 2` (1000) | milik mahasiswa shard3 | `id % 3 = 2` (42) | salinan penuh |

Konfigurasi 1 dan 2 shard memakai fungsi yang sama dengan N=1 atau N=2. Saat
jumlah shard berubah, aplikasi mendeteksi perbedaan pada tabel `cluster_meta`
dan melakukan *re-seed* agar data sesuai fungsi routing yang baru.

**Keterbatasan yang disadari**: hash modulo membuat *resharding* memindahkan
sebagian besar baris. Perbaikan untuk sistem produksi: *consistent hashing*
atau tabel pemetaan *virtual bucket → shard* (mis. 1024 bucket) sehingga
penambahan shard hanya memindahkan sebagian bucket.

## 5. Pola query

| Pola | Endpoint | Cara kerja |
|---|---|---|
| Satu shard | `GET /mahasiswa/:id`, `GET /mahasiswa/:id/krs`, `GET /kelas/:id` | `shard = id % N`, satu query |
| Scatter-gather | `GET /mahasiswa` | query paralel ke semua shard dengan `ORDER BY id LIMIT offset+limit`, lalu merge-sort dan potong halaman di koordinator |
| Agregasi lintas shard | `GET /stats/prodi` | tiap shard menghitung `COUNT`, `SUM(ipk)`, `MIN`, `MAX` per prodi; koordinator menjumlahkan COUNT/SUM dan menghitung `AVG = ΣSUM / ΣCOUNT` (bukan rata-rata dari rata-rata) |
| Top-N lintas shard | `GET /stats/top-ipk` | tiap shard `ORDER BY ipk DESC LIMIT n`, merge, ambil n teratas |
| Agregasi distribusi | `GET /stats/sebaran-nilai` | `COUNT` per nilai huruf di tiap shard, lalu dijumlahkan |
| Baca replika | `GET /matakuliah` | satu replika, round-robin + failover |

## 6. Transaksi lintas shard: Two-Phase Commit

### Kasus: mengambil kelas (`POST /krs`)

Dua perubahan yang harus atomik:
1. `UPDATE kelas SET terisi = terisi + 1 WHERE id=? AND terisi < kuota` — di shard pemilik kelas.
2. `INSERT INTO krs ...` (setelah cek status mahasiswa dan batas 24 SKS) — di shard pemilik mahasiswa.

Tanpa atomisitas, bisa terjadi kuota terpakai tanpa KRS (kursi "hantu") atau
KRS tanpa kuota (*overbooking*). Drop mata kuliah (`DELETE /krs/...`) memakai
mekanisme yang sama secara terbalik. Bila kedua baris kebetulan berada di
shard yang sama, koordinator otomatis memakai transaksi lokal biasa (1PC).

### Protokol

```
Koordinator                  shard kelas            shard mahasiswa
   │ log BEGIN                    │                       │
   │── BEGIN; UPDATE kelas ──────►│                       │
   │── BEGIN; cek SKS; INSERT krs ───────────────────────►│
   │── PREPARE TRANSACTION gid ──►│  (vote YES)           │
   │── PREPARE TRANSACTION gid ──────────────────────────►│ (vote YES)
   │ log COMMIT  (fsync)  ◄── titik komit global
   │── COMMIT PREPARED gid ──────►│                       │
   │── COMMIT PREPARED gid ──────────────────────────────►│
   │ log DONE
```

### Penanganan kegagalan

| Kegagalan | Penanganan | Diuji di |
|---|---|---|
| Aturan bisnis gagal (kelas penuh, sudah ambil, mahasiswa cuti, > 24 SKS) | ROLLBACK di semua peserta, HTTP 409/422 | A3 |
| Peserta gagal saat PREPARE (vote NO) | log ABORT, `ROLLBACK` / `ROLLBACK PREPARED` di peserta lain | B1 |
| Koordinator crash setelah PREPARE, sebelum keputusan | transaksi *in-doubt*; recovery menemukannya di `pg_prepared_xacts`, log tidak berisi COMMIT → **presumed abort** → `ROLLBACK PREPARED` | B2 |
| Koordinator crash setelah keputusan COMMIT | recovery membaca log → `COMMIT PREPARED` | B3, B4 |
| Shard peserta mati di fase 2 | respons `COMMIT_PENDING` (HTTP 202); transaksi prepared selamat dari restart PostgreSQL; recovery berkala meng-COMMIT setelah shard hidup | B5 |
| Shard mati sebelum transaksi dimulai | circuit breaker → HTTP 503, transaksi tidak dimulai | C6 |

Recovery berjalan saat aplikasi start dan setiap 10 detik (hanya transaksi
prepared yang berumur > 5 detik dan tidak sedang aktif), serta bisa dipicu
manual lewat `POST /admin/2pc/recover?force=true`.

Log koordinator (`/app/data/2pc-log.jsonl`) disimpan di volume Docker agar
selamat dari restart container — ini *write-ahead log* keputusan 2PC.

### Mengapa 2PC, bukan Saga

* Transaksi KRS pendek (2 baris di 2 shard) dan PostgreSQL mendukung
  `PREPARE TRANSACTION` secara native.
* Kuota kelas membutuhkan isolasi: dengan Saga, langkah "kuota terpakai" sudah
  terlihat oleh mahasiswa lain sebelum KRS tercatat, dan bila langkah kedua
  gagal diperlukan kompensasi; pengguna bisa melihat kelas "penuh" padahal
  kursinya akan dikembalikan.
* Harga yang dibayar 2PC: **blocking**. Selama transaksi *in-doubt*, baris
  kelas tetap terkunci; transaksi lain pada kelas yang sama menunggu hingga
  `statement_timeout` (5 s) lalu gagal dengan HTTP 504. Ini ditunjukkan di uji B2.

## 7. Analisis CAP / PACELC per fitur

PACELC: saat **P**artisi, pilih **A**vailability atau **C**onsistency;
**E**lse (normal), pilih **L**atency atau **C**onsistency.

| Fitur | Endpoint | Saat partisi (P → A/C) | Kondisi normal (E → L/C) | Kelas | Alasan |
|---|---|---|---|---|---|
| Profil mahasiswa | `GET /mahasiswa/:id` | **C** — kunci di shard mati → 503 | **C** (dan latensi rendah) | PC/EC | Data hanya ada di satu shard tanpa replika; tidak pernah mengembalikan data basi. Latensi tetap rendah karena hanya 1 hop. |
| KRS & transkrip | `GET /mahasiswa/:id/krs` | **C** | **C** | PC/EC | Co-located dengan mahasiswa, sama seperti di atas. |
| Daftar mahasiswa | `GET /mahasiswa` | **A** — hasil parsial + `shards_failed`, header `X-Partial-Result` | **C** — menunggu semua shard, latensi = shard paling lambat | PA/EC | Untuk penelusuran daftar, data sebagian masih berguna asal ditandai. |
| Statistik / agregasi | `GET /stats/*` | **C** (default 503); **A** bila `?partial=true` | **C** | PC/EC (bisa dikonfigurasi PA) | Agregat parsial menyesatkan (mis. jumlah mahasiswa 2000 bukan 3000), jadi default strict. |
| Katalog mata kuliah | `GET /matakuliah` | **A** — failover ke replika lain | **L** — dibaca dari satu replika saja | PA/EL | Selama window fase 2 sebuah write-all, satu replika bisa sudah commit dan replika lain belum; dibaca dari satu replika demi latensi. Karena tulis memakai 2PC sinkron, jendela ketidakkonsistenan ini sangat singkat. |
| Tambah mata kuliah | `POST /matakuliah` | **C** — satu shard mati → write ditolak | **C** — 2PC ke N shard (latensi lebih tinggi) | PC/EC | Replika harus identik. |
| Ambil / drop KRS | `POST /krs`, `DELETE /krs` | **C** — shard peserta mati → abort 503; in-doubt memblokir | **C** — 2 round-trip + fsync log | PC/EC | Tidak boleh overbooking atau kursi hantu. Bila kedua baris di shard yang sama → 1PC, latensi lebih rendah. |
| Tambah mahasiswa | `POST /mahasiswa` | **A** — dialihkan ke shard yang hidup | **L** — tanpa koordinasi | PA/EL | Entitas baru tidak bergantung pada data lain; id tetap konsisten dengan routing berkat sequence per shard. |

Kesimpulan: sistem **tidak memilih satu sisi CAP secara global**. Operasi yang
menjaga invarian bisnis (kuota, katalog identik, agregat resmi) memilih
konsistensi; operasi baca/penelusuran dan pembuatan entitas baru memilih
ketersediaan.
