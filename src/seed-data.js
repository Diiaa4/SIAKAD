// Generator data SIAKAD yang DETERMINISTIK (PRNG ber-seed), sehingga
// konfigurasi 1, 2, dan 3 shard berisi data logis yang persis sama.
// Ini penting agar benchmark antar-konfigurasi adil.

const TAHUN_LALU = '2025/2026';
const TAHUN_AKTIF = '2026/2027';

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NAMA_DEPAN = ['Ahmad', 'Siti', 'Budi', 'Dewi', 'Rizki', 'Putri', 'Fajar', 'Nur', 'Dimas', 'Ayu', 'Rangga', 'Intan',
  'Yoga', 'Lestari', 'Ilham', 'Rina', 'Hendra', 'Wulan', 'Agus', 'Fitri', 'Bayu', 'Salsa', 'Gilang', 'Nabila', 'Taufik',
  'Aulia', 'Rafi', 'Zahra', 'Iqbal', 'Annisa'];
const NAMA_BELAKANG = ['Saputra', 'Lestari', 'Pratama', 'Hidayat', 'Nugraha', 'Kurniawan', 'Permana', 'Rahmawati',
  'Setiawan', 'Maulana', 'Firmansyah', 'Puspita', 'Ramadhan', 'Wibowo', 'Sari', 'Gunawan', 'Syahputra', 'Anggraini',
  'Suryana', 'Hakim'];

const PRODI = [
  { id: 1, kode: 'TI', nama: 'Teknik Informatika', fakultas: 'Sains dan Teknologi' },
  { id: 2, kode: 'SI', nama: 'Sistem Informasi', fakultas: 'Sains dan Teknologi' },
  { id: 3, kode: 'TE', nama: 'Teknik Elektro', fakultas: 'Sains dan Teknologi' },
  { id: 4, kode: 'TS', nama: 'Teknik Sipil', fakultas: 'Sains dan Teknologi' },
  { id: 5, kode: 'MN', nama: 'Manajemen', fakultas: 'Ekonomi dan Bisnis' },
];

const MK_PER_PRODI = {
  TI: ['Algoritma dan Pemrograman', 'Struktur Data', 'Basis Data', 'Jaringan Komputer', 'Sistem Operasi',
    'Komputasi Paralel dan Terdistribusi', 'Computer Vision', 'Mobile Programming'],
  SI: ['Pengantar Sistem Informasi', 'Analisis Proses Bisnis', 'Basis Data Lanjut', 'Manajemen Proyek SI',
    'E-Business', 'Audit Sistem Informasi', 'Enterprise Resource Planning', 'Data Warehouse'],
  TE: ['Rangkaian Listrik', 'Elektronika Dasar', 'Sistem Digital', 'Mikrokontroler', 'Sistem Kendali',
    'Teknik Tenaga Listrik', 'Sinyal dan Sistem', 'Internet of Things'],
  TS: ['Mekanika Teknik', 'Ilmu Ukur Tanah', 'Struktur Beton', 'Mekanika Tanah', 'Hidrologi',
    'Struktur Baja', 'Manajemen Konstruksi', 'Perancangan Jalan Raya'],
  MN: ['Pengantar Manajemen', 'Akuntansi Dasar', 'Manajemen Pemasaran', 'Manajemen Keuangan',
    'Manajemen SDM', 'Perilaku Organisasi', 'Kewirausahaan', 'Manajemen Strategik'],
};

const NILAI = [
  ['A', 4.0, 0.25], ['AB', 3.5, 0.2], ['B', 3.0, 0.22], ['BC', 2.5, 0.13], ['C', 2.0, 0.12], ['D', 1.0, 0.05], ['E', 0.0, 0.03],
];

