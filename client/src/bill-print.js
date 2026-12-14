/**
 * One layout for every money paper handed to a patient — reception bill (OP, lab, scan, procedure, emergency),
 * pharmacy bill, in-patient bill (interim and final), consolidated visit bill, receipt, advance receipt,
 * refund voucher and the pharmacy's medicine issue slip. Every one is built from the same blocks, in the same order:
 *
 *   letterhead + title → patient strip → EVERY line item → totals (advance, paid and refunded each on its own line)
 *   → every receipt one by one (advances first) → amount in words → signatures
 *
 * A bill lists every line. A receipt lists what it was taken for and nothing else (see billDoc): the charges it paid,
 * or no charge lines at all when it is an advance or a payment on account of an in-patient bill.
 *
 * Change the look here and every desk's print changes with it. Nothing in this file moves money.
 */
import { esc, money, fmtDate, fmtDateTime, printLetterhead, printDocument, modeLabel } from './ui.js';
import { state } from './store.js';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const PAYER = { self: 'Self-pay', insurance: 'Insurance / TPA', aarogyasri: 'Aarogyasri', corporate: 'Corporate credit', trust: 'Trust', credit: 'Patient credit', free: 'Approved free treatment' };
const PAYERS = ['insurance', 'aarogyasri', 'corporate', 'trust'];
const TYPE = { OP: 'Out-patient', IP: 'In-patient', ER: 'Emergency', LAB: 'Laboratory', IMAGING: 'Scan / imaging', IMG: 'Scan / imaging', PHARM: 'Pharmacy', PKG: 'Package' };
const TITLE = { OP: 'OUT-PATIENT BILL', IP: 'IN-PATIENT BILL', ER: 'EMERGENCY BILL', LAB: 'LABORATORY BILL', IMAGING: 'SCAN / IMAGING BILL', IMG: 'SCAN / IMAGING BILL', PHARM: 'PHARMACY BILL — TAX INVOICE', PKG: 'PACKAGE BILL' };
const HEADS = [['bed', 'Room & bed'], ['consultation', 'Consultant visits'], ['ipd', 'Nursing & ward services'], ['nursing', 'Nursing & ward services'], ['emergency', 'Emergency care'],
  ['procedure', 'Procedures & OT'], ['ot', 'Procedures & OT'], ['lab', 'Laboratory'], ['imaging', 'Scan / imaging'], ['pharmacy', 'Pharmacy'], ['consumable', 'Consumables'], ['package', 'Package'], ['refund', 'Credit notes']];
const headOf = (cat) => (HEADS.find(([k]) => k === cat) || [null, 'Other charges'])[1];
const KIND = { advance: 'Advance', payment: 'Payment', refund: 'Refund' };

/** 207.5 -> "Two Hundred and Seven and Fifty Paise only" (Indian grouping). */
export function rupeesInWords(value) {
  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const two = (n) => (n < 20 ? ones[n] : tens[Math.floor(n / 10)] + (n % 10 ? ' ' + ones[n % 10] : ''));
  const three = (n) => (n >= 100 ? ones[Math.floor(n / 100)] + ' Hundred' + (n % 100 ? ' and ' : '') : '') + (n % 100 ? two(n % 100) : '');
  const total = Math.round(Math.abs(Number(value) || 0) * 100), rs = Math.floor(total / 100), ps = total % 100;
  const parts = [[Math.floor(rs / 10000000), 'Crore'], [Math.floor(rs / 100000) % 100, 'Lakh'], [Math.floor(rs / 1000) % 100, 'Thousand']].filter(([n]) => n).map(([n, u]) => two(n) + ' ' + u);
  if (rs % 1000) parts.push(three(rs % 1000));
  return `${parts.join(' ') || 'Zero'}${ps ? ` and ${two(ps)} Paise` : ''} only`;
}

/* ------------------------------------------------------------------ lines */

/** Repeated lines (daily bed, nursing, hourly monitor, the same service twice) become one line:
 *  quantity and amount summed, with the number of days and the date range. Waivers stay on their own line. */
const DAY_SUFFIX = /\s+—\s+day\s+\d+\s*(\((\d{4}-\d{2}-\d{2})\))?.*$/i;
export function mergeLines(items, fallbackStamp = '') {
  const out = new Map();
  for (const raw of items || []) {
    const i = raw.created_at || !fallbackStamp ? raw : { ...raw, created_at: fallbackStamp };   // older lines carry no time: use the bill's
    const text = String(i.description || ''), m = text.match(DAY_SUFFIX), base = text.replace(DAY_SUFFIX, '');
    const day = (m && m[2]) || String(i.created_at || '').slice(0, 10);
    const key = [i.bill_no || '', i.category || '', base.toLowerCase(), Number(i.rate || 0), Number(i.amount) < 0 ? '-' : '+', i.batch_id || '', i.visiting_doctor_id || '', i.doctor_id || ''].join('|');   // a charge another doctor ordered on a stay stays a line of its own
    let g = out.get(key);
    if (!g) { g = { ...i, description: base, qty: 0, amount: 0, discount: 0, print_paid: 0, count: 0, days: new Set(), from: day, to: day, daily: !!m }; out.set(key, g); }
    g.qty += Number(i.qty || 0); g.amount += Number(i.amount || 0); g.discount += Number(i.discount || 0); g.print_paid += Number(i.print_paid || 0); g.count++;
    if (m) g.daily = true;
    if (day) { g.days.add(day); if (!g.from || day < g.from) g.from = day; if (!g.to || day > g.to) g.to = day; }
    if (String(i.created_at || '') > String(g.created_at || '')) g.created_at = i.created_at;
  }
  return [...out.values()].map((g) => ({ ...g, qty: r2(g.qty), amount: r2(g.amount), discount: r2(g.discount), print_paid: r2(g.print_paid), dayCount: g.days.size }));
}
const dmy = (d) => String(d || '').slice(0, 10).split('-').reverse().join('-');
/** " × 5 days" (with {range:true}: " × 5 days (01-12-2026 to 05-12-2026)") for merged daily lines; " × 3" for a service repeated on separate lines. */
export function mergedNote(g, { range = false } = {}) {
  if (!g.count || g.count < 2) return '';
  if (g.daily) return ` × ${g.count} day${g.count > 1 ? 's' : ''}${range && g.from && g.to && g.from !== g.to ? ` (${dmy(g.from)} to ${dmy(g.to)})` : ''}`;
  return ` × ${g.count}`;
}
export const mergedDate = (g) => (g.from && g.to && g.from !== g.to ? `${dmy(g.from)} – ${dmy(g.to)}` : dmy(g.from || g.created_at));

