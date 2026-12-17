// Koordinator Two-Phase Commit (2PC) di atas PostgreSQL PREPARE TRANSACTION.
//
// Alur:
//   BEGIN di tiap shard peserta -> jalankan langkah-langkah (steps)
//   FASE 1 (voting) : PREPARE TRANSACTION '<gid>' di semua peserta
//   KEPUTUSAN       : tulis "COMMIT" ke log koordinator (fsync)  <-- titik komit
//   FASE 2          : COMMIT PREPARED '<gid>' di semua peserta
//
// Penanganan kegagalan:
//   - Peserta gagal sebelum/saat PREPARE  -> ABORT: ROLLBACK / ROLLBACK PREPARED.
//   - Koordinator crash sebelum keputusan -> recovery: presumed abort (ROLLBACK PREPARED).
//   - Koordinator crash setelah keputusan -> recovery: baca log, COMMIT PREPARED.
//   - Peserta mati saat fase 2            -> status COMMIT_PENDING, recovery berkala
//                                            meng-COMMIT begitu shard hidup lagi.
// Jika semua langkah hanya menyentuh satu shard, dipakai transaksi lokal (1PC).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { HttpError, ShardUnavailableError } = require('./errors');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class TwoPC {
  constructor(db, logPath) {
    this.db = db;
    this.logPath = logPath;
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    this.fd = fs.openSync(logPath, 'a');
    this.active = new Set();
    this.recovering = false;
  }

  log(rec) {
    fs.writeSync(this.fd, JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n');
    fs.fsyncSync(this.fd); // keputusan harus durable sebelum fase 2
  }

  readLog() {
    const map = new Map();
    let txt = '';
    try {
      txt = fs.readFileSync(this.logPath, 'utf8');
    } catch {
      return map;
    }
    for (const line of txt.split('\n')) {
      if (!line) continue;
      try {
        const r = JSON.parse(line);
        const prev = map.get(r.txid) || { history: [] };
        map.set(r.txid, { ...prev, ...r, history: [...prev.history, r.state] });
      } catch {
        /* baris rusak diabaikan */
      }
    }
    return map;
  }

  tail(n = 30) {
    try {
      return fs.readFileSync(this.logPath, 'utf8').trim().split('\n').filter(Boolean).slice(-n).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  }

  gid(txid, shard) {
    return `siakad_${txid}_${shard}`;
  }

  /**
   * steps: [{ shard, run: async (client, ctx) => {...} }] dieksekusi berurutan.
   * opts.simulate: 'fail_prepare' | 'crash_after_prepare' | 'crash_after_decision' | 'exit_after_decision'
   * opts.delayCommitMs: jeda antara keputusan dan fase 2 (untuk uji shard mati di fase 2).
   */
  async execute(name, steps, opts = {}) {
    const shards = [...new Set(steps.map((s) => s.shard))];
    const ctx = {};
    if (shards.length === 1) return this.local(shards[0], steps, ctx);

    const txid = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    const names = shards.map((s) => this.db.name(s));
    this.active.add(txid);
    this.log({ txid, name, state: 'BEGIN', shards: names });
    const clients = new Map();
    const prepared = [];

    try {
      // ---------- eksekusi + FASE 1 ----------
      try {
        for (const s of shards) {
          const c = await this.db.connect(s);
          clients.set(s, c);
          await c.query('BEGIN');
        }
        for (const st of steps) await st.run(clients.get(st.shard), ctx);

        const votes = await Promise.allSettled(
          shards.map(async (s, idx) => {
            if (opts.simulate === 'fail_prepare' && idx === shards.length - 1) {
              throw new HttpError(500, `Simulasi: ${this.db.name(s)} memberi vote NO pada fase PREPARE`);
            }
            await clients.get(s).query(`PREPARE TRANSACTION '${this.gid(txid, s)}'`);
            prepared.push(s);
          })
        );
        const no = votes.find((v) => v.status === 'rejected');
        if (no) throw no.reason;
      } catch (err) {
        // ---------- ABORT ----------
        this.log({ txid, state: 'ABORT', reason: err.message });
        for (const [s, c] of clients) {
          if (!prepared.includes(s)) await c.query('ROLLBACK').catch(() => (c.destroyOnRelease = true));
        }
        let clean = true;
        for (const s of prepared) {
          try {
            await this.db.query(s, `ROLLBACK PREPARED '${this.gid(txid, s)}'`);
          } catch {
            clean = false; // shard mati setelah PREPARE -> diselesaikan oleh recovery (presumed abort)
          }
        }
        if (clean) this.log({ txid, state: 'ABORTED' });
        err.extra = { ...(err.extra || {}), txid, protocol: '2PC', state: 'ABORTED', rollback_pending: !clean };
        throw err;
      } finally {
        for (const c of clients.values()) {
          try {
            c.release(!!c.destroyOnRelease);
          } catch {
            /* sudah dilepas */
          }
        }
      }

      // ---------- simulasi crash koordinator ----------
      if (opts.simulate === 'crash_after_prepare') {
        return { txid, protocol: '2PC', state: 'IN_DOUBT', shards: names,
          note: 'Simulasi koordinator crash SEBELUM keputusan dicatat. Recovery akan ROLLBACK (presumed abort).' };
      }

      this.log({ txid, state: 'COMMIT' }); // <-- TITIK KOMIT GLOBAL

      if (opts.simulate === 'crash_after_decision') {
        return { txid, protocol: '2PC', state: 'IN_DOUBT', shards: names, result: ctx.result,
          note: 'Simulasi koordinator crash SETELAH keputusan COMMIT dicatat. Recovery akan COMMIT PREPARED.' };
      }
      if (opts.simulate === 'exit_after_decision') {
        console.error(`[2pc] SIMULASI: proses koordinator dimatikan setelah keputusan COMMIT tx ${txid}`);
        process.exit(1);
      }
      if (opts.delayCommitMs) await sleep(Math.min(Number(opts.delayCommitMs), 30000));

      // ---------- FASE 2 ----------
      const res = await Promise.allSettled(shards.map((s) => this.db.query(s, `COMMIT PREPARED '${this.gid(txid, s)}'`)));
      const pending = shards.filter((s, i) => res[i].status === 'rejected');
      if (pending.length) {
        const pn = pending.map((s) => this.db.name(s));
        this.log({ txid, state: 'COMMIT_PENDING', pending: pn });
        return { txid, protocol: '2PC', state: 'COMMIT_PENDING', shards: names, pending: pn, result: ctx.result,
          note: 'Keputusan COMMIT sudah final; shard yang belum menerima COMMIT PREPARED akan diselesaikan otomatis oleh recovery.' };
      }
      this.log({ txid, state: 'DONE' });
      return { txid, protocol: '2PC', state: 'COMMITTED', shards: names, result: ctx.result };
    } finally {
      this.active.delete(txid);
    }
  }

  async local(shard, steps, ctx) {
    const c = await this.db.connect(shard);
    try {
      await c.query('BEGIN');
      for (const st of steps) await st.run(c, ctx);
      await c.query('COMMIT');
      return { protocol: '1PC (transaksi lokal satu shard)', state: 'COMMITTED', shards: [this.db.name(shard)], result: ctx.result };
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  // Menyelesaikan transaksi in-doubt (prepared tapi belum di-commit/rollback).
  async recover({ force = false } = {}) {
    if (this.recovering) return [];
    this.recovering = true;
    const report = [];
    try {
      const decisions = this.readLog();
      for (const s of this.db.shards) {
        let rows;
        try {
          ({ rows } = await this.db.query(
            s.index,
            `SELECT gid FROM pg_prepared_xacts
              WHERE database = current_database() AND gid LIKE 'siakad\\_%'
                AND ($1 OR prepared < now() - interval '5 seconds')`,
            [force]
          ));
        } catch (e) {
          if (e instanceof ShardUnavailableError) {
            report.push({ shard: s.name, action: 'SKIP', reason: 'shard tidak tersedia, dicoba lagi nanti' });
            continue;
          }
          throw e;
        }
        for (const { gid } of rows) {
          const txid = gid.split('_')[1];
          if (this.active.has(txid)) continue;
          const d = decisions.get(txid);
          const commit = !!d && d.history.includes('COMMIT');
          await this.db.query(s.index, `${commit ? 'COMMIT' : 'ROLLBACK'} PREPARED '${gid}'`);
          this.log({ txid, state: commit ? 'RECOVERED_COMMIT' : 'RECOVERED_ABORT', shard: s.name });
          report.push({ shard: s.name, gid, action: commit ? 'COMMIT PREPARED' : 'ROLLBACK PREPARED',
            reason: commit ? 'log berisi keputusan COMMIT' : 'tidak ada keputusan COMMIT di log (presumed abort)' });
        }
      }
    } finally {
      this.recovering = false;
    }
    if (report.some((r) => r.gid)) console.log('[2pc] recovery:', JSON.stringify(report));
    return report;
  }

  async preparedPerShard() {
    return Promise.all(
      this.db.shards.map(async (s) => {
        try {
          const { rows } = await this.db.query(
            s.index,
            "SELECT gid, prepared FROM pg_prepared_xacts WHERE database = current_database() ORDER BY prepared"
          );
          return { shard: s.name, prepared: rows };
        } catch (e) {
          return { shard: s.name, error: e.message };
        }
      })
    );
  }
}

module.exports = { TwoPC };
