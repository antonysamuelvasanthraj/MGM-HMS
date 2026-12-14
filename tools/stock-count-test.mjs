/**
 * The stock count by file (Stock Adjustment page).
 * Runs on its own disposable demonstration hospital (tools/fixtures/demo-hospital.mjs): never the database in data/.
 *
 *  - client/src/xlsx.js reads a count sheet however Excel saved it — the three files in tools/fixtures/stock-count were typed
 *    into and saved by a real Excel (workbook, XML Spreadsheet 2003, CSV) — and writes a workbook it reads back;
 *  - the count sheet is never cut short, and lists a store, or the batches with no stock, when asked;
 *  - every line is checked on the server and refused in words; a count is posted all together or not at all;
 *  - what is posted reaches the batch, the stock ledger, the books and the audit trail, and is told once;
 *  - the lines that add stock are one correction for the limit, a batch emptied with its GRN takes no stock, and a count
 *    that fails half-way leaves nothing.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { demoHospital, startServer } from './fixtures/demo-hospital.mjs';
import { buildXlsx, readSheets, zip } from '../client/src/xlsx.js';

const log = [];

/* ------------------------------------------------------------------ the file, read and written */
{
  const FX = path.join(import.meta.dirname, 'fixtures/stock-count');
  const HEAD = ['Batch ID', 'Medicine Name', 'Batch Number', 'Expiry Date', 'Location', 'Current Stock', 'Physical Stock', 'Purchase Rate', 'MRP', 'Adjustment Reason', 'Remarks'];
  const typed = [HEAD,
    ['101', 'Fixture tablet A 500', 'FX-A1', '2031-01-31', 'OP', '40', '38', '2', '2.8', 'Shortage', 'counted on shelf 2'],
    ['102', 'Fixture syrup B <&> "60 ml"', '0012', '2031-02-28', 'Central', '133.5', '140', '55', '77', 'Excess', ''],
    ['103', 'Fixture injection C', '1E5', '2031-03-31', 'IP', '50', '47.5', '5.5', '7.7', '', ''],
    ['104', 'Fixture cream D', 'FX-D4', '2031-04-30', 'OP', '12', '', '9', '12.6', '', '']];
  // a number is a number however Excel wrote it; a batch number (third column) is text and stays as typed: 0012, 1E5
  const plain = (rows) => rows.map((r) => HEAD.map((h, i) => { const v = String(r[i] ?? ''); return i !== 2 && v !== '' && Number.isFinite(+v) ? String(+v) : v; }));
  const table = (read) => { const s = read.sheets.find((x) => x.name === 'Import Data') || read.sheets[0]; return plain(s.rows.slice(s.rows.findIndex((r) => r[0] === 'Batch ID'))); };
  for (const [file, kind] of [['saved-by-excel.xlsx', 'xlsx'], ['saved-by-excel-xml2003.xls', 'xml'], ['saved-by-excel.csv', 'csv']]) {
    const read = await readSheets(fs.readFileSync(path.join(FX, file)));
    assert.equal(read.kind, kind, file);
    assert.deepEqual(table(read), plain(typed), `${file}: what was typed in Excel is what is read`);
  }
  // a workbook written here is read back as written, awkward text included
  const awkward = [[7, 'Syrup <b>&amp; "x" \u0001 é ₹', '0012', '2031-01-31', 'OP', 12.5, '', 1.1, 2.2, '', ' kept ']];
  const built = buildXlsx([{ name: 'Import Data', notes: ['a note above the table'], columns: HEAD.map((label, i) => ({ label, number: [0, 5, 6, 7, 8].includes(i), fill: [6, 9, 10].includes(i) })), rows: awkward, list: { column: 9, values: ['Shortage', 'Excess'] } },
    { name: 'How to fill', columns: [{ label: 'How' }], rows: [['1. Count.']] }]);
  const back = await readSheets(built);
  assert.deepEqual(back.sheets.map((s) => s.name), ['Import Data', 'How to fill']);
  assert.deepEqual(table(back), plain([HEAD, [7, 'Syrup <b>&amp; "x"  é ₹', '0012', '2031-01-31', 'OP', 12.5, '', 1.1, 2.2, '', 'kept']]), 'written and read back (the forbidden control character is dropped)');
  // other ways a sheet arrives
  const semi = await readSheets(new TextEncoder().encode('﻿"Batch ID";"Medicine Name";"Physical Stock"\r\n5;"Tablet; with ""quotes""";12\r\n'));
  assert.deepEqual([semi.kind, semi.sheets[0].rows], ['csv', [['Batch ID', 'Medicine Name', 'Physical Stock'], ['5', 'Tablet; with "quotes"', '12']]], 'semicolons and quoted cells');
  const tabs = 'Batch ID\tPhysical Stock\r\n9\t4\r\n', utf16 = new Uint8Array(2 + tabs.length * 2);
  utf16.set([0xFF, 0xFE]); for (let i = 0; i < tabs.length; i++) { utf16[2 + i * 2] = tabs.charCodeAt(i) & 255; utf16[3 + i * 2] = tabs.charCodeAt(i) >> 8; }
  assert.deepEqual((await readSheets(utf16)).sheets[0].rows, [['Batch ID', 'Physical Stock'], ['9', '4']], 'the "Unicode Text" of Excel');
  await assert.rejects(readSheets(new Uint8Array([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1, 0, 0])), /old_excel_file/, 'the binary .xls of Excel 97-2003 is named as that');
  await assert.rejects(readSheets(new Uint8Array([0x50, 0x4B, 3, 4, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9])), /not_a_workbook/, 'a zip that is no workbook');
  // a workbook Excel encrypted (a password to open) is an OLE container too: it is named as protected, not as an old file
  const locked = new Uint8Array(600); locked.set([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]); [...'EncryptedPackage'].forEach((c, i) => { locked[512 + i * 2] = c.charCodeAt(0); });
  await assert.rejects(readSheets(locked), /protected_workbook/, 'a workbook with a password to open');
  await assert.rejects(readSheets(zip([{ name: 'xl/workbook.bin', text: 'x' }])), /other_sheet_format/, 'an Excel Binary Workbook');
  await assert.rejects(readSheets(zip([{ name: 'mimetype', text: 'application/vnd.oasis.opendocument.spreadsheet' }, { name: 'content.xml', text: '<x/>' }])), /other_sheet_format/, 'an OpenDocument sheet');
  await assert.rejects(readSheets(zip([{ name: 'word/document.xml', text: '<x/>' }])), /not_a_workbook/, 'a zip that is another document');
  log.push('1 a count sheet is read however Excel saved it (workbook, XML 2003, CSV, Unicode text); the old binary .xls, a protected workbook and another sheet format are each named; a written workbook reads back');
}