/* ------------------------------------------------------------------ blocks */

// Sizes are fixed here (with !important) so the sheet measures and prints the same on half A4 and on A4.
const CSS = `<style>
.bp{font-family:Arial,Helvetica,sans-serif;color:#111;font-size:12px;line-height:1.35;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.bp [data-print-letterhead]{padding:2px 0 5px!important;gap:10px!important}
.bp [data-print-letterhead] h1{font-size:19px!important;margin:0!important;padding:0!important;border:0!important}
.bp [data-print-letterhead] p{font-size:10.5px!important;margin:1px 0!important}
.bp [data-print-letterhead] img{width:auto!important;height:46px!important}
.bp table{width:100%;border-collapse:collapse;margin:0!important}
.bp thead{background:transparent}
.bp td,.bp th{border:0;padding:3px 6px!important;vertical-align:top;text-align:left}
.bp p{margin:3px 0!important}
.bp table.strip{margin:5px 0 5px!important}
.bp .strip td{padding:1.5px 8px 1.5px 0!important;width:33.3%}
.bp .items th{background:#eef1f5;border-top:1px solid #333;border-bottom:1px solid #333;font-weight:700;white-space:nowrap}
.bp .items td{border-bottom:1px solid #d9dde3}
.bp .n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.bp .grp td{background:#f3f4f6;font-weight:700}
.bp .sub td{font-weight:700}
.bp .below{display:flex;gap:16px;align-items:flex-start;margin-top:6px}
.bp .below>.l{flex:1;min-width:0}
.bp .below>.t{flex:0 0 42%}
.bp .tot td{padding:2px 6px!important}
.bp .tot .big td{border-top:1.5px solid #111;font-weight:700}
.bp .tot .due td{border-top:1.5px solid #111;border-bottom:1.5px solid #111;font-weight:700;font-size:13px}
.bp .rc{font-size:11px}
.bp .rc th{border-bottom:1px solid #333;font-weight:700;white-space:nowrap;padding:2px 5px!important}
.bp .rc td{border-bottom:1px solid #e3e6ea;padding:2px 5px!important}
.bp .rc td:first-child{white-space:nowrap}
.bp .rc .mine td{font-weight:700}
.bp .cap{font-weight:700;margin:2px 0!important}
.bp .now{border:1.5px solid #111;padding:5px 8px;margin:2px 0 6px;font-size:13px}
.bp .fine{font-size:10px;color:#333;margin:4px 0 0!important}
.bp .terms{font-size:8.5px;line-height:1.25;color:#333;margin:4px 0 0!important}
.bp .sign{display:flex;justify-content:space-between;margin-top:22px}
.bp small{font-size:10px;color:#333}
.bp tr,.bp .sign,.bp .now,.bp .tot{break-inside:avoid}
@media (max-width:100mm){.bp .below{display:block}.bp .below>.t{margin-top:6px}}
</style>`;

/** Label / value pairs, three to a row. A pair with an empty value is left out. */
function strip(pairs) {
  const cells = pairs.filter((p) => p && p[1] !== null && p[1] !== undefined && String(p[1]).trim() !== '');
  const rows = [];
  for (let i = 0; i < cells.length; i += 3) rows.push(cells.slice(i, i + 3));
  return `<table class="strip">${rows.map((r) => `<tr>${[0, 1, 2].map((k) => `<td>${r[k] ? `<b>${esc(r[k][0])}:</b> ${esc(r[k][1])}` : ''}</td>`).join('')}</tr>`).join('')}</table>`;
}
const when = (v) => (v ? (String(v).length > 10 ? fmtDateTime(v) : fmtDate(v)) : '');
const nowStamp = () => fmtDateTime(new Date().toLocaleString('sv-SE'));          // local wall-clock, like every other time in the system
const expiry = (v) => { const s = String(v || ''); return /^\d{4}-\d{2}/.test(s) ? `${s.slice(5, 7)}/${s.slice(0, 4)}` : s || '—'; };
const neg = (v, dp = 2) => (Number(v) < 0 ? `− ${money(-v, dp)}` : money(v, dp));
const cleanName = (t) => String(t || '').replace(/\s*\(B:[^)]*\)\s*$/, '');
const ageSex = (p) => [p.age_years ?? '', p.gender || ''].filter((x) => x !== '').join(' / ');
/** A discount reason as printed: "<reason> — approved by <name>". Older entries carry leftovers (a percent note, the approver twice): they are dropped. */
const tidyReason = (t) => {
  const parts = String(t || '').split(/\s+—\s+approved by\s+/i).map((s) => s.replace(/\s*\(\d+(\.\d+)?%\)\s*$/, '').trim()).filter(Boolean);
  return parts.length > 1 ? `${parts[0]} — approved by ${parts[parts.length - 1]}` : parts[0] || '';
};

/** Service lines: S.No · Particulars · Date · Qty · Rate · (Discount) · Amount — grouped by department when the bill spans several. */
function serviceItems(items, { stamp = '', billCol = false } = {}) {
  // the Amount column is what the line costs the patient, GST included, so the column adds up to the gross on the right
  const lines = mergeLines((items || []).filter((i) => Number(i.amount) !== 0 || !i.waiver_of).map((i) => (i.print_money ? { ...i, amount: i.print_money.total } : i)), stamp);
  const disc = lines.some((i) => Number(i.discount) > 0.005);
  const heads = [...new Set(lines.map((i) => headOf(i.category)))];
  const grouped = heads.length > 1 && lines.length > 3;
  const cols = 6 + (disc ? 1 : 0) + (billCol ? 1 : 0);
  let n = 0, rows = 0;
  const line = (i) => { rows++; return `<tr><td>${++n}</td><td>${esc(cleanName(i.description))}${esc(mergedNote(i))}${i.batch_no ? ` <small>Batch ${esc(i.batch_no)}${i.expiry ? ` · Exp ${esc(expiry(i.expiry))}` : ''}</small>` : ''}${i.visiting_doctor_name ? ` <small>${esc(i.visiting_doctor_name)}</small>` : ''}</td>
    ${billCol ? `<td><small>${esc(i.bill_no || '')}</small></td>` : ''}<td style="white-space:nowrap">${esc(mergedDate(i))}</td><td class="n">${i.qty}</td><td class="n">${money(i.rate, 2)}</td>
    ${disc ? `<td class="n">${Number(i.discount) > 0 ? '− ' + money(i.discount, 2) : ''}</td>` : ''}<td class="n">${neg(i.amount)}</td></tr>`; };
  const body = !lines.length ? `<tr><td colspan="${cols}" style="text-align:center">No charges on this bill</td></tr>`
    : grouped ? heads.map((h) => { const part = lines.filter((i) => headOf(i.category) === h);
        return `<tr class="grp"><td colspan="${cols}">${esc(h)}</td></tr>${part.map(line).join('')}<tr class="sub"><td colspan="${cols - 1}" class="n">${esc(h)} total</td><td class="n">${neg(part.reduce((t, i) => t + Number(i.amount), 0))}</td></tr>`; }).join('')
      : lines.map(line).join('');
  return `<table class="items"><thead><tr><th style="width:38px">S.No</th><th>Particulars</th>${billCol ? '<th>Bill</th>' : ''}<th>Date</th><th class="n">Qty</th><th class="n">Rate</th>${disc ? '<th class="n">Discount</th>' : ''}<th class="n">Amount</th></tr></thead><tbody>${body}</tbody></table>`;
}

