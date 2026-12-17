// SIAKAD Terdistribusi - API server (Express).
// Endpoint /customers dan /products adalah alias dari /mahasiswa dan
// /matakuliah agar perintah benchmark pada soal bisa dipakai apa adanya.

const path = require('path');
const express = require('express');
const cfg = require('./config');
const db = require('./shards');
const { TwoPC } = require('./twopc');
const { ensureSeeded } = require('./seed');
const { HttpError, ShardUnavailableError } = require('./errors');
const { TAHUN_AKTIF } = require('./seed-data');

const app = express();
app.use(express.json());
app.set('etag', false);
app.disable('x-powered-by');
// Tampilan web (HTML/CSS/JS statis) disajikan dari folder public/ di alamat '/'.
app.use(express.static(path.join(__dirname, '..', 'public')));

const tpc = new TwoPC(db, cfg.twopcLog);
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const MAX_SKS = 24;

function posInt(v, name) {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `${name} harus bilangan bulat positif`);
  return n;
}
function optInt(v, def = null) {
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new HttpError(400, `parameter tidak valid: ${v}`);
  return n;
}
const failedNames = (failed) => failed.map((f) => f.name);

// ---------------------------------------------------------------- info
app.get('/api/info', (req, res) => {
  res.json({
    app: 'SIAKAD Terdistribusi',
    shard_count: db.N,
    shards: db.shards.map((s) => ({ name: s.name, host: s.host })),
    endpoints: [
      'GET  /health',
      'GET  /mahasiswa/:id            (alias /customers/:id)  -> single-shard',
      'GET  /mahasiswa                (alias /customers)      -> scatter-gather',
      'GET  /mahasiswa/:id/krs                                -> single-shard + join tabel replika',
      'POST /mahasiswa',
      'GET  /matakuliah               (alias /products)       -> tabel tereplikasi',
      'POST /matakuliah                                       -> write-all via 2PC',
      'GET  /kelas, /kelas/:id',
      'POST /krs                                              -> transaksi lintas shard (2PC)',
      'DELETE /krs/:mahasiswaId/:kelasId                      -> drop mata kuliah (2PC)',
      'GET  /stats/prodi                                      -> agregasi lintas shard',
      'GET  /stats/top-ipk?n=10                               -> top-N lintas shard',
      'GET  /stats/sebaran-nilai                              -> agregasi lintas shard',
      'GET  /admin/2pc, POST /admin/2pc/recover',
    ],
  });
});

app.get('/health', ah(async (req, res) => {
  const shards = await db.health();
  const up = shards.filter((s) => s.status === 'UP').length;
  res.status(up === db.N ? 200 : 207).json({ shard_count: db.N, up, shards });
}));

// ---------------------------------------------------------------- mahasiswa
const SELECT_MHS = `
  SELECT m.id, m.nim, m.nama, m.email, m.angkatan, m.ipk, m.status, m.prodi_id, p.nama AS prodi
  FROM mahasiswa m JOIN prodi p ON p.id = m.prodi_id`;

// Query satu shard: kunci shard diketahui -> langsung ke shard pemilik.
app.get(['/mahasiswa/:id', '/customers/:id'], ah(async (req, res) => {
  const id = posInt(req.params.id, 'id');
  const s = db.shardOf(id);
  const { rows } = await db.query(s, `${SELECT_MHS} WHERE m.id = $1`, [id]);
  if (!rows.length) throw new HttpError(404, 'Mahasiswa tidak ditemukan', { shard: db.name(s) });
  res.json({ meta: { strategy: 'single-shard', shard: db.name(s) }, data: rows[0] });
}));

// Scatter-gather: tiap shard mengembalikan (offset+limit) baris terurut,
// koordinator melakukan merge, sort, lalu memotong sesuai halaman.
app.get(['/mahasiswa', '/customers'], ah(async (req, res) => {
  const limit = Math.min(optInt(req.query.limit, 20) || 20, 100);
  const offset = optInt(req.query.offset, 0);
  const prodi = optInt(req.query.prodi_id);
  const angkatan = optInt(req.query.angkatan);
  const partial = req.query.partial !== 'false'; // default: kembalikan hasil parsial bila ada shard mati
  const { results, failed } = await db.scatter(
    `${SELECT_MHS}
     WHERE ($1::int IS NULL OR m.prodi_id = $1) AND ($2::int IS NULL OR m.angkatan = $2)
     ORDER BY m.id LIMIT $3`,
    [prodi, angkatan, offset + limit],
    { partial }
  );
  const data = results.flatMap((r) => r.rows.map((x) => ({ ...x, shard: r.name }))).sort((a, b) => a.id - b.id).slice(offset, offset + limit);
  if (failed.length) res.set('X-Partial-Result', 'true');
  res.json({
    meta: { strategy: 'scatter-gather', shards_queried: db.N, shards_failed: failedNames(failed), partial: failed.length > 0, limit, offset },
    data,
  });
}));

