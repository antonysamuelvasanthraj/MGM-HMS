/**
 * A line that names something opens it.
 *
 * One handler for the whole application: a click on a patient, a bill number, a receipt number, an IP number, a visit,
 * a voucher, or on a line of a report opens the record (or the list) it names. Screens do not write their own click
 * handlers for this.
 *
 *  - a line of a report carries its target itself: the report sheet writes `data-ol` on the row and `data-olc` on a cell
 *    from what the server decided for the login (server/report-open.js)
 *  - every other table is read as it is drawn: the codes on its lines (P000012, B000340, RC-…, IP-…) are looked up once
 *    (POST /open/resolve, server/open-line.js — the server says what this login may open) and the cells are marked
 *  - a line drawn from a record that names its patient (`data-pt`, written by renderRows) opens that patient from its patient
 *    column even where no patient id is shown
 *  - a line that starts with an IP number, a visit number or an order number is about that stay, visit or order and opens it;
 *    a line whose bill or receipt number is written only on its own button opens that paper
 *  - a code written outside a table — in a heading, in a line of a card — opens what it names where it is written, unless the
 *    screen already does something there, or the record is the one this screen is itself about; where leaving would lose
 *    something typed and not saved, the reader is asked first
 *  - a line with an Open (or View) button of its own is opened by a press anywhere on it: the screen's own button is pressed
 *  - a screen may mark an element itself with `opens({ patient: id })`
 *
 * What a click opens
 *   patient → the patient record        bill → the bill (side panel; from inside a window, the bill as it prints)
 *   receipt → the receipt               stay → the bill of that stay         visit → the visit
 *   voucher → its postings              order → the laboratory / imaging work list at that order
 *   list    → the report that adds up to the figure, in a window          page → that screen
 *
 * A click on a button, a link or a field is never taken over; nor is a line the screen already opens itself.
 */
import { api } from './api.js';
import { can } from './store.js';
import { navigate } from './router.js';
import { modal, toast, esc, money, fmtDate, todayISO, closeLayers, confirmDialog } from './ui.js';

/* --------------------------------------------------------------- targets */

/** What a whole line opens, the most particular thing first: a receipt line also names its bill and its patient. */
const ROW_ORDER = ['list', 'receipt', 'bill', 'stay', 'visit', 'voucher', 'order', 'page', 'patient'];
const part = (t, k) => (k === 'stay' ? { stay: t.stay, patient: t.patient } : k === 'order' ? { order: t.order, order_kind: t.order_kind } : { [k]: t[k] });
/** The one thing a target opens, with what is needed to open it. */
export function primary(t, order = ROW_ORDER) {
  if (!t || typeof t !== 'object') return null;
  for (const k of order) if (t[k]) return part(t, k);
  return null;
}
const HINT = { receipt: 'Open the receipt', bill: 'Open the bill', stay: 'Open the bill of this stay', visit: 'Open the visit', voucher: 'Open the postings of this voucher',
  order: 'Open this order in its work list', page: 'Open', patient: 'Open the patient record' };
export const hintOf = (p) => (p?.list ? `Open: ${p.list.title || 'the list behind this figure'}` : HINT[Object.keys(p || {})[0]] || '');

/**
 * The attribute that makes an element open something: `<tr${opens({ bill: b.id })}>` for a line,
 * `<td${opens({ patient: p.id }, { cell: true })}>` for one cell of a line. Empty when there is nothing to open.
 */
export function opens(target, { cell = false, title = true } = {}) {
  const p = primary(target);
  if (!p) return '';
  const hint = title ? hintOf(p) : '';
  return ` ${cell ? 'data-olc' : 'data-ol'}="${esc(JSON.stringify(p))}"${hint ? ` title="${esc(hint)}"` : ''}`;
}

/* --------------------------------------------------------------- opening */

const windowOpen = () => { const m = document.getElementById('modal-root'); return !!m && !m.classList.contains('hidden') && m.childElementCount > 0; };
/** Another screen: the windows and the side panel in front of this one are closed first. */
function go(path) { closeLayers(); return navigate(path); }
const everyGrnLine = (no) => ({ id: 'pharm_purchase', query: { preset: 'custom', from: '2000-01-01', to: todayISO(), x_grn_no: no }, title: `GRN ${no} — every line` });

