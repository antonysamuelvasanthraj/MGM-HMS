/**
 * The running bill of an in-patient stay, as the patient record shows it: every bed and room with what it cost,
 * theatre cases, the daily and added charges, every line of the stay's bills day by day with who added it,
 * and the advances, payments and refunds. An earlier stay opens in a window with the same content.
 *
 * This is a screen, not a paper: the printed stay bill is built in bill-print.js like every other money paper.
 */
import {
  api, apiError, can, state, navigate, esc, bind, toast, modal, pill, money, closeLayers,
  fmtDate, fmtDateTime, fmtTime, todayISO, modeLabel, receiptKind,
} from './views/_kit.js';
import { collectBill } from './collect.js';

const PAYER = { insurance: 'Insurance / TPA', aarogyasri: 'Aarogyasri', corporate: 'Corporate', trust: 'Trust' };
const SCHEMES = ['aarogyasri'];
const WARD_KIND = { general: 'General ward', semi_private: 'Semi-private room', private: 'Private room', special: 'Special room', deluxe: 'Deluxe room',
  icu: 'ICU', nicu: 'NICU', picu: 'PICU', hdu: 'HDU', ot: 'OT / recovery', labour: 'Labour room', postop: 'Post-operative ward', er_obs: 'ER observation' };
const kindLabel = (k) => WARD_KIND[k] || String(k || 'Ward').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
/** What a bill line is, in a word (and the pill it sits in). */
const SOURCE = { room: ['Room / bed', 'info'], daily: ['Daily charge', 'neutral'], hourly: ['Hourly charge', 'neutral'], added: ['Added charge', 'neutral'],
  ot: ['OT / surgery', 'brand'], pharmacy: ['Pharmacy', 'neutral'], consumable: ['Consumables', 'neutral'], package: ['Package', 'info'],
  lab: ['Lab', 'neutral'], scan: ['Scan', 'neutral'], procedure: ['Procedure', 'neutral'], doctor: ['Doctor', 'neutral'], nursing: ['Nursing', 'neutral'],
  equipment: ['Equipment', 'neutral'], emergency: ['Emergency', 'neutral'], waiver: ['Waiver', 'success'], other: ['Other charge', 'neutral'] };
const sourcePill = (k) => { const [label, tone] = SOURCE[k] || SOURCE.other; return `<span class="pill-${tone}">${esc(label)}</span>`; };
const BILL_TYPE = { IP: 'In-patient', ER: 'Emergency', LAB: 'Lab', IMAGING: 'Scan', OP: 'Out-patient', PHARM: 'Pharmacy', PROC: 'Procedure' };
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const stayDay = (a) => Math.max(1, Math.ceil(((a.discharged_at ? new Date(a.discharged_at.replace(' ', 'T')) : new Date()) - new Date(String(a.admitted_at).replace(' ', 'T'))) / 864e5));
const perDay = (rate) => `${money(rate, rate % 1 ? 2 : 0)} / day`;
const qtyText = (q) => (Number.isInteger(Number(q)) ? String(q) : String(r2(q)));
const later = (stamp) => !!stamp && new Date(String(stamp).replace(' ', 'T')) > new Date();
/** Has the hospital any service billed by the day or by the hour (beds apart)? Only then is "Daily / hourly charge" offered. */
export const hasRepeatingServices = () => (state.meta?.services || []).some((s) => s.active !== 0 && ['day', 'hour'].includes(s.billing_unit) && s.category !== 'bed');
/** Stop reasons written by the bed move ("Moved to ot ward") in the words the screen uses. */
const reasonText = (t) => String(t || '').replace(/^Moved to (\w+) ward$/, (m, k) => (WARD_KIND[k] ? `Moved to ${WARD_KIND[k].replace(/^[A-Z][a-z]/, (c) => c.toLowerCase())}` : m));

/** Days listed one by one before the older ones fold into "Earlier days". */
const RECENT_DAYS = 10;
/** Which day blocks the reader opened or closed (kept while the screen refreshes itself). */
const dayState = new Map();
const isOpen = (admissionId, day, index) => { const k = `${admissionId}:${day}`; return dayState.has(k) ? dayState.get(k) : index < 3; };

