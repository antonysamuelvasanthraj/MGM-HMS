/**
 * One sheet for every report. The table on screen, the printed page, the Excel file and the CSV are all drawn here
 * from the same result — { title, heading, from, to, subtitle, kpis, columns, rows, totals, blocks } — so a report
 * reads the same wherever it is opened: the report centre, a dashboard tile, or a report made in Settings.
 *
 * Rules of the sheet
 *  - a number, a date or a bill number is never broken across two lines; a heading never breaks inside a word
 *  - money that is zero shows a dash on screen and on paper, and is left empty in Excel and CSV
 *  - counts carry no decimals
 *  - a report with no rows has no total line
 *  - the paper (upright or sideways) and the letter size are chosen from what the columns need
 *  - on screen a line opens what is behind it (`row._open`, decided by server/report-open.js; the click is client/src/open-line.js);
 *    paper and files carry the columns only
 */
import { esc, money, fmtDate, fmtDateTime, printDocument, printLetterhead, toast, recordExport, modal, csvCell, closeLayers } from './ui.js';
import { opens, primary } from './open-line.js';
import { setting, can } from './store.js';
import { api, qs } from './api.js';
import { navigate } from './router.js';

const DASH = '<span class="text-on-surface-variant">—</span>';
export const isNum = (c) => c.type === 'money' || c.type === 'number';
const none = (v) => v === null || v === undefined || v === '';
const zero = (c, v) => c.type === 'money' && Math.abs(+v) < 0.005;
const inr = (v) => Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const count = (v) => Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const dmy = (d) => String(d || '').slice(0, 10).split('-').reverse().join('-');

/** A cell on screen. */
export function cell(c, v) {
  if (none(v)) return DASH;
  if (c.type === 'money') return zero(c, v) ? DASH : money(v, 2);
  if (c.type === 'number') return Number.isFinite(+v) ? count(v) : esc(v);
  if (c.type === 'date') return fmtDate(v);
  if (c.type === 'datetime') return `<span class="whitespace-nowrap">${esc(fmtDateTime(v))}</span>`;
  return esc(v);
}

/** The same cell as plain text for paper: money without the rupee sign (the heading names the amount), a dash for nothing. */
export function text(c, v) {
  if (none(v)) return '';
  if (c.type === 'money') return zero(c, v) ? '—' : inr(v);
  if (c.type === 'number') return Number.isFinite(+v) ? count(v) : String(v);
  if (c.type === 'date') return fmtDate(v);
  if (c.type === 'datetime') return fmtDateTime(v);
  return String(v);
}

export const kpiValue = (k) => (k.type === 'money' ? money(k.value, 2)
  : k.type === 'pct' ? (none(k.value) ? '—' : `${Number(k.value).toLocaleString('en-IN')}%`)
  : k.type === 'text' ? esc(k.value ?? '—')
  : Number(k.value || 0).toLocaleString('en-IN'));

/** A total line is shown only when the table has rows. */
const hasTotals = (t) => (t.rows || []).length > 0 && Object.keys(t.totals || {}).length > 0;
/** The total line as cells: the label spans the columns before the first total, the rest sit under their own column. */
function totalCells(t) {
  const first = t.columns.findIndex((c) => t.totals[c.key] !== undefined);
  const label = t.total_label || 'Total';
  const cells = [];
  if (first > 0) cells.push({ span: first, label });
  t.columns.forEach((c, i) => { if (i >= Math.max(first, 0)) cells.push({ c, value: t.totals[c.key] }); });
  return cells;
}
/** The total line as one value per column (Excel, CSV): the label goes in the last text column before the first total. */
function totalRow(t) {
  const first = t.columns.findIndex((c) => t.totals[c.key] !== undefined);
  let at = -1;
  for (let i = 0; i < (first < 0 ? t.columns.length : first); i++) if (!isNum(t.columns[i])) at = i;
  if (at < 0 && first !== 0) at = 0;
  return Object.fromEntries(t.columns.map((c, i) => [c.key, i === at ? (t.total_label || 'Total') : t.totals[c.key] ?? '']));
}

/* ------------------------------------------------------------------ screen */

/**
 * A folded report (category → its lines, consultant → their bills): a head row carries `_head`, its lines carry `_in`.
 * The heads that are open are kept in `view.open`; a report with `open_all` starts with every head open.
 */