/* ------------------------------------------------------------------ the hospital of this test */
const PORT = 4438, S = demoHospital('stockcount');
const db = new DatabaseSync(path.join(S, 'surelyhms.db'));
const taken = new Set();
function login(role) {
  let u = db.prepare('SELECT id FROM users WHERE role=? AND active=1 ORDER BY id LIMIT 1').get(role);
  if (!u) {
    u = db.prepare(`SELECT id FROM users WHERE active=1 AND role NOT IN ('admin','pharmacy','pharmacy_admin','reception') AND id NOT IN (${[...taken].join(',') || 0}) ORDER BY id DESC LIMIT 1`).get();
    assert.ok(u, `a spare login for the role ${role}`);
    db.prepare('UPDATE users SET role=? WHERE id=?').run(role, u.id);
  }
  taken.add(u.id);
  db.prepare('INSERT INTO sessions(token,user_id) VALUES(?,?)').run(`stockcount-${role}`, u.id);
  return `stockcount-${role}`;
}
const T = { staff: login('pharmacy'), incharge: login('pharmacy_admin'), reception: login('reception'), admin: login('admin') };
const meds = db.prepare('SELECT id, name FROM medicines WHERE active=1 ORDER BY id LIMIT 4').all();
assert.equal(meds.length, 4, 'the demonstration hospital has medicines');
const [A, B, C, D] = meds.map((m) => m.id);
db.prepare(`UPDATE medicine_batches SET qty=0, expiry='2020-01-31' WHERE medicine_id IN (${meds.map((m) => m.id).join(',')})`).run();
const addBatch = db.prepare('INSERT INTO medicine_batches (medicine_id, batch_no, expiry, mrp, purchase_rate, qty, location) VALUES (?,?,?,?,?,?,?)');
const batch = (medicine_id, batch_no, location, qty, rate, expiry = '2031-01-31') => Number(addBatch.run(medicine_id, batch_no, expiry, rate * 1.4, rate, qty, location).lastInsertRowid);
const b1 = batch(A, 'SC-A-OP', 'OP', 40, 2), b2 = batch(A, 'SC-A-CEN', 'Central', 100, 2), b3 = batch(B, 'SC-B-OP', 'OP', 20, 300);
const b4 = batch(C, 'SC-C-EMPTY', 'OP', 0, 5), b5 = batch(C, 'SC-C-OLD', 'OP', 0, 5, '2020-01-31'), b6 = batch(D, 'SC-D-IP', 'IP', 12.5, 10), b7 = batch(D, '0012', 'IP', 8, 1);
db.exec('BEGIN'); for (let i = 0; i < 700; i++) batch(D, `SC-W-${i}`, 'Ward', 1, 1); db.exec('COMMIT');   // more batches than any list on a screen shows
// a batch that came free of charge (worth nothing at purchase rate), and a batch emptied with its GRN beside the batch of the corrected GRN
const free = batch(B, 'SC-B-FREE', 'OP', 5, 0), dead = batch(C, 'SC-C-TWIN', 'Central', 0, 5), twin = batch(C, 'SC-C-TWIN', 'Central', 60, 5);
const supplier = db.prepare('SELECT id FROM suppliers ORDER BY id LIMIT 1').get();
assert.ok(supplier, 'the demonstration hospital has a supplier');
db.prepare('UPDATE medicine_batches SET purchase_id=? WHERE id=?').run(Number(db.prepare("INSERT INTO purchases (grn_no, supplier_id, status) VALUES ('SC-GRN-VOID', ?, 'corrected')").run(supplier.id).lastInsertRowid), dead);
const count = (sql) => db.prepare(sql).get().n;
const qty = (id) => db.prepare('SELECT qty FROM medicine_batches WHERE id=?').get(id).qty;
const moves = (...ids) => db.prepare(`SELECT batch_id, move_type, qty, balance_after, reason FROM stock_moves WHERE batch_id IN (${ids.join(',')}) ORDER BY id`).all();
const line = (id, counted, extra = {}) => { const b = db.prepare('SELECT * FROM medicine_batches WHERE id=?').get(id); return { batch_id: id, batch_no: b?.batch_no, location: b?.location, was: b?.qty, counted, ...extra }; };

