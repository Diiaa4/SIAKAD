// Front-end SIAKAD Terdistribusi (vanilla JS, tanpa library eksternal).
// Semua data diambil dari REST API aplikasi yang sama.

const $ = (sel) => document.querySelector(sel);
const state = { N: 0, shards: [], offset: 0, limit: 20, prodi: [], kelas: [], history: [], timers: {} };

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const shardColor = (name) => {
  const i = Number(String(name || '').replace(/\D/g, '')) || 0;
  return ['var(--muted)', 'var(--s1)', 'var(--s2)', 'var(--s3)'][i] || 'var(--primary)';
};
const shardTag = (name) => (name ? `<span class="shard-tag" style="--c:${shardColor(name)}">${esc(name)}</span>` : '');
const num = (n, d = 0) => (n === null || n === undefined ? '–' : Number(n).toLocaleString('id-ID', { minimumFractionDigits: d, maximumFractionDigits: d }));

async function api(method, path, body) {
  try {
    const res = await fetch(path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = { error: `Respons tidak valid (HTTP ${res.status})` };
    }
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: { error: 'Aplikasi tidak bisa dihubungi: ' + e.message } };
  }
}

function toast(msg, kind = '') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast ${kind}`;
  t.hidden = false;
  clearTimeout(state.timers.toast);
  state.timers.toast = setTimeout(() => (t.hidden = true), 4500);
}

// ------------------------------------------------------------------ health
async function loadHealth() {
  const r = await api('GET', '/health');
  if (!r.data || !r.data.shards) {
    $('#shard-pills').innerHTML = `<span class="pill"><span class="dot down"></span>aplikasi tidak terhubung</span>`;
    return null;
  }
  state.N = r.data.shard_count;
  state.shards = r.data.shards;
  $('#shard-count').textContent = `${state.N} shard · ${r.data.up} aktif`;
  $('#shard-pills').innerHTML = r.data.shards
    .map((s) => `<span class="pill" title="${esc(s.host)}"><span class="dot ${s.status === 'UP' ? 'up' : 'down'}"></span>${esc(s.shard)} ${s.status}</span>`)
    .join('');
  return r.data;
}

function renderShardCards(h) {
  $('#shard-cards').innerHTML = h.shards
    .map((s, i) => {
      const r = s.rows || {};
      const down = s.status !== 'UP';
      return `<div class="card shard-card ${down ? 'down' : ''}" style="--c:${shardColor(s.shard)}">
        <div class="name">${esc(s.shard)} <span class="badge ${down ? 'bad' : 'ok'}">${s.status}</span></div>
        <div class="host">${esc(s.host)} · <code>id % ${state.N} = ${i}</code></div>
        ${down
          ? `<p class="small" style="color:var(--bad);margin:0">${esc(s.error || 'tidak terhubung')}</p>`
          : `<dl>
              <dt>Mahasiswa</dt><dd>${num(r.mahasiswa)}</dd>
              <dt>KRS</dt><dd>${num(r.krs)}</dd>
              <dt>Kelas</dt><dd>${num(r.kelas)}</dd>
              <dt>Mata kuliah (replika)</dt><dd>${num(r.matakuliah)}</dd>
              <dt>Transaksi prepared</dt><dd style="color:${r.prepared_xacts ? 'var(--warn)' : 'inherit'}">${num(r.prepared_xacts)}</dd>
              <dt>Latensi</dt><dd>${num(s.latency_ms)} ms</dd>
            </dl>`}
      </div>`;
    })
    .join('');
}

// ------------------------------------------------------------------ dashboard
async function loadDashboard() {
  const h = await loadHealth();
  if (h) renderShardCards(h);
  const [prodi, nilai, top] = await Promise.all([
    api('GET', '/stats/prodi?partial=true'),
    api('GET', '/stats/sebaran-nilai?partial=true'),
    api('GET', '/stats/top-ipk?n=5&partial=true'),
  ]);

  if (prodi.ok) {
    state.prodi = prodi.data.data.map((p) => ({ id: p.prodi_id, nama: p.prodi }));
    const failed = prodi.data.meta.shards_failed;
    $('#prodi-meta').className = failed.length ? 'badge warn' : 'badge';
    $('#prodi-meta').textContent = failed.length ? `PARSIAL – ${failed.join(', ')} tidak tersedia` : 'agregasi lintas shard';
    $('#prodi-body').innerHTML = prodi.data.data
      .map((p) => {
        const segs = Object.entries(p.per_shard)
          .map(([s, n]) => `<span title="${s}: ${n}" style="width:${(n / p.jumlah) * 100}%;background:${shardColor(s)}"></span>`)
          .join('');
        return `<tr><td>${esc(p.prodi)}</td><td class="num">${num(p.jumlah)}</td><td class="num">${num(p.aktif)}</td>
          <td class="num">${num(p.rata_ipk, 2)}</td><td><div class="stack-bar">${segs}</div></td></tr>`;
      })
      .join('');
    $('#prodi-total').textContent = num(prodi.data.total_mahasiswa);
  } else {
    $('#prodi-body').innerHTML = `<tr><td colspan="5" class="empty-row">${esc(prodi.data.error)}</td></tr>`;
  }

  if (nilai.ok) {
    const max = Math.max(...nilai.data.data.map((x) => x.jumlah), 1);
    $('#nilai-chart').innerHTML = nilai.data.data
      .map((x) => `<div class="bar"><small>${num(x.jumlah)}</small><div style="height:${(x.jumlah / max) * 100}%"></div><b>${x.nilai}</b></div>`)
      .join('');
  }
  if (top.ok) {
    $('#top-ipk').innerHTML = top.data.data
      .map((m) => `<li><b>${esc(m.nama)}</b> <span class="muted small">${esc(m.nim)} · ${esc(m.prodi)}</span>
        <span style="float:right"><b>${num(m.ipk, 2)}</b> ${shardTag(m.shard)}</span></li>`)
      .join('');
  }
}

// ------------------------------------------------------------------ mahasiswa
async function ensureProdi() {
  if (state.prodi.length) return;
  const r = await api('GET', '/stats/prodi?partial=true');
  if (r.ok) state.prodi = r.data.data.map((p) => ({ id: p.prodi_id, nama: p.prodi }));
}

async function initFilters() {
  await ensureProdi();
  const opts = state.prodi.map((p) => `<option value="${p.id}">${esc(p.nama)}</option>`).join('');
  $('#f-prodi').innerHTML = `<option value="">Semua prodi</option>${opts}`;
  $('#mk-prodi').innerHTML = `<option value="">Pilihan umum</option>${opts}`;
  $('#f-angkatan').innerHTML =
    '<option value="">Semua angkatan</option>' + [2026, 2025, 2024, 2023, 2022, 2021].map((a) => `<option>${a}</option>`).join('');
}

async function loadMahasiswa() {
  const q = new URLSearchParams({ limit: state.limit, offset: state.offset });
  if ($('#f-prodi').value) q.set('prodi_id', $('#f-prodi').value);
  if ($('#f-angkatan').value) q.set('angkatan', $('#f-angkatan').value);
  const r = await api('GET', `/mahasiswa?${q}`);
  if (!r.ok) {
    $('#mhs-body').innerHTML = `<tr><td colspan="8" class="empty-row">${esc(r.data.error)}</td></tr>`;
    return;
  }
  const m = r.data.meta;
  $('#mhs-meta').innerHTML = `<span class="badge">scatter-gather</span> query paralel ke ${m.shards_queried} shard, digabung &amp; diurutkan berdasarkan ID
    ${m.partial ? `<span class="badge warn">HASIL PARSIAL – ${m.shards_failed.join(', ')} tidak tersedia</span>` : ''}`;
  $('#mhs-body').innerHTML = r.data.data.length
    ? r.data.data
        .map((x) => `<tr data-id="${x.id}"><td>${x.id}</td><td>${esc(x.nim)}</td><td>${esc(x.nama)}</td><td>${esc(x.prodi)}</td>
          <td class="num">${x.angkatan}</td><td class="num">${num(x.ipk, 2)}</td>
          <td><span class="badge ${x.status === 'aktif' ? 'ok' : 'warn'}">${x.status}</span></td><td>${shardTag(x.shard)}</td></tr>`)
        .join('')
    : `<tr><td colspan="8" class="empty-row">Tidak ada data</td></tr>`;
  $('#page-info').textContent = `Menampilkan ${state.offset + 1}–${state.offset + r.data.data.length}`;
  $('#prev').disabled = state.offset === 0;
  $('#next').disabled = r.data.data.length < state.limit;
}

function openModal(html) {
  $('#modal-content').innerHTML = html;
  $('#modal').hidden = false;
}
function closeModal() {
  $('#modal').hidden = true;
}

async function openMahasiswa(id) {
  openModal('<p class="muted">Memuat…</p>');
  const [p, k] = await Promise.all([api('GET', `/mahasiswa/${id}`), api('GET', `/mahasiswa/${id}/krs`)]);
  if (!p.ok) {
    openModal(`<h2>Mahasiswa #${esc(id)}</h2>
      <div class="result bad"><h3>HTTP ${p.status}</h3><p>${esc(p.data.error)}</p>
      ${p.status === 503 ? '<p class="small">Data mahasiswa ini hanya ada di satu shard (tanpa replika). Saat shard itu mati, sistem memilih <b>konsistensi</b>: lebih baik menolak daripada menampilkan data yang mungkin salah.</p>' : ''}
      </div>`);
    return;
  }
  const m = p.data.data;
  const krs = k.ok ? k.data.data : [];
  const rows = krs
    .map((x) => `<tr><td>${esc(x.tahun_ajaran)}</td><td>${esc(x.kode)}</td><td>${esc(x.matakuliah)}</td><td class="num">${x.sks}</td>
      <td>${x.kelas_id ? `#${x.kelas_id}` : '–'}</td><td>${x.nilai_huruf ? `<b>${x.nilai_huruf}</b>` : '<span class="muted">berjalan</span>'}</td>
      <td>${x.kelas_id && !x.nilai_huruf ? `<button class="btn small danger" data-drop="${x.kelas_id}">Drop</button>` : ''}</td></tr>`)
    .join('');
  openModal(`
    <div class="card-head"><h2>${esc(m.nama)}</h2>${shardTag(p.data.meta.shard)}</div>
    <div class="muted small">Query satu shard: <code>${m.id} % ${state.N}</code> → ${esc(p.data.meta.shard)}</div>
    <div class="profile">
      <div><small>NIM</small><b>${esc(m.nim)}</b></div>
      <div><small>Prodi</small><b>${esc(m.prodi)}</b></div>
      <div><small>Angkatan</small><b>${m.angkatan}</b></div>
      <div><small>IPK</small><b>${num(m.ipk, 2)}</b></div>
      <div><small>Status</small><b>${esc(m.status)}</b></div>
      <div><small>SKS semester aktif</small><b>${k.ok ? k.data.total_sks_aktif : '–'} / 24</b></div>
    </div>
    <div class="card-head"><h2>KRS &amp; Transkrip</h2><span class="badge">co-located + JOIN tabel replika</span></div>
    <table class="table"><thead><tr><th>Tahun</th><th>Kode</th><th>Mata kuliah</th><th class="num">SKS</th><th>Kelas</th><th>Nilai</th><th></th></tr></thead>
    <tbody>${rows || '<tr><td colspan="7" class="empty-row">Belum ada KRS</td></tr>'}</tbody></table>
    <div class="row" style="margin-top:14px"><button class="btn" id="modal-ambil">Ambil kelas untuk mahasiswa ini</button></div>`);
  $('#modal-ambil').onclick = () => {
    closeModal();
    $('#krs-mhs').value = m.id;
    location.hash = '#krs';
    updateRouting();
  };
  $('#modal-content').querySelectorAll('[data-drop]').forEach((b) => {
    b.onclick = async () => {
      const r = await api('DELETE', `/krs/${m.id}/${b.dataset.drop}`);
      toast(r.ok ? `Kelas #${b.dataset.drop} di-drop (${r.data.protocol})` : r.data.error, r.ok ? 'ok' : 'bad');
      if (r.ok) openMahasiswa(m.id);
    };
  });
}