const section = (title, note, body, count = '') => `<div>
  <div class="flex flex-wrap items-baseline justify-between gap-x-3 mb-1.5"><h3 class="font-label-lg text-label-lg">${esc(title)}${count ? ` <span class="font-data-mono text-on-surface-variant">${esc(count)}</span>` : ''}</h3>
    ${note ? `<p class="text-body-sm text-on-surface-variant">${note}</p>` : ''}</div>
  <div class="rounded-lg border border-outline-variant overflow-x-auto">${body}</div></div>`;

/* ----------------------------------------------------------------- totals */

function totalsStrip(s) {
  const t = s.totals, payer = PAYER[s.admission.financial_category] || '';
  const boxes = [[s.running ? 'Charges so far' : 'Bill total', money(t.charges, 2), t.discount > 0.005 ? `after bill discount ${money(t.discount, 2)}` : `${s.lines.length} line(s) on the bill`, '']];
  if (t.advance > 0.005 || s.running) boxes.push(['Advance received', money(t.advance, 2), t.advance > 0.005 ? 'deposit during the stay' : 'none yet', '']);
  boxes.push([t.advance > 0.005 ? 'Paid (other than advance)' : 'Paid', money(t.payment, 2), '', '']);
  if (t.refund > 0.005) boxes.push(['Refunded', money(t.refund, 2), 'given back to the patient', '']);
  if (t.cover > 0.005) boxes.push([payer ? `Billed to ${payer} / free` : 'Payer / free', money(t.cover, 2), '', '']);
  if (t.payer_due > 0.005) boxes.push([`Pending with ${payer || 'payer'}`, money(t.payer_due, 2), 'claimed by the hospital, not collected here', 'text-info']);
  if (t.patient_due > 0.005) boxes.push(['Balance due', money(t.patient_due, 2), payer ? 'to collect from the patient' : 'still to be paid', 'text-danger']);
  if (t.advance_in_hand > 0.005) boxes.push([s.running ? 'Advance in hand' : 'Advance to return', money(t.advance_in_hand, 2), s.running ? 'not yet used' : 'to be given back', 'text-success']);
  if (!(t.patient_due > 0.005) && !(t.advance_in_hand > 0.005)) boxes.push(['Balance due', money(0, 2), t.payer_due > 0.005 ? 'nothing to collect from the patient' : t.charges > 0.005 ? 'paid in full' : 'no charges yet', 'text-success']);
  return `<div class="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">${boxes.map(([label, value, sub, tone]) => `<div class="rounded-lg border border-outline-variant px-3 py-2 min-w-0">
      <div class="text-label-sm uppercase tracking-wider text-on-surface-variant">${esc(label)}</div>
      <div class="font-data-mono text-title-md font-semibold tnum ${tone}">${value}</div>
      ${sub ? `<div class="text-body-sm text-on-surface-variant">${esc(sub)}</div>` : ''}</div>`).join('')}</div>`;
}

/* ------------------------------------------------------------ rooms and beds */

function movesTable(s) {
  if (!s.moves.length) return '';
  const rows = s.moves.map((m, k) => {
    const where = [m.ward_name, m.bed_no].filter(Boolean).join(' · ') || m.label;
    const charge = m.never_charged
      ? `<span class="pill-neutral">No bed charge</span><div class="text-body-sm text-on-surface-variant mt-0.5">${/discharge/i.test(m.note || '') ? 'Discharged' : 'Moved on'} before a bed-day began here</div>`
      : `<span class="font-data-mono">${perDay(m.rate)}</span><div class="text-body-sm text-on-surface-variant">${later(m.charge_from) ? `starts ${fmtDateTime(m.charge_from)} — the day already begun is on the bed before`
        : `from ${fmtDateTime(m.charge_from)}${m.charge_to ? ` to ${fmtDateTime(m.charge_to)}` : m.current ? ' — running' : ''}`}</div>`;
    return `<tr><td class="font-data-mono text-on-surface-variant">${k + 1}</td>
      <td><div class="font-label-lg text-label-lg">${esc(where)}</div><div class="mt-0.5 flex flex-wrap gap-1"><span class="pill-neutral">${esc(kindLabel(m.ward_kind))}</span>${m.current ? '<span class="pill-success pill-dot">Here now</span>' : ''}</div></td>
      <td class="text-body-sm whitespace-nowrap">${fmtDateTime(m.moved_in_at)}${m.moved_by ? `<div class="text-on-surface-variant">${k ? 'moved' : 'admitted'} by ${esc(m.moved_by)}</div>` : ''}</td>
      <td class="text-body-sm whitespace-nowrap">${m.moved_out_at ? fmtDateTime(m.moved_out_at) : '<span class="text-on-surface-variant">—</span>'}</td>
      <td>${charge}</td>
      <td class="num">${m.never_charged ? '—' : m.days_billed}</td>
      <td class="num font-semibold">${money(m.amount, 2)}</td></tr>`;
  }).join('');
  const total = r2(s.moves.reduce((t, m) => t + m.amount, 0));
  return section('Rooms and beds', 'A bed is charged for each started 24 hours; after a move the new bed is charged from the end of the day already started.',
    `<table class="tbl"><thead><tr><th>#</th><th>Ward / room · bed</th><th>Moved in</th><th>Moved out</th><th>Bed charge</th><th class="num">Days billed</th><th class="num">Amount</th></tr></thead>
      <tbody>${rows}${s.moves.length > 1 ? `<tr class="font-semibold"><td colspan="6" class="text-right">Rooms and beds, total</td><td class="num">${money(total, 2)}</td></tr>` : ''}</tbody></table>`,
    s.moves.length > 1 ? `${s.moves.length - 1} move(s)` : '');
}