export const openHeads = (r) => new Set(r.collapsible && r.open_all ? r.rows.filter((row) => row._head !== undefined).map((row) => row._head) : []);
const headCount = (r) => r.rows.filter((row) => row._head !== undefined).length;
/** "8 categories · 56 lines" for a folded report, "35 rows" for a plain one. */
export const countText = (r, shown) => (r.collapsible ? `${headCount(r)} ${r.group_label || 'groups'} · ${r.rows.length - headCount(r)} lines`
  : `${shown === r.rows.length ? shown : `${shown} of ${r.rows.length}`} rows`);

/**
 * The rows a reader sees: the search, then the sort. A folded report shows its heads and the lines of the heads that are open;
 * a search shows every line that matches, under its head.
 */
export function rowsInView(r, view = {}) {
  const s = String(view.search || '').trim().toLowerCase();
  const match = (row) => r.columns.some((c) => String(row[c.key] ?? '').toLowerCase().includes(s));
  if (r.collapsible) {
    if (!s) return r.rows.filter((row) => row._in === undefined || view.open?.has(row._in));
    const hit = new Set(r.rows.filter((row) => row._in !== undefined && match(row)).map((row) => row._in));
    return r.rows.filter((row) => (row._head !== undefined ? hit.has(row._head) : match(row)));
  }
  let rows = r.rows;
  if (s) rows = rows.filter(match);
  const c = view.sort && r.sortable !== false ? r.columns.find((x) => x.key === view.sort) : null;
  if (c) rows = [...rows].sort((a, b) => (isNum(c) ? (+a[c.key] || 0) - (+b[c.key] || 0) : String(a[c.key] ?? '').localeCompare(String(b[c.key] ?? ''), 'en', { numeric: true })) * view.dir);
  return rows;
}
/** How many leading columns the head of a group takes for its name: every column before the first number the head carries. */
const headSpan = (t, row) => { const i = t.columns.findIndex((c) => isNum(c) && !none(row[c.key])); return i < 0 ? t.columns.length : i; };
/** What goes on paper and into a file: a folded report carries the heads and the lines of the heads open on screen. */
const forPaper = (r, view) => (r.collapsible && view?.open ? { ...r, rows: r.rows.filter((row) => row._in === undefined || view.open.has(row._in)) } : r);

/** A column whose value is a code or a name of something that can be opened: the cell opens that, whatever the line opens. */
const CELL_KIND = { bill_no: 'bill', receipt_no: 'receipt', uhid: 'patient', patient: 'patient', patient_name: 'patient', ip_no: 'stay', encounter_no: 'visit', voucher_no: 'voucher', order_no: 'order' };
/** Told once under a report whose lines open something. */
export const opensHint = (r) => (r.opens ? '<span class="text-body-sm text-on-surface-variant" data-opens-hint>Press a line to see what is behind it.</span>' : '');