async function openTambahMahasiswa() {
  await ensureProdi();
  openModal(`<h2>Mahasiswa Baru</h2>
    <p class="muted small">Ditempatkan round-robin ke shard yang hidup; sequence per shard menjamin <code>id % N</code> tetap menunjuk shard tersebut.</p>
    <form id="mhs-form" class="stack">
      <div class="row"><label>NIM <input name="nim" required placeholder="2630510199999" /></label>
        <label>Angkatan <input name="angkatan" type="number" value="2026" required /></label></div>
      <label>Nama <input name="nama" required /></label>
      <label>Email <input name="email" type="email" required /></label>
      <label>Prodi <select name="prodi_id">${state.prodi.map((p) => `<option value="${p.id}">${esc(p.nama)}</option>`).join('')}</select></label>
      <button class="btn">Simpan</button>
    </form>`);
  $('#mhs-form').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    f.prodi_id = Number(f.prodi_id);
    f.angkatan = Number(f.angkatan);
    const r = await api('POST', '/mahasiswa', f);
    if (r.ok) {
      toast(`Tersimpan: ID ${r.data.data.id} di ${r.data.meta.shard}`, 'ok');
      openMahasiswa(r.data.data.id);
    } else toast(r.data.error, 'bad');
  };
}

// ------------------------------------------------------------------ kelas
async function loadKelas() {
  const r = await api('GET', '/kelas');
  if (!r.ok) {
    $('#kelas-body').innerHTML = `<tr><td colspan="8" class="empty-row">${esc(r.data.error)}</td></tr>`;
    return;
  }
  state.kelas = r.data.data;
  const f = r.data.meta.shards_failed;
  $('#kelas-meta').innerHTML = `<span class="badge">scatter-gather</span>${f.length ? ` <span class="badge warn">PARSIAL – ${f.join(', ')} tidak tersedia</span>` : ''}`;
  renderKelas();
}