/** Medicine lines: S.No · Medicine (HSN) · Batch · Expiry · Qty · Rate · (Discount) · GST % · Amount. Every line as sold; a return is its own line. */
function medicineItems(items, { gst = true } = {}) {
  const lines = items || [], disc = lines.some((i) => Number(i.discount) > 0.005), cols = 7 + (gst ? 1 : 0) + (disc ? 1 : 0);
  const body = lines.map((i, k) => `<tr><td>${k + 1}</td><td>${esc(cleanName(i.description))}${i.hsn ? ` <small style="white-space:nowrap">HSN ${esc(i.hsn)}</small>` : ''}${Number(i.returned_qty) > 0 ? `<br><small>Returned ${Number(i.returned_qty)} — credited / refunded</small>` : ''}</td>
    <td>${esc(i.batch_no || '—')}</td><td>${esc(expiry(i.expiry))}</td><td class="n">${i.qty}</td><td class="n">${money(i.rate, 2)}</td>${disc ? `<td class="n">${Number(i.discount) > 0 ? '− ' + money(i.discount, 2) : ''}</td>` : ''}
    ${gst ? `<td class="n">${Number(i.gst_pct || 0)}%</td>` : ''}<td class="n">${neg(i.print_money?.total ?? i.amount)}</td></tr>`).join('');
  return `<table class="items"><thead><tr><th style="width:38px">S.No</th><th>Medicine</th><th>Batch</th><th>Expiry</th><th class="n">Qty</th><th class="n">Rate</th>${disc ? '<th class="n">Discount</th>' : ''}${gst ? '<th class="n">GST</th>' : ''}<th class="n">Amount</th></tr></thead><tbody>${body || `<tr><td colspan="${cols}" style="text-align:center">No medicines on this bill</td></tr>`}</tbody></table>`;
}

/** Label / amount rows of the totals box. kind: 'big' = bill total, 'due' = the closing line. */
const totals = (rows) => `<table class="tot">${rows.filter(Boolean).map(([l, v, kind]) => `<tr${kind ? ` class="${kind}"` : ''}><td>${l}</td><td class="n">${v}</td></tr>`).join('')}</table>`;

/** From the charges to the bill total — the same rows on every bill. */
function chargeRows({ gross, tax, lineDisc, discount, reason, total, totalLabel = 'Bill total', pharm = false }) {
  const rows = [];
  if (pharm) {
    rows.push(['Taxable value', money(gross, 2)]);
    if (tax > 0.005) { const half = r2(tax / 2); rows.push(['CGST', money(half, 2)], ['SGST', money(r2(tax - half), 2)]); }
  } else {
    const sum = r2(gross + tax);                                   // = the Amount column added up
    if (lineDisc > 0.005) rows.push(['Charges before discount', money(sum + lineDisc, 2)], ['Service discount', '− ' + money(lineDisc, 2)]);
    else rows.push([`Gross charges${tax > 0.005 ? ` <small>(includes GST ${money(tax, 2)})</small>` : ''}`, money(sum, 2)]);
  }
  if (discount > 0.005) rows.push([`Bill discount${tidyReason(reason) ? ` <small>(${esc(tidyReason(reason))})</small>` : ''}`, '− ' + money(discount, 2)]);
  rows.push([esc(totalLabel), money(total, 2), 'big']);
  return rows;
}

/** What settled the bill other than money at the counter: free treatment, package cover, payer, patient credit — one row each. */
function coverRows(bills, payerName = '') {
  const out = new Map();
  let listed = 0;
  for (const b of bills) for (const s of b.settlements || []) {
    if (s.status === 'cancelled' || s.mode === 'due') continue;
    const value = r2(s.mode === 'free' ? s.amount : (Number(s.amount) || 0) - (Number(s.transferred_to_patient) || 0));
    if (!(value > 0.005)) continue;
    const label = s.payer_name === 'Package adjustment' ? 'Covered by the package' : s.mode === 'free' ? `Free treatment${s.reason ? ` — ${s.reason}` : ''}`
      : s.mode === 'credit' ? 'On patient credit (to be paid later)' : `Billed to ${s.payer_name || payerName || modeLabel(s.mode)}`;
    out.set(label, r2((out.get(label) || 0) + value)); listed = r2(listed + value);
  }
  const free = r2(bills.reduce((t, b) => t + Number(b.free_treatment_value || 0), 0)), covered = r2(bills.reduce((t, b) => t + Number(b.covered_amount || 0), 0));
  if (Math.abs(listed - r2(free + covered)) > 0.01) {              // lines missing or not adding up: use the bill's own figures
    out.clear();
    if (free > 0.005) out.set('Approved free treatment', free);
    if (covered > 0.005) out.set(`Billed to ${payerName || 'payer / other cover'}`, covered);
  }
  return [...out].map(([l, v]) => [esc(l), '− ' + money(v, 2)]);
}

