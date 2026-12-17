// Membuat tabel Markdown dari hasil JSON autocannon.
// Pemakaian: node scripts/bench-report.js results > results/RINGKASAN-BENCHMARK.md
const fs = require('fs');
const path = require('path');

const dir = process.argv[2] || 'results';
const SCEN = [
  ['single-shard', 'GET /customers/7', 'query satu shard'],
  ['scatter-gather', 'GET /customers', 'scatter-gather semua shard'],
  ['replicated', 'GET /products', 'baca tabel tereplikasi'],
];
const files = fs.readdirSync(dir).filter((f) => /^bench-\d+shard-.+\.json$/.test(f));
const data = {};
for (const f of files) {
  const [, n, s] = f.match(/^bench-(\d+)shard-(.+)\.json$/);
  const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  (data[s] = data[s] || {})[n] = {
    rps: r.requests.average, avg: r.latency.average, p99: r.latency.p99,
    total: r.requests.total, non2xx: r.non2xx, errors: r.errors + r.timeouts,
    c: r.connections, d: Math.round(r.duration),
  };
}
const configs = [...new Set(files.map((f) => f.match(/^bench-(\d+)shard/)[1]))].sort();
const fmt = (x, d = 2) => (x === undefined ? '-' : Number(x).toFixed(d));
const pct = (x, base) => (base ? `${x >= base ? '+' : ''}${(((x - base) / base) * 100).toFixed(1)}%` : '-');

const out = [];
out.push('# Ringkasan Benchmark', '');
out.push(`Dibuat: ${new Date().toISOString()}  `);
const any = Object.values(data)[0] && Object.values(Object.values(data)[0])[0];
if (any) out.push(`Parameter autocannon: \`-c ${any.c} -d ${any.d}\``, '');
for (const [key, ep, desc] of SCEN) {
  if (!data[key]) continue;
  out.push(`## ${ep} — ${desc}`, '');
  out.push('| Konfigurasi | Requests/sec | Latensi rata-rata (ms) | Latensi p99 (ms) | Total request | Non-2xx | Error | Δ req/s vs 1 shard |');
  out.push('|---|---:|---:|---:|---:|---:|---:|---:|');
  const base = data[key]['1'] && data[key]['1'].rps;
  for (const n of configs) {
    const v = data[key][n];
    if (!v) continue;
    out.push(`| ${n} shard | ${fmt(v.rps)} | ${fmt(v.avg)} | ${fmt(v.p99, 0)} | ${v.total} | ${v.non2xx} | ${v.errors} | ${n === '1' ? '—' : pct(v.rps, base)} |`);
  }
  out.push('');
}
out.push('## Tabel ringkas (req/s · avg ms · p99 ms)', '');
out.push(`| Skenario | ${configs.map((n) => `${n} shard`).join(' | ')} |`);
out.push(`|---|${configs.map(() => '---').join('|')}|`);
for (const [key, ep] of SCEN) {
  if (!data[key]) continue;
  out.push(`| ${ep} | ${configs.map((n) => (data[key][n] ? `${fmt(data[key][n].rps, 0)} · ${fmt(data[key][n].avg)} · ${fmt(data[key][n].p99, 0)}` : '-')).join(' | ')} |`);
}
out.push('');
console.log(out.join('\n'));