function renderKelas() {
  const q = $('#kelas-cari').value.toLowerCase();
  const rows = state.kelas.filter((k) => !q || `${k.matakuliah} ${k.kode} ${k.dosen}`.toLowerCase().includes(q));
  $('#kelas-body').innerHTML = rows
    .map((k) => {
      const pct = k.kuota ? (k.terisi / k.kuota) * 100 : 100;
      const full = k.terisi >= k.kuota;
      return `<tr data-kelas="${k.id}"><td>${k.id}</td><td>${esc(k.kode)} · ${esc(k.matakuliah)}</td><td>${esc(k.nama_kelas)}</td>
        <td class="num">${k.sks}</td><td>${esc(k.dosen)}</td>
        <td><div class="fill"><div class="track"><span class="${full ? 'full' : ''}" style="width:${pct}%"></span></div><small>${k.terisi}/${k.kuota}</small></div></td>
        <td>${shardTag(k.shard)}</td><td><button class="btn small ghost" ${full ? 'disabled' : ''}>Ambil</button></td></tr>`;
    })
    .join('') || `<tr><td colspan="8" class="empty-row">Tidak ada kelas</td></tr>`;
}

// ------------------------------------------------------------------ mata kuliah
async function loadMatakuliah() {
  await initFilters();
  const r = await api('GET', '/products');
  if (!r.ok) {
    $('#mk-body').innerHTML = `<tr><td colspan="6" class="empty-row">${esc(r.data.error)}</td></tr>`;
    return;
  }
  const m = r.data.meta;
  $('#mk-meta').innerHTML = `dibaca dari ${esc(m.served_by)}${m.failovers ? ` · failover ${m.failovers}×` : ''}`;
  $('#mk-meta').className = m.failovers ? 'badge warn' : 'badge';
  $('#mk-body').innerHTML = r.data.data
    .map((x) => `<tr><td>${x.id}</td><td>${esc(x.kode)}</td><td>${esc(x.nama)}</td><td class="num">${x.sks}</td>
      <td class="num">${x.semester}</td><td>${esc(x.prodi || 'Pilihan umum')}</td></tr>`)
    .join('');
}