/** Advance, paid and refunded, each on its own line, then what is still owed (or the advance still with the hospital). */
function moneyRows(m) {
  const rows = [];
  if (m.advance > 0.005) rows.push(['Advance received', '− ' + money(m.advance, 2)]);
  if (m.paid > 0.005 || !(m.advance > 0.005)) rows.push([m.advance > 0.005 ? 'Paid (other than advance)' : 'Paid', '− ' + money(m.paid, 2)]);
  if (m.refunded > 0.005) rows.push(['Refunded to patient', '+ ' + money(m.refunded, 2)]);
  if (m.payerOpen > 0.005) rows.push([`Due from ${esc(m.payerName || 'payer')} <small>(claimed by the hospital)</small>`, '− ' + money(m.payerOpen, 2)]);
  rows.push(m.balance < -0.005 ? [m.running ? 'Advance in hand (not yet used)' : m.ip ? 'Advance to return' : 'To be returned to patient', money(-m.balance, 2), 'due']
    : [m.balance > 0.005 ? 'Balance due' : m.advance + m.paid > 0.005 ? 'Balance (paid in full)' : 'Balance', money(Math.max(0, m.balance), 2), 'due']);
  return rows;
}

/** A receipt taken for particular charges: what they come to, what was received for them, and what of them is left. */
function paidForRows(f, { running = false } = {}) {
  const rows = f.discount > 0.005
    ? [['Charges on this receipt', money(f.charges, 2)], ['Discount', '− ' + money(f.discount, 2)], ['Payable', money(f.payable, 2), 'big']]
    : [['Charges on this receipt', money(f.charges, 2), 'big']];
  const other = r2(f.received - f.received_here);                  // the same charges paid in two goes
  if (other > 0.005) rows.push(['Received on other receipts for these charges', '− ' + money(other, 2)]);
  rows.push(['Received on this receipt', '− ' + money(f.received_here, 2)]);
  rows.push(f.left > 0.005 ? [running ? 'Left due on the running bill' : 'Left due on the bill', money(f.left, 2), 'due']
    : f.above > 0.005 ? ['Received above these charges <small>(kept on the bill)</small>', money(f.above, 2), 'due']
      : ['Balance of these charges (paid in full)', money(0, 2), 'due']);
  return rows;
}

/**
 * Every receipt, one by one: advances first (with their own total), then payments, then refunds.
 * `mine` = ids of the receipt(s) being printed, shown in bold on a receipt print.
 */
function receiptsBlock(payments, { mine = [], billCol = false, caption = 'Receipts', none = 'No money received on this bill yet.' } = {}) {
  const live = (payments || []).filter((p) => !p.cancelled);
  if (!live.length) return `<p class="cap">${esc(caption)}</p><p>${esc(none)}</p>`;
  const order = { advance: 0, payment: 1, refund: 2 };
  const list = [...live].sort((a, b) => (order[a.kind] ?? 1) - (order[b.kind] ?? 1) || String(a.created_at || '').localeCompare(String(b.created_at || '')) || (a.id || 0) - (b.id || 0));
  const adv = list.filter((p) => p.kind === 'advance'), cols = billCol ? 6 : 5;
  const row = (p) => `<tr${mine.includes(p.id) ? ' class="mine"' : ''}><td>${esc(p.receipt_no || '')}</td>${billCol ? `<td>${esc(p.bill_no || '')}</td>` : ''}<td>${esc(when(p.created_at || p.received_at || p.pay_date))}</td><td>${esc(KIND[p.kind] || 'Payment')}</td>
    <td>${esc(modeLabel(p.mode))}${p.reference && p.kind !== 'refund' ? ` <small>${esc(p.reference)}</small>` : ''}</td><td class="n">${neg(p.amount)}</td></tr>`;
  const advTotal = adv.length > 1 || (adv.length && adv.length < list.length)
    ? `<tr class="sub"><td colspan="${cols - 1}" class="n">Total advance</td><td class="n">${money(adv.reduce((t, p) => t + Number(p.amount), 0), 2)}</td></tr>` : '';
  return `<p class="cap">${esc(caption)}</p><table class="rc"><thead><tr><th>Receipt no</th>${billCol ? '<th>Bill</th>' : ''}<th>Date &amp; time</th><th>Type</th><th>Mode</th><th class="n">Amount</th></tr></thead><tbody>
    ${adv.map(row).join('')}${advTotal}${list.filter((p) => p.kind !== 'advance').map(row).join('')}</tbody></table>`;
}
const sumKind = (payments, k) => r2((payments || []).filter((p) => !p.cancelled && p.kind === k).reduce((t, p) => t + Math.abs(Number(p.amount) || 0), 0));

const stampLine = (by) => `<p class="fine">${by ? `Billed by ${esc(by)} · ` : ''}Printed ${esc(nowStamp())}${state.user?.name ? ` by ${esc(state.user.name)}` : ''}</p>`;

/** The sheet itself: the same blocks in the same order for every document. */
function sheet({ title, ref, pairs, now = '', items, receipts, tot, words = '', note = '', signLeft = 'Patient / attendant signature', signRight = 'Billing / authorised signatory', by = '' }) {
  return `${CSS}<div class="bp">${printLetterhead(title, ref)}${strip(pairs)}${now}${items}
    <div class="below"><div class="l">${receipts}${words}</div><div class="t">${tot}</div></div>${note}
    <div class="sign"><span>${esc(signLeft)}</span><span>${esc(signRight)}</span></div>${stampLine(by)}</div>`;
}
const inWords = (label, amount) => `<p style="margin-top:5px!important"><b>${esc(label)}:</b> Rupees ${esc(rupeesInWords(amount))}</p>`;

/**
 * How a sheet goes on paper. Half an A4 sheet (A5 landscape) when the whole document fits on it; when it is a little too
 * tall for that, the same half sheet with everything printed a little smaller (never below SMALLEST), so a short bill is
 * one half sheet and not two; a full A4 page otherwise.
 * Measured, not guessed: the sheet is laid out off-screen at the half sheet's printable width — the width printDocument()
 * prints it at (210 mm less 9 mm on each side) — and, when shrinking, at each size in turn.
 */