/** `view` = { sort, dir, search, open } ; `action(row)` adds a last column of buttons. */
export function tableHtml(t, rows, view = {}, { sortable = true, action = null, maxHeight = '62vh', empty = 'No records for this period' } = {}) {
  const sort = sortable && t.sortable !== false;
  const arrow = (c) => (view.sort === c.key ? (view.dir > 0 ? ' ▲' : ' ▼') : '');
  // numbers, dates and codes (bill no, receipt no, patient id) stay on one line; names and remarks may wrap
  const plain = rows.filter((row) => !row.bold);
  const nw = t.columns.map((c) => isNum(c) || c.type === 'date' || c.type === 'datetime' || plain.every((row) => { const s = String(row[c.key] ?? ''); return s.length <= 26 && !/\s/.test(s); }));
  // a column of names or remarks keeps room for its words (up to about 30 letters), so a service name is not stacked seven lines high
  const room = t.columns.map((c, i) => (nw[i] ? 0 : Math.min(30, plain.reduce((m, row) => Math.max(m, String(row[c.key] ?? '').length), 0))));
  // a folded report keeps its last column, the amount, in view while the other columns scroll sideways
  const last = t.columns.length - 1, pin = (i) => (t.collapsible && !action && i === last && isNum(t.columns[last]) ? ' rep-pin' : '');
  const head = t.columns.map((c, i) => `<th class="${isNum(c) ? 'num' : ''}${pin(i)}${sort ? ' cursor-pointer select-none' : ''}"${room[i] > 12 ? ` style="min-width:${Math.round(room[i] * 7.6)}px"` : ''}${sort ? ` data-sort="${esc(c.key)}" aria-sort="${view.sort === c.key ? (view.dir > 0 ? 'ascending' : 'descending') : 'none'}"` : ''}>${esc(c.label)}${sort ? arrow(c) : ''}</th>`).join('')
    + (action ? '<th class="rep-act"></th>' : '');
  const searching = !!String(view.search || '').trim();
  const fold = (row) => !!t.collapsible && row._head !== undefined;
  const isOpen = (row) => searching || !!view.open?.has(row._head);
  const chevron = (row) => `<span class="material-symbols-outlined text-[18px] align-middle" aria-hidden="true">${isOpen(row) ? 'expand_more' : 'chevron_right'}</span>`;
  const value = (row, c) => (row.bold && none(row[c.key]) ? '' : cell(c, row[c.key]));
  // what a line opens, and what one cell of it opens (a figure with a list of its own, a bill number, a patient)
  const lineKind = (row) => Object.keys(primary(row._open) || {})[0];
  const lineOpens = (row) => (row._open && !fold(row) ? opens(row._open) : '');
  const cellOpens = (row, c, kind) => {
    const o = row._open;
    if (!o || fold(row)) return '';
    const list = o.cells?.[c.key]?.list;
    if (list) return opens({ list }, { cell: true });
    const k = CELL_KIND[c.key];
    if (!k || !o[k] || k === kind || none(row[c.key])) return '';
    return opens(k === 'stay' ? { stay: o.stay, patient: o.patient } : k === 'order' ? { order: o.order, order_kind: o.order_kind } : { [k]: o[k] }, { cell: true });
  };
  // the head of a group is one line: its name and how many lines it holds, then its own numbers under their columns
  const cells = (row) => {
    const span = fold(row) ? headSpan(t, row) : 0;
    const name = span > 0 ? `<td colspan="${span}">${chevron(row)} ${esc(row._head)}${row._note ? ` <span class="font-normal text-on-surface-variant">· ${esc(row._note)}</span>` : ''}</td>` : '';
    const kind = row._open ? lineKind(row) : '';
    return name + t.columns.map((c, i) => (i < span ? '' : `<td class="${isNum(c) ? 'num' : ''}${nw[i] ? ' nw' : ''}${pin(i)}"${cellOpens(row, c, kind)}>${i === 0 && fold(row) ? chevron(row) : ''}${value(row, c)}</td>`)).join('');
  };
  const body = rows.map((row) => `<tr class="${row.bold ? 'font-semibold bg-surface-container-low' : ''}${fold(row) ? ' cursor-pointer' : ''}"${fold(row) ? ` data-toggle="${esc(row._head)}" role="button" tabindex="0" aria-expanded="${isOpen(row)}" title="Press to open or close"` : lineOpens(row)}>${cells(row)}${action ? `<td class="rep-act text-right whitespace-nowrap">${row.bold ? '' : action(row)}</td>` : ''}</tr>`).join('')
    || `<tr><td colspan="${t.columns.length + (action ? 1 : 0)}" class="text-center py-10 text-on-surface-variant">${esc(empty)}</td></tr>`;
  const total = hasTotals(t) ? `<tr class="font-semibold border-t-2 border-outline">${totalCells(t).map((x) => (x.span
    ? `<td colspan="${x.span}" class="text-right">${esc(x.label)}</td>`
    : `<td class="${isNum(x.c) ? 'num' : ''} nw${pin(t.columns.indexOf(x.c))}">${x.value !== undefined ? cell(x.c, x.value) : ''}</td>`)).join('')}${action ? '<td class="rep-act"></td>' : ''}</tr>` : '';
  return `<div class="overflow-auto"${maxHeight ? ` style="max-height:${maxHeight}"` : ''}><table class="tbl rep${t.columns.length > 9 ? ' rep-dense' : ''}"><thead><tr>${head}</tr></thead><tbody>${body}${total}</tbody></table></div>`;
}

