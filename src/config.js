// Konfigurasi aplikasi dibaca dari environment variable.
// SHARD_URLS = daftar connection string PostgreSQL dipisah koma.
// Jumlah URL = jumlah shard (1, 2, atau 3 untuk perbandingan benchmark).

const shardUrls = (process.env.SHARD_URLS || 'postgres://siakad:siakad@localhost:5433/siakad')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

module.exports = {
  shardUrls,
  port: Number(process.env.PORT || 3000),
  poolMax: Number(process.env.POOL_MAX || 10),
  // Jumlah mahasiswa yang di-generate saat seeding (data deterministik).
  seedMahasiswa: Number(process.env.SEED_MAHASISWA || 3000),
  // Log keputusan koordinator 2PC (write-ahead log, di-fsync).
  twopcLog: process.env.TWOPC_LOG || './data/2pc-log.jsonl',
  // Interval recovery otomatis transaksi in-doubt (ms).
  recoveryIntervalMs: Number(process.env.RECOVERY_INTERVAL_MS || 10000),
};