const HALF_WIDTH = 192, HALF_HEIGHT = 133;                          // mm: the 148 mm sheet less 6 mm top and bottom, and a little slack
const SMALLEST = 0.8, SIZES = [1, 0.96, 0.92, 0.88, 0.84, SMALLEST];
export function fitSheet(html, { shrink = true } = {}) {
  let box = null;
  try {
    box = document.createElement('div');
    box.style.cssText = `position:absolute;left:-10000px;top:0;visibility:hidden;width:${HALF_WIDTH}mm;background:#fff`;
    box.innerHTML = html.replace(/<img[^>]*\/branding\/banner[^>]*>/g, '');
    document.body.appendChild(box);
    const sheets = [...box.querySelectorAll('.bp')];
    for (const zoom of shrink && sheets.length ? SIZES : [1]) {
      for (const s of sheets) s.style.zoom = zoom === 1 ? '' : String(zoom);
      if (box.getBoundingClientRect().height * 25.4 / 96 <= HALF_HEIGHT) return { paper: 'A5 landscape', zoom };
    }
    return { paper: 'A4', zoom: 1 };
  } catch { return { paper: 'A4', zoom: 1 }; } finally { box?.remove(); }
}
/** The paper a document fits at full size: the half sheet, or A4. */
export const fitPaper = (html) => fitSheet(html, { shrink: false }).paper;
/**
 * The images of a sheet — the letterhead logo — are in place before the sheet is measured: an image still on its way has no
 * width, the letterhead beside it wraps differently, and the paper would be chosen for a sheet shorter than the one printed.
 * A loaded image is kept, so the next sheet is measured at once. Never waits long, never fails: at worst the sheet is
 * measured as it was before.
 */