function generate(jumlahMahasiswa = 3000) {
  const rnd = mulberry32(20261217);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const randInt = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const shuffle = (arr) => {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };
  const pickNilai = () => {
    let r = rnd();
    for (const [h, a, p] of NILAI) {
      if ((r -= p) <= 0) return [h, a];
    }
    return ['B', 3.0];
  };

  const prodi = PRODI;

  const dosen = [];
  let dId = 1;
  for (const p of prodi) {
    for (let k = 0; k < 6; k++) {
      dosen.push({ id: dId, nidn: `04${String(p.id).padStart(2, '0')}${String(dId).padStart(6, '0')}`,
        nama: `Dr. ${pick(NAMA_DEPAN)} ${pick(NAMA_BELAKANG)}`, prodi_id: p.id });
      dId++;
    }
  }

  const matakuliah = [];
  let mkId = 1;
  for (const p of prodi) {
    MK_PER_PRODI[p.kode].forEach((nama, idx) => {
      matakuliah.push({ id: mkId, kode: `${p.kode}${String(idx + 1).padStart(3, '0')}`, nama,
        sks: randInt(2, 4), semester: idx + 1, prodi_id: p.id });
      mkId++;
    });
  }
  // Mata kuliah pilihan umum (lintas prodi) -> dipakai untuk demo KRS 2PC.
  matakuliah.push({ id: mkId++, kode: 'UMM001', nama: 'Kewarganegaraan (Pilihan Umum)', sks: 2, semester: 5, prodi_id: null });
  matakuliah.push({ id: mkId++, kode: 'UMM002', nama: 'Bahasa Inggris Akademik (Pilihan Umum)', sks: 2, semester: 5, prodi_id: null });

  // Kelas semester aktif: 3 kelas (A,B,C) per mata kuliah prodi -> id 1..120
  const kelas = [];
  let kId = 1;
  for (const mk of matakuliah.filter((m) => m.prodi_id)) {
    const dosenProdi = dosen.filter((d) => d.prodi_id === mk.prodi_id);
    for (const nk of ['A', 'B', 'C']) {
      kelas.push({ id: kId++, matakuliah_id: mk.id, dosen_id: pick(dosenProdi).id, nama_kelas: nk,
        tahun_ajaran: TAHUN_AKTIF, semester: 'Ganjil', kuota: 0, terisi: 0 });
    }
  }
  // Kelas pilihan umum id 121..126, kosong. Kelas 121 kuotanya 1 (demo "kelas penuh").
  for (const mk of matakuliah.filter((m) => !m.prodi_id)) {
    for (const nk of ['U1', 'U2', 'U3']) {
      kelas.push({ id: kId, matakuliah_id: mk.id, dosen_id: pick(dosen).id, nama_kelas: nk,
        tahun_ajaran: TAHUN_AKTIF, semester: 'Ganjil', kuota: kId === 121 ? 1 : 40, terisi: 0 });
      kId++;
    }
  }

  const mahasiswa = [];
  const krs = [];
  const seqPerKey = new Map();
  for (let id = 1; id <= jumlahMahasiswa; id++) {
    const p = pick(prodi);
    const angkatan = randInt(2021, 2026);
    const key = `${angkatan}-${p.id}`;
    const seq = (seqPerKey.get(key) || 0) + 1;
    seqPerKey.set(key, seq);
    const nim = `${String(angkatan).slice(2)}3051${String(p.id).padStart(2, '0')}${String(seq).padStart(4, '0')}`;
    const depan = pick(NAMA_DEPAN);
    const belakang = pick(NAMA_BELAKANG);
    const status = rnd() < 0.05 ? 'cuti' : 'aktif';

    const mkProdi = shuffle(matakuliah.filter((m) => m.prodi_id === p.id));
    const lalu = mkProdi.slice(0, 5);
    const aktif = mkProdi.slice(5, 8);

    let bobot = 0;
    let totalSks = 0;
    for (const mk of lalu) {
      const [h, a] = pickNilai();
      krs.push({ mahasiswa_id: id, kelas_id: null, matakuliah_id: mk.id, tahun_ajaran: TAHUN_LALU, nilai_huruf: h, nilai_angka: a });
      bobot += a * mk.sks;
      totalSks += mk.sks;
    }
    if (status === 'aktif') {
      for (const mk of aktif) {
        const k = kelas.filter((x) => x.matakuliah_id === mk.id)[randInt(0, 2)];
        k.terisi++;
        krs.push({ mahasiswa_id: id, kelas_id: k.id, matakuliah_id: mk.id, tahun_ajaran: TAHUN_AKTIF, nilai_huruf: null, nilai_angka: null });
      }
    }
    mahasiswa.push({ id, nim, nama: `${depan} ${belakang}`, email: `${depan}.${belakang}${id}@student.ummi.ac.id`.toLowerCase(),
      prodi_id: p.id, angkatan, ipk: Math.round((bobot / totalSks) * 100) / 100, status });
  }
  for (const k of kelas) if (k.id <= 120) k.kuota = k.terisi + randInt(5, 25);

  return { prodi, dosen, matakuliah, kelas, mahasiswa, krs };
}

module.exports = { generate, TAHUN_AKTIF, TAHUN_LALU };