/* --------------------------------------------------------------- theatre */

function otTable(s) {
  if (!s.ot_cases.length) return '';
  const rows = s.ot_cases.map((o) => {
    const when = o.started_at ? `${fmtDateTime(o.started_at)}${o.ended_at ? ` to ${fmtTime(o.ended_at)}` : ' — in progress'}` : `planned ${fmtDateTime(o.scheduled_at)}`;
    const team = [o.surgeon_name, o.anaesthetist_name && `Anaesthesia: ${o.anaesthetist_name}`].filter(Boolean).join(' · ');
    const onBill = o.billed ? `<span class="pill-success pill-dot">On bill ${esc(o.bill_no || '')}</span><div class="text-body-sm text-on-surface-variant mt-0.5">${fmtDateTime(o.billed_at)}</div>`
      : o.pending ? '<span class="pill-warning pill-dot">Not on the bill yet</span><div class="text-body-sm text-on-surface-variant mt-0.5">Added when the case is completed</div>'
        : o.total > 0.005 ? '<span class="pill-neutral">Not billed</span>' : '<span class="pill-warning pill-dot">No charges entered</span>';
    return `<tr><td><div class="font-data-mono text-body-sm">${esc(o.booking_no)}</div><div class="mt-0.5">${pill(o.status)}</div></td>
      <td><div class="font-label-lg text-label-lg">${esc(o.procedure)}</div><div class="text-body-sm text-on-surface-variant">${esc([o.theatre, team].filter(Boolean).join(' · '))}</div></td>
      <td class="text-body-sm">${when}</td>
      <td class="text-body-sm min-w-[230px]">${o.lines.length ? o.lines.map((l) => `<div class="flex justify-between gap-3"><span>${esc(l.description)}${l.qty > 1 ? ` × ${qtyText(l.qty)}` : ''}</span><span class="font-data-mono">${money(l.amount, 2)}</span></div>`).join('') : '<span class="text-on-surface-variant">—</span>'}</td>
      <td class="num font-semibold">${money(o.total, 2)}</td><td>${onBill}</td></tr>`;
  }).join('');
  return section('Theatre (OT) and surgery', 'Theatre, surgeon and anaesthesia charges go on the running bill when the case is completed.',
    `<table class="tbl"><thead><tr><th>Case</th><th>Procedure</th><th>When</th><th>Charges</th><th class="num">Amount</th><th>On the bill</th></tr></thead><tbody>${rows}</tbody></table>`,
    `${s.ot_cases.length} case(s)`);
}

/* ------------------------------------------------- daily and added charges */