app.get('/mahasiswa/:id/krs', ah(async (req, res) => {
  const id = posInt(req.params.id, 'id');
  const s = db.shardOf(id);
  // krs co-located dengan mahasiswa, matakuliah tereplikasi -> JOIN lokal di satu shard.
  const { rows } = await db.query(
    s,
    `SELECT k.id, k.kelas_id, k.tahun_ajaran, mk.kode, mk.nama AS matakuliah, mk.sks, k.nilai_huruf, k.nilai_angka
       FROM krs k JOIN matakuliah mk ON mk.id = k.matakuliah_id
      WHERE k.mahasiswa_id = $1 ORDER BY k.tahun_ajaran DESC, mk.kode`,
    [id]
  );
  const aktif = rows.filter((r) => r.tahun_ajaran === TAHUN_AKTIF);
  res.json({
    meta: { strategy: 'single-shard (co-located + join tabel replika)', shard: db.name(s) },
    total_sks_aktif: aktif.reduce((a, r) => a + r.sks, 0),
    data: rows,
  });
}));

let rrInsert = 0;
app.post('/mahasiswa', ah(async (req, res) => {
  const { nim, nama, email, prodi_id, angkatan } = req.body || {};
  if (!nim || !nama || !email || !prodi_id || !angkatan) throw new HttpError(400, 'nim, nama, email, prodi_id, angkatan wajib diisi');
  // Penempatan round-robin; sequence per shard menjamin id % N == indeks shard.
  // Bila shard terpilih mati, coba shard berikutnya (insert entitas baru tetap tersedia).
  const start = rrInsert++ % db.N;
  for (let k = 0; k < db.N; k++) {
    const s = (start + k) % db.N;
    try {
      const { rows } = await db.query(
        s,
        `INSERT INTO mahasiswa (nim, nama, email, prodi_id, angkatan) VALUES ($1,$2,$3,$4,$5)
         RETURNING id, nim, nama, email, prodi_id, angkatan, ipk, status`,
        [nim, nama, email, prodi_id, angkatan]
      );
      return res.status(201).json({ meta: { shard: db.name(s), routing_check: db.shardOf(rows[0].id) === s }, data: rows[0] });
    } catch (e) {
      if (e.code === '23505') throw new HttpError(409, 'NIM sudah terdaftar di shard ini');
      if (e.code === '23503') throw new HttpError(400, 'prodi_id tidak dikenal');
      if (!(e instanceof ShardUnavailableError)) throw e;
    }
  }
  throw new HttpError(503, 'Tidak ada shard yang tersedia untuk insert');
}));

// ---------------------------------------------------------------- matakuliah (replikasi)
app.get(['/matakuliah', '/products'], ah(async (req, res) => {
  const r = await db.replicaRead(
    `SELECT mk.id, mk.kode, mk.nama, mk.sks, mk.semester, mk.prodi_id, p.nama AS prodi
       FROM matakuliah mk LEFT JOIN prodi p ON p.id = mk.prodi_id ORDER BY mk.id`
  );
  res.json({ meta: { strategy: 'replicated-read', served_by: r.name, failovers: r.failovers }, data: r.rows });
}));

// Write-all: tabel tereplikasi harus identik -> insert ke semua shard dengan 2PC.
app.post('/matakuliah', ah(async (req, res) => {
  const { kode, nama, sks, semester, prodi_id = null } = req.body || {};
  if (!kode || !nama || !sks || !semester) throw new HttpError(400, 'kode, nama, sks, semester wajib diisi');
  const steps = [];
  db.shards.forEach((s) => {
    steps.push({
      shard: s.index,
      run: async (c, ctx) => {
        // Semua penulis mengunci shard1 lebih dulu -> id dialokasikan secara serial.
        await c.query('LOCK TABLE matakuliah IN SHARE ROW EXCLUSIVE MODE');
        if (ctx.id === undefined) {
          const r = await c.query('SELECT COALESCE(MAX(id), 0) + 1 AS id FROM matakuliah');
          ctx.id = r.rows[0].id;
        }
        try {
          await c.query('INSERT INTO matakuliah (id, kode, nama, sks, semester, prodi_id) VALUES ($1,$2,$3,$4,$5,$6)',
            [ctx.id, kode, nama, sks, semester, prodi_id]);
        } catch (e) {
          if (e.code === '23505') throw new HttpError(409, `Kode mata kuliah ${kode} sudah ada`);
          throw e;
        }
        ctx.result = { id: ctx.id, kode, nama, sks, semester, prodi_id };
      },
    });
  });
  const out = await tpc.execute('replicate_matakuliah', steps, { simulate: req.query.simulate });
  res.status(201).json(out);
}));

