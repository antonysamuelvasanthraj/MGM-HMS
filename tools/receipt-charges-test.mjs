/**
 * A receipt lists what it was taken for (server/receipt-charges.js):
 *  - money taken with charges on a running stay lists those charges and nothing else — not the bed, not the earlier tests
 *  - an advance, or a payment on account of an in-patient bill, lists no charges
 *  - the same holds for charges added to an out-patient bill and for medicines issued to an in-patient
 *  - a key is a print detail: a wrong one never refuses money and links nothing
 *  - the patient record names the receipt on each paid line, and what each receipt was for
 *  - money taken before charges carried a key is linked once at start-up, exactly as a save is linked today, and no amount changes
 * Runs on a disposable surelyhms-test-* database only.
 *   node tools/receipt-charges-test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'surelyhms-test-'));
const dbFile = path.join(dataDir, 'surelyhms.db');
const port = process.env.HMS_TEST_PORT_RECEIPT || '4388';
let server, output = '', checks = 0;
const failures = [];
const check = async (label, fn) => { checks++; try { await fn(); } catch (e) { failures.push(`${label}: ${e.message}`); } };
const r2 = (v) => Math.round((+v || 0) * 100) / 100;
const near = (a, b, what) => assert.ok(Math.abs(r2(a) - r2(b)) < 0.006, `${what}: ${r2(a)} is not ${r2(b)}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function start() {
  output = '';
  server = spawn(process.execPath, ['server/index.js'], { cwd: root, env: { ...process.env, SURELY_DATA: dataDir, PORT: port }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', (d) => { output += d; });
  server.stderr.on('data', (d) => { output += d; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Test server startup timeout: ' + output)), 30000);
    server.stdout.on('data', () => { if (output.includes('sign in')) { clearTimeout(timer); resolve(); } });
    server.on('exit', (c) => { clearTimeout(timer); reject(Error('Test server exited: ' + c + ' ' + output.slice(-600))); });
  });
}
async function stop() {
  if (!server) return;
  const gone = new Promise((r) => server.once('exit', r));
  server.removeAllListeners('exit'); server.once('exit', () => {}); server.kill();
  await Promise.race([gone, wait(4000)]); await wait(400); server = null;
}

try {
  const fixture = spawnSync(process.execPath, ['tools/fixtures/hospital.mjs'], { cwd: root, env: { ...process.env, NODE_ENV: 'test', SURELY_DATA: dataDir }, windowsHide: true, encoding: 'utf8' });
  assert.equal(fixture.status, 0, fixture.stderr);
  await start();
  const base = `http://127.0.0.1:${port}`;
  const request = async (tk, p, body, method = body === undefined ? 'GET' : 'POST') => {
    const r = await fetch(`${base}/api${p}`, { method, headers: { 'Content-Type': 'application/json', ...(tk ? { 'X-Session': tk } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const api = async (...a) => { const r = await request(...a); assert.equal(r.status, 200, `${a[1]} → ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); return r.body; };
  const login = async (username, password) => (await api(null, '/auth/login', { username, password })).token;
  const rnd = () => Math.random().toString(36).slice(2, 12);
  const pageKey = () => `ip-charge-${Date.now()}-${rnd()}`;       // the key of one save of the billing page, as the page makes it
  const key = () => `rc-${Date.now()}-${rnd()}`;

  /* ---- a patient in a bed with a daily charge running, and a desk login */
  let A = await login('admin', 'surely');
  await api(A, '/admin/operating-mode', { mode: 'hybrid', reason: 'Receipt charges test', confirm: true });
  const meta = await api(A, '/meta');
  const dept = (code) => meta.departments.find((d) => d.code === code);
  const svc = (code) => meta.services.find((s) => s.code === code);
  const doc = meta.doctors.find((d) => d.role === 'doctor') || meta.doctors[0];
  await api(A, '/admin/users', { username: 'rc.desk', password: 'rc-test-1', name: 'Receipt Desk', role: 'front_office', department_id: dept('RECP').id, designation: 'Test' });
  let R = await login('rc.desk', 'rc-test-1');
  const ts = String(Date.now()).slice(-7);
  const patient = async (n) => api(R, '/patients', { name: `Receipt Patient ${n} ${ts}`, gender: 'Male', age_years: 40 + n, mobile: `9${n}${ts.padStart(8, '3')}`, address: 'Srikalahasti' });
  const p1 = await patient(1), p2 = await patient(2);
  const beds = await api(A, '/ipd/beds');
  const adm = await api(A, '/ipd/admissions', { patient_id: p1.id, bed_id: beds.beds.find((b) => b.status === 'vacant').id, consultant_id: doc.id, diagnosis: 'Receipt test stay' });
  const mon = (await api(A, '/ipd/charge-catalog')).find((c) => c.code === 'IPC-MON');
  await api(A, `/ipd/admissions/${adm.id}/charges`, { service_id: mon.id });
  const ipBill = (await api(A, `/ipd/admissions/${adm.id}/charges`)).bill.id;
  const receipt = (tk, id) => api(tk, `/payments/${id}/receipt`);
  const bill = (tk = R) => api(tk, `/bills/${ipBill}`);
  /** One save of the billing page on the running stay: the charges, then the money taken for them. */
  const save = async (codes, payLines, purpose = 'settlement') => {
    await wait(3200);                                                // a desk never saves twice within a few seconds; the start-up link below tells saves apart by their second
    const k = pageKey();
    const view = await api(R, '/bills', { patient_id: p1.id, admission_id: adm.id, bill_type: 'IP', request_key: k, items: codes.map((c) => ({ service_id: svc(c).id, qty: 1 })) });
    const mine = view.items.filter((i) => i.charge_group === k);
    const paid = payLines.length ? await api(R, `/bills/${view.id}/settle`, { request_key: `${k}-pay`, lines: payLines, purpose, charge_group: k, notes: 'Paid with IP charges' }) : null;
    return { k, mine, sum: r2(mine.reduce((t, i) => t + i.amount, 0)), receipts: paid?.receipts || [] };
  };
  const startLines = (await bill()).items.length;

  /* ---- money taken with charges on a running stay */
  const cbc = svc('LAB-CBC'), xray = svc('IMG-XCH') || svc('IMG-CTB'), echo = svc('IMG-2DE') || svc('IMG-CTB');
  const s1 = await save([cbc.code, xray.code], []);
  const pay1 = await api(R, `/bills/${ipBill}/settle`, { request_key: `${s1.k}-pay`, lines: [{ mode: 'cash', amount: s1.sum }], purpose: 'settlement', charge_group: s1.k });
  const rc1 = await receipt(R, pay1.receipts[0].id);
  await check('tests raised on a running stay and paid at once: the receipt lists those tests and nothing else', () => {
    assert.ok(startLines >= 1, 'the stay had charges before the tests were raised');
    assert.equal(s1.mine.length, 2, 'the two lines of the save carry its key');
    assert.deepEqual([...rc1.paid_for.item_ids].sort(), s1.mine.map((i) => i.id).sort(), 'the receipt lists the lines of the save');
    assert.ok(rc1.bill_view.items.length > rc1.paid_for.item_ids.length, 'the bill itself has more lines than the receipt');
    near(rc1.paid_for.charges, s1.sum, 'charges on the receipt'); near(rc1.paid_for.payable, s1.sum, 'payable'); near(rc1.paid_for.received_here, s1.sum, 'received on this receipt');
    near(rc1.paid_for.left, 0, 'left'); near(rc1.paid_for.above, 0, 'above'); assert.equal(rc1.kind, 'payment');
  });

  const s2 = await save([echo.code], [{ mode: 'cash', amount: 100 }]);
  const part1 = await receipt(R, s2.receipts[0].id);
  const pay2b = await api(R, `/bills/${ipBill}/settle`, { request_key: key(), lines: [{ mode: 'upi', amount: r2(s2.sum - 100), reference: 'UPI-REST' }], purpose: 'settlement', charge_group: s2.k });
  const part2 = await receipt(R, pay2b.receipts[0].id), part1again = await receipt(R, s2.receipts[0].id);
  await check('the same charge paid in two goes: each receipt says what was received and what is left', () => {
    near(part1.paid_for.charges, s2.sum, 'charges'); near(part1.paid_for.received_here, 100, 'first part'); near(part1.paid_for.left, s2.sum - 100, 'left after the first part');
    near(part2.paid_for.received_here, s2.sum - 100, 'second part'); near(part2.paid_for.received, s2.sum, 'received in all'); near(part2.paid_for.left, 0, 'left after the second part');
    near(part1again.paid_for.received, s2.sum, 'the first receipt now knows of the second'); near(part1again.paid_for.left, 0, 'nothing left on the first receipt either');
    assert.deepEqual(part2.paid_for.item_ids, s2.mine.map((i) => i.id));
  });

  const adv = await api(R, `/bills/${ipBill}/settle`, { request_key: key(), lines: [{ mode: 'cash', amount: 1000 }], purpose: 'advance' });
  const onAcc = await api(R, `/bills/${ipBill}/settle`, { request_key: key(), lines: [{ mode: 'cash', amount: 50 }], purpose: 'settlement' });
  await check('an advance and a payment on account are money against the bill: no charges on the receipt', async () => {
    const a = await receipt(R, adv.receipts[0].id), o = await receipt(R, onAcc.receipts[0].id);
    assert.equal(a.paid_for, null); assert.equal(a.kind, 'advance'); assert.equal(a.charge_group, null);
    assert.equal(o.paid_for, null); assert.equal(o.kind, 'payment'); assert.ok(a.bill_view.items.length >= startLines + 3, 'the bill view still carries every line, for the running bill');
  });

  const s3 = await save([cbc.code, cbc.code], []);
  const split = await api(R, `/bills/${ipBill}/settle`, { request_key: `${s3.k}-pay`, lines: [{ mode: 'cash', amount: 100 }, { mode: 'upi', amount: r2(s3.sum - 100), reference: 'UPI-SPLIT' }], purpose: 'settlement', charge_group: s3.k });
  await check('cash and UPI taken together for one save are one collection for those charges', async () => {
    assert.equal(split.receipts.length, 2);
    for (const p of split.receipts) { const rc = await receipt(R, p.id); near(rc.paid_for.received_here, s3.sum, `received on receipt ${p.receipt_no} with its other half`); near(rc.paid_for.left, 0, 'left'); assert.equal(rc.paid_for.item_ids.length, 2); }
  });

  await check('a wrong key never refuses money and links nothing', async () => {
    for (const bad of [s1.k + 'x', 'no-such-key-on-this-bill', 12345, { a: 1 }, '<b>key</b>', 'x'.repeat(300), '']) {
      const r = await api(R, `/bills/${ipBill}/settle`, { request_key: key(), lines: [{ mode: 'cash', amount: 1 }], purpose: 'advance', charge_group: bad });
      const rc = await receipt(R, r.receipts[0].id);
      assert.equal(rc.charge_group, null, `key ${JSON.stringify(bad).slice(0, 30)} was kept`); assert.equal(rc.paid_for, null);
    }
    // a key of another bill is not a key of this one
    const other = await api(R, '/bills', { patient_id: p2.id, bill_type: 'OP', items: [{ service_id: cbc.id, qty: 1 }] });
    const ob = other.bill || other;
    const r = await api(R, `/bills/${ob.id}/settle`, { request_key: key(), lines: [{ mode: 'cash', amount: ob.total }], charge_group: s1.k });
    assert.equal((await receipt(R, r.receipts[0].id)).paid_for, null, 'a key of another bill linked a receipt');
  });

  /* ---- the patient record */
  await check('the patient record names the receipt on each paid line, and what each receipt was for', async () => {
    const acc = await api(R, `/patients/${p1.id}/stay-account`);
    const line = (id) => acc.lines.find((l) => l.id === id), rc = (id) => acc.receipts.find((p) => p.id === id);
    for (const i of s1.mine) { assert.deepEqual(line(i.id).paid_on.receipts, [pay1.receipts[0].receipt_no]); near(line(i.id).paid_on.left, 0, 'left on a paid line'); }
    assert.equal(line(s2.mine[0].id).paid_on.receipts.length, 2, 'the echo names both its receipts');
    assert.ok(acc.lines.filter((l) => !l.paid_on).length >= startLines, 'the bed and the daily charge name no receipt');
    assert.deepEqual(rc(pay1.receipts[0].id).paid_for, s1.mine.map((i) => i.description)); assert.equal(rc(adv.receipts[0].id).paid_for, null);
    assert.ok(!('charge_group' in rc(pay1.receipts[0].id)), 'the key itself is not sent to the screen');
  });

  /* ---- a cancelled receipt, a waived line */
  await check('a cancelled receipt no longer counts as money for those charges', async () => {
    const s = await save([cbc.code], [{ mode: 'cash', amount: cbc.price }]);
    const before = await receipt(R, s.receipts[0].id); near(before.paid_for.left, 0, 'paid before the cancel');
    await api(A, `/payments/${s.receipts[0].id}/cancel`, { reason: 'Receipt charges test: taken by mistake' });
    const after = await receipt(R, s.receipts[0].id);
    assert.equal(after.cancelled, 1); near(after.paid_for.received, 0, 'received after the cancel'); near(after.paid_for.left, s.sum, 'left after the cancel');
    assert.deepEqual(after.paid_for.item_ids, s.mine.map((i) => i.id), 'the cancelled receipt still says what it was for');
    const acc = await api(R, `/patients/${p1.id}/stay-account`);
    assert.equal(acc.lines.find((l) => l.id === s.mine[0].id).paid_on, null, 'the line names no receipt once its receipt is cancelled');
  });
  await check('a line waived later stays on its receipt with the line that takes it off', async () => {
    const s = await save([cbc.code, xray.code], []);
    const p = await api(R, `/bills/${ipBill}/settle`, { request_key: `${s.k}-pay`, lines: [{ mode: 'cash', amount: s.sum }], purpose: 'settlement', charge_group: s.k });
    await api(A, `/bills/${ipBill}/items/${s.mine[0].id}/waive`, { reason: 'Receipt charges test: test not done' });
    const rc = await receipt(R, p.receipts[0].id);
    assert.equal(rc.paid_for.item_ids.length, 3, 'two charges and the waiver line');
    near(rc.paid_for.charges, s.sum - s.mine[0].amount, 'charges after the waiver'); near(rc.paid_for.above, s.mine[0].amount, 'received above the charges that are left');
  });

  /* ---- the other two ways money is taken for particular charges */
  const visit = await api(R, '/encounters', { patient_id: p2.id, doctor_id: doc.id, visit_type: 'new' });
  let opFirst = null, opAdded = null, opGroup = null;
  if (visit.bill && visit.bill.total > 0) {
    opFirst = await api(R, `/bills/${visit.bill.id}/settle`, { request_key: key(), lines: [{ mode: 'cash', amount: visit.bill.total }], category: 'self' });
    opGroup = `add-${Date.now()}-${rnd()}`;
    await api(R, `/bills/${visit.bill.id}/items`, { service_id: cbc.id, description: cbc.name, qty: 1, rate: cbc.price, charge_group: opGroup });
    const due = (await api(R, `/bills/${visit.bill.id}`)).balance;
    opAdded = await api(R, `/bills/${visit.bill.id}/settle`, { request_key: key(), lines: [{ mode: 'cash', amount: due }], charge_group: opGroup });
  }
  await check('a charge added to an out-patient bill and paid: its receipt lists the added charge, the first receipt the bill', async () => {
    assert.ok(opFirst && opAdded, 'the visit had no consultation bill to add to');
    const added = await receipt(R, opAdded.receipts[0].id), first = await receipt(R, opFirst.receipts[0].id);
    assert.equal(added.paid_for.item_ids.length, 1); near(added.paid_for.charges, cbc.price, 'the added charge'); near(added.paid_for.left, 0, 'left');
    assert.equal(first.paid_for, null); assert.equal(first.bill_view.items.length, 2);
  });
  const look = new DatabaseSync(dbFile, { readOnly: true });
  const medicine = look.prepare("SELECT m.id FROM medicine_batches b JOIN medicines m ON m.id=b.medicine_id WHERE b.location='OP' AND b.qty>5 AND b.expiry>date('now','localtime','+30 days') AND m.active=1 ORDER BY m.id LIMIT 1").get();
  look.close();
  await wait(3200);
  const issue = await request(A, '/pharmacy/dispense', { patient_id: p1.id, admission_id: adm.id, location: 'OP', collect: false, items: [{ medicine_id: medicine.id, qty: 2 }] });
  await check('medicines issued to an in-patient and paid for: the receipt lists the medicines only', async () => {
    assert.equal(issue.status, 200, `issue → ${issue.status} ${JSON.stringify(issue.body).slice(0, 200)}`);
    assert.match(issue.body.charge_group, /^issue-\d+-\d+-[a-z0-9]+$/);
    const p = await api(A, `/bills/${ipBill}/settle`, { request_key: key(), lines: [{ mode: 'cash', amount: issue.body.issued_total }], purpose: 'settlement', charge_group: issue.body.charge_group });
    const rc = await receipt(A, p.receipts[0].id);
    assert.deepEqual([...rc.paid_for.item_ids].sort(), issue.body.issued.map((i) => i.id).sort()); near(rc.paid_for.charges, issue.body.issued_total, 'medicines'); near(rc.paid_for.left, 0, 'left');
  });

  /* ---- earlier money: the one-time link at start-up */
  const pick = (db) => ({
    lines: db.prepare('SELECT id, bill_id, charge_group FROM bill_items WHERE charge_group IS NOT NULL ORDER BY id').all(),
    pays: db.prepare('SELECT id, bill_id, charge_group, collection_group FROM payments WHERE charge_group IS NOT NULL ORDER BY id').all(),
    bills: db.prepare('SELECT id, total, paid, balance, status, discount FROM bills ORDER BY id').all(),
    journal: db.prepare('SELECT count(*) n, round(coalesce(sum(debit),0),2) dr, round(coalesce(sum(credit),0),2) cr FROM journal_lines').get(),
    audits: db.prepare("SELECT count(*) n FROM audit_log WHERE action='receipt.charges_linked'").get().n,
    flag: db.prepare("SELECT value FROM settings WHERE key='receipt_charges_link_2026_12'").get()?.value || null,
  });
  await stop();
  let db = new DatabaseSync(dbFile);
  const was = pick(db);
  // put the data back to how it was before charges carried a key: no key on any line or receipt, the one-time step not yet run
  db.exec("UPDATE bill_items SET charge_group=NULL; UPDATE payments SET charge_group=NULL; DELETE FROM settings WHERE key='receipt_charges_link_2026_12';");
  db.close();
  await start();
  await stop();
  db = new DatabaseSync(dbFile, { readOnly: true });
  const now = pick(db);
  db.close();
  await check('money taken before charges carried a key is linked once at start-up, exactly as a save is linked today', () => {
    assert.equal(was.flag, '1', 'the first start had run the step'); assert.equal(now.flag, '1', 'the step ran on the restart');
    const pageLines = was.lines.filter((l) => l.charge_group.startsWith('ip-charge-')), other = was.lines.filter((l) => !l.charge_group.startsWith('ip-charge-'));
    assert.ok(pageLines.length >= 8 && other.length >= 2, `test data: ${pageLines.length} billing-page lines, ${other.length} other`);
    assert.deepEqual(now.lines, pageLines, 'the lines of every billing-page save carry their key again, and only they');
    // the money taken with the save itself (collection "<key>-pay") is linked again; money taken later for the same charges is not
    const withSave = was.pays.filter((p) => p.charge_group.startsWith('ip-charge-') && p.collection_group === `${p.charge_group}-pay`);
    assert.ok(withSave.length >= 5 && withSave.length < was.pays.length, `test data: ${withSave.length} receipts taken with a save, ${was.pays.length} linked in all`);
    assert.deepEqual(now.pays, withSave, 'the receipts taken with a save carry its key again, and only they');
    assert.equal(now.audits, was.audits + 1, 'the link is written in the audit trail');
  });
  await check('the one-time link changes no amount', () => {
    assert.deepEqual(now.bills, was.bills, 'bill totals, paid and balance'); assert.deepEqual(now.journal, was.journal, 'the books');
  });
  await start();
  A = await login('admin', 'surely'); R = await login('rc.desk', 'rc-test-1');
  await check('after the link a receipt of earlier money lists its charges; a second start links nothing more', async () => {
    const rc = await receipt(R, pay1.receipts[0].id);
    assert.deepEqual([...rc.paid_for.item_ids].sort(), s1.mine.map((i) => i.id).sort()); near(rc.paid_for.left, 0, 'left');
    const later = await receipt(R, pay2b.receipts[0].id);
    assert.equal(later.paid_for, null, 'money taken later for the same charges prints as money against the bill');
    await stop();
    const d2 = new DatabaseSync(dbFile, { readOnly: true }); const again = pick(d2); d2.close();
    assert.deepEqual(again.lines, now.lines); assert.deepEqual(again.pays, now.pays); assert.equal(again.audits, now.audits);
  });
} catch (e) { failures.push('test run stopped: ' + (e.stack || e.message)); } finally {
  await stop().catch(() => {});
  await wait(300);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* temp folder still locked */ }
}
if (failures.length) { console.log(failures.join('\n')); console.log(`FAIL receipt charges: ${checks - failures.length} of ${checks} checks`); process.exit(1); }
console.log(`PASS receipt charges: a receipt lists what it was taken for, on a running stay, an out-patient bill and a medicine issue; earlier receipts linked once — ${checks} checks`);
