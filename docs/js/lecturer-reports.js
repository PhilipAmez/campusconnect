// js/lecturer-reports.js
// Score analytics + branded report export (PDF / Excel / CSV) for the
// lecturer dashboard. Same look as the Command Center reports: gradient
// masthead, KPI tiles, key findings, charts, tables and a reference number.
// The pure helpers at the top (bins, bands, summary, insights) are shared
// with the Results page so the numbers on screen and in the report match.

export const PASS_MARK = 50;

export const BANDS = [
  { key: 'excellent', label: 'Excellent', range: '80–100%', min: 80, color: '#16a34a' },
  { key: 'good', label: 'Good', range: '70–79%', min: 70, color: '#84cc16' },
  { key: 'fair', label: 'Fair', range: '60–69%', min: 60, color: '#f59e0b' },
  { key: 'pass', label: 'Pass', range: '50–59%', min: 50, color: '#fb923c' },
  { key: 'below', label: 'Below pass mark', range: '0–49%', min: 0, color: '#ef4444' }
];

export function bandFor(pct) {
  return BANDS.find((b) => pct >= b.min) || BANDS[BANDS.length - 1];
}

export const round1 = (n) => Math.round(n * 10) / 10;

export function fmtPct(value) {
  if (value == null || Number.isNaN(value)) return '—';
  const r = round1(value);
  return Number.isInteger(r) ? `${r}%` : `${r.toFixed(1)}%`;
}

// Ten equal 10-point ranges. (The old chart tested p >= 70 && p <= 79, which
// silently dropped any score like 79.6 or 89.5 from every bucket.)
export function buildBins(percentages) {
  const bins = Array.from({ length: 10 }, (_, i) => ({
    index: i,
    min: i * 10,
    max: i === 9 ? 100 : i * 10 + 9,
    label: i === 9 ? '90–100' : `${i * 10}–${i * 10 + 9}`,
    count: 0
  }));
  percentages.forEach((p) => { bins[Math.max(0, Math.min(9, Math.floor(p / 10)))].count += 1; });
  const total = percentages.length || 1;
  bins.forEach((b) => { b.share = (b.count / total) * 100; b.band = bandFor(b.min); });
  return bins;
}

export function buildBands(percentages) {
  const total = percentages.length || 1;
  return BANDS.map((band) => {
    const count = percentages.filter((p) => bandFor(p).key === band.key).length;
    return { ...band, count, share: (count / total) * 100 };
  });
}