// ------------------------------------------------------------------ transaksi (KRS / 2PC)
function txSteps(r) {
  const d = r.data;
  const is2pc = String(d.protocol || '').startsWith('2PC');
  if (!is2pc) {
    const ok = r.ok;
    return `<div class="steps"><span class="done">BEGIN</span><span class="${ok ? 'done' : 'fail'}">${ok ? 'COMMIT lokal' : 'ROLLBACK'}</span></div>`;
  }
  const S = ['BEGIN', 'PREPARE (fase 1)', 'KEPUTUSAN di log', 'COMMIT PREPARED (fase 2)'];
  let cls;
  if (d.state === 'COMMITTED') cls = ['done', 'done', 'done', 'done'];
  else if (d.state === 'COMMIT_PENDING') cls = ['done', 'done', 'done', 'wait'];
  else if (d.state === 'IN_DOUBT' && d.result) cls = ['done', 'done', 'done', 'wait'];
  else if (d.state === 'IN_DOUBT') cls = ['done', 'done', 'wait', ''];
  else cls = ['done', 'fail', '', ''];
  const labels = S.slice();
  if (d.state === 'ABORTED') labels[1] = 'ABORT → ROLLBACK';
  return `<div class="steps">${labels.map((s, i) => `<span class="${cls[i]}">${s}</span>`).join('')}</div>`;
}