// ---------------------------------------------------------------- kelas
const SELECT_KELAS = `
  SELECT k.id, k.nama_kelas, k.tahun_ajaran, k.semester, k.kuota, k.terisi,
         mk.kode, mk.nama AS matakuliah, mk.sks, d.nama AS dosen
    FROM kelas k JOIN matakuliah mk ON mk.id = k.matakuliah_id LEFT JOIN dosen d ON d.id = k.dosen_id`;

app.get('/kelas/:id', ah(async (req, res) => {
  const id = posInt(req.params.id, 'id');
  const s = db.shardOf(id);
  const { rows } = await db.query(s, `${SELECT_KELAS} WHERE k.id = $1`, [id]);
  if (!rows.length) throw new HttpError(404, 'Kelas tidak ditemukan');
  res.json({ meta: { strategy: 'single-shard', shard: db.name(s) }, data: rows[0] });
}));

app.get('/kelas', ah(async (req, res) => {
  const { results, failed } = await db.scatter(`${SELECT_KELAS} ORDER BY k.id`, [], { partial: req.query.partial !== 'false' });
  const data = results.flatMap((r) => r.rows.map((x) => ({ ...x, shard: r.name }))).sort((a, b) => a.id - b.id);
  res.json({ meta: { strategy: 'scatter-gather', shards_failed: failedNames(failed) }, data });
}));

// ---------------------------------------------------------------- KRS (transaksi lintas shard)
// Mengambil kelas = (1) tambah 'terisi' di shard pemilik kelas  +
//                   (2) insert baris KRS di shard pemilik mahasiswa.
// Keduanya harus atomik: tidak boleh kuota terpakai tanpa KRS, atau sebaliknya.
app.post('/krs', ah(async (req, res) => {
  const mahasiswaId = posInt(req.body && req.body.mahasiswa_id, 'mahasiswa_id');
  const kelasId = posInt(req.body && req.body.kelas_id, 'kelas_id');
  const sm = db.shardOf(mahasiswaId);
  const sk = db.shardOf(kelasId);

  const steps = [
    {
      shard: sk,
      run: async (c, ctx) => {
        const r = await c.query(
          `UPDATE kelas SET terisi = terisi + 1 WHERE id = $1 AND terisi < kuota
           RETURNING matakuliah_id, tahun_ajaran, kuota, terisi`,
          [kelasId]
        );
        if (!r.rowCount) {
          const ada = await c.query('SELECT kuota, terisi FROM kelas WHERE id = $1', [kelasId]);
          if (!ada.rowCount) throw new HttpError(404, 'Kelas tidak ditemukan');
          throw new HttpError(409, `Kelas penuh (${ada.rows[0].terisi}/${ada.rows[0].kuota})`);
        }
        ctx.kelas = r.rows[0];
      },
    },
    {
      shard: sm,
      run: async (c, ctx) => {
        const m = await c.query('SELECT status FROM mahasiswa WHERE id = $1 FOR UPDATE', [mahasiswaId]);
        if (!m.rowCount) throw new HttpError(404, 'Mahasiswa tidak ditemukan');
        if (m.rows[0].status !== 'aktif') throw new HttpError(422, `Mahasiswa berstatus ${m.rows[0].status}, tidak bisa KRS`);
        // Batas SKS: JOIN lokal krs (co-located) x matakuliah (replika).
        const sks = await c.query(
          `SELECT COALESCE(SUM(mk.sks),0) AS total,
                  (SELECT sks FROM matakuliah WHERE id = $2) AS baru
             FROM krs k JOIN matakuliah mk ON mk.id = k.matakuliah_id
            WHERE k.mahasiswa_id = $1 AND k.tahun_ajaran = $3`,
          [mahasiswaId, ctx.kelas.matakuliah_id, ctx.kelas.tahun_ajaran]
        );
        const { total, baru } = sks.rows[0];
        if (total + baru > MAX_SKS) throw new HttpError(422, `Melebihi batas ${MAX_SKS} SKS (sekarang ${total}, tambah ${baru})`);
        try {
          const ins = await c.query(
            `INSERT INTO krs (mahasiswa_id, kelas_id, matakuliah_id, tahun_ajaran) VALUES ($1,$2,$3,$4) RETURNING id`,
            [mahasiswaId, kelasId, ctx.kelas.matakuliah_id, ctx.kelas.tahun_ajaran]
          );
          ctx.result = { krs_id: ins.rows[0].id, mahasiswa_id: mahasiswaId, kelas_id: kelasId,
            kelas_terisi: `${ctx.kelas.terisi}/${ctx.kelas.kuota}`, total_sks: total + baru };
        } catch (e) {
          if (e.code === '23505') throw new HttpError(409, 'Mata kuliah ini sudah diambil pada tahun ajaran yang sama');
          throw e;
        }
      },
    },
  ];
  const out = await tpc.execute('ambil_krs', steps, { simulate: req.query.simulate, delayCommitMs: req.query.delay_commit_ms });
  res.status(out.state === 'COMMITTED' ? 201 : 202).json({
    ...out,
    routing: { mahasiswa: db.name(sm), kelas: db.name(sk), lintas_shard: sm !== sk },
  });
}));