/** Opening this takes the reader away from where the press was made (a window on top does not). */
const leaves = (p, from) => { const kind = Object.keys(p)[0]; return ['patient', 'visit', 'order', 'page'].includes(kind) || (kind === 'bill' && !!from.closest('#drawer-root')); };
const TEXT_FIELD = /^(text|textarea|number|tel|email|url|password)$/;
/** Something typed here and not saved: words in a field that is not as it was drawn. Search and filter boxes do not count. */
export function typedIn(host) {
  if (!host) return false;
  for (const fld of host.querySelectorAll('input, textarea')) {
    if (fld.disabled || fld.readOnly || !TEXT_FIELD.test(fld.type) || fld.closest('[data-filters], [role=search]') || /search|find|filter/i.test(fld.placeholder || '')) continue;
    if (fld.value.trim() && fld.value !== fld.defaultValue) return true;
  }
  return false;
}

/**
 * Open what a target names. `from` is the element pressed: something pressed inside a window opens on top of that window.
 * `careful`: the press was on a code in a heading, easily made without meaning to — where leaving would lose what was typed, the reader is asked first.
 */
export async function openTarget(target, { from = null, careful = false } = {}) {
  const p = primary(target);
  if (!p) return;
  const inWindow = from ? !!from.closest('#modal-root') : windowOpen();
  if (careful && from && leaves(p, from) && typedIn(from.closest('#modal-root [role=dialog], #drawer-root aside') || document.getElementById('view'))
    && !(await confirmDialog({ title: 'Leave this screen?', message: 'What you have typed here is not saved yet. It will be lost if you leave.', confirmLabel: 'Leave', tone: 'danger' }))) return;
  try {
    if (p.list) { const { openReport } = await import('./report-sheet.js'); await openReport({ id: p.list.id, query: p.list.query || {}, title: p.list.title || '', stack: inWindow }); return; }
    if (p.receipt) { const [rc, { receiptDoc, showDoc }] = await Promise.all([api.get(`/payments/${+p.receipt}/receipt`), import('./bill-print.js')]); showDoc(receiptDoc(rc)); return; }
    if (p.bill) {
      // a side panel would open behind a window, so from inside a window the bill is shown as it prints: every line, every receipt
      const m = await import('./views/bills.js');
      await (inWindow ? m.printBill(+p.bill) : m.openBill(+p.bill));
      return;
    }
    if (p.stay) { const { openStayAccount } = await import('./stay-account.js'); await openStayAccount({ id: +p.patient }, +p.stay, null, { stack: inWindow }); return; }
    if (p.voucher) { await voucherWindow(+p.voucher); return; }
    if (p.visit) { go(`/visit/${+p.visit}`); return; }
    if (p.order) { go(`/${p.order_kind === 'imaging' ? 'imaging' : 'laboratory'}?order=${+p.order}`); return; }
    if (p.page) { const path = String(p.page); if (/^\/[a-z]/.test(path)) go(path); return; }
    if (p.patient) go(`/patient/${+p.patient}`);
  } catch (err) {
    const refused = err?.status === 403 || err?.payload?.error === 'forbidden';
    // a bill of another desk says whose it is
    toast(err?.payload?.error === 'bill_of_another_desk' ? err.payload.detail || 'This bill belongs to another desk' : refused ? 'Your login cannot open this' : err?.status === 404 ? 'This record was not found' : 'Could not open it — please try again', refused ? 'warning' : 'danger');
  }
}