function renderTx(r, title) {
  const d = r.data;
  const kind = r.ok ? (d.state === 'COMMITTED' ? 'ok' : 'warn') : 'bad';
  const head = r.ok ? `${d.state} · HTTP ${r.status}` : `Gagal · HTTP ${r.status}`;
  const rows = [];
  if (d.protocol) rows.push(['Protokol', esc(d.protocol)]);
  if (d.txid) rows.push(['TxID', `<code>${esc(d.txid)}</code>`]);
  if (d.shards) rows.push(['Shard peserta', d.shards.map(shardTag).join(' ')]);
  if (d.routing) rows.push(['Routing', `mahasiswa → ${shardTag(d.routing.mahasiswa)} · kelas → ${shardTag(d.routing.kelas)}`]);
  if (d.pending) rows.push(['Menunggu commit', d.pending.map(shardTag).join(' ')]);
  if (d.result) rows.push(['Hasil', esc(Object.entries(d.result).map(([k, v]) => `${k}: ${v}`).join(' · '))]);
  if (d.error) rows.push(['Pesan', `<b>${esc(d.error)}</b>`]);
  if (d.note) rows.push(['Catatan', esc(d.note)]);
  return `<div class="result ${kind}">
    <h3>${esc(title)} — ${esc(head)}</h3>
    ${d.protocol ? txSteps(r) : ''}
    <dl>${rows.map(([a, b]) => `<dt>${a}</dt><dd>${b}</dd>`).join('')}</dl>
    <details><summary>Respons JSON</summary><pre class="json">${esc(JSON.stringify(d, null, 2))}</pre></details>
  </div>`;
}

