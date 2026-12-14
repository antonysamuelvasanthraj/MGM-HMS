/**
 * Stock adjustment from a physical count, by file.
 *
 * The count sheet is an ordinary Excel workbook: every batch with what the system holds. The pharmacist types what was
 * counted and uploads the file — saved the ordinary way (.xlsx), in the older Excel XML format, or as CSV. This page only
 * reads the file (client/src/xlsx.js). Every line is checked on the server (POST /pharmacy/stock/count/check), shown before
 * anything is posted, and posted all together or not at all (POST /pharmacy/stock/count/post).
 */
import { page, card, mountPage, api, qs, esc, toast, apiError, live, on, debounce, confirmDialog, busy, money, fmtDate, todayISO, recordExport } from './_kit.js';
import { buildXlsx, readSheets } from '../xlsx.js';

const STORES = ['Central', 'OP', 'IP', 'ICU', 'ER', 'OT', 'Ward', 'LAB'];
// the names of the columns are what ties a file to the sheet: a column may move, a name may not change
const COLUMNS = [
  { key: 'id', label: 'Batch ID', width: 9, number: true },
  { key: 'medicine_name', label: 'Medicine Name', width: 36 },
  { key: 'batch_no', label: 'Batch Number', width: 15 },
  { key: 'expiry', label: 'Expiry Date', width: 12 },
  { key: 'location', label: 'Location', width: 10 },
  { key: 'qty', label: 'Current Stock', width: 13, number: true },
  { key: 'counted', label: 'Physical Stock', width: 14, number: true, fill: true },
  { key: 'purchase_rate', label: 'Purchase Rate', width: 13, number: true },
  { key: 'mrp', label: 'MRP', width: 9, number: true },
  { key: 'reason', label: 'Adjustment Reason', width: 19, fill: true },
  { key: 'remarks', label: 'Remarks', width: 32, fill: true },
];
const NEEDED = ['Batch ID', 'Batch Number', 'Location', 'Current Stock', 'Physical Stock'];
const UNREADABLE = {
  old_excel_file: 'This is an old Excel 97–2003 file, which cannot be read here. In Excel choose File → Save As → Excel Workbook (.xlsx) and upload that file.',
  protected_workbook: 'This workbook is protected with a password, so it cannot be read here. Open it in Excel, remove the password (File → Info → Protect Workbook → Encrypt with Password, and clear the box), save it and upload that file.',
  other_sheet_format: 'This file was saved in another spreadsheet format (Excel Binary Workbook or OpenDocument), which cannot be read here. Save it as an Excel Workbook (.xlsx) and upload that file.',
  not_a_workbook: 'This file is not the count sheet. Upload the count sheet you downloaded here, with your counts typed in.',
  workbook_unreadable: 'This file could not be read. Save the count sheet as an Excel Workbook (.xlsx) and upload it again.',
};
const num = (n) => Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 3 });

/** The counted lines of an uploaded file: only those with something typed in Physical Stock. Throws in words when it is not the count sheet. */
function countedLines(sheets) {
  const key = (v) => String(v || '').trim().toLowerCase();
  const isHead = (r) => r.some((c) => key(c) === 'batch id') && r.some((c) => key(c) === 'physical stock');
  const sheet = sheets.find((s) => key(s.name) === 'import data' && s.rows.some(isHead)) || sheets.find((s) => s.rows.some(isHead));
  if (!sheet) throw new Error('This file does not have the columns of the count sheet (Batch ID, Physical Stock …). Download the count sheet here, type your counts in it and upload that file.');
  const head = sheet.rows.findIndex(isHead), at = (label) => sheet.rows[head].findIndex((c) => key(c) === key(label));
  const missing = NEEDED.filter((l) => at(l) < 0);
  if (missing.length) throw new Error(`The file has lost the column${missing.length > 1 ? 's' : ''} ${missing.join(', ')}. Download a fresh count sheet and do not remove its columns.`);
  const col = Object.fromEntries(COLUMNS.map((c) => [c.key, at(c.label)]));
  const cell = (r, k) => (col[k] < 0 ? '' : String(r[col[k]] ?? '').trim());
  const all = sheet.rows.slice(head + 1).filter((r) => cell(r, 'id') !== '' || cell(r, 'counted') !== '');
  const lines = all.filter((r) => cell(r, 'counted') !== '').map((r) => ({ batch_id: cell(r, 'id'), medicine_name: cell(r, 'medicine_name'), batch_no: cell(r, 'batch_no'),
    location: cell(r, 'location'), was: cell(r, 'qty'), counted: cell(r, 'counted'), reason: cell(r, 'reason'), remarks: cell(r, 'remarks') }));
  return { lines, listed: all.length };
}