/** Open all / Close all for a folded report (nothing for a plain one). */
export const foldButtons = (r) => (r.collapsible ? `<button type="button" class="btn-ghost btn-sm" data-open-all>Open all</button><button type="button" class="btn-ghost btn-sm" data-close-all>Close all</button>` : '');
/** Press a head, Open all, Close all: returns true when the click was one of these and `view.open` changed. */
export function foldClick(r, view, target) {
  if (!r.collapsible) return false;
  const head = target.closest('[data-toggle]');
  if (head) { const k = head.dataset.toggle; if (view.open.has(k)) view.open.delete(k); else view.open.add(k); return true; }
  if (target.closest('[data-open-all]')) { view.open = new Set(r.rows.filter((row) => row._head !== undefined).map((row) => row._head)); return true; }
  if (target.closest('[data-close-all]')) { view.open = new Set(); return true; }
  return false;
}

/** The small tables under a report (summary, payments by mode …). */
export function blocksHtml(r) {
  return (r.blocks || []).map((b) => `<div class="card overflow-hidden" data-block><div class="px-4 py-2.5 border-b border-outline-variant font-label-lg text-label-lg">${esc(b.title)}</div>
    ${tableHtml(b, b.rows, {}, { sortable: false, maxHeight: '', empty: 'Nothing to show' })}</div>`).join('');
}

export function kpisHtml(r, cls = 'grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3') {
  return (r.kpis || []).length ? `<div class="${cls}">${r.kpis.map((k) => `<div class="card p-3">
      <div class="font-label-sm text-label-sm uppercase tracking-wider text-on-surface-variant">${esc(k.label)}</div>
      <div class="text-headline-sm font-semibold tabular-nums mt-0.5">${kpiValue(k)}</div></div>`).join('')}</div>` : '';
}

export const periodText = (r) => (r.from === r.to ? fmtDate(r.to) : `${fmtDate(r.from)} – ${fmtDate(r.to)}`);
/** The line under the hospital name on paper, in the words the old registers used. */
export const headingText = (r) => r.heading || `${r.title}${r.from && r.to && !r.no_period ? (r.from === r.to ? ` on ${dmy(r.to)}` : ` from ${dmy(r.from)} to ${dmy(r.to)}`) : ''}`;

/* -------------------------------------------------------------------- CSV */

function csvLines(t) {
  const q = (v) => { const s = csvCell(v).replace(/"/g, '""'); return /[",\n\r]/.test(s) ? `"${s}"` : s; };
  const val = (c, v) => (none(v) || zero(c, v) ? '' : isNum(c) && Number.isFinite(+v) ? Math.round(+v * 100) / 100 : v);
  const line = (row) => t.columns.map((c) => q(val(c, row[c.key]))).join(',');
  const lines = [t.columns.map((c) => q(String(c.label || c.key))).join(','), ...t.rows.map(line)];
  if (hasTotals(t)) lines.push(line(totalRow(t)));
  return lines;
}

function save(filename, content, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
/** A report may name its own files (`file`: a built report is named after its title); one without a period carries the day it was read. */
const fileName = (r, ext) => `${r.file || r.id}_${r.no_period ? r.to : `${r.from}_${r.to}`}.${ext}`;

export function exportCSV(full, view) {
  const r = forPaper(full, view);
  if (!r.rows.length && !(r.blocks || []).some((b) => b.rows.length)) { toast('Nothing to export', 'warning'); return; }
  const lines = csvLines(r);
  for (const b of r.blocks || []) lines.push('', `"${String(b.title).replace(/"/g, '""')}"`, ...csvLines(b));
  save(fileName(r, 'csv'), `﻿${lines.join('\n')}`, 'text/csv;charset=utf-8');
  recordExport(fileName(r, 'csv'), r.rows.length, 'csv');
  toast(`${r.rows.length} rows exported`, 'success');
}

/* ------------------------------------------------------------------ Excel */

const xml = (s) => String(s ?? '').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));