function updateRouting() {
  const m = Number($('#krs-mhs').value);
  const k = Number($('#krs-kelas').value);
  if (!state.N || !m || !k) return ($('#krs-routing').innerHTML = '');
  const sm = `shard${(m % state.N) + 1}`;
  const sk = `shard${(k % state.N) + 1}`;
  $('#krs-routing').innerHTML = `Mahasiswa ${m} → ${shardTag(sm)} · Kelas ${k} → ${shardTag(sk)}
    <span class="badge ${sm === sk ? 'ok' : ''}">${sm === sk ? '1PC (satu shard)' : '2PC (lintas shard)'}</span>`;
}

function pushHistory(html) {
  state.history.unshift(html);
  state.history = state.history.slice(0, 4);
  $('#krs-result').className = '';
  $('#krs-result').innerHTML = state.history[0] +
    (state.history.length > 1 ? `<div class="history"><h4>Sebelumnya</h4>${state.history.slice(1).join('')}</div>` : '');
}

async function submitKrs(e) {
  e.preventDefault();
  const f = Object.fromEntries(new FormData($('#krs-form')));
  const q = new URLSearchParams();
  if (f.simulate) q.set('simulate', f.simulate);
  if (f.delay_commit_ms) q.set('delay_commit_ms', f.delay_commit_ms);
  const btn = e.submitter;
  if (btn) btn.disabled = true;
  const r = await api('POST', `/krs${q.toString() ? '?' + q : ''}`, {
    mahasiswa_id: Number(f.mahasiswa_id),
    kelas_id: Number(f.kelas_id),
  });
  if (btn) btn.disabled = false;
  pushHistory(renderTx(r, `Ambil kelas ${f.kelas_id} untuk mahasiswa ${f.mahasiswa_id}`));
}

async function dropKrs() {
  const m = $('#krs-mhs').value;
  const k = $('#krs-kelas').value;
  const r = await api('DELETE', `/krs/${m}/${k}`);
  pushHistory(renderTx(r, `Drop kelas ${k} untuk mahasiswa ${m}`));
}

// ------------------------------------------------------------------ monitor 2PC
const STATE_BADGE = {
  BEGIN: '', COMMIT: 'ok', DONE: 'ok', RECOVERED_COMMIT: 'ok', ABORT: 'bad', ABORTED: 'bad',
  RECOVERED_ABORT: 'bad', COMMIT_PENDING: 'warn',
};

async function loadMonitor() {
  const r = await api('GET', '/admin/2pc');
  if (!r.ok) return;
  $('#prepared').innerHTML = r.data.prepared_transactions
    .map((s) => `<div class="card shard-card" style="--c:${shardColor(s.shard)}">
      <div class="name">${esc(s.shard)} <span class="badge ${s.error ? 'bad' : s.prepared.length ? 'warn' : 'ok'}">${s.error ? 'DOWN' : `${s.prepared.length} prepared`}</span></div>
      ${s.error ? `<p class="small" style="color:var(--bad)">${esc(s.error)}</p>`
        : s.prepared.length ? s.prepared.map((p) => `<div class="small"><code>${esc(p.gid)}</code></div>`).join('')
        : '<p class="muted small">Tidak ada transaksi in-doubt.</p>'}
    </div>`)
    .join('');
  $('#log-body').innerHTML = r.data.log_tail
    .slice()
    .reverse()
    .map((l) => {
      const detail = l.reason || (l.shards && l.shards.join(', ')) || (l.pending && `pending: ${l.pending.join(', ')}`) || l.shard || '';
      return `<tr><td class="small">${new Date(l.ts).toLocaleTimeString('id-ID')}</td><td><code>${esc(l.txid)}</code></td>
        <td>${esc(l.name || '')}</td><td><span class="badge ${STATE_BADGE[l.state] ?? ''}">${esc(l.state)}</span></td><td class="small">${esc(detail)}</td></tr>`;
    })
    .join('') || '<tr><td colspan="5" class="empty-row">Log masih kosong</td></tr>';
}