function chargesTable(s) {
  if (!s.charges.length) return '';
  const rate = (c) => (c.unit === 'day' ? perDay(c.rate) : c.unit === 'hour' ? `${money(c.rate)} / hour` : money(c.rate, 2));
  const stateOf = (c) => (c.unit === 'once' ? '<span class="pill-neutral">One time</span>' : c.status === 'active' ? (later(c.started_at) ? '<span class="pill-neutral">Not started yet</span>' : pill('active', 'Running'))
    : c.status === 'ended' ? pill('closed', 'Ended') : pill('cancelled', 'Stopped'));
  const rows = s.charges.map((c) => `<tr><td><div>${esc(c.description)}</div>${c.stop_reason ? `<div class="text-body-sm text-on-surface-variant">${esc(reasonText(c.stop_reason))}${c.stopped_by_name ? ` — ${esc(c.stopped_by_name)}` : ''}</div>` : ''}</td>
      <td class="num whitespace-nowrap">${rate(c)}</td><td class="text-body-sm whitespace-nowrap">${fmtDateTime(c.started_at)}</td>
      <td class="text-body-sm whitespace-nowrap">${c.unit === 'once' ? '—' : c.ended_at ? fmtDateTime(c.ended_at) : `<span class="text-on-surface-variant">${later(c.started_at) ? '—' : 'still running'}</span>`}</td>
      <td class="num">${c.unit === 'hour' ? `${qtyText(c.qty_billed)} h` : c.unit === 'once' ? 'once' : `${c.days_billed} d`}</td>
      <td class="num font-semibold">${money(c.amount, 2)}</td><td class="whitespace-nowrap">${stateOf(c)}</td><td class="text-body-sm whitespace-nowrap">${esc(c.added_by_name || '—')}</td></tr>`).join('');
  return section('Daily and added charges', 'Doctor visits, nursing, monitor, oxygen and other charges put on this stay.',
    `<table class="tbl"><thead><tr><th>Charge</th><th class="num">Rate</th><th>From</th><th>Until</th><th class="num">Billed</th><th class="num">Amount</th><th>State</th><th>Added by</th></tr></thead><tbody>${rows}</tbody></table>`,
    `${s.charges.length}`);
}

/* -------------------------------------------------------- every charge, by day */

function lineRow(l, many) {
  const note = [l.batch_no && `Batch ${l.batch_no}`, l.order_no && `Order ${l.order_no}`, l.returned_qty > 0 && `Returned ${qtyText(l.returned_qty)}`,
    l.discount > 0.005 && `After discount ${money(l.discount, 2)}${l.discount_reason ? ` (${l.discount_reason})` : ''}`,
    // money was taken for this very charge: say on which receipt (that receipt prints this charge and nothing else)
    l.paid_on && !l.waiver && `${l.paid_on.left > 0.005 ? 'Part paid' : 'Paid'} on receipt ${l.paid_on.receipts.join(', ')}`].filter(Boolean).join(' · ');
  // a bed-day or a daily / hourly cycle is put on the bill by the system; a one-time charge by whoever added it
  const auto = !l.by_name && ['room', 'daily', 'hourly'].includes(l.source);
  const who = l.by_name || (l.source === 'added' && l.charge_by_name) || '';
  return `<tr class="${l.waived ? 'text-on-surface-variant' : ''}">
    <td class="font-data-mono text-body-sm whitespace-nowrap">${fmtTime(l.at)}</td>
    <td><div class="${l.waived ? 'line-through' : ''}">${esc(l.description)}</div>${note ? `<div class="text-body-sm text-on-surface-variant">${esc(note)}</div>` : ''}</td>
    <td class="whitespace-nowrap">${sourcePill(l.source)}${l.waived ? ' <span class="pill-neutral">Waived</span>' : ''}</td>
    ${many ? `<td class="font-data-mono text-body-sm">${esc(l.bill_no)}</td>` : ''}
    <td class="num">${qtyText(l.qty)}</td><td class="num">${money(l.rate, 2)}</td>
    <td class="num font-semibold ${l.waived ? 'line-through' : ''}">${money(l.amount, 2)}</td>
    <td class="text-body-sm whitespace-nowrap">${auto ? `<span class="text-on-surface-variant"${l.charge_by_name ? ` title="Charge started by ${esc(l.charge_by_name)}"` : ''}>Automatic</span>` : who ? esc(who) : l.ordered_by_name ? `<span title="Ordered by">${esc(l.ordered_by_name)}</span>` : '—'}</td></tr>`;
}