export function median(nums) {
  if (!nums.length) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function summarize(percentages) {
  const n = percentages.length;
  if (!n) return { count: 0, mean: null, median: null, stdDev: null, min: null, max: null, passRate: null, passCount: 0 };
  const mean = percentages.reduce((s, v) => s + v, 0) / n;
  const variance = percentages.reduce((s, v) => s + (v - mean) ** 2, 0) / n;
  const passCount = percentages.filter((p) => p >= PASS_MARK).length;
  return {
    count: n,
    mean,
    median: median(percentages),
    stdDev: Math.sqrt(variance),
    min: Math.min(...percentages),
    max: Math.max(...percentages),
    passRate: (passCount / n) * 100,
    passCount
  };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || `${one}s`)}`;

export function buildInsights({ summary, bins, awaiting = 0, lateCount = 0, completionRate = null, totalAssigned = 0 }) {
  const out = [];
  if (!summary.count) {
    out.push('No graded attempts yet. Insights appear once you have graded some submissions.');
    if (awaiting) out.push(`${plural(awaiting, 'submission')} waiting to be graded.`);
    return out;
  }
  out.push(`${plural(summary.count, 'graded attempt')}: average ${fmtPct(summary.mean)}, median ${fmtPct(summary.median)}.`);
  out.push(`${summary.passCount} of ${summary.count} (${fmtPct(summary.passRate)}) scored at or above the ${PASS_MARK}% pass mark.`);
  const top = [...bins].sort((a, b) => b.count - a.count)[0];
  if (top && top.count) out.push(`Most scores fall between ${top.label}% (${plural(top.count, 'attempt')}, ${fmtPct(top.share)} of the class).`);
  if (summary.stdDev != null && summary.count > 1) {
    out.push(`Scores range from ${fmtPct(summary.min)} to ${fmtPct(summary.max)}${summary.stdDev >= 20 ? ', a wide spread worth a closer look' : ''} (standard deviation ${round1(summary.stdDev)}).`);
  }
  if (awaiting) out.push(`${plural(awaiting, 'submission')} still awaiting grading and not included above.`);
  if (completionRate != null && totalAssigned) out.push(`Completion: ${fmtPct(completionRate)} of ${plural(totalAssigned, 'assigned student')} have submitted.`);
  if (lateCount) out.push(`${plural(lateCount, 'submission')} arrived after the deadline.`);
  return out.slice(0, 5);
}

/* ============================================================
   Library loading
   ============================================================ */
const libraryLoads = {};
function loadScriptOnce(src, key) {
  if (libraryLoads[key]) return libraryLoads[key];
  libraryLoads[key] = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.dataset.lib = key;
    script.onload = resolve;
    script.onerror = () => { delete libraryLoads[key]; script.remove(); reject(new Error(`Could not load ${key}. Check your connection and try again.`)); };
    document.head.appendChild(script);
  });
  return libraryLoads[key];
}

async function ensurePdfLibs() {
  if (!window.jspdf) await loadScriptOnce('https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js', 'jspdf');
  if (!window.jspdf?.jsPDF?.API?.autoTable) await loadScriptOnce('https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js', 'jspdf-autotable');
}
async function ensureXlsx() {
  if (!window.XLSX) await loadScriptOnce('https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js', 'xlsx');
}

let logoDataUrl;
async function loadLogo() {
  if (logoDataUrl !== undefined) return logoDataUrl;
  try {
    const res = await fetch('logo.png');
    if (!res.ok) throw new Error('no logo');
    const blob = await res.blob();
    logoDataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  } catch {
    logoDataUrl = null; // the report still renders with a drawn mark
  }
  return logoDataUrl;
}

/* ============================================================
   Helpers
   ============================================================ */
const slug = (s) => String(s || 'report').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'report';

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// Student names are user-typed. A name starting with = + - or @ would be run
// as a formula when the file is opened in Excel, so it is neutralised.
export function safeCell(value) {
  const s = String(value ?? '');
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const fileStamp = () => new Date().toISOString().slice(0, 10);

function rowsToTable(rows) {
  const head = ['Student', 'Index number', 'Level', 'Quiz', 'Attempt', 'Status', 'Score', 'Max score', 'Percentage', 'Band', 'Submitted', 'On time'];
  const body = rows.map((r) => [
    safeCell(r.student), safeCell(r.index || ''), safeCell(r.level || ''), safeCell(r.quiz), r.attempt ?? '', r.status,
    r.score ?? '', r.max ?? '', r.pct == null ? '' : round1(r.pct), r.pct == null ? '' : bandFor(r.pct).label,
    r.submitted ? new Date(r.submitted).toLocaleString('en-GB') : '', r.late ? 'Late' : 'Yes'
  ]);
  return { head, body };
}

/* ============================================================
   CSV and Excel
   ============================================================ */
function exportCsv(ds) {
  const { head, body } = rowsToTable(ds.rows);
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = [head, ...body].map((r) => r.map(esc).join(',')).join('\r\n');
  downloadBlob(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }), `${slug(ds.scopeLabel)}-results-${fileStamp()}.csv`);
}

async function exportExcel(ds) {
  await ensureXlsx();
  const X = window.XLSX;
  const wb = X.utils.book_new();
  const s = ds.stats;

  const summary = [
    ['Quiz Performance Report'],
    ['Scope', ds.scopeLabel],
    ['Institution', ds.institution],
    ['Prepared by', ds.lecturerName],
    ['Generated', new Date().toLocaleString('en-GB')],
    [],
    ['Metric', 'Value'],
    ['Graded attempts', s.count],
    ['Average score', s.mean == null ? '' : round1(s.mean) / 100],
    ['Median score', s.median == null ? '' : round1(s.median) / 100],
    ['Highest score', s.max == null ? '' : round1(s.max) / 100],
    ['Lowest score', s.min == null ? '' : round1(s.min) / 100],
    ['Standard deviation (points)', s.stdDev == null ? '' : round1(s.stdDev)],
    ['Pass rate (50% and above)', s.passRate == null ? '' : round1(s.passRate) / 100],
    ['Completion rate', ds.completionRate == null ? '' : round1(ds.completionRate) / 100],
    ['Late submissions', ds.lateCount],
    ['Awaiting grading', ds.awaiting],
    [],
    ['Key findings'],
    ...ds.insights.map((t) => [t])
  ];
  const wsSummary = X.utils.aoa_to_sheet(summary);
  wsSummary['!cols'] = [{ wch: 34 }, { wch: 40 }];
  // Percent number format for the rows holding fractions.
  [8, 9, 10, 11, 13, 14].forEach((r) => { const c = wsSummary[`B${r + 1}`]; if (c && typeof c.v === 'number') c.z = '0.0%'; });
  X.utils.book_append_sheet(wb, wsSummary, 'Summary');

  const dist = [['Score range (%)', 'Students', 'Share of class'], ...ds.bins.map((b) => [b.label, b.count, round1(b.share) / 100])];
  dist.push([], ['Band', 'Students', 'Share of class'], ...ds.bands.map((b) => [`${b.label} (${b.range})`, b.count, round1(b.share) / 100]));
  const wsDist = X.utils.aoa_to_sheet(dist);
  wsDist['!cols'] = [{ wch: 28 }, { wch: 12 }, { wch: 16 }];
  for (let r = 2; r <= dist.length; r += 1) { const c = wsDist[`C${r}`]; if (c && typeof c.v === 'number') c.z = '0.0%'; }
  X.utils.book_append_sheet(wb, wsDist, 'Distribution');

  const { head, body } = rowsToTable(ds.rows);
  const wsRes = X.utils.aoa_to_sheet([head, ...body]);
  wsRes['!cols'] = [{ wch: 26 }, { wch: 16 }, { wch: 10 }, { wch: 28 }, { wch: 9 }, { wch: 11 }, { wch: 8 }, { wch: 10 }, { wch: 11 }, { wch: 18 }, { wch: 20 }, { wch: 9 }];
  wsRes['!freeze'] = { xSplit: 0, ySplit: 1 };
  X.utils.book_append_sheet(wb, wsRes, 'Results');

  if (ds.quizSummary.length > 1) {
    const qs = [['Quiz', 'Graded attempts', 'Average', 'Pass rate'], ...ds.quizSummary.map((q) => [safeCell(q.title), q.count, q.mean == null ? '' : round1(q.mean) / 100, q.passRate == null ? '' : round1(q.passRate) / 100])];
    const wsQ = X.utils.aoa_to_sheet(qs);
    wsQ['!cols'] = [{ wch: 36 }, { wch: 16 }, { wch: 12 }, { wch: 12 }];
    for (let r = 2; r <= qs.length; r += 1) ['C', 'D'].forEach((col) => { const c = wsQ[`${col}${r}`]; if (c && typeof c.v === 'number') c.z = '0.0%'; });
    X.utils.book_append_sheet(wb, wsQ, 'Quiz comparison');
  }

  X.writeFile(wb, `${slug(ds.scopeLabel)}-report-${fileStamp()}.xlsx`);
}

/* ============================================================
   PDF
   ============================================================ */
const P = {
  ink: [26, 20, 46], mute: [112, 106, 138], violet: [124, 58, 237], violetDark: [58, 24, 124], navy: [16, 10, 36],
  blue: [59, 130, 246], green: [16, 185, 129], amber: [245, 158, 11], pink: [236, 72, 153], red: [239, 68, 68],
  panel: [247, 245, 253], line: [226, 222, 242], lavender: [205, 197, 240]
};

function gradient(doc, x, y, w, h, c1, c2) {
  const bands = 80;
  for (let i = 0; i < bands; i += 1) {
    const t = i / (bands - 1);
    doc.setFillColor(Math.round(c1[0] + (c2[0] - c1[0]) * t), Math.round(c1[1] + (c2[1] - c1[1]) * t), Math.round(c1[2] + (c2[2] - c1[2]) * t));
    doc.rect(x + (w / bands) * i, y, w / bands + 1, h, 'F');
  }
}

function brandMark(doc, x, y, size, logo) {
  if (logo) { try { doc.addImage(logo, 'PNG', x, y, size, size); return; } catch { /* draw the mark instead */ } }
  doc.setFillColor(...P.violet);
  doc.roundedRect(x, y, size, size, size * 0.24, size * 0.24, 'F');
  doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(size * 0.62);
  doc.text('P', x + size / 2, y + size * 0.72, { align: 'center' });
}

function sectionLabel(doc, text, x, y) {
  doc.setFont('helvetica', 'bold'); doc.setFontSize(8); doc.setTextColor(...P.violet);
  doc.text(text, x, y, { charSpace: 1.2 });
}

function ellipsize(doc, text, maxW) {
  let t = String(text ?? '');
  if (doc.getTextWidth(t) <= maxW) return t;
  while (t.length > 1 && doc.getTextWidth(`${t}…`) > maxW) t = t.slice(0, -1);
  return `${t}…`;
}

function niceMax(n) {
  if (n <= 4) return 4;
  const step = n <= 10 ? 2 : n <= 20 ? 5 : n <= 50 ? 10 : 20;
  return Math.ceil(n / step) * step;
}

// Draws the 10-bin histogram, a dashed pass-mark line and an average marker.
function drawHistogram(doc, x, y, w, h, bins, mean) {
  const axisW = 22;
  const chartX = x + axisW;
  const chartW = w - axisW;
  const labelH = 14;
  const plotH = h - labelH - 10;
  const top = y + 10;
  const maxCount = niceMax(Math.max(1, ...bins.map((b) => b.count)));

  doc.setFont('helvetica', 'normal'); doc.setFontSize(7);
  for (let i = 0; i <= 4; i += 1) {
    const gy = top + plotH - (plotH / 4) * i;
    doc.setDrawColor(...P.line); doc.setLineWidth(0.5); doc.line(chartX, gy, chartX + chartW, gy);
    doc.setTextColor(...P.mute); doc.text(String(Math.round((maxCount / 4) * i)), chartX - 5, gy + 2.5, { align: 'right' });
  }
  const slot = chartW / bins.length;
  bins.forEach((b, i) => {
    const bh = (b.count / maxCount) * plotH;
    const bx = chartX + i * slot + slot * 0.14;
    const bw = slot * 0.72;
    if (b.count) {
      doc.setFillColor(...hexToRgb(b.band.color));
      doc.roundedRect(bx, top + plotH - bh, bw, Math.max(bh, 1.5), 2, 2, 'F');
      doc.setTextColor(...P.ink); doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5);
      doc.text(String(b.count), bx + bw / 2, top + plotH - bh - 3, { align: 'center' });
    }
    doc.setFont('helvetica', 'normal'); doc.setFontSize(6.6); doc.setTextColor(...P.mute);
    doc.text(b.label, bx + bw / 2, top + plotH + 10, { align: 'center' });
  });
  // pass mark
  const passX = chartX + chartW * (PASS_MARK / 100);
  doc.setDrawColor(...P.violet); doc.setLineWidth(0.9); doc.setLineDashPattern([3, 3], 0);
  doc.line(passX, top - 4, passX, top + plotH); doc.setLineDashPattern([], 0);
  doc.setFont('helvetica', 'bold'); doc.setFontSize(6.8); doc.setTextColor(...P.violet);
  doc.text('PASS 50%', passX + 3, top - 1);
  // average marker
  if (mean != null) {
    const ax = chartX + chartW * (Math.max(0, Math.min(100, mean)) / 100);
    doc.setDrawColor(...P.navy); doc.setLineWidth(1.1); doc.line(ax, top + 4, ax, top + plotH);
    const label = `AVG ${fmtPct(mean)}`;
    const lw = doc.getTextWidth(label) + 8;
    const lx = Math.min(Math.max(ax - lw / 2, chartX), chartX + chartW - lw);
    doc.setFillColor(...P.navy); doc.roundedRect(lx, top - 8, lw, 11, 3, 3, 'F');
    doc.setTextColor(255, 255, 255); doc.setFontSize(6.6); doc.text(label, lx + lw / 2, top - 0.5, { align: 'center' });
  }
}

function drawBandBar(doc, x, y, w, bands) {
  let cx = x;
  const total = bands.reduce((s, b) => s + b.count, 0);
  if (!total) return;
  bands.forEach((b) => {
    const bw = (b.count / total) * w;
    if (!bw) return;
    doc.setFillColor(...hexToRgb(b.color)); doc.rect(cx, y, bw, 12, 'F');
    cx += bw;
  });
  const colW = w / bands.length;
  bands.forEach((b, i) => {
    const lx = x + i * colW;
    doc.setFillColor(...hexToRgb(b.color)); doc.circle(lx + 4, y + 27, 3, 'F');
    doc.setFont('helvetica', 'bold'); doc.setFontSize(7.6); doc.setTextColor(...P.ink);
    doc.text(`${b.count}  ·  ${fmtPct(b.share)}`, lx + 12, y + 29.5);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(6.8); doc.setTextColor(...P.mute);
    doc.text(ellipsize(doc, `${b.label} (${b.range})`, colW - 14), lx + 12, y + 40);
  });
}

async function exportPdf(ds) {
  await ensurePdfLibs();
  const logo = await loadLogo();
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'pt', format: 'a4', compress: true });
  const W = doc.internal.pageSize.getWidth();
  const H = doc.internal.pageSize.getHeight();
  const M = 40;
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const refNo = `PL-LEC-${slug(ds.scopeLabel).toUpperCase().slice(0, 14)}-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  const s = ds.stats;
  const title = 'Quiz Performance Report';

  // ---------- Page 1: masthead ----------
  const mastH = 150;
  gradient(doc, 0, 0, W, mastH, P.navy, P.violetDark);
  gradient(doc, 0, mastH, W, 3, P.violet, P.blue);
  doc.setFillColor(76, 41, 140); doc.circle(W - 20, 20, 90, 'F');
  doc.setFillColor(P.violetDark[0] + 6, P.violetDark[1] + 4, P.violetDark[2] + 10); doc.circle(W - 20, 20, 52, 'F');
  brandMark(doc, M, 28, 34, logo);
  doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(15); doc.text('Peerloom', M + 44, 46);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(7.5); doc.setTextColor(...P.lavender); doc.text('LECTURER STUDIO', M + 44, 58, { charSpace: 1.6 });
  doc.setFont('helvetica', 'bold'); doc.text('CONFIDENTIAL', W - M, 40, { align: 'right', charSpace: 1.4 });
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.text(now.toLocaleDateString('en-GB', { dateStyle: 'long' }), W - M, 54, { align: 'right' });
  doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(28); doc.text(title, M, 100);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(11.5); doc.setTextColor(255, 255, 255);
  doc.text(ellipsize(doc, ds.scopeLabel, W - 2 * M), M, 119);
  doc.setFontSize(9); doc.setTextColor(...P.lavender);
  doc.text(ellipsize(doc, `${ds.institution}   |   Prepared by ${ds.lecturerName}   |   Generated ${now.toLocaleString('en-GB', { dateStyle: 'long', timeStyle: 'short' })}`, W - 2 * M), M, 137);

  // ---------- KPI tiles ----------
  const kpis = [
    ['AVERAGE SCORE', fmtPct(s.mean)],
    ['MEDIAN', fmtPct(s.median)],
    ['PASS RATE (≥50%)', fmtPct(s.passRate)],
    ['COMPLETION', ds.completionRate == null ? '—' : fmtPct(ds.completionRate)],
    ['GRADED ATTEMPTS', String(s.count)],
    ['SCORE RANGE', s.count ? `${fmtPct(s.min)} – ${fmtPct(s.max)}` : '—']
  ];
  const gap = 12; const tw = (W - 2 * M - 2 * gap) / 3; const th = 54;
  const accents = [P.violet, P.blue, P.green, P.amber, P.pink, P.violetDark];
  const k0 = mastH + 24;
  kpis.forEach((k, i) => {
    const x = M + (i % 3) * (tw + gap); const y = k0 + Math.floor(i / 3) * (th + 10);
    doc.setFillColor(255, 255, 255); doc.setDrawColor(...P.line); doc.setLineWidth(0.7); doc.roundedRect(x, y, tw, th, 5, 5, 'FD');
    doc.setFillColor(...accents[i]); doc.rect(x + 12, y, 26, 2.4, 'F');
    doc.setTextColor(...P.mute); doc.setFont('helvetica', 'bold'); doc.setFontSize(7); doc.text(k[0], x + 12, y + 20, { charSpace: 0.8 });
    doc.setTextColor(...P.ink); doc.setFontSize(k[1].length > 13 ? 12.5 : 17); doc.text(k[1], x + 12, y + 43);
  });
  let y = k0 + 2 * (th + 10) + 8;

  // ---------- Key findings ----------
  sectionLabel(doc, 'KEY FINDINGS', M, y + 6);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9.2);
  const wrapW = W - 2 * M - 34;
  const wrapped = ds.insights.slice(0, 5).map((t) => doc.splitTextToSize(t, wrapW));
  const lines = wrapped.reduce((n, w2) => n + w2.length, 0);
  const boxH = 16 + lines * 12 + wrapped.length * 5;
  doc.setFillColor(...P.panel); doc.setDrawColor(...P.line); doc.setLineWidth(0.6); doc.roundedRect(M, y + 14, W - 2 * M, boxH, 5, 5, 'FD');
  doc.setFillColor(...P.violet); doc.rect(M, y + 14, 3.5, boxH, 'F');
  let ly = y + 14 + 18;
  wrapped.forEach((w2) => {
    doc.setFillColor(...P.violet); doc.circle(M + 17, ly - 3, 1.8, 'F');
    doc.setTextColor(...P.ink); doc.text(w2, M + 28, ly);
    ly += w2.length * 12 + 5;
  });
  y += 14 + boxH + 22;

  // ---------- Distribution ----------
  if (s.count) {
    const chartH = Math.min(168, H - y - 150);
    if (chartH >= 110) {
      sectionLabel(doc, 'SCORE DISTRIBUTION', M, y);
      doc.setDrawColor(...P.line); doc.setLineWidth(0.6); doc.line(M, y + 6, W - M, y + 6);
      drawHistogram(doc, M, y + 14, W - 2 * M, chartH, ds.bins, s.mean);
      y += 14 + chartH + 12;
      sectionLabel(doc, 'PERFORMANCE BANDS', M, y);
      drawBandBar(doc, M, y + 10, W - 2 * M, ds.bands);
      y += 10 + 46;
    }
  }
  doc.setFont('helvetica', 'italic'); doc.setFontSize(7.6); doc.setTextColor(...P.mute);
  doc.text('Percentages are calculated from graded attempts only. Pass mark: 50%.', M, Math.min(y + 6, H - 52));

  const runningHeader = (label) => () => {
    brandMark(doc, M, 20, 16, logo);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.setTextColor(...P.ink); doc.text('Peerloom', M + 22, 31);
    doc.setFont('helvetica', 'normal'); doc.setTextColor(...P.mute); doc.text(`|  ${label}`, M + 72, 31);
    doc.text(ellipsize(doc, ds.scopeLabel, 200), W - M, 31, { align: 'right' });
    doc.setDrawColor(...P.line); doc.setLineWidth(0.6); doc.line(M, 42, W - M, 42);
  };
  const tableStyle = {
    styles: { font: 'helvetica', fontSize: 8.5, cellPadding: { top: 5.5, bottom: 5.5, left: 6, right: 6 }, textColor: P.ink, lineWidth: 0, overflow: 'linebreak', valign: 'middle' },
    headStyles: { fillColor: P.navy, textColor: 255, fontStyle: 'bold', fontSize: 8, cellPadding: { top: 7, bottom: 7, left: 6, right: 6 } },
    alternateRowStyles: { fillColor: [250, 249, 254] },
    didDrawCell: (d) => { if (d.section === 'body') { doc.setDrawColor(...P.line); doc.setLineWidth(0.3); doc.line(d.cell.x, d.cell.y + d.cell.height, d.cell.x + d.cell.width, d.cell.y + d.cell.height); } }
  };
  const pctColour = (d, colIndex) => {
    if (d.section === 'body' && d.column.index === colIndex) {
      const v = parseFloat(d.cell.raw);
      if (!Number.isNaN(v)) { d.cell.styles.textColor = hexToRgb(bandFor(v).color).map((c) => Math.round(c * 0.8)); d.cell.styles.fontStyle = 'bold'; }
    }
  };

  // ---------- Page 2: rankings ----------
  doc.addPage();
  let y2 = 76;
  doc.setTextColor(...P.ink); doc.setFont('helvetica', 'bold'); doc.setFontSize(16); doc.text('Top performers & students needing support', M, y2);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(...P.mute);
  doc.text('Each student appears once per quiz, with their best graded attempt.', M, y2 + 15);
  y2 += 36;
  sectionLabel(doc, 'TOP PERFORMERS', M, y2);
  if (ds.top.length) {
    doc.autoTable({
      startY: y2 + 8, margin: { top: 58, left: M, right: M, bottom: 48 },
      head: [['#', 'Student', 'Quiz', 'Score', '%']],
      body: ds.top.map((r, i) => [String(i + 1), r.student, r.quiz, `${r.score} / ${r.max}`, String(round1(r.pct))]),
      ...tableStyle, columnStyles: { 0: { cellWidth: 24 }, 3: { halign: 'right', cellWidth: 64 }, 4: { halign: 'right', cellWidth: 44 } },
      didParseCell: (d) => pctColour(d, 4), didDrawPage: runningHeader(title)
    });
    y2 = doc.lastAutoTable.finalY + 30;
  } else { doc.setFontSize(9); doc.setTextColor(...P.mute); doc.text('No graded attempts yet.', M, y2 + 18); y2 += 44; }
  if (y2 > H - 160) { doc.addPage(); y2 = 76; }
  sectionLabel(doc, 'NEEDS SUPPORT (BELOW 50%)', M, y2);
  if (ds.support.length) {
    doc.autoTable({
      startY: y2 + 8, margin: { top: 58, left: M, right: M, bottom: 48 },
      head: [['Student', 'Index no.', 'Quiz', 'Score', '%']],
      body: ds.support.map((r) => [r.student, r.index || '—', r.quiz, `${r.score} / ${r.max}`, String(round1(r.pct))]),
      ...tableStyle, columnStyles: { 3: { halign: 'right', cellWidth: 64 }, 4: { halign: 'right', cellWidth: 44 } },
      didParseCell: (d) => pctColour(d, 4), didDrawPage: runningHeader(title)
    });
    y2 = doc.lastAutoTable.finalY + 30;
  } else { doc.setFontSize(9); doc.setTextColor(...P.mute); doc.text('Every graded student is at or above the pass mark.', M, y2 + 18); y2 += 44; }

  // ---------- Quiz comparison ----------
  if (ds.quizSummary.length > 1) {
    if (y2 > H - 170) { doc.addPage(); y2 = 76; }
    sectionLabel(doc, 'QUIZ COMPARISON', M, y2);
    doc.autoTable({
      startY: y2 + 8, margin: { top: 58, left: M, right: M, bottom: 48 },
      head: [['Quiz', 'Graded attempts', 'Average', 'Pass rate']],
      body: ds.quizSummary.map((q) => [q.title, String(q.count), fmtPct(q.mean), fmtPct(q.passRate)]),
      ...tableStyle, columnStyles: { 1: { halign: 'right', cellWidth: 90 }, 2: { halign: 'right', cellWidth: 70 }, 3: { halign: 'right', cellWidth: 70 } },
      didDrawPage: runningHeader(title)
    });
  }

  // ---------- Detailed results ----------
  doc.addPage();
  doc.setTextColor(...P.ink); doc.setFont('helvetica', 'bold'); doc.setFontSize(16); doc.text('Detailed results', M, 76);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(...P.mute);
  doc.text(`${plural(ds.rows.length, 'record')}  |  graded and awaiting grading`, M, 91);
  const body = ds.rows.map((r, i) => [
    String(i + 1), r.student, r.index || '—', r.quiz, r.status === 'graded' ? 'Graded' : 'Awaiting',
    r.score != null ? `${r.score} / ${r.max}` : '—', r.pct == null ? '—' : String(round1(r.pct)),
    r.submitted ? new Date(r.submitted).toLocaleDateString('en-GB') : '—'
  ]);
  doc.autoTable({
    startY: 106, margin: { top: 58, left: M, right: M, bottom: 48 },
    head: [['#', 'Student', 'Index no.', 'Quiz', 'Status', 'Score', '%', 'Submitted']],
    body: body.length ? body : [['', 'No submissions for this selection yet.', '', '', '', '', '', '']],
    ...tableStyle, styles: { ...tableStyle.styles, fontSize: 8 },
    columnStyles: { 0: { cellWidth: 24 }, 5: { halign: 'right' }, 6: { halign: 'right', cellWidth: 36 } },
    didParseCell: (d) => pctColour(d, 6), didDrawPage: runningHeader(title)
  });

  // ---------- Footers ----------
  const total = doc.internal.getNumberOfPages();
  for (let i = 1; i <= total; i += 1) {
    doc.setPage(i);
    doc.setDrawColor(...P.line); doc.setLineWidth(0.6); doc.line(M, H - 34, W - M, H - 34);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(7.5); doc.setTextColor(...P.mute);
    doc.text(`Copyright © Peerloom Technologies   |   Confidential   |   Ref ${refNo}`, M, H - 20);
    doc.text(`Page ${i} of ${total}`, W - M, H - 20, { align: 'right' });
  }
  doc.save(`${slug(ds.scopeLabel)}-report-${fileStamp()}.pdf`);
}

/* ============================================================
   Entry point
   ============================================================ */
export async function exportReport(format, dataset) {
  if (format === 'csv') return exportCsv(dataset);
  if (format === 'excel') return exportExcel(dataset);
  return exportPdf(dataset);
}