/** The postings of one voucher, to read: what was debited, what was credited, and the paper it came from. */
async function voucherWindow(id) {
  const v = await api.get(`/accounts/journals/${id}`);
  const sum = (k) => v.lines.reduce((s, l) => s + (+l[k] || 0), 0);
  const amt = (n) => (Math.abs(+n) < 0.005 ? '<span class="text-on-surface-variant">—</span>' : money(n, 2));
  const paper = ['bill', 'advance', 'dispense'].includes(v.source) && v.source_id ? { bill: v.source_id } : v.source === 'payment' && v.source_id ? { receipt: v.source_id } : null;
  modal({
    title: v.voucher_no, stack: true, size: 'lg',
    subtitle: `${esc(v.voucher_type || '')} · ${fmtDate(v.voucher_date)} · by ${esc(v.created_by_name || 'System')}${v.status === 'reversed' ? ' · <b>Reversed</b>' : ''}`,
    body: `<div class="space-y-3" data-ol-off><p class="text-body-lg">${esc(v.narration || '')}</p>
      ${v.reason ? `<p class="text-body-md text-on-surface-variant">Reason: ${esc(v.reason)}</p>` : ''}
      <div class="border border-outline-variant rounded-lg overflow-auto"><table class="tbl"><thead><tr><th>Account</th><th>Department</th><th class="num">Debit</th><th class="num">Credit</th></tr></thead><tbody>
      ${v.lines.map((l) => `<tr><td><span class="font-data-mono text-on-surface-variant">${esc(l.code)}</span> ${esc(l.account_name)}</td><td class="text-body-sm">${esc(l.segment || '')}</td><td class="num">${amt(l.debit)}</td><td class="num">${amt(l.credit)}</td></tr>`).join('')}
      <tr class="font-semibold"><td colspan="2">Total</td><td class="num">${money(sum('debit'), 2)}</td><td class="num">${money(sum('credit'), 2)}</td></tr></tbody></table></div>
      <p class="text-body-sm text-on-surface-variant">${['manual', 'opening', 'contra', 'clearing'].includes(v.source) ? 'Entered by hand in Accounts.' : 'Posted automatically from its paper (bill, receipt, GRN or expense). To change it, correct that paper; the books follow.'}</p></div>`,
    footer: `${paper ? `<button class="btn-secondary" data-paper>${paper.bill ? 'Open the bill' : 'Open the receipt'}</button>` : ''}<div class="flex-1"></div><button class="btn-primary" data-close>Close</button>`,
    onMount(root) { const b = root.querySelector('[data-paper]'); if (b) b.onclick = () => openTarget(paper, { from: b }); },
  });
}

/* ------------------------------------------------------ reading the tables */

/** A code on a screen: starts with a letter, no spaces, at least four digits — P000012, BL-261113-00048, RC-261209-00061, IP-2627-0001. */
const TOKEN = /[A-Za-z][A-Za-z0-9/_-]{4,39}/g;
const digits = (s) => { let n = 0; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c >= 48 && c <= 57) n++; } return n; };
const known = new Map();        // code → what it opens for this login, or null when it names nothing
const missed = new Map();       // code that named nothing → when it was asked (asked again after a while: the record may have been made since)
const MISS_MS = 120000;
let quietUntil = 0;             // no asking before this moment: the server did not answer the last time
const asking = new Set(), waiting = new Set();
const seen = new WeakSet();     // lines already marked
let timer = 0, due = 0;

/** Lines a screen opens itself, and lines being typed into, are left alone. */
const OWN = 'tr[data-toggle], tr[data-voucher], tr[data-row], tr[data-open], tr[role=button], tr.cursor-pointer, tr[onclick]';
/** The button a screen gives a line to open it. */
const OPEN = 'button[data-act="open"]:not([disabled]), button[data-act="view"]:not([disabled]), button[data-open]:not([disabled])';
const ownButton = (tr) => [...tr.querySelectorAll(OPEN)].find((b) => b.closest('tr') === tr) || null;
/** A line with a tick box is chosen, not opened: a press on the line itself does nothing, its cells still open what they name. */
const PICK = 'input[type=checkbox], input[type=radio]';
const TYPING = 'input:not([type=hidden]):not([type=checkbox]):not([type=radio]), select, textarea, [contenteditable=""], [contenteditable=true]';
/** A column that names the patient (not "Patient due" or "Patients"). */
const PATIENT_HEAD = /^(last |in-?)?(patient|customer)( ?name| ?id| ?\/ ?uhid| ?& ?uhid| ?\/ ?mobile| details)?$|^name ?\/ ?uhid$|^uhid$|^mr ?no\.?$/i;
/** What a code is, from what the server found for it: the most particular part. */
const own = (t) => primary(t, ['receipt', 'bill', 'stay', 'visit', 'order', 'voucher', 'grn', 'patient']);
/** The code is a patient id (an IP number also names a patient, but it is the stay it opens). */
const isPatientId = (t) => { const o = own(t); return !!o && !!o.patient && Object.keys(o).length === 1; };

/** What a code opens: a target, null when it names nothing, undefined while the server is being asked. */
function lookup(code) {
  let t = known.get(code);
  if (t === null && Date.now() - (missed.get(code) || 0) > MISS_MS) { known.delete(code); t = undefined; }
  if (t === undefined && !asking.has(code)) waiting.add(code);
  return t;
}