const kept = new Map(), missing = new Set();   // image address → the loaded image; addresses that hold no image (no logo uploaded)
export async function sheetReady(html) {
  try {
    const urls = [...new Set([...String(html).matchAll(/<img\b[^>]*?\ssrc="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&')))]
      .filter((u) => !u.startsWith('data:') && !u.includes('/branding/banner') && !missing.has(u));   // the banner is never printed on these sheets
    const waits = urls.filter((u) => !(kept.get(u)?.complete && kept.get(u).naturalWidth)).map((u) => new Promise((done) => {
      const img = new Image();
      img.onload = () => { kept.set(u, img); done(); };
      img.onerror = () => { missing.add(u); done(); };   // no logo uploaded: nothing to wait for, now or at the next print (a new logo has a new address)
      img.src = u;
    }));
    if (waits.length) await Promise.race([Promise.all(waits), new Promise((done) => setTimeout(done, 2000))]);
  } catch { /* measured without them */ }
}
/** Open the print preview for a document built here. The size a half sheet needs travels with the sheet (--half-zoom, read by printDocument on the half sheet only). */
export async function showDoc(doc) {
  if (doc.paper) return printDocument(doc.title, doc.html, { paper: doc.paper });
  await sheetReady(doc.html);
  const fit = fitSheet(doc.html);
  return printDocument(doc.title, fit.zoom < 1 ? doc.html.replace(/<div class="bp">/g, `<div class="bp" style="--half-zoom:${fit.zoom}">`) : doc.html, { paper: fit.paper });
}

/* ------------------------------------------------------------------ documents */

function stayPairs(a) {
  if (!a) return [];
  return [['Ward / bed', [a.ward_name, a.bed_no].filter(Boolean).join(' / ') || '—'], ['Admitted', when(a.admitted_at)], ['Discharged', a.discharged_at ? when(a.discharged_at) : 'Still admitted']];
}

/**
 * One bill — any type, reception or pharmacy. With `receipt` (one of the bill's payments) the same sheet prints as that
 * RECEIPT / ADVANCE RECEIPT / REFUND VOUCHER, the money received boxed on top. A receipt lists what it was taken for:
 *  - money taken for particular charges (`receipt.paid_for`, from GET /payments/:id/receipt) — tests raised and paid on a
 *    running stay, charges added to a bill, medicines issued to an in-patient: those lines and nothing else
 *  - any other money on an in-patient bill — an advance, a payment on account, the payment at discharge: no charge lines,
 *    only this receipt and where the bill stands (the charges are on the in-patient bill itself)
 *  - the payment of any other bill: the lines of that bill
 */
export function billDoc(b, { receipt = null, heading = '' } = {}) {
  const pharm = b.bill_type === 'PHARM', ip = b.bill_type === 'IP';
  const running = ip && !!b.admission && b.admission.status !== 'discharged';
  const live = (b.payments || []).filter((p) => !p.cancelled);
  // one collection can be split over modes (cash + UPI): its receipts are printed together
  const group = !receipt ? [] : receipt.collection_group ? live.filter((p) => p.collection_group === receipt.collection_group) : [];
  const mine = !receipt ? [] : group.some((p) => p.id === receipt.id) ? group : [receipt];
  const kind = receipt ? (receipt.kind || (Number(receipt.amount) < 0 ? 'refund' : 'payment')) : '';
  const paidFor = receipt?.paid_for?.item_ids?.length ? receipt.paid_for : null;
  const scope = !receipt ? 'bill' : paidFor ? 'charges' : ip ? 'account' : 'bill';
  const listed = scope === 'charges' ? (b.items || []).filter((i) => paidFor.item_ids.includes(i.id)) : scope === 'account' ? [] : b.items;
  const lineDisc = pharm ? 0 : r2((b.items || []).filter((i) => !i.waiver_of).reduce((t, i) => t + Number(i.discount || 0), 0));
  const payer = PAYERS.includes(b.payer_type) ? (b.payer_name || PAYER[b.payer_type]) : '';
  const payerOpen = PAYERS.includes(b.payer_type) ? r2(b.payer_pending) : 0;
  const balance = Number(b.balance) < 0 ? Number(b.balance) : r2(PAYERS.includes(b.payer_type) ? (b.patient_due ?? b.balance) : b.balance);
  const tot = scope === 'charges' ? totals(paidForRows(paidFor, { running })) : totals([
    ...chargeRows({ gross: Number(b.gross) || 0, tax: Number(b.tax) || 0, lineDisc, discount: Number(b.discount) || 0, reason: b.discount_reason, total: b.total, totalLabel: running ? 'Charges so far' : 'Bill total', pharm }),
    ...coverRows([b], payer),
    ...moneyRows({ advance: sumKind(live, 'advance'), paid: sumKind(live, 'payment'), refunded: sumKind(live, 'refund'), payerOpen, payerName: payer, balance, running, ip }),
  ]);
  const title = b.status === 'cancelled' ? `${TITLE[b.bill_type] || 'BILL'} — CANCELLED`
    : receipt ? (kind === 'advance' ? 'ADVANCE RECEIPT' : kind === 'refund' ? 'REFUND VOUCHER' : 'RECEIPT')
      : heading || (ip ? (running ? 'IN-PATIENT BILL — INTERIM (stay to date)' : 'IN-PATIENT BILL — FINAL') : TITLE[b.bill_type] || 'BILL');
  const amount = r2(mine.reduce((t, p) => t + Math.abs(Number(p.amount) || 0), 0));
  const how = mine.length > 1 ? mine.map((p) => `${esc(modeLabel(p.mode))} ${money(Math.abs(p.amount), 2)} (${esc(p.receipt_no)})`).join(' + ')
    : receipt ? `${esc(modeLabel(receipt.mode))}${receipt.reference && kind !== 'refund' ? ` (${esc(receipt.reference)})` : ''}` : '';
  const now = !receipt ? '' : `<div class="now"><b>${kind === 'refund' ? 'Refunded' : 'Received'} ${money(amount, 2)}</b> — ${how} on ${esc(when(receipt.created_at))}
      ${scope === 'charges' ? ` — for the charges listed below (bill ${esc(b.bill_no)})` : kind === 'advance' ? ' — as <b>advance</b> against the in-patient bill' : kind === 'refund' ? ` — against bill ${esc(b.bill_no)}` : ` — towards bill ${esc(b.bill_no)}`}${receipt.cancelled ? ' — <b>CANCELLED RECEIPT</b>' : ''}
      <br>Rupees ${esc(rupeesInWords(amount))}${receipt.remarks ? `<br><small>${esc(receipt.remarks)}</small>` : ''}</div>`;
  // a receipt that does not list the whole bill says where the rest is
  const where = scope === 'charges' ? `<p class="fine">This receipt is for the charges listed above. They are part of ${ip ? 'in-patient ' : ''}bill ${esc(b.bill_no)}${running ? '; the running bill of the stay lists every charge' : ''}.</p>`
    : scope === 'account' ? `<p class="fine">The charges of the stay are listed on ${running ? 'the running in-patient bill' : 'the in-patient bill'} ${esc(b.bill_no)}.</p>` : '';
  const sameCharges = scope === 'charges' ? live.filter((p) => p.charge_group === paidFor.charge_group || mine.some((m) => m.id === p.id)) : [];
  const receiptsHtml = scope === 'charges' ? receiptsBlock(sameCharges.length ? sameCharges : mine, { mine: mine.map((p) => p.id), caption: sameCharges.length > mine.length ? 'Receipts for these charges' : 'This receipt', none: 'No money is held against these charges.' })
    : scope === 'account' ? receiptsBlock(mine, { mine: mine.map((p) => p.id), caption: 'This receipt', none: 'This receipt was cancelled.' })
      : receiptsBlock(b.payments, { mine: mine.map((p) => p.id) });
  // what the pharmacist typed for the patient (instructions, a brand given in place of another) is read: it is a line of its
  // own at the size of the bill, above the terms — only the terms are small print
  const remark = pharm && b.notes ? `<p class="fine"><b>Remark:</b> ${esc(b.notes)}</p>` : '';
  const terms = !pharm ? '' : `${remark}<p class="terms"><b>Terms:</b> Medicines are taken back only with this bill and as per the pharmacy's return rules. Bills not paid by the due date attract 24% interest. All disputes are subject to local jurisdiction. Prices include GST where applicable.</p>`;
  const html = sheet({
    title, ref: receipt ? receipt.receipt_no : b.bill_no,
    pairs: [['Patient', b.patient_name], ['Age / gender', ageSex(b)], [receipt ? 'Receipt no' : 'Bill no', receipt ? receipt.receipt_no : b.bill_no],
      [pharm ? 'Patient ID' : 'UHID', b.uhid], ['Mobile', b.mobile || '—'], receipt ? ['Bill no', b.bill_no] : ['Bill date', when(b.created_at || b.bill_date)],
      [b.referred_by ? 'Referred by' : 'Doctor', b.referred_by || b.doctor_name || '—'], ['Payer', payer || PAYER[b.payer_type] || b.payer_type || 'Self-pay'],
      // the title already names the kind of bill, so the third box carries the in-patient number or the visit
      ip && b.admission ? ['IP no', b.admission.ip_no] : b.encounter_no ? ['Visit', b.encounter_no] : ['Type', TYPE[b.bill_type] || b.bill_type],
      ...(ip ? stayPairs(b.admission) : []), ...(b.referral_name && !b.referred_by ? [['Referred by', b.referral_name]] : []),
      ...(receipt ? [['Received by', receipt.received_by_name || ''], ['Counter', receipt.counter_name || '']] : [])],
    now, items: scope === 'account' ? '' : pharm ? medicineItems(listed) : serviceItems(listed, { stamp: b.created_at }), receipts: receiptsHtml, tot,
    // the pharmacy's terms go under the amount in words, beside the totals box, where the sheet has room: the bill is no taller for them
    words: (receipt ? '' : inWords(running ? 'Charges so far in words' : 'Bill total in words', b.total)) + terms, note: where, by: scope === 'bill' ? b.created_by_name || '' : '',
    signRight: pharm ? 'Pharmacist / authorised signatory' : receipt ? 'Cashier / authorised signatory' : 'Billing / authorised signatory',
  });
  return { title: `${receipt ? receipt.receipt_no : b.bill_no} — ${b.patient_name || ''}`, html };
}

/** A receipt from GET /payments/:id/receipt: printed on the sheet of the bill it belongs to, listing what it was taken for (rc.paid_for). */
export function receiptDoc(rc) {
  if (rc.bill_view) return billDoc(rc.bill_view, { receipt: rc });
  const refund = Number(rc.amount) < 0, amount = Math.abs(Number(rc.amount) || 0);     // money taken without a bill: the same sheet, nothing to list
  const html = sheet({
    title: refund ? 'REFUND VOUCHER' : 'RECEIPT', ref: rc.receipt_no,
    pairs: [['Patient', rc.patient_name], ['Age / gender', ageSex(rc)], ['Receipt no', rc.receipt_no], ['UHID', rc.uhid], ['Mobile', rc.mobile || '—'], ['Date', when(rc.created_at)],
      ['Received by', rc.received_by_name || ''], ['Counter', rc.counter_name || '']],
    now: `<div class="now"><b>${refund ? 'Refunded' : 'Received'} ${money(amount, 2)}</b> — ${esc(modeLabel(rc.mode))}${rc.reference ? ` (${esc(rc.reference)})` : ''} on ${esc(when(rc.created_at))}${rc.cancelled ? ' — <b>CANCELLED RECEIPT</b>' : ''}<br>Rupees ${esc(rupeesInWords(amount))}${rc.remarks ? `<br><small>${esc(rc.remarks)}</small>` : ''}</div>`,
    items: '', receipts: '<p>This receipt is not against a bill.</p>', tot: totals([[refund ? 'Refunded' : 'Received', money(amount, 2), 'due']]), signRight: 'Cashier / authorised signatory',
  });
  return { title: `${rc.receipt_no} — ${rc.patient_name || ''}`, html };
}

/**
 * Several bills as one statement: the in-patient stay (IP bill + the emergency bill it came in on) or every bill of one visit.
 * `head` = { title, ref, pairs, totalLabel, docTitle }, `bills` = full bills (items; payments or receipts tagged with kind; settlements).
 */
export function statementDoc(head, bills, { payerName = '', running = false, ip = false, note = '' } = {}) {
  const many = bills.length > 1;
  const items = bills.flatMap((b) => (b.items || []).map((i) => ({ ...i, bill_no: b.bill_no, created_at: i.created_at || b.created_at })));
  const pays = bills.flatMap((b) => (b.payments || b.receipts || []).map((p) => ({ ...p, bill_no: b.bill_no })));
  const add = (k) => r2(bills.reduce((t, b) => t + Number(b[k] || 0), 0));
  const lineDisc = r2(items.filter((i) => !i.waiver_of).reduce((t, i) => t + Number(i.discount || 0), 0));
  // a payer stay: what is still open on payer bills is due from the payer (claimed later), not from the patient
  const payerOpen = r2(bills.filter((b) => PAYERS.includes(b.payer_type)).reduce((t, b) => t + Math.max(0, Number(b.payer_pending ?? b.balance) || 0), 0));
  const patientDue = r2(bills.reduce((t, b) => t + (Number(b.balance) < 0 ? Number(b.balance) : PAYERS.includes(b.payer_type) ? Number(b.patient_due ?? 0) : Number(b.balance) || 0), 0));
  const tot = totals([
    ...chargeRows({ gross: add('gross'), tax: add('tax'), lineDisc, discount: add('discount'), reason: many ? '' : bills[0]?.discount_reason, total: add('total'), totalLabel: head.totalLabel || 'Bill total' }),
    ...coverRows(bills, payerName),
    ...moneyRows({ advance: sumKind(pays, 'advance'), paid: sumKind(pays, 'payment'), refunded: sumKind(pays, 'refund'), payerOpen, payerName, balance: patientDue, running, ip }),
  ]);
  const billsTable = !many ? '' : `<p class="cap" style="margin-top:6px!important">Bills in this statement</p><table class="rc"><thead><tr><th>Bill no</th><th>Date</th><th>Type</th><th class="n">Total</th><th class="n">Received</th><th class="n">Balance</th></tr></thead><tbody>
    ${bills.map((b) => `<tr><td>${esc(b.bill_no)}</td><td>${esc(fmtDate(b.bill_date || b.created_at))}</td><td>${esc(TYPE[b.bill_type] || b.bill_type)}</td><td class="n">${money(b.total, 2)}</td><td class="n">${money(b.paid, 2)}</td><td class="n">${neg(b.balance)}</td></tr>`).join('')}</tbody></table>`;
  const html = sheet({ title: head.title, ref: head.ref, pairs: head.pairs, items: serviceItems(items, { billCol: many }), receipts: receiptsBlock(pays, { billCol: many }) + billsTable,
    tot, words: inWords(running ? 'Charges so far in words' : 'Bill total in words', add('total')), note: note ? `<p class="fine">${note}</p>` : '' });
  return { title: head.docTitle || head.title, html };
}

/** The whole in-patient stay from the print pack (GET /ipd/admissions/:id/print-pack): interim while admitted, final after discharge. */
export function stayDoc(pack) {
  const a = pack.admission, running = !a.discharged_at;
  const bills = (pack.bills || []).filter((b) => !(Number(b.total) === 0 && (b.items || []).length && b.items.every((i) => Number(i.amount) === 0 && /^DEMO /i.test(i.description))));
  const payer = PAYERS.includes(a.financial_category) ? (a.claim?.tpa || PAYER[a.financial_category]) : '';
  return statementDoc({
    title: running ? 'IN-PATIENT BILL — INTERIM (stay to date)' : 'IN-PATIENT BILL — FINAL', ref: `${a.ip_no}${bills.length === 1 ? ` · ${bills[0].bill_no}` : ''}`,
    docTitle: `In-patient bill — ${a.ip_no} — ${a.patient_name}`, totalLabel: running ? 'Charges so far' : 'Bill total',
    pairs: [['Patient', a.patient_name], ['Age / gender', ageSex(a)], ['Bill no', bills.map((b) => b.bill_no).join(', ')],
      ['UHID', a.uhid], ['Mobile', a.mobile || '—'], ['Bill date', when(a.discharged_at || nowDate())],
      ['Doctor', a.consultant_name || '—'], ['Payer', `${payer || PAYER[a.financial_category] || a.financial_category || 'Self-pay'}${a.claim ? ` · ${a.claim.claim_no}` : ''}`], ['IP no', a.ip_no],
      ...stayPairs(a), ...(a.referral_name ? [['Referred by', a.referral_name]] : [])],
  }, bills, { payerName: payer, running, ip: true });
}
const nowDate = () => new Date().toLocaleString('sv-SE').slice(0, 10);

/** Every bill of one visit as a single statement (a visit with one bill prints that bill). `visit` = { encounter_no, kind, patient_name, doctor_name }. */
export function visitDoc(visit, bills) {
  if (bills.length === 1) return billDoc(bills[0]);
  const b = bills[0], payer = PAYERS.includes(b.payer_type) ? (b.payer_name || PAYER[b.payer_type]) : '';
  return statementDoc({
    title: 'CONSOLIDATED BILL — ALL BILLS OF THE VISIT', ref: visit.encounter_no, docTitle: `Consolidated bill — ${visit.patient_name || b.patient_name || ''}`,
    pairs: [['Patient', b.patient_name], ['Age / gender', ageSex(b)], ['Visit', visit.encounter_no], ['UHID', b.uhid], ['Mobile', b.mobile || '—'], ['Printed on', when(nowDate())],
      ['Doctor', b.doctor_name || visit.doctor_name || '—'], ['Payer', payer || PAYER[b.payer_type] || 'Self-pay'], ['Bills', bills.map((x) => x.bill_no).join(', ')]],
  }, bills, { payerName: payer, ip: visit.kind === 'IP' });
}

/**
 * Insurance / TPA case: the claim statement for the payer, then the patient-payable statement on its own page —
 * the same sheet as every bill, every charge listed on both. `d` = GET /insurance/claims/:id/statement.
 */
export function claimDoc(d) {
  const c = d.claim, s = d.share, payer = c.tpa || 'the payer', lines = s.lines || [];
  const pairs = [['Patient', c.patient_name], ['Age / gender', ageSex(c)], ['Claim no', c.claim_no], ['UHID', c.uhid], ['Payer', c.tpa || '—'], ['IP no', c.ip_no || '—'],
    ['Policy no', c.policy_no || '—'], ['Pre-auth no', c.preauth_no || '—'], ['Approved amount', Number(c.approved) > 0 ? money(c.approved, 2) : '—'],
    ...(c.admitted_at ? [['Admitted', when(c.admitted_at)], ['Discharged', c.discharged_at ? when(c.discharged_at) : 'Still admitted']] : [])];
  const items = (forPayer) => `<table class="items"><thead><tr><th style="width:38px">S.No</th><th>Particulars</th><th>Bill</th><th class="n">Billed</th><th class="n">${forPayer ? 'Not payable' : 'Patient pays'}</th><th class="n">${forPayer ? 'Claimed' : 'Payer covers'}</th><th>Reason</th></tr></thead><tbody>
    ${lines.map((l, k) => `<tr><td>${k + 1}</td><td>${esc(cleanName(l.description))} <small>${esc(headOf(l.category))}</small></td><td><small>${esc(l.bill_no || '')}</small></td><td class="n">${money(l.amount, 2)}</td>
      <td class="n">${Number(l.patient) > 0.005 ? money(l.patient, 2) : ''}</td><td class="n">${money(l.claimed, 2)}</td><td><small>${esc(l.reason || '')}</small></td></tr>`).join('')
      || '<tr><td colspan="7" style="text-align:center">No charges on this case</td></tr>'}</tbody></table>`;
  const forPayer = sheet({ title: 'CLAIM STATEMENT', ref: `${c.claim_no}${c.tpa ? ` · ${c.tpa}` : ''}`, pairs, items: items(true),
    receipts: `<p class="cap">For ${esc(payer)}</p><p>Every charge of the stay is listed with what is claimed and what is not payable under the policy. The patient's share is worked out on the patient payable statement.</p>`,
    tot: totals([['Total billed', money(s.gross, 2)], ['Patient share <small>(see patient statement)</small>', '− ' + money(s.patient_total, 2)], [`Claimed from ${esc(payer)}`, money(s.payer_total, 2), 'due']]),
    words: inWords('Claimed amount in words', s.payer_total), signLeft: 'Prepared by (insurance desk)', signRight: 'Authorised signatory' });
  const pct = Math.round((1 - (Number(s.ratio) || 1)) * 1000) / 10;
  const fixed = Math.min(Number(s.copay_fixed) || 0, Number(s.patient_total) || 0);
  const forPatient = sheet({ title: 'PATIENT PAYABLE STATEMENT', ref: `${c.claim_no}${c.tpa ? ` · ${c.tpa}` : ''}`, pairs, items: items(false),
    receipts: `<p class="cap">Paid by ${esc(payer)}</p><p>${esc(payer)} covers <b>${money(s.payer_total, 2)}</b> of this bill; the hospital claims it directly. The rest is the patient's share, worked out on the right.</p>`,
    tot: totals([['Total hospital bill', money(s.gross, 2)],
      s.exclusions > 0.005 && ['Not covered by the policy (exclusions)', money(s.exclusions, 2)],
      s.room_excess > 0.005 && [`Room rent above the limit of ${money(c.room_rent_limit)} per day`, money(s.room_excess, 2)],
      s.proportional > 0.005 && [`Proportional deduction <small>(${pct}% of associated charges)</small>`, money(s.proportional, 2)],
      ...(s.sublimits || []).map((x) => [`Above the ${esc(headOf(x.category))} sub-limit of ${money(x.limit)}`, money(x.excess, 2)]),
      s.deductible > 0.005 && ['Deductible', money(s.deductible, 2)],
      s.copay_pct_amount > 0.005 && [`Co-pay ${Number(c.copay_pct) || 0}%`, money(s.copay_pct_amount, 2)],
      fixed > 0.005 && ['Co-pay (fixed)', money(fixed, 2)],
      s.over_approval > 0.005 && ['Above the approved amount', money(s.over_approval, 2)],
      ['Patient share', money(s.patient_total, 2), 'big'],
      ['Paid by the patient so far', '− ' + money(d.patient_paid, 2)],
      ['Balance to pay at reception / pharmacy', money(d.patient_balance, 2), 'due']]),
    words: inWords('Patient share in words', s.patient_total),
    note: `<p class="fine">Payer amounts are as per the approval and policy terms on record. Any amount ${esc(payer)} later disallows is shown on a revised statement.</p>` });
  return { title: `Statements ${c.claim_no} — ${c.patient_name || ''}`, html: `${forPayer}<div style="page-break-before:always"></div>${forPatient}`, paper: 'A4' };
}

/** Medicines sent to the ward for an in-patient: not a receipt — the amount is on the in-patient bill. */
export function issueSlipDoc(s) {
  const html = sheet({ title: 'MEDICINE ISSUE SLIP — IN-PATIENT', ref: s.bill_no ? `Added to bill ${s.bill_no}` : '',
    pairs: [['Patient', s.name], ['UHID', s.uhid || ''], ['IP no', s.ip_no || ''], ['In-patient bill', s.bill_no || ''], ['Issued on', nowStamp()], ['Issued by', s.by || state.user?.name || '']],
    items: medicineItems(s.lines || [], { gst: false }),
    receipts: '<p>This is <b>not a receipt</b>. No money is taken at the pharmacy for this issue: the amount is added to the in-patient bill and is settled at the billing desk.</p>' + inWords('Amount in words', s.total),
    tot: totals([['Added to the in-patient bill', money(s.total, 2), 'due']]),
    signLeft: 'Received by (ward nurse)', signRight: 'Issued by (pharmacy)' });
  return { title: `Medicine issue slip — ${s.name || ''}`, html };
}