function linesByDay(s) {
  if (!s.lines.length) return section('Every charge on the bill', '', '<p class="p-4 text-body-md text-on-surface-variant">No charges on this stay yet.</p>');
  const many = s.bills.length > 1, days = new Map();
  // '' holds lines saved before the time of each charge was kept: listed last, under their own heading
  for (const l of s.lines) { const d = String(l.at || '').slice(0, 10); if (!days.has(d)) days.set(d, []); days.get(d).push(l); }
  const keys = [...days.keys()].filter(Boolean).sort().reverse(), today = todayISO();
  const head = `<thead><tr><th>Time</th><th>Particulars</th><th>Type</th>${many ? '<th>Bill</th>' : ''}<th class="num">Qty</th><th class="num">Rate</th><th class="num">Amount</th><th>Added by</th></tr></thead>`;
  const chev = '<span class="material-symbols-outlined text-[18px] text-on-surface-variant stay-chev" aria-hidden="true">chevron_right</span>';
  const block = (d, k) => { const list = days.get(d), sum = r2(list.reduce((t, l) => t + l.amount, 0)), key = d || 'undated';
    const title = d ? `${d === today ? 'Today · ' : ''}${fmtDate(d)}` : 'Day not recorded <span class="font-normal text-body-sm text-on-surface-variant">· older charges saved without a date</span>';
    return `<details data-stay-day="${esc(key)}" class="border-b border-outline-variant last:border-b-0" ${isOpen(s.admission.id, key, k) ? 'open' : ''}>
      <summary class="flex flex-wrap items-center justify-between gap-3 px-3 py-2 bg-surface-container-low cursor-pointer select-none">
        <span class="flex flex-wrap items-center gap-1 font-label-lg text-label-lg">${chev}${title}</span>
        <span class="text-body-sm text-on-surface-variant">${list.length} charge(s) · <b class="font-data-mono text-on-surface">${money(sum, 2)}</b></span></summary>
      <div class="overflow-x-auto"><table class="tbl">${head}<tbody>${list.map((l) => lineRow(l, many)).join('')}</tbody></table></div></details>`; };
  // a long stay: the latest days are listed, the days before them fold into one row (nothing is left out)
  const recent = keys.slice(0, RECENT_DAYS), earlier = keys.slice(RECENT_DAYS);
  let blocks = recent.map(block).join('');
  if (earlier.length) { const list = earlier.flatMap((d) => days.get(d)), sum = r2(list.reduce((t, l) => t + l.amount, 0));
    blocks += `<details data-stay-day="earlier" class="border-b border-outline-variant last:border-b-0" ${isOpen(s.admission.id, 'earlier', RECENT_DAYS) ? 'open' : ''}>
      <summary class="flex flex-wrap items-center justify-between gap-3 px-3 py-2 bg-surface-container-low cursor-pointer select-none">
        <span class="flex items-center gap-1 font-label-lg text-label-lg">${chev}Earlier days · ${fmtDate(earlier[earlier.length - 1])} to ${fmtDate(earlier[0])}</span>
        <span class="text-body-sm text-on-surface-variant">${earlier.length} day(s) · ${list.length} charge(s) · <b class="font-data-mono text-on-surface">${money(sum, 2)}</b></span></summary>
      <div class="border-t border-outline-variant">${earlier.map((d, k) => block(d, k + RECENT_DAYS)).join('')}</div></details>`; }
  if (days.has('')) blocks += block('', keys.length ? RECENT_DAYS : 0);
  const t = s.totals;
  const foot = `<div class="flex flex-wrap justify-end gap-x-6 gap-y-1 px-3 py-2 border-t border-outline-variant text-body-md">
      ${t.discount > 0.005 ? `<span>Charges before bill discount <b class="font-data-mono">${money(t.line_total, 2)}</b></span><span>Bill discount <b class="font-data-mono">− ${money(t.discount, 2)}</b></span>` : ''}
      <span>${s.running ? 'Charges so far' : 'Bill total'} <b class="font-data-mono">${money(t.charges, 2)}</b></span></div>`;
  return section('Every charge on the bill', 'Newest day first. Click a day to open or close it.', blocks + foot, `${s.lines.length}`);
}

/* ------------------------------------------------------------- bills, receipts */