const srv = await startServer(S, PORT);
async function api(token, route, body, method) {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${route}`, { method: method || (body === undefined ? 'GET' : 'POST'), headers: { 'content-type': 'application/json', 'x-session': token }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const ok = async (p, what) => { const r = await p; assert.equal(r.status, 200, `${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); return r.body; };
const refused = async (p, status, error, what) => { const r = await p; assert.equal(r.status, status, `${what}: expected ${status}, got ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); if (error) assert.equal(r.body.error, error, what); return r.body; };
const check = async (token, lines) => (await ok(api(token, '/pharmacy/stock/count/check', { lines }), 'check'));
const one = async (token, l) => (await check(token, [l])).rows[0];

try {
  /* ------------------------------------------------------------------ the count sheet */
  {
    const all = await ok(api(T.staff, '/pharmacy/stock/count-sheet'), 'count sheet');
    const inStock = db.prepare('SELECT count(*) n FROM medicine_batches WHERE qty>0').get().n;
    assert.ok(inStock > 700 && all.rows.length === inStock, `every batch that holds stock is on the sheet (${all.rows.length} of ${inStock})`);
    const ids = new Set(all.rows.map((r) => r.id));
    assert.ok([b1, b2, b3, b6, b7].every((id) => ids.has(id)) && !ids.has(b4) && !ids.has(b5), 'batches with stock, and none without');
    assert.deepEqual([all.reasons, all.gain_limit, all.may_post_gain], [['Shortage', 'Excess', 'Damage', 'Expiry', 'Correction'], 500, false]);
    assert.equal((await ok(api(T.incharge, '/pharmacy/stock/count-sheet?location=Ward'), 'one store')).may_post_gain, true);
    const ward = await ok(api(T.staff, '/pharmacy/stock/count-sheet?location=Ward'), 'one store');
    assert.ok(ward.rows.length === 700 && ward.rows.every((r) => r.location === 'Ward'), 'one store only, all 700 of its batches');
    const empty = new Set((await ok(api(T.staff, '/pharmacy/stock/count-sheet?location=OP&zero=1'), 'with empty batches')).rows.map((r) => r.id));
    assert.ok(empty.has(b1) && empty.has(b4) && !empty.has(b5), 'asked for, a sold-out batch is listed until it expires');
    const central = new Set((await ok(api(T.staff, '/pharmacy/stock/count-sheet?location=Central&zero=1'), 'Central with empty batches')).rows.map((r) => r.id));
    assert.ok(central.has(twin) && !central.has(dead), 'a batch emptied with its GRN is not offered as sold out beside the batch of the corrected GRN');
    await refused(api(T.staff, '/pharmacy/stock/count-sheet?location=Nowhere'), 400, 'location_invalid', 'a store that does not exist');
    await refused(api(T.reception, '/pharmacy/stock/count-sheet'), 403, null, 'the count is for those who may correct stock');
    log.push('2 the count sheet lists every batch with stock (700 in one store), one store when asked, sold-out batches when asked');
  }

  /* ------------------------------------------------------------------ every line is checked, in words */
  {
    const r = (await check(T.staff, [line(b1, 38), line(b2, '103', { reason: 'excess', remarks: 'behind the rack' }), line(b3, 22), line(b6, '12.5'), line(b1, 30), line(999999, 5),
      line(b7, 6, { batch_no: '12' })])).rows;
    assert.deepEqual([r[0].ok, r[0].skip, r[0].reason, r[0].move_type, r[0].delta, r[0].value], [true, false, 'Shortage', 'loss', -2, -4], 'a lower count with no reason is a shortage');
    assert.deepEqual([r[1].ok, r[1].reason, r[1].move_type, r[1].delta, r[1].value, r[1].remarks], [true, 'Excess', 'adjust', 3, 6, 'behind the rack']);
    assert.deepEqual([r[2].ok, r[2].error], [false, 'stock_gain_needs_incharge'], 'stock worth more than the limit is not added by the staff');
    assert.ok(/₹600\.00/.test(r[2].detail) && /in-charge/.test(r[2].detail), r[2].detail);
    assert.deepEqual([r[3].ok, r[3].skip], [true, true], 'a count that matches is nothing to post');
    assert.deepEqual([r[4].error, r[5].error], ['duplicate_line', 'batch_not_found']);
    assert.deepEqual([r[6].ok, r[6].delta], [true, -2], 'a batch number Excel rewrote as a number (0012 → 12) is still that batch');
    assert.equal((await one(T.incharge, line(b3, 22))).ok, true, 'the in-charge may add it');
    assert.equal((await one(T.staff, line(b6, 10, { location: 'OP' }))).error, 'batch_mismatch');
    assert.equal((await one(T.staff, line(b1, 38, { batch_no: 'SC-A-CEN' }))).error, 'batch_mismatch', 'a Batch ID typed over another line');
    for (const bad of [-1, 'abc', '', null, 1e9]) assert.equal((await one(T.staff, line(b1, bad))).error, 'count_invalid', `count ${JSON.stringify(bad)}`);
    const stale = await one(T.staff, line(b1, 38, { was: 45 }));
    assert.ok(stale.error === 'stock_changed' && /was 45/.test(stale.detail) && /is 40 now/.test(stale.detail), stale.detail);
    assert.deepEqual([(await one(T.staff, line(b1, 40, { was: 45 }))).skip, (await one(T.staff, line(b1, 40, { was: '' }))).skip], [true, true], 'stock that already equals the count has nothing to post');
    assert.equal((await one(T.staff, line(b1, 38, { was: '' }))).error, 'stock_changed');
    assert.deepEqual([(await one(T.staff, line(b1, 42, { reason: 'Damage' }))).error, (await one(T.staff, line(b1, 42, { reason: 'Expiry' }))).error, (await one(T.staff, line(b1, 38, { reason: 'Excess' }))).error,
      (await one(T.staff, line(b1, 38, { reason: 'Whatever' }))).error], ['reason_direction', 'reason_direction', 'reason_direction', 'reason_invalid']);
    assert.deepEqual([(await one(T.staff, line(b1, 38, { reason: ' DAMAGE ' }))).move_type, (await one(T.staff, line(b1, 38, { reason: 'expiry' }))).move_type, (await one(T.staff, line(b1, 41, { reason: 'Correction' }))).move_type,
      (await one(T.staff, line(b1, 39, { reason: 'correction' }))).move_type], ['damage', 'expiry', 'adjust', 'adjust']);
    for (const word of ['constructor', '__proto__', 'toString']) assert.equal((await one(T.staff, line(b1, 38, { reason: word }))).error, 'reason_invalid', `the reason ${word}`);
    // the lines of a count that add stock are one correction: each within the limit, together above it
    const two = (await check(T.staff, [line(b3, 21), line(twin, 101), line(b1, 38)])).rows;
    assert.deepEqual(two.map((x) => x.error || 'ok'), ['stock_gain_needs_incharge', 'stock_gain_needs_incharge', 'ok'], 'together above the limit; the shortage beside them can be posted');
    assert.ok(/₹505\.00 together/.test(two[0].detail), two[0].detail);
    assert.deepEqual((await check(T.incharge, [line(b3, 21), line(twin, 101)])).rows.map((x) => x.ok), [true, true], 'the in-charge posts them');
    assert.equal((await one(T.staff, line(b3, 21))).ok, true, 'one line within the limit');
    // a batch emptied with its GRN takes no stock, whoever counts it
    assert.deepEqual([(await one(T.incharge, line(dead, 60))).error, (await one(T.incharge, line(dead, 0))).skip], ['batch_of_voided_grn', true]);
    // stock that cost nothing is worth nothing at purchase rate; with the limit at 0 every count that adds stock is the in-charge's
    assert.equal((await one(T.staff, line(free, 9))).ok, true, 'worth nothing: within any limit above 0');
    await ok(api(T.admin, '/settings', { stock_gain_limit: '0' }, 'PATCH'), 'the limit at 0');
    assert.deepEqual([(await one(T.staff, line(free, 9))).error, (await one(T.staff, line(b2, 101))).error, (await one(T.incharge, line(free, 9))).ok, (await one(T.staff, line(b1, 38))).ok],
      ['stock_gain_needs_incharge', 'stock_gain_needs_incharge', true, true], 'the limit at 0');
    await ok(api(T.admin, '/settings', { stock_gain_limit: '500' }, 'PATCH'), 'the limit back');
    // a comma is never dropped: 12,5 is refused in words (it is not 125); a comma that groups thousands is read
    const comma = await one(T.staff, line(b1, '12,5'));
    assert.ok(comma.error === 'count_invalid' && /with a comma/.test(comma.detail) && /12\.5/.test(comma.detail), comma.detail);
    assert.deepEqual([(await one(T.incharge, line(b2, '1,250'))).counted, (await one(T.incharge, line(b2, '1,25,000'))).counted, (await one(T.staff, line(b1, '1.250,5'))).error, (await one(T.staff, line(b1, '38.0'))).delta],
      [1250, 125000, 'count_invalid', -2]);
    assert.equal((await one(T.staff, line(b6, 10, { was: '12,5' }))).error, 'sheet_number_unreadable', 'a CSV that writes part quantities with a comma');
    const t = (await check(T.staff, [line(b1, 38), line(b2, 103), line(b3, 22), line(b6, 12.5)])).totals;
    assert.deepEqual(t, { lines: 4, ready: 2, unchanged: 1, refused: 1, added: 3, added_value: 6, removed: 2, removed_value: 4 });
    await refused(api(T.staff, '/pharmacy/stock/count/check', { lines: 'x' }), 400, 'count_lines_required', 'no lines');
    await refused(api(T.staff, '/pharmacy/stock/count/check', { lines: Array.from({ length: 5001 }, () => line(b1, 1)) }), 400, 'too_many_lines', 'more lines than a count has');
    await refused(api(T.reception, '/pharmacy/stock/count/check', { lines: [line(b1, 38)] }), 403, null, 'another desk');
    assert.deepEqual([qty(b1), qty(b2), qty(b3), qty(b6), moves(b1, b2, b3, b6, b7).length], [40, 100, 20, 12.5, 0], 'checking changes nothing');
    log.push('3 every line is checked on the server and refused in words; an empty reason follows the direction; the lines that add stock are one correction for the limit; checking changes nothing');
  }

  /* ------------------------------------------------------------------ posted all together, or not at all */
  {
    const before = db.prepare("SELECT count(*) n FROM audit_log WHERE action='stock.adjust'").get().n;
    const no = await refused(api(T.staff, '/pharmacy/stock/count/post', { lines: [line(b1, 38), line(b2, 103), line(b3, 22)] }), 409, 'stock_count_refused', 'one line of three cannot be posted');
    assert.ok(no.rows.length === 3 && no.rows[2].error === 'stock_gain_needs_incharge' && /Nothing was posted/.test(no.detail), no.detail);
    assert.deepEqual([qty(b1), qty(b2), qty(b3), moves(b1, b2, b3).length, db.prepare("SELECT count(*) n FROM audit_log WHERE action='stock.adjust'").get().n], [40, 100, 20, 0, before], 'nothing of a refused count is posted');
    await refused(api(T.staff, '/pharmacy/stock/count/post', { lines: [line(b6, 12.5)] }), 400, 'stock_count_empty', 'nothing differs');
    await refused(api(T.reception, '/pharmacy/stock/count/post', { lines: [line(b1, 38)] }), 403, null, 'another desk');

    const told = db.prepare("SELECT count(*) n FROM notifications WHERE title LIKE 'Pharmacy stock%'").get().n;
    const done = await ok(api(T.staff, '/pharmacy/stock/count/post', { lines: [line(b1, 38, { remarks: 'counted on shelf 2' }), line(b2, 103, { reason: 'Excess' }), line(b6, 10, { reason: 'Damage', remarks: 'broken' }), line(b7, 8)] }), 'post');
    assert.deepEqual([done.posted, done.totals.ready, done.totals.unchanged, done.rows.map((r) => !!r.posted)], [3, 3, 1, [true, true, true, false]]);
    assert.deepEqual([qty(b1), qty(b2), qty(b6), qty(b7)], [38, 103, 10, 8], 'each batch holds what was counted');
    assert.deepEqual(moves(b1, b2, b6, b7).map((m) => `${m.batch_id === b1 ? 'b1' : m.batch_id === b2 ? 'b2' : 'b6'} ${m.move_type} ${m.qty} -> ${m.balance_after} | ${m.reason}`),
      ['b1 loss -2 -> 38 | Stock count · Shortage — counted on shelf 2', 'b2 adjust 3 -> 103 | Stock count · Excess', 'b6 damage -2.5 -> 10 | Stock count · Damage — broken'], 'the stock ledger');
    const books = db.prepare(`SELECT sm.batch_id, a.system_key account, round(sum(l.debit),2) debit, round(sum(l.credit),2) credit, count(DISTINCT v.id) vouchers
        FROM journal_vouchers v JOIN journal_lines l ON l.voucher_id=v.id JOIN accounts a ON a.id=l.account_id JOIN stock_moves sm ON sm.id=v.source_id
       WHERE v.source='stock' AND sm.batch_id IN (${[b1, b2, b6].join(',')}) GROUP BY sm.batch_id, a.system_key ORDER BY sm.batch_id, a.system_key`).all()
      .map((r) => `${r.batch_id === b1 ? 'b1' : r.batch_id === b2 ? 'b2' : 'b6'} ${r.account} Dr ${r.debit} Cr ${r.credit} (${r.vouchers})`);
    assert.deepEqual(books, ['b1 inventory_pharmacy Dr 0 Cr 4 (1)', 'b1 stock_writeoff Dr 4 Cr 0 (1)', 'b2 inventory_pharmacy Dr 6 Cr 0 (1)', 'b2 stock_writeoff Dr 0 Cr 6 (1)',
      'b6 inventory_pharmacy Dr 0 Cr 25 (1)', 'b6 stock_writeoff Dr 25 Cr 0 (1)'], 'the books: a shortage and a damage are written off from the pharmacy stock, stock found is added to it');
    const audit = db.prepare("SELECT entity_id, detail FROM audit_log WHERE action='stock.adjust' ORDER BY id DESC LIMIT 3").all().reverse();
    assert.deepEqual(audit.map((a) => { const d = JSON.parse(a.detail); return `${a.entity_id} ${d.before.qty} -> ${d.after.qty} ${d.source}`; }), [`${b1} 40 -> 38 stock_count`, `${b2} 100 -> 103 stock_count`, `${b6} 12.5 -> 10 stock_count`], 'the audit trail, before and after');
    // one notice for the count to each who answers for the stock — not one for every batch
    const notices = db.prepare("SELECT user_id, title, body FROM notifications WHERE title LIKE 'Pharmacy stock%' ORDER BY id").all().slice(told);
    const lost = notices.filter((n) => n.title === 'Pharmacy stock count posted with losses'), found = notices.filter((n) => n.title === 'Pharmacy stock count added stock');
    assert.ok(lost.length >= 1 && lost.length + found.length === notices.length && new Set(lost.map((n) => n.user_id)).size === lost.length && lost.every((n) => /2 batches short by 4\.5 units, loss 29/.test(n.body)), JSON.stringify(notices.slice(0, 2)));
    // stock added by a login that is not an in-charge came in without a GRN: it is told too, once to each
    assert.ok(found.length === lost.length && new Set(found.map((n) => n.user_id)).size === found.length && found.every((n) => /1 batch up by 3 units, worth 6 at purchase rate/.test(n.body)), JSON.stringify(found.slice(0, 2)));
    // the report of stock adjustments lists the shortage of a count beside the stock found
    const now = new Date(), today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const listed = (await ok(api(T.admin, `/reports/run/pharm_adjustments?preset=custom&from=${today}&to=${today}`), 'the Stock adjustments report')).rows.filter((r) => /^SC-/.test(r.batch_no || ''));
    assert.deepEqual(listed.map((r) => `${r.batch_no} ${r.move_type} ${r.qty}`).sort(), ['SC-A-CEN adjust 3', 'SC-A-OP loss -2', 'SC-D-IP damage -2.5'], 'the Stock adjustments report');

    // the same file uploaded again posts nothing twice
    const again = await check(T.staff, [line(b1, 38, { was: 40 }), line(b2, 103, { was: 100 }), line(b6, 10, { was: 12.5 })]);
    assert.deepEqual(again.rows.map((r) => r.skip), [true, true, true]);
    await refused(api(T.staff, '/pharmacy/stock/count/post', { lines: [line(b1, 38, { was: 40 })] }), 400, 'stock_count_empty', 'posted once');
    // stock that moved after the check: refused at posting, nothing posted
    const waiting = [line(b1, 30), line(b2, 90)];
    db.prepare('UPDATE medicine_batches SET qty=37 WHERE id=?').run(b1);   // a sale at the counter meanwhile
    const moved = await refused(api(T.staff, '/pharmacy/stock/count/post', { lines: waiting }), 409, 'stock_count_refused', 'stock changed between check and post');
    assert.deepEqual([moved.rows[0].error, moved.rows[1].ok, qty(b1), qty(b2)], ['stock_changed', true, 37, 103]);
    // the in-charge posts what the staff may not
    assert.equal((await ok(api(T.incharge, '/pharmacy/stock/count/post', { lines: [line(b3, 22)] }), 'in-charge posts the gain')).posted, 1);
    assert.equal(qty(b3), 22);
    assert.equal(count("SELECT count(*) n FROM notifications WHERE title='Pharmacy stock count added stock'"), found.length, 'stock the in-charge adds is not told');
    // a count that fails half-way leaves nothing: the transaction itself is made to fail on its second batch
    const kept = () => ({ b1: qty(b1), b2: qty(b2), ledger: moves(b1, b2).length, audit: count("SELECT count(*) n FROM audit_log WHERE action='stock.adjust'"),
      vouchers: count("SELECT count(*) n FROM journal_vouchers WHERE source='stock'"), notices: count("SELECT count(*) n FROM notifications WHERE title LIKE 'Pharmacy stock%'") });
    const was = kept();
    db.exec(`CREATE TRIGGER sc_refuse BEFORE UPDATE OF qty ON medicine_batches WHEN NEW.id=${b2} BEGIN SELECT RAISE(ABORT, 'stock count test: this batch cannot be written'); END`);
    const broke = await api(T.staff, '/pharmacy/stock/count/post', { lines: [line(b1, was.b1 - 1), line(b2, was.b2 - 2)] }).finally(() => db.exec('DROP TRIGGER sc_refuse'));
    assert.ok(broke.status >= 400, `a count that cannot be written is refused: ${broke.status} ${JSON.stringify(broke.body).slice(0, 200)}`);
    assert.deepEqual(kept(), was, 'nothing of it is kept: no batch, no ledger line, no voucher, no audit row, no notice');
    assert.equal((await ok(api(T.staff, '/pharmacy/stock/count/post', { lines: [line(b1, was.b1 - 1)] }), 'and the next count is posted')).posted, 1);
    log.push('4 a count is posted all together or not at all, to the batch, the stock ledger, the books and the audit trail; told once; never twice');
  }

  /* ------------------------------------------------------------------ the single correction still stands */
  {
    const told = db.prepare("SELECT count(*) n FROM notifications WHERE title='Pharmacy stock loss recorded'").get().n;
    const r = await ok(api(T.staff, '/pharmacy/stock/adjust', { batch_id: b2, qty: -3, move_type: 'damage', reason: 'bottle broken', expected_qty: 103 }), 'single correction');
    assert.deepEqual([r.qty, qty(b2), moves(b2).pop().move_type, moves(b2).pop().reason], [100, 100, 'damage', 'bottle broken']);
    assert.ok(db.prepare("SELECT count(*) n FROM notifications WHERE title='Pharmacy stock loss recorded'").get().n > told, 'a single loss is told as before');
    await refused(api(T.staff, '/pharmacy/stock/adjust', { batch_id: b2, qty: 1, move_type: 'damage', reason: 'x' }), 400, 'stock_adjustment_type_invalid', 'a gain is never damage');
    await refused(api(T.staff, '/pharmacy/stock/adjust', { batch_id: b2, qty: -1, reason: 'x', expected_qty: 55 }), 409, 'stock_changed_since_review', 'reviewed stock');
    await refused(api(T.incharge, '/pharmacy/stock/adjust', { batch_id: dead, qty: 5, reason: 'found' }), 409, 'batch_of_voided_grn', 'no stock is added to a batch emptied with its GRN');
    // stock added by a login that is not an in-charge is told; the audit row is written with the correction
    const added = () => [count("SELECT count(*) n FROM notifications WHERE title='Pharmacy stock added by a correction'"), count(`SELECT count(*) n FROM audit_log WHERE action='stock.adjust' AND entity_id=${b1}`)];
    const [toldBefore, auditBefore] = added();
    await ok(api(T.staff, '/pharmacy/stock/adjust', { batch_id: b1, qty: 1, reason: 'found behind the rack' }), 'a small gain by the staff');
    assert.ok(added()[0] > toldBefore && added()[1] === auditBefore + 1, 'told, and in the audit trail');
    const toldAfter = added()[0];
    await ok(api(T.incharge, '/pharmacy/stock/adjust', { batch_id: b1, qty: 1, reason: 'found' }), 'a gain by the in-charge');
    assert.equal(added()[0], toldAfter, 'the in-charge\'s own correction is not told');
    log.push('5 the single-batch correction works as before');
  }

  console.log(JSON.stringify({ ok: true, checks: log.length, log }, null, 1));
} catch (e) {
  console.error('FAIL', e.message); console.error(log.join('\n')); if (srv.errOut) console.error(srv.errOut.slice(-1500)); console.error(`Its hospital is kept in ${S}`); process.exitCode = 1;
} finally {
  srv.kill(); db.close();
  // a test that passed leaves nothing in the temporary directory: its folder goes once its server has gone
  await new Promise((done) => (srv.exitCode !== null || srv.signalCode ? done() : srv.once('exit', done)));
  if (!process.exitCode) try { fs.rmSync(S, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* still open somewhere: the sweep of a later run takes it */ }
}