function tableXml(t) {
  const head = `<Row>${t.columns.map((c) => `<Cell ss:StyleID="${isNum(c) ? 'hr' : 'h'}"><Data ss:Type="String">${xml(c.label || c.key)}</Data></Cell>`).join('')}</Row>`;
  const one = (row, bold) => `<Row>${t.columns.map((c) => {
    const v = row[c.key];
    if (none(v) || zero(c, v)) return bold ? '<Cell ss:StyleID="b"/>' : '<Cell/>';
    if (isNum(c) && Number.isFinite(+v)) {
      const whole = c.type === 'number' && Number.isInteger(+v);
      const style = c.type === 'money' ? (bold ? 'nb' : 'n') : whole ? (bold ? 'ib' : 'i') : bold ? 'b' : '';
      return `<Cell${style ? ` ss:StyleID="${style}"` : ''}><Data ss:Type="Number">${+v}</Data></Cell>`;
    }
    const shown = c.type === 'date' || c.type === 'datetime' ? text(c, v) : v;
    return `<Cell${bold ? ' ss:StyleID="b"' : ''}><Data ss:Type="String">${xml(shown)}</Data></Cell>`;
  }).join('')}</Row>`;
  return `${head}${t.rows.map((row) => one(row, !!row.bold)).join('')}${hasTotals(t) ? one(totalRow(t), true) : ''}`;
}

/** SpreadsheetML — opens in Excel and LibreOffice with real numbers, set column widths and a header; no library needed. */
export function exportExcel(full, view) {
  const r = forPaper(full, view);
  const widths = r.columns.map((c) => {
    const longest = Math.max(String(c.label || '').length, ...r.rows.slice(0, 500).map((row) => text(c, row[c.key]).length));
    return Math.max(42, Math.min(300, Math.round(longest * 5.8 + 16)));
  });
  const line = (s, style = '') => `<Row><Cell${style ? ` ss:StyleID="${style}"` : ''}><Data ss:Type="String">${xml(s)}</Data></Cell></Row>`;
  const kpis = (r.kpis || []).map((k) => `<Row><Cell ss:StyleID="b"><Data ss:Type="String">${xml(k.label)}</Data></Cell>${k.type === 'text' ? `<Cell><Data ss:Type="String">${xml(k.value)}</Data></Cell>`
    : `<Cell ss:StyleID="${k.type === 'money' ? 'n' : 'i'}"><Data ss:Type="Number">${+k.value || 0}</Data></Cell>`}</Row>`).join('');
  const blocks = (r.blocks || []).map((b) => `<Row/>${line(b.title, 'b')}${tableXml(b)}`).join('');
  const doc = `<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Styles><Style ss:ID="h"><Font ss:Bold="1"/><Interior ss:Color="#F1C6CC" ss:Pattern="Solid"/><Alignment ss:Vertical="Center" ss:WrapText="1"/></Style>
<Style ss:ID="hr"><Font ss:Bold="1"/><Interior ss:Color="#F1C6CC" ss:Pattern="Solid"/><Alignment ss:Horizontal="Right" ss:Vertical="Center" ss:WrapText="1"/></Style>
<Style ss:ID="b"><Font ss:Bold="1"/></Style>
<Style ss:ID="n"><NumberFormat ss:Format="#,##0.00"/></Style><Style ss:ID="nb"><Font ss:Bold="1"/><NumberFormat ss:Format="#,##0.00"/></Style>
<Style ss:ID="i"><NumberFormat ss:Format="#,##0"/></Style><Style ss:ID="ib"><Font ss:Bold="1"/><NumberFormat ss:Format="#,##0"/></Style>
<Style ss:ID="t"><Font ss:Bold="1" ss:Size="13"/></Style></Styles>
<Worksheet ss:Name="${xml(String(r.title).replace(/[:\\/?*[\]]/g, '-').slice(0, 30))}"><Table>
${widths.map((w) => `<Column ss:AutoFitWidth="0" ss:Width="${w}"/>`).join('')}
${line(setting('hospital_name', ''), 't')}${line(headingText(r), 'b')}${r.filters_text ? line(`Filters: ${r.filters_text}`) : ''}${r.subtitle && r.print_note !== false ? line(r.subtitle) : ''}
${kpis}<Row/>
${tableXml(r)}${blocks}<Row/>${line(printedLine(r))}</Table></Worksheet></Workbook>`;
  save(fileName(r, 'xls'), doc, 'application/vnd.ms-excel');
  toast('Excel file downloaded', 'success');
}

/* ------------------------------------------------------------------ paper */