function codesIn(cell) {
  const out = [];
  if (!/\d{2}/.test(cell.textContent)) return out;
  const walk = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if (!/\d/.test(n.nodeValue) || n.parentElement.closest('a, button, select, textarea, label, [data-no-open]')) continue;
    for (const m of n.nodeValue.match(TOKEN) || []) if (digits(m) >= 4 && out.length < 4) out.push(m);
  }
  return out;
}

/** Codes written on the line's own buttons and links: they say what the line is about where nothing else on it does. */
function codesOnButtons(tr) {
  const out = [];
  for (const b of tr.querySelectorAll('button, a[href]')) {
    if (!/\d{2}/.test(b.textContent)) continue;
    for (const m of b.textContent.match(TOKEN) || []) if (digits(m) >= 4 && out.length < 4) out.push(m);
  }
  return out;
}

function mark(el, name, target) {
  if (!target || el.hasAttribute(name)) return;
  const p = name === 'data-ol' ? primary(target) : target;
  if (!p) return;
  el.setAttribute(name, JSON.stringify(p));
  if (!el.title) { const h = hintOf(p); if (h) el.title = h; }
}

/** Mark one line. False when some of its codes are still being asked about (it is read again when the answer is in). */
function markRow(tr, heads) {
  const cells = [...tr.cells];
  let pending = false;
  const hits = cells.map((td) => {
    const list = [];
    for (const code of codesIn(td)) { const t = lookup(code); if (t === undefined) pending = true; else if (t) list.push(t); }
    return list;
  });
  const onButtons = [];
  for (const code of codesOnButtons(tr)) { const t = lookup(code); if (t === undefined) pending = true; else if (t) onButtons.push(t); }
  if (pending) return false;
  const all = hits.flat();
  // the patient the record of this line names, where the screen wrote it and this login may open patients
  const hinted = +tr.dataset.pt > 0 && can('patient.view') ? +tr.dataset.pt : 0;
  if (!all.length && !hinted && !onButtons.length) return true;
  // what the whole line names: the first of each kind found on it
  const row = {};
  for (const t of all) for (const [k, v] of Object.entries(t)) if (row[k] === undefined) row[k] = v;
  if (row.patient === undefined && hinted) row.patient = hinted;
  cells.forEach((td, i) => {
    const mine = hits[i], withPatient = mine.find(isPatientId);
    if (withPatient) mark(td, 'data-olc', { patient: withPatient.patient });                                   // the cell shows a patient id
    else if (PATIENT_HEAD.test(heads[i] || '') && (mine.find((t) => t.patient) || row).patient) mark(td, 'data-olc', { patient: (mine.find((t) => t.patient) || row).patient });
    else if (mine.length) { const p = own(mine[0]); mark(td, 'data-olc', p?.grn ? { list: everyGrnLine(mine[0].grn_no) } : p); }
  });
  // the whole line opens its paper: a money line its receipt or bill, a GRN its lines
  const paper = (r) => (r.receipt ? { receipt: r.receipt } : r.bill ? { bill: r.bill } : r.voucher ? { voucher: r.voucher } : r.grn ? { list: everyGrnLine(r.grn_no) } : null);
  // a line that starts with an IP number, a visit number or an order number is about that stay, visit or order
  // (not an order on its own work list: there the line is worked with its buttons)
  const li = hits.findIndex((h) => h.length), lead = li === 0 || (li === 1 && /^[\s\d.]*$/.test(cells[0].textContent)) ? own(hits[li][0]) : null;
  const about = lead && (lead.stay || lead.visit || (lead.order && location.pathname !== (lead.order_kind === 'imaging' ? '/imaging' : '/laboratory'))) && !isSelf(lead, tr) ? lead : null;
  // a line that only names a patient opens the record
  let line = paper(row) || about || (row.patient && !row.stay && !row.visit && !row.order ? { patient: row.patient } : null);
  // nothing written on the line says what it is: the bill or receipt named on its own button does
  if (!line && onButtons.length) { const named = {}; for (const t of onButtons) for (const [k, v] of Object.entries(t)) if (named[k] === undefined) named[k] = v; line = paper(named); }
  if (line && !tr.hasAttribute('data-ol-press') && !tr.querySelector(PICK)) mark(tr, 'data-ol', line);
  return true;
}

/* ------------------------------------------- codes outside the tables */

