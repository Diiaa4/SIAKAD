// Seeder: membuat skema di tiap shard lalu mendistribusikan data.
//  - Tabel tereplikasi  -> disalin utuh ke semua shard.
//  - Tabel ter-shard    -> hanya baris dengan (kunci % N) == indeks shard.
//
// Dipanggil otomatis saat server start: seeding hanya dilakukan bila shard
// kosong ATAU jumlah shard berubah (mis. dari 3 shard ke 1 shard).
// Paksa ulang: `node src/seed.js --force`.

const cfg = require('./config');
const { ddl } = require('./schema');
const { generate } = require('./seed-data');

const SEED_VERSION = `v1-${cfg.seedMahasiswa}`;

async function needsSeed(db) {
  for (const s of db.shards) {
    try {
      const r = await db.query(s.index, 'SELECT shard_index, shard_count, seed_version FROM cluster_meta');
      const m = r.rows[0];
      if (!m || m.shard_index !== s.index || m.shard_count !== db.N || m.seed_version !== SEED_VERSION) return true;
    } catch (e) {
      if (e.code === '42P01') return true; // tabel belum ada
      throw e;
    }
  }
  return false;
}

async function bulkInsert(client, table, cols, types, rows) {
  if (!rows.length) return;
  const CHUNK = 5000;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const part = rows.slice(i, i + CHUNK);
    const arrays = cols.map((c) => part.map((r) => r[c]));
    const sel = cols.map((c, j) => `$${j + 1}::${types[j]}[]`).join(', ');
    await client.query(`INSERT INTO ${table} (${cols.join(', ')}) SELECT * FROM unnest(${sel})`, arrays);
  }
}

async function seedAll(db) {
  const t0 = Date.now();
  const data = generate(cfg.seedMahasiswa);
  const N = db.N;
  console.log(`[seed] ${data.mahasiswa.length} mahasiswa, ${data.krs.length} krs, ${data.kelas.length} kelas -> ${N} shard`);

  await Promise.all(
    db.shards.map(async (s) => {
      const i = s.index;
      const c = await db.connect(i);
      try {
        // Transaksi prepared yang tersisa memegang lock dan akan memblokir DROP TABLE.
        const prep = await c.query(
          "SELECT gid FROM pg_prepared_xacts WHERE database = current_database() AND gid LIKE 'siakad\\_%'"
        );
        for (const { gid } of prep.rows) await c.query(`ROLLBACK PREPARED '${gid}'`);

        await c.query('BEGIN');
        await c.query(ddl());
        // replikasi penuh
        await bulkInsert(c, 'prodi', ['id', 'kode', 'nama', 'fakultas'], ['int', 'text', 'text', 'text'], data.prodi);
        await bulkInsert(c, 'dosen', ['id', 'nidn', 'nama', 'prodi_id'], ['int', 'text', 'text', 'int'], data.dosen);
        await bulkInsert(c, 'matakuliah', ['id', 'kode', 'nama', 'sks', 'semester', 'prodi_id'],
          ['int', 'text', 'text', 'int', 'int', 'int'], data.matakuliah);
        // fragmentasi horizontal
        const mine = (k) => k % N === i;
        await bulkInsert(c, 'mahasiswa', ['id', 'nim', 'nama', 'email', 'prodi_id', 'angkatan', 'ipk', 'status'],
          ['bigint', 'text', 'text', 'text', 'int', 'int', 'numeric', 'text'], data.mahasiswa.filter((m) => mine(m.id)));
        await bulkInsert(c, 'kelas', ['id', 'matakuliah_id', 'dosen_id', 'nama_kelas', 'tahun_ajaran', 'semester', 'kuota', 'terisi'],
          ['bigint', 'int', 'int', 'text', 'text', 'text', 'int', 'int'], data.kelas.filter((k) => mine(k.id)));
        await bulkInsert(c, 'krs', ['mahasiswa_id', 'kelas_id', 'matakuliah_id', 'tahun_ajaran', 'nilai_huruf', 'nilai_angka'],
          ['bigint', 'bigint', 'int', 'text', 'text', 'numeric'], data.krs.filter((k) => mine(k.mahasiswa_id)));

        // Sequence per shard: shard i hanya membagikan id dengan id % N == i,
        // sehingga mahasiswa baru tetap konsisten dengan fungsi routing.
        const maxId = data.mahasiswa.length;
        let start = maxId + 1;
        while (start % N !== i) start++;
        await c.query(`ALTER SEQUENCE mahasiswa_id_seq INCREMENT BY ${N} RESTART WITH ${start}`);

        await c.query('INSERT INTO cluster_meta (shard_index, shard_count, seed_version) VALUES ($1, $2, $3)', [i, N, SEED_VERSION]);
        await c.query('COMMIT');
        await c.query('ANALYZE');
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        c.release();
      }
    })
  );
  console.log(`[seed] selesai dalam ${Date.now() - t0} ms`);
}

async function ensureSeeded(db, { force = false } = {}) {
  if (force || (await needsSeed(db))) {
    await seedAll(db);
    return true;
  }
  console.log('[seed] data sudah sesuai konfigurasi shard, seeding dilewati');
  return false;
}

module.exports = { ensureSeeded };

if (require.main === module) {
  const db = require('./shards');
  (async () => {
    await db.waitForShards();
    await ensureSeeded(db, { force: process.argv.includes('--force') });
    await Promise.all(db.shards.map((s) => s.pool.end()));
  })().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