const printedLine = (r) => {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  let h = d.getHours(); const ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12;
  return `Printed at ${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(h)}:${p(d.getMinutes())}:${p(d.getSeconds())} ${ap}${r.printed_by ? ` by ${r.printed_by}` : ''}`;
};

/** What each column needs on paper: whether it may wrap, and how many letters wide it is. */
function measure(t) {
  const rows = t.rows.slice(0, 600);
  return t.columns.map((c, i) => {
    // the head of a group prints its name across the leading columns, so it does not count for the width of those
    const cells = rows.filter((row) => !(t.collapsible && row._head !== undefined && i < headSpan(t, row))).map((row) => text(c, row[c.key]));
    if (hasTotals(t) && t.totals[c.key] !== undefined) cells.push(text(c, t.totals[c.key]));
    const longest = cells.reduce((m, s) => Math.max(m, s.length), 0);
    const headWord = String(c.label || '').split(/\s+/).reduce((m, w) => Math.max(m, w.length), 0);
    const spaced = cells.some((s) => /\s/.test(s));
    // numbers, dates and codes stay on one line; names and remarks may wrap between words
    const nowrap = isNum(c) || c.type === 'date' || (c.type !== 'datetime' && ((!spaced && longest <= 26) || longest <= 14));
    const word = cells.reduce((m, s) => Math.max(m, ...s.split(/\s+/).map((w) => w.length)), 0);
    const chars = nowrap ? Math.max(longest, headWord) : Math.max(headWord, Math.min(word, 22), Math.min(longest, c.type === 'datetime' ? 12 : 22));
    return { nowrap, chars: Math.max(chars, 3) };
  });
}

function paperTable(t, m, cls = '') {
  // a column that may wrap still keeps room for its words: a name is not broken into three lines while a remarks column takes the page
  const th = t.columns.map((c, i) => `<th class="${isNum(c) ? 'r' : ''}${m[i].nowrap && String(c.label || '').length <= m[i].chars ? ' nw' : ''}"${m[i].nowrap ? '' : ` style="min-width:${(m[i].chars * 0.54).toFixed(1)}em"`}>${esc(c.label)}</th>`).join('');
  const body = t.rows.map((row) => {
    const span = t.collapsible && row._head !== undefined ? headSpan(t, row) : 0;   // the head of a group: its name across the leading columns
    return `<tr${row.bold ? ' class="b"' : ''}>${span > 0 ? `<td colspan="${span}">${esc(row._head)}${row._note ? ` · ${esc(row._note)}` : ''}</td>` : ''}${t.columns.map((c, i) => (i < span ? '' : `<td class="${isNum(c) ? 'r ' : ''}${m[i].nowrap ? 'nw' : ''}">${esc(text(c, row[c.key]))}</td>`)).join('')}</tr>`;
  }).join('')
    || `<tr><td colspan="${t.columns.length}" style="text-align:center;padding:14px;color:#526176">No records</td></tr>`;
  const total = hasTotals(t) ? `<tr class="tot">${totalCells(t).map((x) => (x.span
    ? `<td colspan="${x.span}" class="r">${esc(x.label)}</td>`
    : `<td class="${isNum(x.c) ? 'r ' : ''}nw">${x.value !== undefined ? esc(text(x.c, x.value)) : ''}</td>`)).join('')}</tr>` : '';
  return `<table class="rs ${cls}" data-fit><thead><tr>${th}</tr></thead><tbody>${body}${total}</tbody></table>`;
}

/**
 * The printed report: the hospital letterhead, the report line, the table, the summary tables and who printed it.
 * The paper turns sideways only when the columns need the room, and the letters shrink before a number would wrap.
 */
