// Lapisan akses shard: routing, scatter-gather, baca replika dengan failover,
// dan circuit breaker sederhana supaya shard yang mati tidak membuat setiap
// request menunggu timeout koneksi.

const { Pool, types } = require('pg');
const cfg = require('./config');
const { HttpError, ShardUnavailableError } = require('./errors');

// NUMERIC dan BIGINT dikembalikan sebagai number (bukan string).
types.setTypeParser(1700, (v) => (v === null ? null : parseFloat(v)));
types.setTypeParser(20, (v) => (v === null ? null : parseInt(v, 10)));

const BREAKER_MS = 2000;

const shards = cfg.shardUrls.map((url, i) => {
  const u = new URL(url);
  const pool = new Pool({
    connectionString: url,
    max: cfg.poolMax,
    connectionTimeoutMillis: 1500,
    idleTimeoutMillis: 10000,
    statement_timeout: 5000,
    query_timeout: 6000,
  });
  pool.on('error', () => {}); // koneksi idle putus (shard mati) jangan crash-kan proses
  return { index: i, name: `shard${i + 1}`, host: `${u.hostname}:${u.port || 5432}`, pool, downUntil: 0 };
});

const N = shards.length;

// Fungsi fragmentasi: hash modulo pada kunci shard.
function shardOf(key) {
  const k = Number(key);
  return ((k % N) + N) % N;
}

function isConnectionError(e) {
  const code = String((e && e.code) || '');
  if (code === '57014') return false; // statement timeout -> bukan shard mati
  if (/^(08|57P)/.test(code)) return true; // connection exception / admin shutdown
  if (/^[0-9A-DF-Z][0-9A-Z]{4}$/.test(code)) return false; // SQLSTATE lain = error query biasa
  return true; // ECONNREFUSED, ENOTFOUND, EAI_AGAIN, timeout koneksi, dll.
}

function markDown(s) {
  s.downUntil = Date.now() + BREAKER_MS;
}

function wrapErr(s, e) {
  if (e instanceof HttpError) return e;
  if (e && e.code === '57014') {
    return new HttpError(504, `Query timeout pada ${s.name} (kemungkinan menunggu lock milik transaksi in-doubt)`, {
      shard: s.name,
    });
  }
  if (isConnectionError(e)) {
    markDown(s);
    return new ShardUnavailableError(s, e);
  }
  return e;
}

function checkBreaker(s) {
  if (Date.now() < s.downUntil) throw new ShardUnavailableError(s, new Error('circuit breaker terbuka'));
}

async function query(i, sql, params) {
  const s = shards[i];
  checkBreaker(s);
  try {
    return await s.pool.query(sql, params);
  } catch (e) {
    throw wrapErr(s, e);
  }
}

// Koneksi khusus (untuk transaksi). Error dibungkus sama seperti query().
async function connect(i) {
  const s = shards[i];
  checkBreaker(s);
  let c;
  try {
    c = await s.pool.connect();
  } catch (e) {
    throw wrapErr(s, e);
  }
  let broken = false;
  return {
    shard: i,
    async query(sql, params) {
      try {
        return await c.query(sql, params);
      } catch (e) {
        const w = wrapErr(s, e);
        if (w instanceof ShardUnavailableError) broken = true;
        throw w;
      }
    },
    release(destroy = false) {
      c.release(destroy || broken ? true : undefined);
    },
  };
}

// Scatter-gather: kirim query yang sama ke semua shard secara paralel.
// partial=true -> shard yang gagal dilaporkan, hasil shard lain tetap dikembalikan.
async function scatter(sql, params, { partial = false } = {}) {
  const settled = await Promise.allSettled(shards.map((s) => query(s.index, sql, params)));
  const results = [];
  const failed = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') results.push({ shard: i, name: shards[i].name, rows: r.value.rows });
    else failed.push({ shard: i, name: shards[i].name, error: r.reason });
  });
  const hardError = failed.find((f) => !(f.error instanceof ShardUnavailableError));
  if (hardError) throw hardError.error;
  if (failed.length && (!partial || results.length === 0)) throw failed[0].error;
  return { results, failed };
}

// Baca tabel tereplikasi: round-robin antar shard, failover ke shard berikutnya.
let rr = 0;
async function replicaRead(sql, params) {
  const start = rr++ % N;
  for (let k = 0; k < N; k++) {
    const i = (start + k) % N;
    try {
      const r = await query(i, sql, params);
      return { rows: r.rows, shard: i, name: shards[i].name, failovers: k };
    } catch (e) {
      if (!(e instanceof ShardUnavailableError)) throw e;
    }
  }
  throw new HttpError(503, 'Semua replika tidak tersedia');
}

async function waitForShards(timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  for (const s of shards) {
    for (;;) {
      try {
        await s.pool.query('SELECT 1');
        s.downUntil = 0;
        break;
      } catch (e) {
        if (Date.now() > deadline) throw new Error(`Tidak bisa terhubung ke ${s.name} (${s.host}): ${e.message}`);
        console.log(`[startup] menunggu ${s.name} (${s.host}) ...`);
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }
}

async function health() {
  return Promise.all(
    shards.map(async (s) => {
      const t0 = Date.now();
      try {
        const r = await s.pool.query(
          `SELECT (SELECT count(*) FROM mahasiswa) AS mahasiswa,
                  (SELECT count(*) FROM kelas) AS kelas,
                  (SELECT count(*) FROM krs) AS krs,
                  (SELECT count(*) FROM matakuliah) AS matakuliah,
                  (SELECT count(*) FROM pg_prepared_xacts WHERE database = current_database()) AS prepared_xacts`
        );
        s.downUntil = 0;
        return { shard: s.name, host: s.host, status: 'UP', latency_ms: Date.now() - t0, rows: r.rows[0] };
      } catch (e) {
        return { shard: s.name, host: s.host, status: 'DOWN', error: e.message };
      }
    })
  );
}

module.exports = {
  shards,
  N,
  shardOf,
  name: (i) => shards[i].name,
  query,
  connect,
  scatter,
  replicaRead,
  waitForShards,
  health,
  wrapErr: (i, e) => wrapErr(shards[i], e),
};
