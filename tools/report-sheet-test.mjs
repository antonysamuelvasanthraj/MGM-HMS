/**
 * Reports that the desks print every day, and the lists behind the dashboard figures:
 *  - the collection report in the old register's shape (one line a receipt, summary tables, OP / IP filter), adding up to the receipts in the database
 *  - "Due today", "Patient receivables", "Collected today" and "In-patients now" on the reception board equal the lists that open behind them
 *  - the category-wise report in its four types agrees with itself, and Toggle down is a folded list
 *  - a list behind a dashboard figure opens for a login that has that dashboard and nothing else; other reports stay closed
 * Runs on a disposable surelyhms-test-* database only.
 *   node tools/report-sheet-test.mjs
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
const port = process.env.HMS_TEST_PORT_REPORTS || '4395';
let server, output = '', checks = 0;
const failures = [];
const check = async (label, fn) => { checks++; try { await fn(); } catch (e) { failures.push(`${label}: ${e.message}`); } };
const r2 = (v) => Math.round((+v || 0) * 100) / 100;
const near = (a, b, what) => assert.ok(Math.abs(r2(a) - r2(b)) < 0.006, `${what}: ${r2(a)} is not ${r2(b)}`);

try {
  const fixture = spawnSync(process.execPath, ['tools/fixtures/hospital.mjs'], { cwd: root, env: { ...process.env, NODE_ENV: 'test', SURELY_DATA: dataDir }, windowsHide: true, encoding: 'utf8' });
  assert.equal(fixture.status, 0, fixture.stderr);
  server = spawn(process.execPath, ['server/index.js'], { cwd: root, env: { ...process.env, SURELY_DATA: dataDir, PORT: port }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', (d) => { output += d; });
  server.stderr.on('data', (d) => { output += d; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Test server startup timeout: ' + output)), 30000);
    server.stdout.on('data', () => { if (output.includes('sign in')) { clearTimeout(timer); resolve(); } });
    server.on('exit', (c) => { clearTimeout(timer); reject(Error('Test server exited: ' + c)); });
  });
  const base = `http://127.0.0.1:${port}`;
  const request = async (tk, p, body, method = body === undefined ? 'GET' : 'POST') => {
    const r = await fetch(`${base}/api${p}`, { method, headers: { 'Content-Type': 'application/json', ...(tk ? { 'X-Session': tk } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const api = async (...a) => { const r = await request(...a); assert.equal(r.status, 200, `${a[1]} → ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); return r.body; };
  const login = async (username, password) => (await api(null, '/auth/login', { username, password })).token;
  const key = () => 'rep-' + Date.now() + '-' + Math.random().toString(36).slice(2, 12);
  const now = new Date(), day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const today = `preset=custom&from=${day}&to=${day}`;

  /* ---- a small day at the hospital: paid and unpaid OP bills, a stay with an advance and a refund */
  const A = await login('admin', 'surely');
  await api(A, '/admin/operating-mode', { mode: 'hybrid', reason: 'Report sheet test', confirm: true });
  const meta = await api(A, '/meta');
  const dept = (code) => meta.departments.find((d) => d.code === code);
  const svc = (code) => meta.services.find((s) => s.code === code);
  const doc = meta.doctors.find((d) => d.role === 'doctor') || meta.doctors[0];
  await api(A, '/admin/roles', { role: 'board_only', label: 'Board only', perms: ['dash.reception', 'dash.work', 'patient.view'] });
  for (const [username, name, role, code] of [['rep.desk', 'Report Desk', 'front_office', 'RECP'], ['rep.lab', 'Report Lab', 'lab', 'LAB'], ['rep.pharm', 'Report Pharmacy', 'pharmacy', 'PHAR'], ['rep.board', 'Report Board', 'board_only', 'RECP']])
    await api(A, '/admin/users', { username, password: 'rep-test-1', name, role, department_id: (dept(code) || dept('RECP')).id, designation: 'Test' });
  const R = await login('rep.desk', 'rep-test-1'), L = await login('rep.lab', 'rep-test-1'), P = await login('rep.pharm', 'rep-test-1'), Bd = await login('rep.board', 'rep-test-1');
  const ts = String(Date.now()).slice(-7);
  const patient = async (n) => api(R, '/patients', { name: `Report Patient ${n} ${ts}`, gender: 'Female', age_years: 40 + n, mobile: `9${n}${ts.padStart(8, '2')}`, address: 'Srikalahasti' });
  const p1 = await patient(1), p2 = await patient(2);
  const visit = await api(R, '/encounters', { patient_id: p1.id, doctor_id: doc.id, visit_type: 'new' });
  if (visit.bill && visit.bill.total > 0) await api(R, `/bills/${visit.bill.id}/settle`, { request_key: key(), lines: [{ mode: 'cash', amount: visit.bill.total }], category: 'self' });
  const dx = await api(R, '/reception/diagnostics', { patient_id: p1.id, encounter_id: visit.encounter.id, doctor_id: doc.id, items: ['IMG-CTB', 'LAB-CBC'].map((c) => ({ service_id: svc(c).id, priority: 'routine' })) });
  await api(R, `/bills/${dx.bill.id}/settle`, { request_key: key(), lines: [{ mode: 'upi', amount: dx.bill.total, reference: 'UPI' + ts }], category: 'self' });
  const raise = async (code) => { const r = await api(R, '/bills', { patient_id: p1.id, bill_type: 'OP', items: [{ service_id: svc(code).id, qty: 1 }] }); return r.bill || r; };
  const paid = await raise('AMB-TPT');
  await api(R, `/bills/${paid.id}/settle`, { request_key: key(), lines: [{ mode: 'cash', amount: paid.total }], category: 'self' });
  const unpaid = await raise('AMB-TPT');   // left unpaid: the due of the day
  const beds = await api(A, '/ipd/beds');
  const adm = await api(A, '/ipd/admissions', { patient_id: p2.id, bed_id: beds.beds.find((b) => b.status === 'vacant').id, consultant_id: doc.id, diagnosis: 'Report test stay' });
  const mon = (await api(A, '/ipd/charge-catalog')).find((c) => c.code === 'IPC-MON');
  await api(A, `/ipd/admissions/${adm.id}/charges`, { service_id: mon.id });
  const stay = await api(A, `/ipd/admissions/${adm.id}/charges`);
  await api(R, `/bills/${stay.bill.id}/settle`, { request_key: key(), lines: [{ mode: 'cash', amount: stay.bill.total + 500 }] });   // an advance above the bill so far
  await api(R, '/refunds', { bill_id: stay.bill.id, amount: 200, mode: 'cash', excess: true });

  const db = new DatabaseSync(path.join(dataDir, 'surelyhms.db'), { readOnly: true });
  const one = (sql, ...p) => Object.values(db.prepare(sql).get(...p) || { n: 0 })[0];
  const run = (tk, id, q = today) => api(tk, `/reports/run/${id}?${q}`);

  /* ---- the collection report */
  const col = await run(R, 'collection_op_ip');
  const labels = col.columns.map((c) => c.label);
  await check('collection report: the old register columns, no particulars', () => {
    for (const l of ['S.No.', 'Paid Date', 'Patient Id', 'Patient Name', 'Receipt No.', 'Bill No', 'Bill Date', 'Bill Amount', 'Discount', 'Paid Amount', 'Pending Amount', 'Payment Type', 'Created By']) assert.ok(labels.includes(l), `column ${l} is missing`);
    assert.ok(!labels.some((l) => /particular/i.test(l)), 'a particulars column is back');
    assert.match(col.heading, /^OP and IP Detailed Report from \d\d-\d\d-\d{4} to \d\d-\d\d-\d{4}$/);
    assert.equal(col.printed_by, 'Report Desk'); assert.equal(col.print_kpis, false); assert.equal(col.total_label, 'Total Received Amount');
  });
  await check('collection report adds up to the receipts in the database', () => {
    near(col.totals.amount, one("SELECT coalesce(sum(p.amount),0) n FROM payments p JOIN bills b ON b.id=p.bill_id WHERE p.cancelled=0 AND b.bill_type<>'PHARM' AND p.pay_date=?", day), 'paid amount');
    near(col.totals.bill_total, one("SELECT coalesce(sum(total+discount),0) n FROM bills WHERE id IN (SELECT p.bill_id FROM payments p WHERE p.cancelled=0 AND p.pay_date=?) AND bill_type<>'PHARM'", day), 'bill amount, each bill once');
    assert.equal(col.rows.length, one("SELECT count(*) n FROM payments p JOIN bills b ON b.id=p.bill_id WHERE p.cancelled=0 AND b.bill_type<>'PHARM' AND p.pay_date=?", day));
    const refund = col.rows.filter((r) => r.amount < 0);
    assert.equal(refund.length, 1, 'the refund is a line of its own'); near(refund[0].amount, -200, 'refund line'); assert.match(refund[0].mode, /refund/i);
    for (const r of col.rows) assert.ok(r.pending >= 0 && r.receipt_no && r._bill_id && r._patient_id, 'a receipt line is incomplete');
  });
  await check('collection report: the summary tables agree with the list', () => {
    const block = (t) => col.blocks.find((b) => b.title === t);
    const s = block('Summary').rows[0];
    near(s.cash + s.card + s.online + (s.other || 0), s.received, 'modes add up to the amount collected');
    near(s.received - s.refund, s.net, 'collected less refund'); near(s.net, col.totals.amount, 'summary and total line'); near(s.refund, 200, 'refund');
    near(block('Payments').totals.amount, col.totals.amount, 'payments by mode');
    near(block('OP and IP').totals.net, col.totals.amount, 'OP and IP');
  });
  const colOp = await run(R, 'collection_op_ip', `${today}&encounter_type=OP`), colIp = await run(R, 'collection_op_ip', `${today}&encounter_type=IP`);
  await check('collection report: OP and IP filters split the same money', () => {
    near(colOp.totals.amount + colIp.totals.amount, col.totals.amount, 'OP + IP');
    assert.ok(colOp.rows.length && colIp.rows.length, 'both have receipts in this test');
    assert.match(colIp.heading, /^IP Detailed Report from /); assert.match(colOp.heading, /^OP Detailed Report from /);
    assert.ok(colIp.columns.some((c) => c.label === 'IP No') && colIp.columns.some((c) => c.label === 'Receipt'), 'IP list shows the IP number and the kind of receipt');
    assert.ok(colIp.rows.some((r) => r.kind === 'Advance' || r.kind === 'Payment'), 'receipt kind is named');
    assert.equal(colIp.filters_text, 'Encounter type: IP');
  });
  await check('collection report: a payment mode filter is applied and printed', async () => {
    const cash = await run(R, 'collection_op_ip', `${today}&mode=cash`);
    assert.ok(cash.rows.length && cash.rows.every((r) => /^Cash/.test(r.mode)), 'only cash lines');
    assert.equal(cash.filters_text, 'Payment mode: Cash');
  });

  /* ---- dashboard figures and the lists behind them */
  const board = await api(R, `/dashboard/role?view=reception&${today}`);
  const dues = await run(R, 'dues_of_day'), open = await run(R, 'dues_open'), inHouse = await run(R, 'ip_patient_list');
  await check('reception board: Due today = the dues of the day', () => {
    near(board.kpis.due_today, dues.totals.balance, 'due today'); assert.ok(board.kpis.due_today > 0, 'this test leaves a bill unpaid');
    const row = dues.rows.find((r) => r._bill_id === unpaid.id);
    assert.ok(row, 'the unpaid bill is listed'); near(row._due, unpaid.total, 'what the patient owes on it'); assert.equal(row._patient_id, p1.id);
    assert.match(dues.heading, /^Due Report of \d\d-\d\d-\d{4}$/);
  });
  await check('reception board: Patient receivables = all open dues', () => near(board.kpis.receivables, open.totals.balance, 'receivables'));
  await check('reception board: Collected today = the collection report', () => {
    const payer = col.blocks.find((b) => /payers/.test(b.title));
    near(board.kpis.collected, col.totals.amount + (payer ? payer.totals.amount : 0), 'collected');
  });
  await check('reception board: In house = the in-patient list', () => {
    assert.equal(board.kpis.in_house, inHouse.rows.length); assert.ok(inHouse.rows.some((r) => r.uhid === p2.uhid), 'the admitted patient is listed');
    const row = inHouse.rows.find((r) => r.uhid === p2.uhid);
    near(row.advance, 300, 'advance held: 500 above the bill, 200 returned'); assert.equal(row._patient_id, p2.id); assert.equal(row._bill_id, stay.bill.id);
  });
  await check('reception board: the visit counts equal their lists', async () => {
    for (const [figure, id, more] of [['op', 'rec_op', ''], ['paid_op', 'rec_paid_op', ''], ['free_op', 'rec_free_op', ''], ['followups', 'rec_followup', ''], ['new_patients', 'rec_new_patients', '&visit_kind=OP'], ['returning', 'rec_returning', '&visit_kind=OP'],
      ['admissions', 'rec_admissions', ''], ['discharges', 'rec_discharges', '']]) assert.equal(board.kpis[figure], (await run(R, id, today + more)).rows.length, `${figure} against ${id}`);
  });

  /* ---- who may open a list */
  await check('a login with only the reception board opens the lists behind its figures, and nothing more', async () => {
    for (const id of ['dues_of_day', 'dues_open', 'collection_op_ip', 'ip_patient_list', 'rec_op', 'rec_admissions']) assert.equal((await request(Bd, `/reports/run/${id}?${today}`)).status, 200, `${id} should open`);
    for (const id of ['due_report', 'rec_collection', 'category_wise', 'day_book', 'pharm_due']) assert.equal((await request(Bd, `/reports/run/${id}?${today}`)).status, 403, `${id} should stay closed`);
    const cat = await api(Bd, '/reports/catalog');
    assert.ok(cat.reports.some((r) => r.id === 'dues_of_day') && !cat.reports.some((r) => r.id === 'due_report'), 'the catalogue lists only what opens');
    assert.equal((await request(Bd, '/reports/export/dues_of_day', { format: 'pdf', query: { preset: 'custom', from: day, to: day } })).status, 200, 'the list can be printed');
  });
  await check('a lab login opens no reception list; a pharmacy login opens the pharmacy lists only', async () => {
    for (const id of ['dues_of_day', 'collection_op_ip', 'ip_patient_list']) assert.equal((await request(L, `/reports/run/${id}?${today}`)).status, 403, `lab: ${id}`);
    for (const id of ['pharm_due', 'pharm_low_stock', 'pharm_op_sales', 'pharm_expiry']) assert.equal((await request(P, `/reports/run/${id}?${today}`)).status, 200, `pharmacy: ${id}`);
    assert.equal((await request(P, `/reports/run/dues_open?${today}`)).status, 403, 'pharmacy: reception dues');
  });

  /* ---- the category-wise report */
  const type = (t, more = '') => run(R, 'category_wise', `${today}&report_type=${t}${more}`);
  const sum = await type('summary'), det = await type('detailed'), tog = await type('toggle'), docw = await type('doctor');
  await check('category-wise: the four types carry the same total', () => {
    const billed = one("SELECT coalesce(sum(i.amount),0) n FROM bill_items i JOIN bills b ON b.id=i.bill_id WHERE b.status<>'cancelled' AND b.bill_type<>'PHARM' AND b.bill_date=? AND i.amount<>0", day);
    for (const r of [sum, det, tog, docw]) near(r.totals.amount, billed, r.heading);
    assert.match(sum.heading, /^Category Wise Report Summary from /); assert.match(tog.heading, /Toggle Down/); assert.equal(sum.filters_text, 'Report type: Summary');
    assert.deepEqual(sum.columns.map((c) => c.label), ['S.No.', 'Name', 'Quantity', 'Total Amount']);
    assert.ok(!sum.rows.some((r) => r.bold), 'the total is a total line, not a row that sorts away');
  });
  await check('category-wise: Detailed lists every charge line with its service', () => {
    assert.equal(det.rows.length, one("SELECT count(*) n FROM bill_items i JOIN bills b ON b.id=i.bill_id WHERE b.status<>'cancelled' AND b.bill_type<>'PHARM' AND b.bill_date=? AND i.amount<>0", day));
    assert.ok(det.columns.some((c) => c.label === 'Service') && det.rows.every((r) => r.service && r.category && r.bill_no), 'service, category and bill on each line');
    assert.ok(det.rows.some((r) => r.category === 'CT SCAN') && det.rows.some((r) => r.category === 'Ambulance'), 'lines are filed under the old category names');
  });
  await check('category-wise: Toggle down is a folded list of the categories', () => {
    assert.equal(tog.collapsible, true); assert.equal(tog.sortable, false);
    const heads = tog.rows.filter((r) => r._head !== undefined), lines = tog.rows.filter((r) => r._in !== undefined);
    assert.equal(heads.length + lines.length, tog.rows.length, 'every row is a head or a line under one');
    assert.deepEqual(heads.map((h) => h._head), sum.rows.map((r) => r.name), 'the heads are the categories of the summary');
    for (const h of heads) near(h.amount, lines.filter((l) => l._in === h._head).reduce((s, l) => s + l.amount, 0), `lines under ${h._head}`);
    assert.equal(lines.length, det.rows.length, 'the lines are the detailed lines');
  });
  await check('category-wise: Doctor wise is folded by consultant and adds up', () => {
    const heads = docw.rows.filter((r) => r._head !== undefined);
    assert.ok(heads.length && docw.collapsible && docw.open_all, 'consultants, open from the start');
    near(heads.reduce((s, h) => s + h.amount, 0), docw.totals.amount, 'consultant totals');
  });
  await check('category-wise: OP / IP, category and user filters narrow the same money', async () => {
    const op = await type('summary', '&encounter_type=OP'), ip = await type('summary', '&encounter_type=IP');
    near(op.totals.amount + ip.totals.amount, sum.totals.amount, 'OP + IP'); assert.match(op.heading, / in 'OP'$/);
    const ct = await type('detailed', `&svc_category=${encodeURIComponent('CT SCAN')}`);
    assert.ok(ct.rows.length && ct.rows.every((r) => r.category === 'CT SCAN')); assert.match(ct.filters_text, /Category: CT SCAN/);
    const cat = await api(R, '/reports/catalog'), desk = cat.billers.find((u) => u.name === 'Report Desk'), admin = cat.billers.find((u) => u.id !== desk?.id);
    assert.ok(desk && admin, 'the users who raised charges are offered');
    const byDesk = await type('summary', `&user_id=${desk.id}`), rest = await Promise.all(cat.billers.filter((u) => u.id !== desk.id).map((u) => type('summary', `&user_id=${u.id}`)));
    near(byDesk.totals.amount + rest.reduce((s, r) => s + r.totals.amount, 0), sum.totals.amount, 'every user together');
    assert.match(byDesk.heading, / by 'Report Desk'$/); assert.match(byDesk.filters_text, /User: Report Desk/);
  });
  await check('every report still runs, with who printed it and totals only for columns it shows', async () => {
    const cat = await api(A, '/reports/catalog');
    for (const r of cat.reports) {
      const out = await request(A, `/reports/run/${r.id}?preset=year`);
      assert.equal(out.status, 200, `${r.id} → ${out.status}`);
      assert.ok(Array.isArray(out.body.columns) && Array.isArray(out.body.rows) && out.body.printed_by, `${r.id}: columns, rows, printed_by`);
      for (const k of Object.keys(out.body.totals || {})) assert.ok(out.body.columns.some((c) => c.key === k), `${r.id}: a total for ${k}, which is not a column`);
      for (const b of out.body.blocks || []) assert.ok(Array.isArray(b.columns) && Array.isArray(b.rows) && b.title, `${r.id}: a summary table without a table`);
    }
  });
  db.close();
} catch (e) { failures.push('test run stopped: ' + (e.stack || e.message)); } finally {
  server?.kill();
  await new Promise((r) => setTimeout(r, 300));
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* temp folder still locked */ }
}
if (failures.length) { console.log(failures.join('\n')); console.log(`FAIL report sheet: ${checks - failures.length} of ${checks} checks`); process.exit(1); }
console.log(`PASS report sheet: collection report, dashboard lists, category-wise types and list rights — ${checks} checks`);