function billsTable(s, opts) {
  if (s.bills.length < 2) return '';
  const rows = s.bills.map((b) => `<tr><td class="font-data-mono text-body-sm">${esc(b.bill_no)}</td><td>${esc(BILL_TYPE[b.bill_type] || b.bill_type)}</td>
      <td class="num">${money(b.total, 2)}</td><td class="num text-success">${money(b.paid, 2)}</td>
      <td class="num ${b.patient_due > 0.005 ? 'text-danger font-semibold' : ''}">${b.patient_due > 0.005 ? money(b.patient_due, 2) : b.balance < -0.005 ? `advance ${money(-b.balance, 2)}` : '—'}</td>
      <td>${pill(b.status)}</td>
      <td class="text-right whitespace-nowrap">${opts.collect && b.patient_due > 0.005 && b.bill_type !== 'PHARM' ? `<button class="btn-primary btn-xs" data-sa-collect="${b.id}">Collect</button> ` : ''}<button class="btn-secondary btn-xs" data-sa-bill="${b.id}">Bill details</button> <button class="btn-ghost btn-xs" data-sa-print="${b.id}" title="Print this bill"><span class="material-symbols-outlined text-[15px]">print</span></button></td></tr>`).join('');
  return section('Bills of this stay', 'Each bill is collected and printed on its own.',
    `<table class="tbl"><thead><tr><th>Bill</th><th>Type</th><th class="num">Total</th><th class="num">Received</th><th class="num">Due</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table>`, `${s.bills.length}`);
}

/** What a receipt was taken for, in a few words: "CBC, X-Ray Chest PA + 2 more". */
const paidForText = (list) => `${list.slice(0, 2).join(', ')}${list.length > 2 ? ` + ${list.length - 2} more` : ''}`;

function receiptsTable(s) {
  const many = s.bills.length > 1, print = ['billing.view', 'payment.view', 'payment.collect', 'finance.view'].some((p) => can(p));
  const body = s.receipts.length ? `<table class="tbl"><thead><tr><th>Receipt</th><th>Date and time</th><th>Type</th>${many ? '<th>Bill</th>' : ''}<th>Mode</th><th class="num">Amount</th><th>Received by</th>${print ? '<th></th>' : ''}</tr></thead><tbody>
      ${s.receipts.map((p) => `<tr><td class="font-data-mono text-body-sm">${esc(p.receipt_no)}</td><td class="text-body-sm whitespace-nowrap">${fmtDateTime(p.created_at)}</td>
        <td>${receiptKind(p)}${p.paid_for?.length ? `<div class="text-body-sm text-on-surface-variant" title="${esc(p.paid_for.join(', '))}">for ${esc(paidForText(p.paid_for))}</div>` : ''}</td>
        ${many ? `<td class="font-data-mono text-body-sm">${esc(p.bill_no)}</td>` : ''}<td>${esc(modeLabel(p.mode))}${p.reference && p.kind !== 'refund' ? ` <span class="text-body-sm text-on-surface-variant">${esc(p.reference)}</span>` : ''}</td>
        <td class="num font-semibold ${p.amount < 0 ? 'text-danger' : 'text-success'}">${money(p.amount, 2)}</td><td class="text-body-sm">${esc(p.received_by_name || '—')}</td>
        ${print ? `<td class="text-right"><button class="btn-ghost btn-xs" data-sa-receipt="${p.id}" title="Print this receipt: what it was taken for, and nothing else" aria-label="Print receipt ${esc(p.receipt_no)}"><span class="material-symbols-outlined text-[15px]">print</span></button></td>` : ''}</tr>`).join('')}</tbody></table>`
    : '<p class="p-4 text-body-md text-on-surface-variant">No money received on this stay yet.</p>';
  return section('Advances, payments and refunds', '', body, s.receipts.length ? `${s.receipts.length}` : '');
}

/* ------------------------------------------------------------------ the card */