export async function mount(ctx) {
  const root = mountPage(ctx, page({
    title: 'Stock Adjustment', subtitle: 'Correct the stock from a physical count: download the count sheet, type what you counted, upload it, check the differences and post.',
    actions: '<a class="btn-secondary" href="/stock">Single batch adjustment &amp; history</a>',
    body: card({ title: 'Stock count by Excel file', body: `<ol class="space-y-5 list-none">
      <li><div class="font-label-lg text-label-lg">1 · Download the count sheet</div>
        <p class="text-body-sm text-on-surface-variant mb-2">An Excel file with every batch and what the system holds now. Download it just before you count.</p>
        <div class="flex flex-wrap items-end gap-3">
          <div><label class="field-label" for="count-store">Store to count</label><select class="field !h-10" id="count-store" data-store><option value="">All stores</option>${STORES.map((s) => `<option>${s}</option>`).join('')}</select></div>
          <label class="flex items-center gap-2 h-10"><input type="checkbox" data-zero> <span>Also list batches with no stock <span class="text-on-surface-variant">(to enter stock found on the shelf)</span></span></label>
          <button class="btn-primary" data-template><span class="material-symbols-outlined text-[18px]">download</span>Download count sheet</button>
        </div></li>
      <li><div class="font-label-lg text-label-lg">2 · Type what you counted</div>
        <p class="text-body-sm">In the shaded column <b>Physical Stock</b> type the quantity you counted, in dispensing units (tablets, ml, vials…), for each batch you counted. <b>A line left empty is not touched.</b> A part quantity is written with a point: 12.5.</p>
        <p class="text-body-sm"><b>Adjustment Reason</b> is chosen from the list in the file: Shortage, Excess, Damage, Expiry or Correction. Left empty, a lower count is taken as Shortage and a higher count as Excess. Remarks are optional.</p>
        <p class="text-body-sm text-on-surface-variant">Do not change Batch ID, Batch Number, Location or Current Stock, and do not add lines — stock that is not on the sheet comes in through a GRN.</p></li>
      <li><div class="font-label-lg text-label-lg">3 · Save the file and upload it</div>
        <p class="text-body-sm text-on-surface-variant mb-2">Save it in Excel the ordinary way (Excel Workbook, .xlsx). A file saved as CSV, or in the older Excel XML format, is read too.</p>
        <label class="block max-w-xl"><span class="field-label">Counted file</span><input class="field" type="file" accept=".xlsx,.xls,.xml,.csv,.txt" data-upload></label></li>
      <li><div class="font-label-lg text-label-lg">4 · Check the differences and post</div>
        <p class="text-body-sm text-on-surface-variant mb-2">Nothing changes until you press Post. The lines are posted all together, to the stock ledger and the books.</p>
        <p class="text-body-md" data-status role="status" aria-live="polite">No file uploaded yet.</p>
        <div class="overflow-auto max-h-[56vh] mt-2" data-preview></div>
        <div class="flex flex-wrap items-center gap-3 mt-3"><button class="btn-primary" data-post disabled>Post corrections</button><span class="text-body-sm text-on-surface-variant" data-post-note></span></div></li>
    </ol>` }),
  }));
  const $ = (s) => root.querySelector(s);
  const status = $('[data-status]'), post = $('[data-post]'), upload = $('[data-upload]');
  let lines = [], rows = [], fileName = '', posting = false, asking = false, done = false, checking = 0, uploads = 0;

  /* ---- 1: the count sheet ---- */
  $('[data-template]').onclick = async (e) => {
    const btn = e.currentTarget, store = $('[data-store]').value, zero = $('[data-zero]').checked;
    busy(btn, true);
    try {
      const sheet = await api.get(`/pharmacy/stock/count-sheet${qs({ location: store, zero: zero ? 1 : '' })}`);
      if (!sheet.rows.length) { toast(`${store || 'No store'} holds no stock to count`, 'warning'); return; }
      const reasons = sheet.reasons, reasonAt = COLUMNS.findIndex((c) => c.key === 'reason');
      const bytes = buildXlsx([
        { name: 'Import Data', columns: COLUMNS, rows: sheet.rows.map((b) => COLUMNS.map((c) => (c.fill ? '' : b[c.key]))),
          notes: [`Stock count — ${store || 'all stores'} — as on ${fmtDate(todayISO())}. Type the counted quantity in the shaded column Physical Stock; a line left empty is not touched. Then save and upload on the Stock Adjustment page.`],
          list: { column: reasonAt, values: reasons } },
        { name: 'How to fill', columns: [{ label: 'How to fill the count sheet', width: 130 }], rows: [
          ['1. The first sheet (Import Data) lists every batch and what the system holds in it (Current Stock), in dispensing units.'],
          ['2. Count the shelf. In the shaded column Physical Stock type what you counted, for each batch you counted. A line left empty is not touched. A part quantity is written with a point: 12.5.'],
          [`3. Adjustment Reason: choose ${reasons.join(', ')} from the list. Left empty, a lower count is taken as Shortage and a higher count as Excess. Remarks are optional.`],
          ['4. Do not change Batch ID, Batch Number, Location or Current Stock, and do not add lines: stock that is not on the sheet comes in through a GRN.'],
          ['5. Save the file the ordinary way (Excel Workbook, .xlsx) and upload it on the Stock Adjustment page. Every difference is shown before anything is posted.'],
          ['6. A batch sold, received or moved after this sheet was downloaded is refused on upload: count it again on a fresh sheet.'],
          [`7. One file takes up to ${num(sheet.max_lines || 5000)} counted lines. In a larger stock, count store by store: download the count sheet of one store at a time.`],
        ] },
      ]);
      const name = `stock-count-${(store || 'all-stores').toLowerCase()}-${todayISO()}.xlsx`, a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      recordExport(name, sheet.rows.length, 'excel');
      toast(`Count sheet downloaded: ${sheet.rows.length} batch${sheet.rows.length === 1 ? '' : 'es'}`, 'success');
    } catch (err) { apiError(err, 'Could not make the count sheet'); } finally { busy(btn, false); }
  };

  /* ---- 4: what the server says of every line ---- */
  const RESULT = (r) => (r.posted ? '<span class="pill-success pill-dot">Posted</span>'
    : !r.ok ? `<span class="pill-danger pill-dot">Not posted</span> <span class="text-body-sm">${esc(r.detail || '')}</span>`
      : r.skip ? '<span class="pill-neutral pill-dot">No change</span>' : '<span class="pill-info pill-dot">Ready to post</span>');
  function paint() {
    // what needs the reader first: the lines that cannot be posted, then those that will be, then those that match
    const order = (r) => (!r.ok ? 0 : r.skip ? 2 : 1);
    const shown = [...rows].sort((a, b) => order(a) - order(b) || a.n - b.n);
    $('[data-preview]').innerHTML = rows.length ? `<table class="tbl"><thead><tr><th>Medicine</th><th>Store</th><th>Batch</th><th>Expiry</th><th class="num">In stock</th><th class="num">Counted</th><th class="num">Difference</th><th class="num">Value</th><th>Reason</th><th>Result</th></tr></thead><tbody>${shown.map((r) => `<tr>
        <td>${esc(r.medicine_name || '—')}${r.batch_id ? ` <span class="text-on-surface-variant text-body-sm">ID ${r.batch_id}</span>` : ''}</td><td>${esc(r.location || '—')}</td><td class="font-data-mono">${esc(r.batch_no || '—')}</td><td class="whitespace-nowrap">${r.expiry ? fmtDate(r.expiry) : '—'}</td>
        <td class="num">${r.qty === undefined ? '—' : num(r.qty)}</td><td class="num">${r.counted === undefined ? esc(lines[r.n - 1]?.counted ?? '—') : num(r.counted)}</td>
        <td class="num whitespace-nowrap">${r.delta === undefined ? '—' : r.delta > 0 ? `+${num(r.delta)}` : r.delta < 0 ? `−${num(-r.delta)}` : '0'}</td>
        <td class="num whitespace-nowrap">${r.delta ? `${r.value < 0 ? '−' : '+'}${money(Math.abs(r.value), 2)}` : '—'}</td>
        <td>${esc(r.reason || '')}${r.remarks ? ` <span class="text-on-surface-variant text-body-sm">${esc(r.remarks)}</span>` : ''}</td><td>${RESULT(r)}</td></tr>`).join('')}</tbody></table>` : '';
    const ready = rows.filter((r) => r.ok && !r.skip && !r.posted);
    post.disabled = posting || done || !ready.length;
    post.textContent = ready.length ? `Post ${ready.length} correction${ready.length > 1 ? 's' : ''}` : 'Post corrections';
  }
  const sums = (list) => {
    const up = list.filter((r) => r.delta > 0), down = list.filter((r) => r.delta < 0);
    const units = (n) => `${num(n)} unit${n === 1 ? '' : 's'}`;
    return [up.length && `${units(up.reduce((s, r) => s + r.delta, 0))} added (${money(up.reduce((s, r) => s + r.value, 0), 2)})`,
      down.length && `${units(-down.reduce((s, r) => s + r.delta, 0))} removed (${money(-down.reduce((s, r) => s + r.value, 0), 2)})`].filter(Boolean).join(', ');
  };
  function say(lead = '') {
    const ready = rows.filter((r) => r.ok && !r.skip && !r.posted), same = rows.filter((r) => r.skip).length, bad = rows.filter((r) => !r.ok).length;
    status.textContent = `${lead}${fileName}: ${rows.length} counted line${rows.length === 1 ? '' : 's'} — ${ready.length} ready to post${ready.length ? ` (${sums(ready)}, at purchase rate)` : ''}`
      + `${same ? `, ${same} match${same === 1 ? 'es' : ''} the stock` : ''}${bad ? `, ${bad} cannot be posted (marked below)` : ''}. Nothing is posted yet.`;
    $('[data-post-note]').textContent = bad && ready.length ? `The ${bad} line${bad > 1 ? 's' : ''} marked “Not posted” stay${bad > 1 ? '' : 's'} as ${bad > 1 ? 'they are' : 'it is'}; correct ${bad > 1 ? 'them' : 'it'} on a fresh count sheet.` : '';
  }
  /** What an answer says of the lines, to tell whether a second check says anything new. */
  const gist = (list) => JSON.stringify(list.map((r) => [r.batch_id, r.ok, !!r.skip, r.error || '', r.qty, r.delta]));
  /**
   * Ask the server what posting these lines would do. A later answer never loses to an earlier one, and an answer that
   * comes back once the count is being posted is dropped: it speaks of the stock before the posting.
   * `onlyIfChanged`: a check made because stock moved somewhere says nothing when the lines stand as they stood.
   */
  async function check(lead = '', { onlyIfChanged = false } = {}) {
    const mine = ++checking;
    const answer = await api.post('/pharmacy/stock/count/check', { lines });
    if (mine !== checking || posting || done) return;
    if (onlyIfChanged && gist(answer.rows) === gist(rows)) return;
    rows = answer.rows; paint(); say(lead);
  }
  /** No reply came: the request may have been carried out or not. */
  // no reply: the request may have been carried out. Every refusal of the application itself carries its own error code, so an
  // error without one (a reply cut off while it was read, a page a gateway wrote) is never read as "nothing was posted"
  const lost = (err) => !err.payload?.error || (!err.status && ['no_reply', 'network_error'].includes(err.payload.error)) || [502, 503, 504].includes(err.status);

  /* ---- 3: the file ---- */
  upload.onchange = async () => {
    const file = upload.files[0];
    if (!file) return;
    const mine = ++uploads;   // a file chosen later takes the screen: an earlier one that ends afterwards says nothing
    lines = []; rows = []; done = false; fileName = file.name; checking++;
    paint(); $('[data-post-note]').textContent = '';
    status.textContent = `Reading ${file.name}…`;
    try {
      if (!file.size) throw new Error(`${file.name} is empty (0 bytes). Save the count sheet again and upload it.`);
      if (file.size > 8 * 1024 * 1024) throw new Error('The file is larger than 8 MB; the count sheet is far smaller. Upload the count sheet itself.');
      let read;
      try { read = await readSheets(new Uint8Array(await file.arrayBuffer())); } catch (err) { throw new Error(UNREADABLE[err.message] || UNREADABLE.workbook_unreadable); }
      if (mine !== uploads) return;
      const found = countedLines(read.sheets);
      if (!found.lines.length) throw new Error(`${file.name} has ${found.listed} batch line${found.listed === 1 ? '' : 's'} and no count: nothing is typed in the column Physical Stock. Type what you counted, save the file and upload it again.`);
      lines = found.lines;
      await check();
    } catch (err) {
      if (mine !== uploads) return;
      lines = []; rows = []; paint();
      if (err.payload) apiError(err, 'The file could not be checked');
      status.textContent = err.payload ? `${file.name} could not be checked${err.payload.detail ? `: ${err.payload.detail}` : lost(err) ? ' — the server did not answer. Check the connection and upload the file again.' : ' — try again.'} Nothing is posted.` : err.message;
    } finally { upload.value = ''; }   // the same file, corrected and saved again, can be chosen again
  };

  /* ---- post ---- */
  post.onclick = async () => {
    const ready = rows.filter((r) => r.ok && !r.skip && !r.posted), bad = rows.filter((r) => !r.ok).length;
    if (posting || asking || done || !ready.length) return;
    asking = true; post.blur();   // Enter pressed again answers the question; it is never asked twice
    let yes = false;
    try {
      yes = await confirmDialog({ title: 'Post the stock count?', confirmLabel: `Post ${ready.length} correction${ready.length > 1 ? 's' : ''}`,
        message: `${ready.length} batch${ready.length > 1 ? 'es are' : ' is'} corrected: ${esc(sums(ready))}, at purchase rate. This is written to the stock ledger and the books.${bad ? ` ${bad} line${bad > 1 ? 's' : ''} of the file cannot be posted and stay${bad > 1 ? '' : 's'} as ${bad > 1 ? 'they are' : 'it is'}.` : ''}` });
    } finally { asking = false; }
    if (!yes || posting || done) return;
    posting = true; checking++;   // the answer of a check still on its way is dropped
    busy(post, true); upload.disabled = true;
    const sent = ready.map((r) => lines[r.n - 1]);
    // an answer speaks of the lines sent, in the order sent
    const put = (answers) => answers.forEach((r, i) => { rows[ready[i].n - 1] = { ...r, n: ready[i].n }; });
    const posted = (n, how = '') => {
      done = true;
      status.textContent = `${fileName}: ${how}${n} correction${n > 1 ? 's' : ''} posted to the stock ledger and the books — ${sums(ready)}.${bad ? ` ${bad} line${bad > 1 ? 's were' : ' was'} not posted (marked below).` : ''} For another count, download a fresh count sheet.`;
      $('[data-post-note]').textContent = '';
    };
    try {
      const answer = await api.post('/pharmacy/stock/count/post', { lines: sent });
      put(answer.rows); posted(answer.posted);
      toast(`Stock count posted: ${answer.posted} correction${answer.posted > 1 ? 's' : ''}`, 'success');
    } catch (err) {
      if (err.payload?.error === 'stock_count_refused' && Array.isArray(err.payload.rows)) {
        // stock moved between the check and the posting: nothing was posted; the lines are shown as they now stand
        put(err.payload.rows);
        say('Nothing was posted — stock changed while you were checking. ');
      } else if (lost(err)) {
        // no reply: the count may be posted or not. Neither is said before the server is asked what the stock holds now.
        status.textContent = `${fileName}: the server did not answer. Checking whether the count was posted…`;
        try {
          const now = (await api.post('/pharmacy/stock/count/check', { lines: sent })).rows;
          if (now.every((r) => r.ok && r.skip)) { put(ready.map((r) => ({ ...r, posted: true }))); posted(ready.length, 'the reply was lost on the way, but the stock now holds what was counted — '); }
          else { put(now); say(now.every((r) => r.ok && !r.skip) ? 'The server did not answer and nothing was posted — press Post again. ' : 'The server did not answer; the file was checked again. '); }
        } catch {
          status.textContent = `${fileName}: the server did not answer, so it is not known whether the count was posted. Do not enter the corrections by hand. When the connection is back, upload this file again: lines that were posted show as “No change”.`;
        }
      } else if (err.payload?.error === 'stock_count_empty') {
        // every line already holds what was counted: posted before (its reply was lost), or the stock came to it meanwhile
        put(ready.map((r) => ({ ...r, skip: true })));
        status.textContent = `${fileName}: no line differs from the stock any more — the count is already posted. Nothing more was posted.`;
        $('[data-post-note]').textContent = '';
      } else { apiError(err, 'The count could not be posted'); status.textContent = `Nothing was posted. ${err.payload?.detail || 'The count could not be posted — try again.'}`; }
    } finally { posting = false; busy(post, false); upload.disabled = false; paint(); }
  };

  paint();
  // Stock moved at another desk while a checked file waits: the lines are checked again, so what is shown is what will be
  // posted. Only an event that moves stock asks — never the page's own refresh, a tick or somebody's save elsewhere — it is
  // heard whatever the cursor rests in, and it speaks only when a line now stands differently.
  const follow = debounce(async () => {
    if (!root.isConnected || posting || done || !lines.length) return;
    if (asking) { follow(); return; }   // the question is open: asked again once it is answered
    try { await check('Stock changed at another desk; the file was checked again. ', { onlyIfChanged: true }); } catch { /* the next change, or Post itself, checks again */ }
  }, 800);
  const off = on(['stock.changed', 'pharmacy.dispensed', 'sales_return.created', 'purchase.received', 'purchase.corrected', 'purchase.deletion_reviewed',
    'purchase_return.created', 'transfer.updated', 'indent.dispensed'], follow);
  const stop = live({ topics: ['pharmacy', 'inventory'], events: [], load: async () => {} });
  const dispose = () => { off(); stop(); };
  dispose.ready = stop.ready;
  return dispose;
}