export function printReport(full, view) {
  const r = forPaper(full, view);
  const m = measure(r), n = r.columns.length;
  const chars = m.reduce((s, x) => s + x.chars, 0);
  // room across the page in CSS pixels (A4 less the margins and the sheet's own padding), letters about 0.56 of their height wide
  const fits = (px) => (px - n * 9) / (chars * 0.56);
  const upright = fits(690);
  const landscape = upright < 9;
  const size = Math.max(7, Math.min(11, landscape ? fits(1020) : upright));
  const kpis = r.print_kpis === false || !(r.kpis || []).length ? '' : `<div class="kp">${r.kpis.map((k) => `<div><span>${esc(k.label)}</span><b>${kpiValue(k)}</b></div>`).join('')}</div>`;
  const blocks = (r.blocks || []).map((b) => `<div class="blk"><h3>${esc(b.title)}</h3>${paperTable(b, measure(b), b.columns.length >= 5 ? '' : 'half')}</div>`).join('');
  printDocument(r.title, `<style>
    body{font:${size.toFixed(2)}px/1.35 Inter,Arial,system-ui,sans-serif;color:#111;padding:10px 12px}
    .note{color:#444;margin:6px 0 8px;font-size:.92em}
    .kp{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}.kp div{border:1px solid #cfd6df;border-radius:5px;padding:4px 9px}.kp span{display:block;font-size:.8em;text-transform:uppercase;color:#526176}
    table.rs{width:100%;border-collapse:collapse;table-layout:auto;margin-top:8px;font-size:${size.toFixed(2)}px}
    table.rs.half{width:auto;min-width:46%}
    table.rs th,table.rs td{padding:.32em .45em;border:1px solid #9aa5b1;text-align:left;vertical-align:top;font-size:inherit;line-height:1.3;word-break:normal;overflow-wrap:break-word;hyphens:manual}
    table.rs th{background:#eef1f5;font-weight:700;vertical-align:middle;word-break:keep-all;overflow-wrap:normal}
    table.rs .r{text-align:right;font-variant-numeric:tabular-nums}
    table.rs .nw{white-space:nowrap}
    table.rs tr.b td{font-weight:700;background:#f5f7fa}
    table.rs tr.tot td{font-weight:700;border-top:2px solid #111;background:#f5f7fa}
    table.rs thead{display:table-header-group} table.rs tr{page-break-inside:avoid;break-inside:avoid}
    .blk{margin-top:12px;page-break-inside:avoid;break-inside:avoid}.blk h3{font-size:1.05em;font-weight:700;margin:0 0 2px}
    .by{margin-top:10px;font-size:.9em;color:#333}
  </style>
  ${printLetterhead(headingText(r), r.filters_text ? `Filters: ${r.filters_text}` : '')}
  ${r.subtitle && r.print_note !== false ? `<p class="note">${esc(r.subtitle)}</p>` : ''}${kpis}
  ${paperTable(r, m)}${blocks}
  <p class="by">${esc(printedLine(r))}</p>`, { width: 1100, paper: landscape ? 'A4 landscape' : 'A4' });
}

/* ----------------------------------------------------------- report window */

const PAGE = 100;
/**
 * A report in a window, for the figures on a dashboard: the list behind the number, with search, Print, Excel and CSV.
 * `row` buttons: Collect (a bill with a patient due) and Open (the patient record). `after` runs when money was taken.
 * `stack` keeps the window it was opened from (a line of a list that opens another list): closing returns to it.
 */