app.delete('/krs/:mahasiswaId/:kelasId', ah(async (req, res) => {
  const mahasiswaId = posInt(req.params.mahasiswaId, 'mahasiswaId');
  const kelasId = posInt(req.params.kelasId, 'kelasId');
  const sm = db.shardOf(mahasiswaId);
  const sk = db.shardOf(kelasId);
  const steps = [
    {
      shard: sm,
      run: async (c, ctx) => {
        const r = await c.query('DELETE FROM krs WHERE mahasiswa_id = $1 AND kelas_id = $2 AND nilai_huruf IS NULL RETURNING id',
          [mahasiswaId, kelasId]);
        if (!r.rowCount) throw new HttpError(404, 'KRS tidak ditemukan (atau sudah bernilai)');
        ctx.result = { dihapus_krs_id: r.rows[0].id };
      },
    },
    {
      shard: sk,
      run: async (c) => {
        const r = await c.query('UPDATE kelas SET terisi = terisi - 1 WHERE id = $1 AND terisi > 0', [kelasId]);
        if (!r.rowCount) throw new HttpError(409, 'Counter kelas tidak konsisten');
      },
    },
  ];
  const out = await tpc.execute('drop_krs', steps, { simulate: req.query.simulate });
  res.json({ ...out, routing: { mahasiswa: db.name(sm), kelas: db.name(sk), lintas_shard: sm !== sk } });
}));

// ---------------------------------------------------------------- agregasi lintas shard
// Default STRICT (503 bila ada shard mati) karena agregat parsial menyesatkan;
// tambahkan ?partial=true untuk menerima hasil parsial.
app.get('/stats/prodi', ah(async (req, res) => {
  const { results, failed } = await db.scatter(
    `SELECT p.id AS prodi_id, p.nama AS prodi, COUNT(m.id) AS jumlah, COALESCE(SUM(m.ipk),0) AS sum_ipk,
            MIN(m.ipk) AS min_ipk, MAX(m.ipk) AS max_ipk,
            COUNT(m.id) FILTER (WHERE m.status = 'aktif') AS aktif
       FROM prodi p LEFT JOIN mahasiswa m ON m.prodi_id = p.id
      GROUP BY p.id, p.nama`,
    [],
    { partial: req.query.partial === 'true' }
  );
  // Gabungkan agregat parsial: COUNT dan SUM dijumlahkan, AVG = SUM/COUNT (bukan rata-rata dari rata-rata).
  const acc = new Map();
  for (const r of results) {
    for (const x of r.rows) {
      const a = acc.get(x.prodi_id) || { prodi_id: x.prodi_id, prodi: x.prodi, jumlah: 0, aktif: 0, sum_ipk: 0, min_ipk: null, max_ipk: null, per_shard: {} };
      a.jumlah += x.jumlah;
      a.aktif += x.aktif;
      a.sum_ipk += x.sum_ipk;
      if (x.min_ipk !== null) a.min_ipk = a.min_ipk === null ? x.min_ipk : Math.min(a.min_ipk, x.min_ipk);
      if (x.max_ipk !== null) a.max_ipk = a.max_ipk === null ? x.max_ipk : Math.max(a.max_ipk, x.max_ipk);
      a.per_shard[r.name] = x.jumlah;
      acc.set(x.prodi_id, a);
    }
  }
  const data = [...acc.values()]
    .sort((a, b) => a.prodi_id - b.prodi_id)
    .map(({ sum_ipk, ...a }) => ({ ...a, rata_ipk: a.jumlah ? Math.round((sum_ipk / a.jumlah) * 100) / 100 : null }));
  const total = data.reduce((s, x) => s + x.jumlah, 0);
  res.json({ meta: { strategy: 'scatter-gather + merge agregat', shards_failed: failedNames(failed), partial: failed.length > 0 }, total_mahasiswa: total, data });
}));