/** Buttons for the stay: what this login may do with it. */
function actions(s, { inWindow = false, billingPage = false } = {}) {
  const a = s.admission, ip = s.bills.find((b) => b.id === s.ip_bill_id), out = [];
  if (ip && can('payment.collect') && !SCHEMES.includes(a.financial_category)) {
    const due = ip.patient_due;
    if (s.running) out.push(`<button class="btn-primary btn-sm" data-sa-collect="${ip.id}" title="Advance (deposit) or payment on the in-patient bill">${PAYER[a.financial_category] ? 'Collect deposit / co-pay' : due > 0.005 ? `Collect advance / payment (${money(due)})` : 'Take advance'}</button>`);
    else if (due > 0.005) out.push(`<button class="btn-primary btn-sm" data-sa-collect="${ip.id}">Collect ${money(due, 2)}</button>`);
  }
  // the desk adds charges on the billing page (money can be taken with them) and starts a repeating charge apart;
  // a ward login, which takes no money, adds either kind from one small window
  if (s.running && !inWindow && (can('billing.create') || can('ipd.manage'))) out.push(`<button class="btn-secondary btn-sm" data-sa-add title="${billingPage ? 'Opens the billing page: add the charges, take what is paid now and leave the rest due on the running bill' : 'Add a daily, hourly or one-time charge to this stay'}"><span class="material-symbols-outlined text-[15px]">add</span>Add charge</button>${billingPage && hasRepeatingServices()
    ? '<button class="btn-secondary btn-sm" data-sa-daily title="Start a charge that repeats every day or every hour until it is stopped, such as nursing, monitor or oxygen">Daily / hourly charge</button>' : ''}`);
  if (s.running && !inWindow && can('ipd.manage')) out.push('<button class="btn-secondary btn-sm" data-sa-move title="Move the patient to another ward, room, ICU or the theatre / recovery beds">Change room / bed</button>');
  if (ip) out.push(`<button class="btn-secondary btn-sm" data-sa-print="${ip.id}" title="Print the itemised bill of the stay"><span class="material-symbols-outlined text-[15px]">print</span>Print bill</button>
    <button class="btn-secondary btn-sm" data-sa-bill="${ip.id}">Bill details</button>`);
  return out.join('');
}

const pendingNote = (s) => (s.totals.ot_pending > 0.005 ? `<div class="rounded-lg border border-warning/40 bg-warning-bg px-3 py-2 text-body-md"><b>Theatre charges of ${money(s.totals.ot_pending, 2)} are not on the bill yet.</b> They are added when the case is marked completed in the OT screen.</div>` : '');

/** Everything below the heading: totals, rooms, theatre, charges, every line, receipts. */
export function stayAccountBody(s, opts = {}) {
  const collect = can('payment.collect');
  return `<div class="stay-lines space-y-4">${totalsStrip(s)}${pendingNote(s)}${billsTable(s, { ...opts, collect })}${movesTable(s)}${otTable(s)}${chargesTable(s)}${linesByDay(s)}${receiptsTable(s)}</div>`;
}

const headLine = (s) => { const a = s.admission;
  return [a.ip_no, [a.ward_name, a.bed_no].filter(Boolean).join(' · '), a.consultant_name, `admitted ${fmtDateTime(a.admitted_at)}`,
    a.discharged_at ? `discharged ${fmtDateTime(a.discharged_at)}` : `day ${stayDay(a)}`, PAYER[a.financial_category] ? `${PAYER[a.financial_category]}${a.claim?.claim_no ? ` case ${a.claim.claim_no}` : ''}` : ''].filter(Boolean).map(esc).join(' · '); };

/** The card in the patient record. `billingPage`: this login adds charges on the billing page (see wireStayAccount). */
export function stayAccountCard(s, { billingPage = false } = {}) {
  if (!s?.admission) return '';
  return `<section class="card" data-stay-account="${s.admission.id}">
    <header class="flex flex-wrap items-start justify-between gap-3 px-4 py-3 border-b border-outline-variant">
      <div class="min-w-0"><h2 class="panel-title flex flex-wrap items-center gap-2">${s.running ? 'Running in-patient bill' : 'In-patient bill of this stay'} ${pill(s.admission.status, s.running && s.admission.status === 'admitted' ? 'Still admitted' : undefined)}</h2>
        <p class="text-body-sm text-on-surface-variant mt-0.5">${headLine(s)}</p></div>
      <div class="flex flex-wrap items-center gap-2">${actions(s, { billingPage })}</div>
    </header>
    <div class="p-4">${stayAccountBody(s)}</div></section>`;
}

/** Shown in place of the card when the running bill could not be read (the record itself still opens). */
export const stayAccountUnavailable = () => '<section class="card p-4" data-stay-account-failed><h2 class="panel-title">Running in-patient bill</h2><p class="text-body-md text-on-surface-variant mt-1">The running bill could not be loaded just now. It is tried again by itself; the bill also opens from Current IPD bill / deposit above.</p></section>';

/**
 * Buttons of the card. Bound once on `root` (the screen, or a window): the card inside may be redrawn any number of times.
 * stay() gives the account now on screen, patient() the patient, after() refreshes whatever is behind.
 * addCharge(stay), when given, opens the billing page for "Add charge"; without it the small charge window opens.
 */
