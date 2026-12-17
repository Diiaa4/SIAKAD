// DDL yang dijalankan di SETIAP shard.
//
// Tabel TEREPLIKASI (salinan identik di semua shard):
//   prodi, dosen, matakuliah        -> kecil, jarang berubah, sering di-JOIN
// Tabel TER-SHARD (fragmentasi horizontal):
//   mahasiswa  -> kunci shard: mahasiswa.id   (id % N)
//   krs        -> kunci shard: krs.mahasiswa_id (co-located dengan mahasiswa)
//   kelas      -> kunci shard: kelas.id       (id % N)
//
// krs.kelas_id sengaja TIDAK diberi FOREIGN KEY karena kelas bisa berada di
// shard lain; konsistensinya dijaga oleh transaksi 2PC (lihat twopc.js).

function ddl() {
  return `
DROP TABLE IF EXISTS cluster_meta, krs, kelas, mahasiswa, matakuliah, dosen, prodi CASCADE;
DROP SEQUENCE IF EXISTS mahasiswa_id_seq;

CREATE TABLE cluster_meta (
  shard_index  INT  NOT NULL,
  shard_count  INT  NOT NULL,
  seed_version TEXT NOT NULL,
  seeded_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ===== Tabel tereplikasi =====
CREATE TABLE prodi (
  id       INT PRIMARY KEY,
  kode     TEXT NOT NULL UNIQUE,
  nama     TEXT NOT NULL,
  fakultas TEXT NOT NULL
);

CREATE TABLE dosen (
  id       INT PRIMARY KEY,
  nidn     TEXT NOT NULL UNIQUE,
  nama     TEXT NOT NULL,
  prodi_id INT REFERENCES prodi(id)
);

CREATE TABLE matakuliah (
  id       INT PRIMARY KEY,
  kode     TEXT NOT NULL UNIQUE,
  nama     TEXT NOT NULL,
  sks      INT  NOT NULL CHECK (sks BETWEEN 1 AND 6),
  semester INT  NOT NULL CHECK (semester BETWEEN 1 AND 8),
  prodi_id INT REFERENCES prodi(id)          -- NULL = mata kuliah pilihan umum
);

-- ===== Tabel ter-shard =====
CREATE SEQUENCE mahasiswa_id_seq;

CREATE TABLE mahasiswa (
  id         BIGINT PRIMARY KEY DEFAULT nextval('mahasiswa_id_seq'),
  nim        TEXT NOT NULL UNIQUE,
  nama       TEXT NOT NULL,
  email      TEXT NOT NULL,
  prodi_id   INT  NOT NULL REFERENCES prodi(id),
  angkatan   INT  NOT NULL,
  ipk        NUMERIC(3,2) NOT NULL DEFAULT 0,
  status     TEXT NOT NULL DEFAULT 'aktif' CHECK (status IN ('aktif','cuti','lulus')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_mahasiswa_prodi ON mahasiswa(prodi_id);
CREATE INDEX idx_mahasiswa_ipk ON mahasiswa(ipk DESC);

CREATE TABLE kelas (
  id            BIGINT PRIMARY KEY,
  matakuliah_id INT  NOT NULL REFERENCES matakuliah(id),
  dosen_id      INT  REFERENCES dosen(id),
  nama_kelas    TEXT NOT NULL,
  tahun_ajaran  TEXT NOT NULL,
  semester      TEXT NOT NULL,
  kuota         INT  NOT NULL,
  terisi        INT  NOT NULL DEFAULT 0,
  CHECK (terisi >= 0 AND terisi <= kuota)
);

CREATE TABLE krs (
  id            BIGSERIAL,
  mahasiswa_id  BIGINT NOT NULL REFERENCES mahasiswa(id) ON DELETE CASCADE,
  kelas_id      BIGINT,                      -- referensi lintas shard (tanpa FK)
  matakuliah_id INT  NOT NULL REFERENCES matakuliah(id),
  tahun_ajaran  TEXT NOT NULL,
  nilai_huruf   TEXT,
  nilai_angka   NUMERIC(3,2),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (mahasiswa_id, id),
  UNIQUE (mahasiswa_id, matakuliah_id, tahun_ajaran)
);
CREATE INDEX idx_krs_kelas ON krs(kelas_id);
`;
}

module.exports = { ddl };