/** Where a code is not read: tables (read line by line above), anything the reader presses or types in, long text, window titles. */
const NOT_TEXT = 'table, a[href], button, input, select, textarea, label, summary, option, pre, code, svg, script, style, iframe, [role=button], [contenteditable=""], [contenteditable=true], '
  + '[data-no-open], [data-ol-off], [data-ol], h2[id^="modal-title-"], #drawer-root aside > div:first-child h2';
/** A box that holds other things is not made pressable for the code written beside them. */
const BOXES = 'div, p, table, ul, ol, dl, section, article, form, header, footer, fieldset, details, h1, h2, h3, h4, h5, h6';
const textMarks = new WeakMap();  // element marked here → { hint: the title it was given, text: what was written in it then, ref }
const marked = new Set();         // the same elements, held weakly, to look at again: a screen that is gone is not kept for it
const readText = new WeakMap();   // text already read → what it said then
const ownText = (el) => { let s = ''; for (const n of el.childNodes) if (n.nodeType === 3) s += n.nodeValue; return s; };
/** The record a screen is itself about is not offered again on that screen; nor inside the side panel or window that shows it (`data-about="bill:46"`). */
function isSelf(p, el) {
  const m = location.pathname.match(/^\/(patient|bill|visit)\/(\d+)$/), kind = Object.keys(p)[0];
  if (m && kind === m[1] && +p[kind] === +m[2]) return true;
  return el.closest('[data-about]')?.dataset.about === `${kind}:${+p[kind]}`;
}
function unmark(el) {
  const m = textMarks.get(el);
  if (!m) return;
  el.removeAttribute('data-olc');
  if (m.hint && el.title === m.hint) el.removeAttribute('title');
  textMarks.delete(el);
}

/** One element and the text written directly in it. */
function markText(el) {
  const texts = [...el.childNodes].filter((n) => n.nodeType === 3);
  const codes = [];
  let length = 0;
  for (const n of texts) { length += n.nodeValue.trim().length; if (/\d/.test(n.nodeValue)) for (const m of n.nodeValue.match(TOKEN) || []) if (digits(m) >= 4 && codes.length < 4) codes.push(m); }
  const found = [];
  let pending = false;
  for (const code of codes) { const t = lookup(code); if (t === undefined) pending = true; else if (t) found.push(t); }
  if (pending) return;                                   // read again when the answer is in
  for (const n of texts) readText.set(n, n.nodeValue);
  const ref = textMarks.get(el)?.ref;
  unmark(el);
  if (!found.length || length > 200 || el.hasAttribute('data-olc') || el.querySelector(BOXES)) return;   // (a long passage is to be read, not pressed)
  const withPatient = found.find(isPatientId), first = withPatient ? { patient: withPatient.patient } : own(found[0]);
  const p = first?.grn ? { list: everyGrnLine(found[0].grn_no) } : first;
  if (!p || isSelf(p, el)) return;
  // the screen already does something here (a card that opens, a chip that filters): its pointer says so
  let inMine = false;
  for (let e = el.parentElement; e && !inMine; e = e.parentElement) inMine = textMarks.has(e);
  if (!inMine && getComputedStyle(el).cursor === 'pointer') return;
  el.setAttribute('data-olc', JSON.stringify(p));
  const hint = el.title ? '' : hintOf(p);
  if (hint) el.title = hint;
  const keep = ref || new WeakRef(el);
  textMarks.set(el, { hint, text: ownText(el), ref: keep });
  marked.add(keep);
}

function scanText(root) {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, { acceptNode(n) {
    if (n.nodeType === 1) return n.matches(NOT_TEXT) || (n.hasAttribute('data-olc') && !textMarks.has(n)) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
    return readText.get(n) === n.nodeValue || !/\d/.test(n.nodeValue) ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_ACCEPT;
  } });
  const todo = new Set();
  for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.parentElement && n.parentElement !== root) todo.add(n.parentElement);
  for (const el of todo) markText(el);
}

/** What was marked here is read again when the words in it have changed (a line redrawn in place): the mark follows the words. */
function recheckText() {
  for (const ref of marked) {
    const el = ref.deref(), m = el && textMarks.get(el);
    if (!m || m.ref !== ref) { marked.delete(ref); continue; }
    if (el.isConnected && ownText(el) !== m.text) markText(el);
  }
}