async function runRecover() {
  const r = await api('POST', '/admin/2pc/recover?force=true');
  const items = (r.data.recovered || []).filter((x) => x.gid || x.action === 'SKIP');
  $('#recover-result').innerHTML = items.length
    ? `<div class="result ${items.some((x) => x.action === 'SKIP') ? 'warn' : 'ok'}"><h3>Hasil recovery</h3><dl>${items
        .map((x) => `<dt>${esc(x.shard)}</dt><dd><b>${esc(x.action)}</b> ${x.gid ? `<code>${esc(x.gid)}</code>` : ''} — ${esc(x.reason)}</dd>`)
        .join('')}</dl></div>`
    : `<div class="result ok"><h3>Hasil recovery</h3><p>Tidak ada transaksi in-doubt.</p></div>`;
  loadMonitor();
}

// ------------------------------------------------------------------ router
const PAGES = {
  dashboard: ['Dashboard', loadDashboard],
  mahasiswa: ['Mahasiswa', async () => { await initFilters(); loadMahasiswa(); }],
  kelas: ['Kelas', loadKelas],
  matakuliah: ['Mata Kuliah', loadMatakuliah],
  krs: ['Ambil / Drop KRS', async () => updateRouting()],
  monitor: ['Monitor 2PC', loadMonitor],
};

function route() {
  const page = (location.hash || '#dashboard').slice(1);
  const key = PAGES[page] ? page : 'dashboard';
  closeModal();
  document.querySelectorAll('.page').forEach((s) => (s.hidden = s.id !== `page-${key}`));
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.page === key));
  $('#page-title').textContent = PAGES[key][0];
  PAGES[key][1]();
}

// ------------------------------------------------------------------ events
window.addEventListener('hashchange', route);
$('#modal-close').onclick = closeModal;
$('#modal').onclick = (e) => e.target.id === 'modal' && closeModal();
document.addEventListener('keydown', (e) => e.key === 'Escape' && closeModal());

$('#cari-form').onsubmit = (e) => {
  e.preventDefault();
  openMahasiswa($('#cari-id').value);
};
$('#mhs-body').onclick = (e) => {
  const tr = e.target.closest('tr[data-id]');
  if (tr) openMahasiswa(tr.dataset.id);
};
$('#f-prodi').onchange = $('#f-angkatan').onchange = () => {
  state.offset = 0;
  loadMahasiswa();
};
$('#prev').onclick = () => {
  state.offset = Math.max(0, state.offset - state.limit);
  loadMahasiswa();
};
$('#next').onclick = () => {
  state.offset += state.limit;
  loadMahasiswa();
};
$('#btn-tambah-mhs').onclick = openTambahMahasiswa;

$('#kelas-cari').oninput = renderKelas;
$('#kelas-body').onclick = (e) => {
  const tr = e.target.closest('tr[data-kelas]');
  if (!tr || !e.target.closest('button')) return;
  $('#krs-kelas').value = tr.dataset.kelas;
  location.hash = '#krs';
};

$('#mk-form').onsubmit = async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  const body = { kode: f.kode, nama: f.nama, sks: Number(f.sks), semester: Number(f.semester), prodi_id: f.prodi_id ? Number(f.prodi_id) : null };
  const r = await api('POST', '/matakuliah', body);
  $('#mk-result').innerHTML = renderTx(r, `Tambah ${f.kode}`);
  if (r.ok) loadMatakuliah();
};

$('#krs-form').onsubmit = submitKrs;
$('#btn-drop').onclick = dropKrs;
$('#krs-mhs').oninput = $('#krs-kelas').oninput = updateRouting;
$('#btn-refresh-2pc').onclick = loadMonitor;
$('#btn-recover').onclick = runRecover;

// Status shard diperbarui berkala; halaman dashboard & monitor ikut di-refresh.
setInterval(async () => {
  const page = (location.hash || '#dashboard').slice(1);
  const h = await loadHealth();
  if (page === 'dashboard' && h) renderShardCards(h);
  if (page === 'monitor') loadMonitor();
}, 5000);

loadHealth().then(route);