export function wireStayAccount(root, { stay, patient, after, close = null, addCharge = null, stack = false }) {
  const leave = () => { close?.(); };
  const stayRef = (s) => ({ id: s.admission.id, patient_name: patient()?.name || '', ip_no: s.admission.ip_no, admitted_at: s.admission.admitted_at,
    consultant_id: s.admission.consultant_id, consultant_name: s.admission.consultant_name });
  // opened on top of a list: the payment window goes on top of that list too, and the list is still there afterwards
  bind(root, 'click', '[data-sa-collect]', (_e, b) => { leave(); return collectBill(+b.dataset.saCollect, after, { stack }); });
  bind(root, 'click', '[data-sa-print]', async (_e, b) => { const { printBill } = await import('./views/bills.js'); return printBill(+b.dataset.saPrint); });
  bind(root, 'click', '[data-sa-bill]', (_e, b) => { leave(); if (close) closeLayers(); navigate(`/bill/${b.dataset.saBill}`); });
  bind(root, 'click', '[data-sa-receipt]', async (_e, b) => {
    try { const [rc, { receiptDoc, showDoc }] = await Promise.all([api.get(`/payments/${b.dataset.saReceipt}/receipt`), import('./bill-print.js')]); showDoc(receiptDoc(rc)); }
    catch (e) { apiError(e, 'Could not open the receipt'); } });
  bind(root, 'click', '[data-sa-add]', async () => { const s = stay(); if (!s?.admission) return;
    if (addCharge) return addCharge(s);
    const { addChargeForm } = await import('./views/admissions.js');
    return addChargeForm(stayRef(s), after); });
  bind(root, 'click', '[data-sa-daily]', async () => { const s = stay(); if (!s?.admission) return;
    const { addChargeForm } = await import('./views/admissions.js');
    return addChargeForm(stayRef(s), after, { repeating: true }); });
  bind(root, 'click', '[data-sa-move]', async () => { const s = stay(); if (!s?.admission) return;
    const { transferBed } = await import('./views/admissions.js');
    return transferBed({ id: s.admission.id, patient_name: patient()?.name || '', bed_no: s.admission.bed_no }, after); });
  // remember which days the reader opened or closed, so a refresh of the screen leaves them as they were
  bind(root, 'click', '[data-stay-day] > summary', (_e, summary) => { const d = summary.parentElement, card = d.closest('[data-stay-account]');
    if (card) dayState.set(`${card.dataset.stayAccount}:${d.dataset.stayDay}`, !d.open); });
}

/** An earlier (or any) stay of the patient, in a window. `stack` keeps the window it was opened from (a line of a list). */
export async function openStayAccount(patient, admissionId, after, { stack = false } = {}) {
  let s;
  try { s = await api.get(`/patients/${patient.id}/stay-account?admission_id=${admissionId}`); } catch (e) { apiError(e, 'Could not open the bill of this stay'); return; }
  if (!s?.admission) { toast('No in-patient bill was found for this stay', 'info'); return; }
  // opened from a line that only knew the stay: the name comes with the account
  patient = { ...(s.patient || {}), ...patient, name: patient.name || s.patient?.name || '', uhid: patient.uhid || s.patient?.uhid || '' };
  modal({
    stack, title: `${s.running ? 'Running in-patient bill' : 'In-patient bill'} — ${s.admission.ip_no}`, subtitle: `${esc(patient.name || '')}${patient.uhid ? ` · ${esc(patient.uhid)}` : ''} · ${headLine(s)}`, size: 'xl',
    body: `<div data-stay-account="${s.admission.id}">${stayAccountBody(s, { inWindow: true })}</div>`,
    footer: `<button class="btn-secondary" data-close>Close</button>${actions(s, { inWindow: true })}`,
    // bound on this window's own box (the layer behind it is shared by every window, and would keep the buttons of an earlier one)
    onMount(root, close) {
      const win = root.querySelector('[role=dialog]');
      if (win) win.dataset.about = `stay:${+s.admission.id}`;   // its own IP number, written inside it, is not offered again (open-line.js)
      wireStayAccount(win || root, { stay: () => s, patient: () => patient, after: () => after?.(), close, stack });
    },
  });
}