function scan() {
  due = 0;
  recheckText();
  for (const host of ['view', 'modal-root', 'drawer-root']) {
    const root = document.getElementById(host);
    if (!root || !root.firstChild) continue;
    for (const table of root.querySelectorAll('table')) {
      if (table.classList.contains('rep') || table.closest('[data-ol-off]')) continue;   // a report sheet marks its own lines
      const headRow = table.tHead?.rows[table.tHead.rows.length - 1];
      const heads = headRow ? [...headRow.cells].map((th) => th.textContent.replace(/\s+/g, ' ').trim()) : [];
      for (const body of table.tBodies) for (const tr of body.rows) {
        if (seen.has(tr)) continue;
        if (tr.matches(OWN) || tr.querySelector(TYPING)) { seen.add(tr); continue; }
        if (!tr.hasAttribute('data-ol') && !tr.hasAttribute('data-ol-press') && !tr.querySelector(PICK)) {
          const b = ownButton(tr);
          if (b) { tr.setAttribute('data-ol-press', ''); if (!tr.title) tr.title = b.title || (b.querySelector('.material-symbols-outlined') ? '' : b.textContent.replace(/\s+/g, ' ').trim()) || 'Open'; }
        }
        if (markRow(tr, heads)) seen.add(tr);
      }
    }
    scanText(root);
  }
  if (waiting.size && Date.now() >= quietUntil) ask();
}

async function ask() {
  const codes = [...waiting].slice(0, 600);
  for (const c of codes) { waiting.delete(c); asking.add(c); }
  try {
    const { found } = await api.post('/open/resolve', { codes });
    if (known.size > 20000) { known.clear(); missed.clear(); }
    const now = Date.now();
    for (const c of codes) { const t = found?.[c] || null; known.set(c, t); if (t) missed.delete(c); else missed.set(c, now); }
  } catch { for (const c of codes) asking.delete(c); quietUntil = Date.now() + 5000; return; }   // no answer: asked again when the screen is next drawn, not before five seconds
  for (const c of codes) asking.delete(c);
  later(0);
}
/** Read the tables shortly after the screen stops changing — and within half a second even if it never stops. */
function later(ms = 120) { const now = Date.now(); if (!due) due = now + 500; clearTimeout(timer); timer = setTimeout(scan, Math.max(0, Math.min(ms, due - now))); }

/* ----------------------------------------------------------------- click */

const BUSY = 'a[href], button, input, select, textarea, label, summary, option, [role=button], [contenteditable=""], [contenteditable=true], [data-no-open]';

let openedAt = 0;
/** The second press of a double press, right after a line was opened, is swallowed: it would land on the window that just opened and close it. */
function secondPress(e) { if (e.detail > 1 && Date.now() - openedAt < 700) { e.stopPropagation(); e.preventDefault(); } }

function pressed(e) {
  if (e.defaultPrevented || e.button !== 0 || e.detail > 1 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  const at = e.target instanceof Element ? e.target : e.target?.parentElement;
  if (!at || at.closest(BUSY)) return;
  const cell = at.closest('[data-olc]'), line = at.closest('[data-ol]');
  const el = cell || line || at.closest('tr[data-ol-press]');
  if (!el) return;
  const tr = at.closest('tr');
  if (tr && tr.matches('tr[data-toggle], tr[data-voucher], tr[data-row], tr[data-open]')) return;   // the screen opens this line itself
  const sel = window.getSelection?.();
  if (sel && !sel.isCollapsed && String(sel).trim() && el.contains(sel.anchorNode)) return;         // the reader was marking text to copy
  openedAt = Date.now();
  if (!cell && !line) { ownButton(el)?.click(); return; }                                    // the line's own Open button
  let target;
  try { target = JSON.parse(el.getAttribute(cell ? 'data-olc' : 'data-ol')); } catch { return; }
  openTarget(target, { from: el, careful: textMarks.has(el) });
}

let started = false;
/** Start once, after sign-in: the click handler, and the reader that marks every table as it is drawn. */
export function startOpenLines() {
  known.clear(); missed.clear(); waiting.clear(); quietUntil = 0;   // a new sign-in: what the last login was told is not kept
  if (started) { later(0); return; }
  started = true;
  document.addEventListener('click', secondPress, true);
  document.addEventListener('click', pressed);
  // Enter on a marked element that can take the cursor does what a click does
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target instanceof Element && e.target.matches('[data-ol][tabindex], [data-olc][tabindex]')) { e.preventDefault(); e.target.click(); } });
  new MutationObserver(() => later()).observe(document.body, { childList: true, subtree: true, characterData: true });
  later(0);
}