export async function openReport({ id, query = {}, title = '', after = null, stack = false }) {
  let r;
  try { r = await api.get(`/reports/run/${id}${qs(query)}`); }
  catch (err) { toast(err.payload?.error === 'forbidden' ? 'Your login cannot open this list' : 'Could not open the list', 'danger'); return; }
  const view = { search: '', sort: null, dir: 1, page: 0, open: openHeads(r) };
  const action = (row) => `${row._bill_id && +row._due > 0.005 && can('payment.collect') ? `<button class="btn-primary btn-xs" data-collect="${+row._bill_id}">Collect</button> ` : ''}${row._patient_id && can('patient.view') ? `<button class="btn-ghost btn-xs" data-patient="${+row._patient_id}">Open</button>` : ''}`;
  const hasAction = r.rows.some((row) => row._bill_id || row._patient_id);
  const shown = () => rowsInView(r, view);
  const exportAs = async (format) => {
    try { await api.post(`/reports/export/${r.id}`, { format, query: { ...query, preset: 'custom', from: r.from, to: r.to } }); }
    catch { toast('Could not authorise the export', 'danger'); return; }
    if (format === 'csv') exportCSV(r, view); else if (format === 'excel') exportExcel(r, view); else printReport(r, view);
  };
  modal({ stack, title: title || r.title, subtitle: `${esc(r.no_period ? fmtDate(r.to) : periodText(r))}${r.filters_text ? ` · ${esc(r.filters_text)}` : ''}${r.subtitle ? ` · ${esc(r.subtitle)}` : ''}`, size: r.columns.length > 11 ? 'full' : 'xl',
    body: `<div class="space-y-3" data-report-window>${kpisHtml(r, 'grid grid-cols-2 md:grid-cols-4 gap-2')}
      <div class="flex flex-wrap items-center gap-2"><input type="search" class="field field-sm !h-8 max-w-xs" placeholder="Search in this list…" data-search aria-label="Search rows">
        <span class="text-body-sm text-on-surface-variant" data-count></span>${foldButtons(r)}${opensHint(r)}<div class="flex-1"></div><div class="flex items-center gap-2" data-pager></div></div>
      <div class="border border-outline-variant rounded-lg overflow-hidden" data-table></div><div class="space-y-3" data-blocks>${blocksHtml(r)}</div></div>`,
    footer: `${!r.hidden && (can('reports.view') || can('reports.reception') || can('reports.pharmacy')) ? '<button class="btn-ghost" data-centre>Open in the report centre</button>' : ''}<div class="flex-1"></div>
      <button class="btn-secondary" data-x="excel"><span class="material-symbols-outlined text-[16px]">table_view</span>Excel</button><button class="btn-secondary" data-x="csv">CSV</button>
      <button class="btn-secondary" data-x="pdf"><span class="material-symbols-outlined text-[16px]">print</span>Print / PDF</button><button class="btn-primary" data-close>Close</button>`,
    onMount(root, close) {
      const box = root.querySelector('[role=dialog]');   // the window itself: it keeps its listeners while a payment window is on top
      const draw = () => {
        const rows = shown(), pages = r.collapsible ? 1 : Math.max(1, Math.ceil(rows.length / PAGE));
        view.page = Math.min(view.page, pages - 1);
        box.querySelector('[data-table]').innerHTML = tableHtml(r, r.collapsible ? rows : rows.slice(view.page * PAGE, (view.page + 1) * PAGE), view, { action: hasAction ? action : null, maxHeight: '48vh', empty: 'Nothing in this list' });
        box.querySelector('[data-count]').textContent = countText(r, rows.length);
        box.querySelector('[data-pager]').innerHTML = pages > 1 ? `<span class="text-body-sm text-on-surface-variant">Page ${view.page + 1} of ${pages}</span>
          <button class="btn-secondary btn-sm" data-pg="-1" ${view.page ? '' : 'disabled'}>Previous</button><button class="btn-secondary btn-sm" data-pg="1" ${view.page < pages - 1 ? '' : 'disabled'}>Next</button>` : '';
      };
      const reload = async () => { try { r = await api.get(`/reports/run/${id}${qs(query)}`); box.querySelector('[data-blocks]').innerHTML = blocksHtml(r); draw(); } catch { /* the window keeps what it shows */ } after?.(); };
      box.addEventListener('input', (e) => { if (e.target.matches('[data-search]')) { view.search = e.target.value; view.page = 0; draw(); } });
      box.addEventListener('click', async (e) => {
        if (!e.target.closest('button[data-collect], button[data-patient]') && foldClick(r, view, e.target)) { draw(); return; }
        const th = e.target.closest('[data-report-window] [data-sort]');
        if (th) { view.dir = view.sort === th.dataset.sort ? -view.dir : 1; view.sort = th.dataset.sort; draw(); return; }
        const pg = e.target.closest('[data-pg]'); if (pg) { view.page += +pg.dataset.pg; draw(); return; }
        const x = e.target.closest('[data-x]'); if (x) { exportAs(x.dataset.x); return; }
        const c = e.target.closest('[data-collect]'); if (c) { (await import('./collect.js')).collectBill(+c.dataset.collect, reload, { stack: true }); return; }
        const p = e.target.closest('[data-patient]'); if (p) { closeLayers(); navigate(`/patient/${p.dataset.patient}`); return; }
        if (e.target.closest('[data-centre]')) { closeLayers(); navigate(`/reports${qs({ report: r.id, ...query, preset: 'custom', from: r.from, to: r.to })}`); }
      });
      draw();
    } });
}