app.get('/stats/top-ipk', ah(async (req, res) => {
  const n = Math.min(optInt(req.query.n, 10) || 10, 100);
  const { results, failed } = await db.scatter(`${SELECT_MHS} ORDER BY m.ipk DESC, m.id LIMIT $1`, [n], { partial: req.query.partial === 'true' });
  const data = results.flatMap((r) => r.rows.map((x) => ({ ...x, shard: r.name })))
    .sort((a, b) => b.ipk - a.ipk || a.id - b.id).slice(0, n);
  res.json({ meta: { strategy: 'scatter-gather top-N (tiap shard LIMIT n, lalu merge)', shards_failed: failedNames(failed) }, data });
}));

app.get('/stats/sebaran-nilai', ah(async (req, res) => {
  const { results, failed } = await db.scatter(
    `SELECT nilai_huruf, COUNT(*) AS jumlah FROM krs WHERE nilai_huruf IS NOT NULL GROUP BY nilai_huruf`, [],
    { partial: req.query.partial === 'true' }
  );
  const acc = {};
  for (const r of results) for (const x of r.rows) acc[x.nilai_huruf] = (acc[x.nilai_huruf] || 0) + x.jumlah;
  const order = ['A', 'AB', 'B', 'BC', 'C', 'D', 'E'];
  res.json({ meta: { strategy: 'scatter-gather + SUM', shards_failed: failedNames(failed) },
    data: order.filter((h) => acc[h]).map((h) => ({ nilai: h, jumlah: acc[h] })) });
}));

// ---------------------------------------------------------------- admin 2PC
app.get('/admin/2pc', ah(async (req, res) => {
  res.json({ prepared_transactions: await tpc.preparedPerShard(), log_tail: tpc.tail(Number(req.query.n || 30)) });
}));
app.post('/admin/2pc/recover', ah(async (req, res) => {
  res.json({ recovered: await tpc.recover({ force: req.query.force === 'true' }) });
}));

// Reset data ke kondisi awal (dipakai skrip uji). Hanya untuk lingkungan praktikum.
app.post('/admin/reseed', ah(async (req, res) => {
  if (req.query.confirm !== 'yes') throw new HttpError(400, 'Tambahkan ?confirm=yes untuk menghapus dan mengisi ulang semua shard');
  await ensureSeeded(db, { force: true });
  res.json({ ok: true, shard_count: db.N });
}));

// ---------------------------------------------------------------- error handler
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500 && !(err instanceof HttpError)) console.error(err);
  res.status(status).json({ error: err.message, ...(err.extra || {}) });
});

// ---------------------------------------------------------------- startup
(async () => {
  console.log(`[startup] ${db.N} shard: ${db.shards.map((s) => `${s.name}=${s.host}`).join(', ')}`);
  await db.waitForShards();
  await ensureSeeded(db);
  const rec = await tpc.recover({ force: true }); // selesaikan transaksi in-doubt sisa crash sebelumnya
  if (rec.some((r) => r.gid)) console.log(`[startup] ${rec.filter((r) => r.gid).length} transaksi in-doubt diselesaikan`);
  setInterval(() => tpc.recover().catch((e) => console.error('[2pc] recovery gagal:', e.message)), cfg.recoveryIntervalMs).unref();
  app.listen(cfg.port, () => console.log(`[startup] SIAKAD Terdistribusi siap di http://localhost:${cfg.port}`));
})().catch((e) => {
  console.error('[startup] gagal:', e);
  process.exit(1);
});
