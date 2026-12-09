/**
 * Reports built on a screen (server/report-builder.js, server/routes/report-builder.js):
 *  - an administrator builds, and a login the administrator gave the right to build (the Reports Officer role, or "Build
 *    reports" ticked on a role); a login that may look at administration may look and open; a desk has no builder
 *  - a login builds only from what it may itself read: a laboratory login with the right builds laboratory reports and
 *    cannot build from, change or remove a report of another desk; only an administrator gives the Reports Officer role
 *  - every data set — reception, laboratory, pharmacy, accounts — runs with its usual and with all its columns, and agrees
 *    with the report of the same lines; a lab result that is typed and not released is in no report of values
 *  - the books are for accounts and administrators only, the laboratory reports for the laboratory
 *  - a built report runs like any other: its own right, its place in the menu, lines that open the bill or the patient
 *  - its conditions and the filters given to its reader narrow it; a filter it does not show is not applied
 *  - a summary adds up to its list, a line of it opens that list (also the line of what was not recorded)
 *  - what is not offered is refused, and what is typed is only text — nothing typed reaches the database
 *  - a change, a switch-off and a removal are in the audit trail with before and after
 * Runs on a disposable surelyhms-test-* database only.
 *   node tools/report-builder-test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'surelyhms-test-'));
const port = process.env.HMS_TEST_PORT_BUILDER || '4386';
let server, output = '', checks = 0, agreed = 0;
const failures = [];
const check = async (label, fn) => { checks++; try { await fn(); } catch (e) { failures.push(`${label}: ${e.message}`); } };
const r2 = (v) => Math.round((+v || 0) * 100) / 100;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b, what) => assert.ok(Math.abs(r2(a) - r2(b)) < 0.006, `${what}: ${a} is not ${b}`);

async function start() {
  output = '';
  server = spawn(process.execPath, ['server/index.js'], { cwd: root, env: { ...process.env, SURELY_DATA: dataDir, PORT: port }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', (d) => { output += d; });
  server.stderr.on('data', (d) => { output += d; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Test server startup timeout: ' + output)), 30000);
    server.stdout.on('data', () => { if (output.includes('sign in')) { clearTimeout(timer); resolve(); } });
    server.on('exit', (c) => { clearTimeout(timer); reject(Error('Test server exited: ' + c)); });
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
  const key = () => 'build-' + Date.now() + '-' + Math.random().toString(36).slice(2, 12);
  const now = new Date(), day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const today = { preset: 'custom', from: day, to: day };
  /** The query string as the browser builds it (client/src/api.js qs): an empty value and the word "all" are not sent. */
  const qs = (o) => { const u = new URLSearchParams(); for (const [k, v] of Object.entries(o || {})) { if (v === undefined || v === null || v === '' || v === 'all') continue; u.set(k, v); } return u.toString(); };
  const run = (tk, id, query = today) => request(tk, `/reports/run/${id}?${qs(query)}`);
  const preview = (tk, definition, query = today) => request(tk, '/report-builder/preview', { definition, query });
  const build = (tk, d) => request(tk, '/report-builder/reports', d);

  /* ---- a small day at the hospital: OP bills paid and unpaid, tests, a stay, a medicine sale and a return */
  const A = await login('admin', 'surely');
  await api(A, '/admin/operating-mode', { mode: 'hybrid', reason: 'Report builder test', confirm: true });
  const meta0 = await api(A, '/meta');
  const dept = (code) => meta0.departments.find((d) => d.code === code);
  const svc = (code) => meta0.services.find((s) => s.code === code);
  const doc = meta0.doctors.find((d) => d.role === 'doctor') || meta0.doctors[0];
  // build.owner looks at administration and reads every report, but changes nothing there; the others are desks
  // build.mis is the reports officer (builds, reads every report, changes nothing else); build.acc keeps the books; build.hr manages staff
  for (const [username, name, role, code] of [['build.owner', 'Builder Owner', 'owner', 'ADMIN'], ['build.recp', 'Builder Reception', 'reception', 'RECP'], ['build.lab', 'Builder Lab', 'lab', 'LAB'], ['build.pharm', 'Builder Pharmacy', 'pharmacy', 'PHAR'],
    ['build.acc', 'Builder Accounts', 'accounts', 'ACC'], ['build.mis', 'Builder Reports Officer', 'reports_officer', 'ADMIN'], ['build.hr', 'Builder HR', 'hr', 'HR']])
    await api(A, '/admin/users', { username, password: 'build-test-1', name, role, department_id: (dept(code) || dept('RECP')).id, designation: 'Test' });
  const O = await login('build.owner', 'build-test-1'), R = await login('build.recp', 'build-test-1'), L = await login('build.lab', 'build-test-1'), P = await login('build.pharm', 'build-test-1');
  const AC = await login('build.acc', 'build-test-1'), M = await login('build.mis', 'build-test-1'), H = await login('build.hr', 'build-test-1');
  const ts = String(Date.now()).slice(-7);
  const patient = async (n) => api(R, '/patients', { name: `Builder Patient ${n} ${ts}`, gender: n % 2 ? 'Male' : 'Female', age_years: 30 + n, mobile: `9${n}${ts.padStart(8, '4')}`, address: 'Srikalahasti' });
  const p1 = await patient(1), p2 = await patient(2);
  const visit = await api(R, '/encounters', { patient_id: p1.id, doctor_id: doc.id, visit_type: 'new' });
  if (visit.bill && visit.bill.total > 0) await api(R, `/bills/${visit.bill.id}/settle`, { request_key: key(), lines: [{ mode: 'cash', amount: visit.bill.total }], category: 'self' });
  const dx = await api(R, '/reception/diagnostics', { patient_id: p1.id, encounter_id: visit.encounter.id, doctor_id: doc.id, items: ['IMG-CTB', 'LAB-CBC', 'LAB-RBS', 'LAB-LFT'].map((c) => ({ service_id: svc(c).id, priority: 'routine' })) });
  await api(R, `/bills/${dx.bill.id}/settle`, { request_key: key(), lines: [{ mode: 'upi', amount: dx.bill.total, reference: 'UPI' + ts }], category: 'self' });
  const raise = async (code) => { const r = await api(R, '/bills', { patient_id: p1.id, bill_type: 'OP', items: [{ service_id: svc(code).id, qty: 1 }] }); return r.bill || r; };
  const paid = await raise('AMB-TPT');
  await api(R, `/bills/${paid.id}/settle`, { request_key: key(), lines: [{ mode: 'cash', amount: paid.total }], category: 'self' });
  const unpaid = await raise('AMB-TPT');   // left unpaid: the due of the day
  const beds = await api(A, '/ipd/beds');
  const adm = await api(A, '/ipd/admissions', { patient_id: p2.id, bed_id: beds.beds.find((b) => b.status === 'vacant').id, consultant_id: doc.id, diagnosis: 'Report builder test stay' });
  const mon = (await api(A, '/ipd/charge-catalog')).find((c) => c.code === 'IPC-MON');
  await api(A, `/ipd/admissions/${adm.id}/charges`, { service_id: mon.id });
  const stay = await api(A, `/ipd/admissions/${adm.id}/charges`);
  await api(R, `/bills/${stay.bill.id}/settle`, { request_key: key(), lines: [{ mode: 'cash', amount: stay.bill.total + 500 }] });   // an advance above the bill so far
  const stock = await api(A, '/pharmacy/stock?location=OP');
  const batch = (stock.rows || stock.batches || []).find((b) => b.qty > 3 && b.expiry > day && b.location === 'OP');
  assert.ok(batch, 'the test hospital has medicine stock at the OP pharmacy');
  const sale = await api(P, '/pharmacy/dispense', { patient_id: p1.id, rx_note: 'Paper prescription', items: [{ medicine_id: batch.medicine_id, batch_id: batch.id, qty: 3 }], mode: 'cash' });
  const saleLine = (await api(A, `/bills/${sale.bill?.id || sale.bill_id}`)).items.find((i) => i.category === 'pharmacy' && i.batch_id);
  await api(P, '/pharmacy/sales-returns', { bill_item_id: saleLine.id, qty: 1, reason: 'Report builder test return', refund_mode: 'cash' });

  /* ---- the rest of the day: the laboratory, the stores and the books */
  // the laboratory: the blood count is collected, typed and released; the blood sugar is typed and not yet released; the liver test waits
  const labWork = (await api(L, `/lab/worklist?date=${day}`)).rows.filter((o) => o.patient_id === p1.id);
  const cbc = labWork.find((o) => o.service_id === svc('LAB-CBC').id), rbs = labWork.find((o) => o.service_id === svc('LAB-RBS').id), lft = labWork.find((o) => o.service_id === svc('LAB-LFT').id);
  assert.ok(cbc && rbs && lft, 'the three tests of the morning are on the lab work list');
  // the blood count takes one EDTA tube at collection; the lab store holds none, so the tube is recorded as short
  await api(A, '/lab/store/standard-items', {});
  const tube = (await api(A, '/lab/store')).stock[0];
  assert.ok(tube, 'the standard lab items are in the master');
  await api(A, `/lab/consumables/${svc('LAB-CBC').id}`, { lines: [{ medicine_id: tube.id, qty: 1, stage: 'collection' }] }, 'PUT');
  for (const o of [cbc, rbs]) await api(L, `/lab/orders/${o.id}/collect`, {});
  await api(L, `/lab/orders/${cbc.id}/results`, { results: [{ name: 'Haemoglobin', value: '9.1', unit: 'g/dL', ref_range: '13 - 17', flag: 'low' }, { name: 'Peripheral smear', value: 'Microcytic hypochromic' }], release_incomplete: true });
  await api(L, `/lab/orders/${rbs.id}/results`, { results: [{ name: 'Random blood sugar', value: '310', unit: 'mg/dL', ref_range: '70 - 140', flag: 'high' }], part: true });
  // the stores: goods come in on a GRN, part of the supplier's bill is paid, one pack goes back, stock moves to the OP pharmacy
  const supplier = (await api(A, '/pharmacy/suppliers'))[0];
  const grn = await api(A, '/pharmacy/purchases', { supplier_id: supplier.id, invoice_no: 'RB-INV-' + ts, invoice_date: day,
    items: [{ medicine_id: batch.medicine_id, batch_no: 'RB-' + ts, expiry: `${now.getFullYear() + 2}-12-31`, qty: 2, free_qty: 1, rate: 100, mrp: 150, gst_pct: 12, pack_size: 1, units_per_pack: 10 }] });
  await api(A, '/pharmacy/supplier-payments', { supplier_id: supplier.id, purchase_id: grn.id, amount: 50, mode: 'bank_transfer', reference: 'NEFT-RB-' + ts });
  const central = (await api(A, '/pharmacy/stock?location=Central'));
  const came = (central.rows || central.batches || []).find((b) => b.batch_no === 'RB-' + ts && b.location === 'Central');
  assert.ok(came, 'the goods of the GRN are in the Central store');
  await api(A, '/pharmacy/purchase-returns', { batch_id: came.id, qty: 4, reason: 'Report builder test — damaged strip', supplier_id: supplier.id });
  const moved = await api(A, '/pharmacy/transfers', { source: 'Central', destination: 'OP', lines: [{ medicine_id: batch.medicine_id, qty: 6 }], reason: 'Report builder test' });
  await api(A, `/pharmacy/transfers/${moved.id}/approve`, {});
  await api(A, `/pharmacy/transfers/${moved.id}/issue`, {});
  const issued = await api(A, `/pharmacy/transfers/${moved.id}`);
  await api(A, `/pharmacy/transfers/${moved.id}/receive`, { issues: issued.lines.flatMap((l) => l.issues.map((i) => ({ id: i.id, qty: i.qty }))) });
  // the books: an expense paid in cash; a bill of which an insurer takes a part and the hospital gives the rest free
  const spent = await api(A, '/finance/expenses', { head: 'Report builder test', vendor: 'Builder Vendor', amount: 120, mode: 'cash' });
  for (const status of ['approved', 'paid']) await api(A, `/finance/expenses/${spent.id}`, { status }, 'PATCH');
  const claimed = await raise('AMB-TPT');
  const share = r2(claimed.total / 2);
  await api(A, `/bills/${claimed.id}/settle`, { request_key: key(), lines: [{ mode: 'insurance', amount: share, payer_name: 'Builder Insurer', reference: 'PRE-' + ts }, { mode: 'free', amount: r2(claimed.total - share), reason: 'Report builder test — free' }] });

  const meta = await api(A, '/report-builder/meta');
  const set = (id) => meta.datasets.find((d) => d.id === id);
  const made = [];   // what this test built, by number
  const keep = async (d) => { const r = await build(A, d); assert.equal(r.status, 200, `${d.title} → ${r.status} ${JSON.stringify(r.body)}`); made.push(r.body.id); return r.body; };

  const DESK_SETS = { Reception: ['visits', 'patients', 'admissions', 'bills', 'charges', 'receipts'], Laboratory: ['lab_tests', 'lab_values', 'lab_consumables'], 'Scans & X-ray': ['scans'],
    Pharmacy: ['pharmacy_lines', 'stock', 'purchase_lines', 'grns', 'stock_moves', 'transfer_lines', 'supplier_returns', 'medicines'],
    Accounts: ['journal', 'expenses', 'all_bills', 'all_receipts', 'settlements', 'supplier_payments', 'refunds'] };
  const OWN_RIGHT = { Reception: 'reports.reception', Laboratory: 'reports.lab', 'Scans & X-ray': 'reports.imaging', Pharmacy: 'reports.pharmacy', Accounts: 'finance.view' };
  await check('an administrator builds; administration may look; a desk has no builder', async () => {
    assert.deepEqual(meta.datasets.map((d) => d.id), Object.values(DESK_SETS).flat(), 'the data sets, desk by desk');
    assert.equal(meta.can_edit, true);
    assert.ok(!/\bSELECT\b|\bFROM \w+ /.test(JSON.stringify(meta)), 'no SQL leaves the server');
    for (const d of meta.datasets) {
      assert.ok(DESK_SETS[d.desk]?.includes(d.id), `${d.id}: it says which desk it belongs to (${d.desk})`);
      assert.ok(d.fields.length >= 10 && d.defaults.every((k) => d.fields.some((f) => f.key === k)), `${d.id}: its usual columns are among its fields`);
      assert.equal(d.rights[0][0], OWN_RIGHT[d.desk], `${d.id}: its own right first`);
      // the books are for accounts and administrators only; the other desks may also be given to management
      assert.deepEqual(d.rights.map((x) => x[0]).slice(1), d.desk === 'Accounts' ? ['admin.view'] : ['reports.view', 'finance.view', 'admin.view'], `${d.id}: then the narrower circles`);
      assert.ok(d.rights.every((x) => x[1] && !x[1].includes('.')), `${d.id}: every circle is named in words`);
    }
    // the owner looks (administration, view only) and may not build
    const om = await api(O, '/report-builder/meta'); assert.equal(om.can_edit, false, 'the owner is told it may only look');
    assert.equal((await request(O, '/report-builder/reports')).status, 200);
    const draft = { title: 'Refused draft', dataset: 'bills', spec: { columns: ['bill_no'] } };
    for (const [who, tk] of [['owner', O], ['reception', R], ['laboratory', L], ['pharmacy', P], ['accounts', AC], ['HR', H]]) {
      assert.equal((await preview(tk, draft)).status, 403, `${who}: no preview`);
      assert.equal((await build(tk, draft)).status, 403, `${who}: cannot build`);
    }
    for (const [who, tk] of [['reception', R], ['laboratory', L], ['pharmacy', P], ['accounts', AC], ['HR', H]]) {
      assert.equal((await request(tk, '/report-builder/meta')).status, 403, `${who}: the builder is closed`);
      assert.equal((await request(tk, '/report-builder/reports')).status, 403, `${who}: the list of built reports is closed`);
    }
    assert.equal((await request(null, '/report-builder/meta')).status, 401, 'no login, no builder');
    assert.equal((await request(null, '/report-builder/preview', { definition: draft })).status, 401);
  });

  await check('every data set runs, with its usual columns and with all of them', async () => {
    for (const d of meta.datasets) {
      const usual = await preview(A, { dataset: d.id, spec: { columns: d.defaults } });
      assert.equal(usual.status, 200, `${d.id} → ${usual.status} ${JSON.stringify(usual.body).slice(0, 200)}`);
      // a report takes up to 30 columns: a data set with more is read in two halves
      const keys = d.fields.map((f) => f.key), rows = [];
      assert.ok(keys.length <= 2 * meta.limits.columns, `${d.id}: its columns fit in two reports`);
      for (let at = 0; at < keys.length; at += meta.limits.columns) {
        const part = await preview(A, { dataset: d.id, spec: { columns: keys.slice(at, at + meta.limits.columns) } });
        assert.equal(part.status, 200, `${d.id}, every column → ${part.status} ${JSON.stringify(part.body).slice(0, 200)}`);
        assert.equal(part.body.columns.length, keys.slice(at, at + meta.limits.columns).length);
        part.body.rows.forEach((row, i) => { rows[i] = { ...(rows[i] || {}), ...row }; });
      }
      const every = { body: { rows } };
      assert.ok(every.body.rows.length > 0, `${d.id}: the day at the test hospital left lines in it`);
      assert.equal(every.body.rows.length, usual.body.rows.length, `${d.id}: the same lines whichever columns are shown`);
      for (const row of every.body.rows) for (const f of d.fields) {
        assert.notEqual(row[f.key], undefined, `${d.id}.${f.key} is on every line`);
        if (['money', 'number'].includes(f.type)) assert.ok(typeof row[f.key] === 'number' || row[f.key] === '' || row[f.key] === null, `${d.id}.${f.key} is a number (${JSON.stringify(row[f.key])})`);
      }
      // every list a condition can tick from is offered as plain words, each once
      for (const f of d.fields.filter((x) => Array.isArray(x.values))) assert.equal(new Set(f.values).size, f.values.length, `${d.id}.${f.key}: no value twice — ${f.values.join(', ')}`);
      assert.equal(usual.body.filters.includes('range'), !!d.period, `${d.id}: a period only where it has one`);
      assert.equal(!!usual.body.no_period, !d.period, `${d.id}: says when it has no period`);
      assert.ok(usual.body.subtitle.startsWith(d.label), `${d.id}: the paper says what it is about — ${usual.body.subtitle}`);
    }
  });

  await check('a data set agrees with the report of the same lines', async () => {
    const tot = async (dataset, columns) => (await api(A, '/report-builder/preview', { definition: { dataset, spec: { columns } }, query: today }));
    const charges = await tot('charges', ['bill_no', 'category', 'qty', 'amount']);
    const catw = (await run(A, 'category_wise', { ...today, report_type: 'summary' })).body;
    same(charges.totals.amount, catw.totals.amount, 'charge lines and the category-wise report'); same(charges.totals.qty, catw.totals.qty, 'their quantities'); agreed += 2;
    const pharm = await tot('pharmacy_lines', ['bill_no', 'item', 'qty', 'billed', 'discount', 'tax', 'net']);
    const sales = (await run(A, 'pharmacy_sales', { ...today, report_type: 'detailed' })).body;
    for (const k of ['billed', 'discount', 'tax', 'net']) { same(pharm.totals[k], sales.totals[k], `pharmacy lines and the pharmacy sales report, ${k}`); agreed++; }
    assert.equal(pharm.rows.length, sales.rows.length, 'the same lines');
    assert.ok(pharm.rows.some((r) => r.net < 0), 'the return is a line in minus');
    const visits = await tot('visits', ['encounter_no', 'patient']);
    assert.equal(visits.rows.length, (await run(A, 'rec_registrations')).body.rows.length, 'visits and the daily registration report'); agreed++;
    const stays = await tot('admissions', ['ip_no', 'billed', 'balance']);
    const admitted = (await run(A, 'rec_admissions')).body;
    assert.equal(stays.rows.length, admitted.rows.length, 'stays and the admission report');
    same(stays.totals.billed, admitted.totals.billed, 'stays billed'); same(stays.totals.balance, admitted.totals.balance, 'stays balance'); agreed += 3;
    // the reception data sets never read a pharmacy bill, the pharmacy data set nothing but pharmacy lines
    const bills = await tot('bills', ['bill_no', 'bill_type', 'total']);
    assert.ok(bills.rows.length >= 4 && bills.rows.every((r) => r.bill_type !== 'PHARM'), 'no pharmacy bill among the bills');
    const receipts = await tot('receipts', ['receipt_no', 'bill_type', 'kind', 'amount']);
    assert.ok(receipts.rows.length >= 4 && receipts.rows.every((r) => r.bill_type !== 'PHARM'), 'no pharmacy receipt among the receipts');
    assert.ok(receipts.rows.some((r) => r.kind === 'Advance') && receipts.rows.every((r) => ['Advance', 'Payment', 'Refund'].includes(r.kind)), 'a receipt says what it is');
  });

  await check('a code kept in a table is shown in words, and a condition kept with the code means the same', async () => {
    const WORDS = /^[A-Z][^_]*$/;                     // "Services pending", "UPI", "Debit card" — never "services_pending"
    const field = (ds, k) => set(ds).fields.find((f) => f.key === k);
    for (const [ds, k] of [['receipts', 'mode'], ['visits', 'stage'], ['visits', 'payment_status'], ['visits', 'category'], ['bills', 'status'], ['bills', 'category'], ['admissions', 'status']]) {
      const v = field(ds, k).values;
      assert.ok(v.length && v.every((x) => WORDS.test(x)), `${ds}.${k} is offered in words — ${v.join(', ')}`);
      assert.equal(new Set(v).size, v.length, `${ds}.${k}: no value twice`);
    }
    for (const m of ['Cash', 'UPI', 'Debit card', 'Bank transfer']) assert.ok(field('receipts', 'mode').values.includes(m), `the payment mode ${m}`);
    const pv = async (dataset, spec) => api(A, '/report-builder/preview', { definition: { dataset, spec }, query: today });
    const by = await pv('receipts', { group: ['mode'], measures: ['amount'] });
    assert.deepEqual(by.rows.map((r) => r.mode).sort(), ['Cash', 'UPI'], 'receipts by mode: the modes of the day, in words');
    // the same condition written with the stored code, with the word, and in other letters
    const only = async (values) => pv('receipts', { columns: ['receipt_no', 'mode', 'amount'], where: [{ field: 'mode', op: 'is', values }] });
    const coded = await only(['upi']), worded = await only(['UPI']), other = await only(['Upi']);
    assert.ok(coded.rows.length >= 1 && coded.rows.every((r) => r.mode === 'UPI'), 'only the UPI receipts');
    assert.equal(worded.rows.length, coded.rows.length); assert.equal(other.rows.length, coded.rows.length);
    same(coded.totals.amount, by.rows.find((r) => r.mode === 'UPI').amount, 'the UPI receipts and the UPI line of the summary'); agreed++;
    assert.ok(coded.subtitle.includes('Payment mode is UPI'), `the paper says it in words — ${coded.subtitle}`);
    assert.equal((await only(['cash', 'upi'])).rows.length, (await pv('receipts', { columns: ['receipt_no'] })).rows.length, 'cash or UPI is every receipt of the day');
    assert.equal((await pv('receipts', { columns: ['receipt_no'], where: [{ field: 'mode', op: 'is_not', values: ['cash'] }] })).rows.length, coded.rows.length, 'not cash leaves the UPI receipts');
    const bills = await pv('bills', { columns: ['bill_no', 'status', 'category', 'modes'] });
    for (const r of bills.rows) { assert.match(r.status, WORDS); assert.match(r.category, WORDS); assert.ok(r.modes === '' || WORDS.test(r.modes), `paid by: ${r.modes}`); }
    assert.ok(bills.rows.some((r) => r.modes === 'Cash') && bills.rows.some((r) => r.modes === 'UPI') && bills.rows.some((r) => r.modes === ''), 'how each bill was paid, in words; nothing where nothing was paid');
    assert.ok(bills.rows.every((r) => r.category === 'Self'), 'the payer of a bill, in words');
    const visits = await pv('visits', { columns: ['encounter_no', 'stage', 'payment_status', 'visit_type', 'category'] });
    for (const r of visits.rows) for (const k of ['stage', 'payment_status', 'visit_type', 'category']) assert.ok(r[k] === '' || WORDS.test(r[k]), `visits.${k}: ${r[k]}`);
    const stays = await pv('admissions', { columns: ['ip_no', 'status', 'admission_type', 'category'] });
    assert.ok(stays.rows.length && stays.rows.every((r) => r.status === 'Admitted' && WORDS.test(r.category)), 'a stay says Admitted');
    // a part of a word is found whichever way it is written; words that mean something to a program are only words
    assert.ok((await pv('visits', { columns: ['encounter_no', 'stage'], where: [{ field: 'stage', op: 'contains', value: 'regist' }] })).rows.length <= visits.rows.length);
    assert.equal((await only(['__proto__', 'constructor', 'toString'])).rows.length, 0, 'no receipt was paid by such a mode');
    // the sentence under the title of a summary: small letters, a short form in capitals as it is
    assert.ok((await pv('charges', { group: ['category', 'visit'], measures: ['amount'] })).subtitle.endsWith('One line for each category and OP / IP.'), 'category and OP / IP');
    assert.ok(by.subtitle.endsWith('One line for each payment mode.'), by.subtitle);
    assert.ok((await pv('admissions', { group: ['ip_no'], measures: ['billed'] })).subtitle.endsWith('One line for each IP no.'), 'IP no');
  });

  let dues;
  await check('a built list: its right, its place in the menu, its conditions, its filters, what a line opens', async () => {
    const d = { title: 'Bills not paid in full', dataset: 'bills', spec: { columns: ['bill_date', 'bill_no', 'uhid', 'patient', 'bill_type', 'total', 'paid', 'balance'], where: [{ field: 'bill_type', op: 'is', values: ['OP'] }, { field: 'balance', op: 'gt', value: 0 }], filters: ['doctor', 'patient'], sort: { field: 'balance', dir: 'desc' } } };
    dues = await keep(d);
    assert.match(dues.report_id, /^custom_\d+$/); assert.equal(dues.group_name, 'Custom reports'); assert.equal(dues.perm, 'reports.reception');
    assert.equal((await build(A, d)).status, 409, 'the same name twice is refused');
    const out = await run(R, dues.report_id);
    assert.equal(out.status, 200, `the reception desk runs it → ${out.status}`);
    assert.ok(out.body.rows.some((r) => r.bill_no === unpaid.bill_no), 'the unpaid bill of the day is on it');
    assert.ok(out.body.rows.every((r) => r.bill_type === 'OP' && r.balance > 0), 'only what its conditions let through');
    assert.ok(!out.body.rows.some((r) => r.bill_no === paid.bill_no), 'a paid bill is not on it');
    assert.ok(out.body.rows.every((r, i, a) => !i || a[i - 1].balance >= r.balance), 'largest due first');
    assert.ok(out.body.rows.every((r) => r._open?.bill > 0), 'a line opens its bill');
    assert.equal(out.body.subtitle, 'Bills, by bill date. Only where Bill type is OP; Due more than 0.');
    assert.equal(out.body.file, 'bills-not-paid-in-full', 'its Excel and CSV files carry its name');
    assert.deepEqual(out.body.filters, ['range', 'doctor', 'patient'], 'its reader gets the period, the doctor and the patient');
    same(out.body.totals.balance, out.body.rows.reduce((s, r) => s + r.balance, 0), 'the total line');
    for (const [who, tk] of [['laboratory', L], ['pharmacy', P]]) assert.equal((await run(tk, dues.report_id)).status, 403, `${who}: may not open it`);
    assert.equal((await run(null, dues.report_id)).status, 401);
    const mine = (tk) => api(tk, '/reports/catalog').then((c) => c.reports.find((r) => r.id === dues.report_id));
    const inMenu = await mine(R);
    assert.ok(inMenu && inMenu.group === 'Custom reports' && inMenu.custom === true && inMenu.title === d.title, 'it is in the menu of the reception desk, marked as built');
    assert.equal(await mine(P), undefined, 'and not in the menu of the pharmacy');
    // the reader's filters
    const one = await run(R, dues.report_id, { ...today, patient: p1.uhid });
    assert.ok(one.body.rows.length >= 1 && one.body.rows.every((r) => r.uhid === p1.uhid), 'the patient box narrows it');
    assert.match(one.body.filters_text, /Patient: /, 'and the print says so');
    assert.equal((await run(R, dues.report_id, { ...today, patient: 'no-such-patient-anywhere' })).body.rows.length, 0);
    assert.equal((await run(R, dues.report_id, { ...today, encounter_type: 'IP', user_id: 999999, category: 'insurance' })).body.rows.length, out.body.rows.length, 'a filter the report does not show is not applied behind its reader');
    const exp = await request(R, `/reports/export/${dues.report_id}`, { format: 'excel', query: today });
    assert.equal(exp.status, 200, 'its Excel file is written to the audit trail like any other'); assert.equal(exp.body.rows, out.body.rows.length);
    // a login that reads every report reads it too, and sees it in the builder with what it holds
    assert.equal((await run(O, dues.report_id)).status, 200, 'the owner reads it');
    const listed = (await api(O, '/report-builder/reports')).reports.find((r) => r.id === dues.id);
    assert.ok(listed && listed.may_open === true && listed.dataset_label === 'Bills' && listed.shape === 'List, 8 columns' && listed.only === 'Bill type is OP; Due more than 0' && listed.right_label && listed.created_by_name, 'the builder lists it in words');
  });

  await check('a summary adds up to its list, and a line of it opens that list', async () => {
    const sum = await keep({ title: 'Charges by category (built)', group_name: 'Reception', dataset: 'charges', perm: 'reports.view', spec: { group: ['category'], measures: ['amount', 'qty'], filters: ['encounter_type'], sort: { field: 'amount', dir: 'desc' } } });
    const out = (await run(A, sum.report_id)).body;
    assert.deepEqual(out.columns.map((c) => c.key), ['category', 'n', 'amount', 'qty']);
    assert.ok(out.rows.length >= 3 && out.rows.every((r, i, a) => !i || a[i - 1].amount >= r.amount), 'largest first');
    const catw = (await run(A, 'category_wise', { ...today, report_type: 'summary' })).body;
    same(out.totals.amount, catw.totals.amount, 'the summary and the category-wise report'); agreed++;
    for (const row of out.rows) {
      const l = row._open?.list;
      assert.ok(l && l.id === sum.report_id && l.query.x_flat !== undefined && !Object.values(l.query).some((v) => v === '' || v === 'all'), `${row.category}: the line names its list, whole`);
      const list = (await run(A, l.id, l.query)).body;
      assert.equal(list.rows.length, row.n, `${row.category}: as many lines as the figure says`);
      same(list.totals.amount, row.amount, `${row.category}: the list adds up to the figure`); agreed++;
      assert.ok(list.rows.every((r) => r.category === row.category), `${row.category}: only its own lines`);
      // what the list was narrowed to stands with the filters of the print, as for every other list behind a figure
      assert.ok(String(list.filters_text).split(' · ').includes(`Category: ${row.category}`), `the list says what it shows — ${list.filters_text}`);
      assert.ok(!/Showing only/.test(list.subtitle) && !('narrowed' in list), 'and says it once');
      assert.ok(list.rows.every((r) => r._open?.bill > 0), 'and its lines open the bills');
    }
    // the reader's filter is carried into the list behind a line
    const ip = (await run(A, sum.report_id, { ...today, encounter_type: 'IP' })).body;
    assert.ok(ip.rows.length >= 1 && r2(ip.totals.amount) < r2(out.totals.amount), 'OP or IP narrows the summary');
    const ipList = (await run(A, ip.rows[0]._open.list.id, ip.rows[0]._open.list.query)).body;
    assert.equal(ip.rows[0]._open.list.query.encounter_type, 'IP'); same(ipList.totals.amount, ip.rows[0].amount, 'the list behind a line keeps the filter'); agreed++;
    // kept for management: the desk neither opens it nor sees it
    assert.equal((await run(R, sum.report_id)).status, 403, 'kept for management: the reception desk may not open it');
    assert.ok(!(await api(R, '/reports/catalog')).reports.some((r) => r.id === sum.report_id), 'and it is not in its menu');
    assert.equal((await run(O, sum.report_id)).status, 200, 'the owner reads it');

    // what was not recorded is a line too, and opens its list
    const by = (await api(A, '/report-builder/preview', { definition: { dataset: 'charges', spec: { group: ['referred_by', 'visit'], measures: ['amount'] } }, query: today }));
    assert.deepEqual(by.columns.map((c) => c.key), ['referred_by', 'visit', 'n', 'amount']);
    assert.ok(by.rows.some((r) => r.referred_by === 'Not recorded'), 'charges with no referral are named so');
    assert.ok(by.rows.every((r) => !r._open?.list), 'a summary not kept yet names no list — there is no report to open');
    same(by.totals.amount, out.totals.amount, 'two groups add up to the same total'); agreed++;
    const blank = await keep({ title: 'Charges by referral (built)', dataset: 'charges', spec: { group: ['referred_by'], measures: ['amount'] } });
    const b = (await run(A, blank.report_id)).body, none = b.rows.find((r) => r.referred_by === 'Not recorded');
    assert.ok(none && none._open?.list?.query?.x_ga === '(blank)', 'the line of what was not recorded names its list');
    const noneList = (await run(A, none._open.list.id, none._open.list.query)).body;
    assert.equal(noneList.rows.length, none.n); same(noneList.totals.amount, none.amount, 'and that list adds up'); agreed++;
    // only the first lines
    const top = (await api(A, '/report-builder/preview', { definition: { dataset: 'charges', spec: { group: ['category'], measures: ['amount'], sort: { field: 'amount', dir: 'desc' }, limit: 2 } }, query: today }));
    assert.equal(top.rows.length, 2); assert.match(top.subtitle, /The first 2 of \d+ lines\./);
    same(top.totals.amount, out.rows[0].amount + out.rows[1].amount, 'the total of the first lines is of those lines');
    const first = (await api(A, '/report-builder/preview', { definition: { dataset: 'charges', spec: { columns: ['bill_no', 'amount'], sort: { field: 'amount', dir: 'desc' }, limit: 1 } }, query: today }));
    assert.equal(first.rows.length, 1); assert.match(first.subtitle, /The first 1 of \d+ lines\./);
  });

  await check('the pharmacy data sets belong to the pharmacy', async () => {
    const ph = await keep({ title: 'Medicines sold by item (built)', group_name: 'Pharmacy', dataset: 'pharmacy_lines', spec: { group: ['item'], measures: ['qty', 'net'], filters: ['store'] } });
    assert.equal(ph.perm, 'reports.pharmacy');
    const out = await run(P, ph.report_id);
    assert.equal(out.status, 200, 'the pharmacy runs it');
    same(out.body.totals.net, (await run(A, 'pharmacy_sales', { ...today, report_type: 'detailed' })).body.totals.net, 'it adds up to the pharmacy sales report'); agreed++;
    assert.equal((await run(R, ph.report_id)).status, 403, 'the reception desk may not open it');
    assert.equal((await run(L, ph.report_id)).status, 403);
    assert.ok((await api(P, '/reports/catalog')).reports.some((r) => r.id === ph.report_id && r.group === 'Pharmacy'), 'it is in the Pharmacy group of the pharmacy menu');
    assert.equal((await build(A, { title: 'Pharmacy lines for reception', dataset: 'pharmacy_lines', perm: 'reports.reception', spec: { columns: ['item'] } })).body.error, 'report_right_invalid', 'pharmacy lines cannot be given to the reception desks');
    assert.equal((await build(A, { title: 'Bills for the pharmacy', dataset: 'bills', perm: 'reports.pharmacy', spec: { columns: ['bill_no'] } })).body.error, 'report_right_invalid', 'reception bills cannot be given to the pharmacy');
    // stock has no period and nothing of the day in its name
    const st = await keep({ title: 'Stock value by store (built)', group_name: 'Pharmacy', dataset: 'stock', spec: { group: ['store'], measures: ['qty', 'cost_value', 'sale_value'] } });
    const stock1 = (await run(P, st.report_id, {})).body;
    assert.ok(stock1.rows.length >= 1 && stock1.no_period === true && !stock1.filters.includes('range') && stock1.totals.qty > 0, 'stock by store, as it stands now');
    const behind = (await run(P, stock1.rows[0]._open.list.id, stock1.rows[0]._open.list.query)).body;
    assert.equal(behind.rows.length, stock1.rows[0].n); same(behind.totals.qty, stock1.rows[0].qty, 'the batches behind a store add up'); agreed++;
  });

  await check('the laboratory: a test is followed from order to release; a result not released is in no report of values', async () => {
    const pv = async (dataset, spec, query = today) => api(A, '/report-builder/preview', { definition: { dataset, spec }, query });
    const tests = await pv('lab_tests', { columns: ['order_no', 'uhid', 'test', 'stage', 'requested_by', 'collected_at', 'released_at', 'released_by', 'hours', 'waiting', 'in_time', 'abnormal', 'critical', 'bill_no', 'amount', 'bill_status', 'done_at'] });
    const onList = (await api(L, `/lab/worklist?date=${day}`)).rows;
    assert.equal(tests.rows.length, onList.length, 'lab tests and the lab work list of the day'); agreed++;
    const line = (o) => tests.rows.find((r) => r.order_no === o.order_no);
    const a = line(cbc), b = line(rbs), c = line(lft);
    assert.ok(a && b && c, 'the three tests of the morning are on it');
    assert.ok(a.stage === 'Released' && a.collected_at && a.released_at && a.released_by === 'Builder Lab' && a.hours >= 0 && !a.waiting, `a released test says when and by whom — ${JSON.stringify(a)}`);
    assert.ok(a.abnormal === 1 && a.critical === 0, 'and how many of its values are out of range');
    assert.ok(b.stage === 'Results typed (not released)' && b.collected_at && b.released_at === '' && b.released_by === '' && !b.hours && b.waiting >= 0, `typed and not released: nothing is released — ${JSON.stringify(b)}`);
    assert.equal(b.abnormal, 0, 'a value typed and not released is not counted as a result');
    assert.ok(c.stage === 'Ordered' && c.collected_at === '' && c.released_at === '', 'a test that waits says so');
    assert.ok(tests.rows.every((r) => r.done_at === 'In-house' && r.requested_by && r.bill_no === dx.bill.bill_no && r.bill_status === 'Paid' && r.amount > 0), 'each with who asked for it, its bill and that it is paid');
    const billed = (await api(A, `/bills/${dx.bill.id}`)).items.filter((i) => [cbc.id, rbs.id, lft.id].includes(i.order_id));
    assert.equal(billed.length, 3); same(tests.totals.amount, billed.reduce((s, i) => s + i.amount, 0), 'lab tests and their lines on the bill'); agreed++;
    assert.ok(tests.rows.every((r) => r._open?.patient > 0), 'a line opens the patient');
    // the values of released reports only
    const values = await pv('lab_values', { columns: ['order_no', 'test', 'measured', 'value', 'figure', 'unit', 'ref_range', 'flag', 'typed_by', 'released_by'] });
    assert.ok(values.rows.length === 2 && values.rows.every((r) => r.order_no === cbc.order_no), `only the values of the released report — ${values.rows.map((r) => r.measured).join(', ')}`);
    const hb = values.rows.find((r) => r.measured === 'Haemoglobin'), smear = values.rows.find((r) => r.measured === 'Peripheral smear');
    assert.ok(hb && hb.value === '9.1' && hb.figure === 9.1 && hb.unit === 'g/dL' && hb.flag === 'Low' && hb.typed_by === 'Builder Lab' && hb.released_by === 'Builder Lab', `a value with its number, unit and flag — ${JSON.stringify(hb)}`);
    assert.ok(smear && !smear.figure && smear.figure !== 0 && smear.flag === 'Not flagged', 'words are not a number');
    assert.ok(!values.rows.some((r) => r.measured === 'Random blood sugar'), 'the blood sugar that is typed and not released is not among them');
    // a summary by stage, a condition on a stage, the boxes of the reader
    const by = await pv('lab_tests', { group: ['stage'], measures: ['amount'] });
    assert.deepEqual(by.rows.map((r) => `${r.stage} ${r.n}`).sort(), ['Ordered 1', 'Released 1', 'Results typed (not released) 1']);
    same(by.totals.amount, tests.totals.amount, 'the stages add up to the tests'); agreed++;
    assert.deepEqual((await pv('lab_tests', { columns: ['order_no'], where: [{ field: 'stage', op: 'is', values: ['Results typed (not released)'] }] })).rows.map((r) => r.order_no), [rbs.order_no]);
    const box = async (filters, query) => (await pv('lab_tests', { columns: ['order_no'], filters }, { ...today, ...query })).rows.length;
    assert.equal(await box(['patient'], { patient: p1.uhid }), 3); assert.equal(await box(['patient'], { patient: p2.uhid }), 0, 'the patient box');
    assert.equal(await box(['doctor'], { doctor_id: doc.id }), 3); assert.equal(await box(['doctor'], { doctor_id: 999999 }), 0, 'the doctor box');
    assert.equal(await box(['encounter_type'], { encounter_type: 'OP' }), 3); assert.equal(await box(['encounter_type'], { encounter_type: 'IP' }), 0, 'OP or IP');
    assert.equal(await box([], { patient: p2.uhid, doctor_id: 999999 }), 3, 'a box the report does not show is not applied');
    // the consumables of the laboratory: the same lines as its fixed report
    const used = await pv('lab_consumables', { columns: ['order_no', 'test', 'item', 'stage', 'state', 'qty_used', 'qty_short', 'recollection', 'cost', 'recorded_by'] });
    assert.ok(used.rows.length === 1 && used.rows[0].order_no === cbc.order_no && used.rows[0].item === tube.name && used.rows[0].stage === 'Collection'
      && used.rows[0].state === 'Short (not in stock)' && used.rows[0].qty_short === 1 && used.rows[0].qty_used === 0 && used.rows[0].recorded_by === 'Builder Lab', `the tube of the blood count, short — ${JSON.stringify(used.rows)}`);
    const fixed = (await run(A, 'lab_consumable_usage')).body;
    for (const k of ['used', 'short', 'cost']) same(used.totals[k === 'used' ? 'qty_used' : k === 'short' ? 'qty_short' : 'cost'], fixed.rows.reduce((s, r) => s + (+r[k] || 0), 0), `lab consumables ${k} and the consumables report`);
    agreed++;
  });

  await check('scans and X-rays: a scan is followed from order to its released report', async () => {
    const pv = async (dataset, spec, query = today) => api(A, '/report-builder/preview', { definition: { dataset, spec }, query });
    const cols = ['order_no', 'uhid', 'scan', 'modality', 'stage', 'requested_by', 'released_at', 'released_by', 'hours', 'waiting', 'bill_no', 'amount', 'bill_status', 'done_at'];
    const scan = (await api(A, `/imaging/worklist?date=${day}`)).rows.find((o) => o.patient_id === p1.id && o.service_id === svc('IMG-CTB').id);
    assert.ok(scan, 'the CT of the morning is on the imaging work list');
    const before = (await pv('scans', { columns: cols })).rows.find((r) => r.order_no === scan.order_no);
    assert.ok(before && before.stage === 'Ordered' && before.released_at === '' && before.waiting >= 0 && before.bill_no === dx.bill.bill_no && before.bill_status === 'Paid' && before.done_at === 'In-house',
      `a scan waiting says so, with its bill — ${JSON.stringify(before)}`);
    const line = (await api(A, `/bills/${dx.bill.id}`)).items.find((i) => i.order_id === scan.id);
    same(before.amount, line.amount, 'the scan and its line on the bill'); agreed++;
    await api(A, `/imaging/orders/${scan.id}/report`, { status: 'final', findings: 'Report builder test: no abnormality seen.', impression: 'Normal study' });
    const scans = await pv('scans', { columns: cols });
    const after = scans.rows.find((r) => r.order_no === scan.order_no);
    assert.ok(after.stage === 'Released' && after.released_at && after.released_by && after.hours >= 0 && !after.waiting && after.modality, `a released scan says when and by whom — ${JSON.stringify(after)}`);
    assert.ok(scans.rows.every((r) => r._open?.patient > 0), 'a line opens the patient');
    const by = await pv('scans', { group: ['stage'], measures: ['amount'] });
    same(by.totals.amount, scans.totals.amount, 'the stages add up to the scans'); agreed++;
    assert.equal((await pv('scans', { columns: ['order_no'], filters: ['patient'] }, { ...today, patient: p2.uhid })).rows.length, 0, 'the patient box');
  });

  await check('the scan reports that come ready: there from the first start, opened by an imaging login, changed like any built report', async () => {
    const READY = ['Scan register', 'Scan reports within the promised time', 'Scans by kind', 'Scans waiting for a report'];
    const ready = (await api(A, '/report-builder/reports')).reports.filter((r) => r.dataset === 'scans' && READY.includes(r.title));
    assert.deepEqual(ready.map((r) => r.title).sort(), READY, 'the four ready scan reports');
    await api(A, '/admin/users', { username: 'build.scan', password: 'build-test-1', name: 'Builder Scans', role: 'radiology', department_id: (dept('RAD') || dept('IMG') || dept('RECP')).id, designation: 'Test' });
    const S = await login('build.scan', 'build-test-1');
    const menu = (await api(S, '/reports/catalog')).reports;
    assert.deepEqual(menu.filter((r) => r.group === 'Scans & X-ray').map((r) => r.title).sort(), READY, 'Scan Reports is not an empty page for an imaging login');
    assert.ok(!(await api(L, '/reports/catalog')).reports.some((r) => READY.includes(r.title)) && !(await api(R, '/reports/catalog')).reports.some((r) => READY.includes(r.title)), 'the lab and the reception do not get them');
    const out = {};
    for (const r of ready) {
      assert.ok(r.perm === 'reports.imaging' && r.group_name === 'Scans & X-ray' && r.active === 1, `${r.title}: for logins with scan reports, in the scan menu, switched on`);
      // written as the builder itself would keep it: saved unchanged, the definition stays word for word
      const again = await request(A, `/report-builder/reports/${r.id}`, { title: r.title, group_name: r.group_name, dataset: r.dataset, spec: r.spec, perm: r.perm }, 'PUT');
      assert.equal(again.status, 200, `${r.title} is a definition the builder accepts — ${JSON.stringify(again.body).slice(0, 200)}`);
      assert.deepEqual(again.body.spec, r.spec, `${r.title}: saved unchanged, nothing in it changes`);
      const res = await run(S, r.report_id);
      assert.equal(res.status, 200, `${r.title} runs for an imaging login — ${JSON.stringify(res.body).slice(0, 200)}`);
      out[r.title] = res.body;
    }
    const all = (await api(A, '/report-builder/preview', { definition: { dataset: 'scans', spec: { columns: ['order_no', 'stage', 'amount'] } }, query: today })).rows;
    assert.ok(all.length > 0 && all.some((x) => x.stage === 'Released'), 'the day holds a released scan');
    assert.equal(out['Scan register'].rows.length, all.length, 'the register lists every scan');
    assert.equal(out['Scans waiting for a report'].rows.length, all.filter((x) => x.stage !== 'Released').length, 'the waiting list leaves out what is released');
    assert.ok(out['Scans waiting for a report'].rows.every((x) => x.stage !== 'Released'), 'no released scan is called waiting');
    assert.equal(out['Scans by kind'].rows.reduce((n, x) => n + x.n, 0), all.length, 'the kinds add up to the scans');
    same(out['Scans by kind'].totals.amount, all.reduce((n, x) => n + (+x.amount || 0), 0), 'the billed amount by kind and the scans'); agreed++;
    assert.equal(out['Scan reports within the promised time'].rows.reduce((n, x) => n + x.n, 0), all.length, 'in time or not, every scan is counted once');
  });

  await check('the stores and the books agree with their own reports', async () => {
    const tot = async (dataset, columns, query = today) => api(A, '/report-builder/preview', { definition: { dataset, spec: { columns } }, query });
    const fixed = async (id, query = today) => (await run(A, id, query)).body;
    const add = (rows, k) => rows.reduce((s, r) => s + (+r[k] || 0), 0);
    // what came in
    const pl = await tot('purchase_lines', ['grn_no', 'supplier', 'invoice_no', 'item', 'batch_no', 'qty', 'free_qty', 'units', 'taxable', 'tax', 'net', 'received_by', 'verified']);
    const pr = await fixed('pharm_purchase');
    assert.equal(pl.rows.length, pr.rows.length, 'GRN lines and the purchase register');
    same(pl.totals.taxable, pr.totals.taxable_value, 'their taxable value'); same(pl.totals.tax, pr.totals.cgst_amount + pr.totals.sgst_amount + pr.totals.igst_amount, 'their GST'); same(pl.totals.net, pr.totals.net_value, 'their net value'); agreed += 3;
    const got = pl.rows.find((r) => r.grn_no === grn.grn_no);
    assert.ok(got && got.qty === 2 && got.free_qty === 1 && got.units === 30 && got.supplier === supplier.name && got.batch_no === 'RB-' + ts, `the goods of the day: packs bought, packs free, units received — ${JSON.stringify(got)}`);
    assert.ok(pl.rows.every((r) => r._open), 'a line opens its GRN');
    const g = await tot('grns', ['grn_no', 'supplier', 'items', 'taxable', 'tax', 'total', 'paid', 'due', 'paid_state', 'verified']);
    const gr = await fixed('pharm_grn');
    assert.equal(g.rows.length, gr.rows.length, 'GRNs and the GRN register');
    for (const k of ['taxable', 'total', 'paid', 'due']) { same(g.totals[k], gr.totals[k], `GRNs and the GRN register, ${k}`); agreed++; }
    same(g.totals.tax, gr.totals.cgst + gr.totals.sgst + gr.totals.igst, 'their GST'); same(g.totals.total, pl.totals.net, 'the GRNs add up to their lines'); agreed += 2;
    const bill = g.rows.find((r) => r.grn_no === grn.grn_no);
    assert.ok(bill && bill.items === 1 && bill.paid === 50 && bill.paid_state === 'In part' && bill.due > 0, `a GRN paid in part says so — ${JSON.stringify(bill)}`);
    const sp = await tot('supplier_payments', ['payment_no', 'supplier', 'grn_no', 'amount', 'mode', 'reference', 'entered_by']);
    assert.ok(sp.rows.length === 1 && sp.rows[0].mode === 'Bank transfer' && sp.rows[0].grn_no === grn.grn_no && sp.rows[0].reference === 'NEFT-RB-' + ts, `the payment to the supplier, its mode in words — ${JSON.stringify(sp.rows[0])}`);
    same(sp.totals.amount, g.totals.paid, 'payments to suppliers and what the GRNs say was paid'); agreed++;
    const ret = await tot('supplier_returns', ['return_no', 'supplier', 'grn_no', 'item', 'batch_no', 'qty', 'value', 'tax', 'total', 'reason']);
    const rr = await fixed('pharm_purchase_return');
    assert.equal(ret.rows.length, rr.rows.length, 'returns to suppliers and the purchase returns report');
    same(ret.totals.qty, rr.totals.qty, 'their quantity'); same(ret.totals.value, rr.totals.value, 'their value'); same(ret.totals.tax, rr.totals.gst, 'their GST'); same(ret.totals.total, ret.totals.value + ret.totals.tax, 'value with GST'); agreed += 4;
    assert.ok(ret.rows.length === 1 && ret.rows[0].grn_no === grn.grn_no && ret.rows[0].qty === 4 && ret.rows[0].batch_no === 'RB-' + ts, 'the pack sent back, with the GRN it came on');
    // what moved
    const tr = await tot('transfer_lines', ['transfer_no', 'source', 'destination', 'status', 'item', 'qty_requested', 'qty_approved', 'qty_issued', 'qty_received', 'not_received', 'requested_by']);
    const tf = await fixed('pharm_transfers');
    assert.equal(new Set(tr.rows.map((r) => r.transfer_no)).size, tf.rows.length, 'transfer lines and the transfer report');
    same(tr.totals.qty_issued, add(tf.rows, 'issued'), 'issued'); same(tr.totals.qty_received, add(tf.rows, 'received'), 'received'); agreed += 2;
    assert.ok(tr.rows.some((r) => r.transfer_no === moved.transfer_no && r.source === 'Central' && r.destination === 'OP' && r.status === 'Received' && r.qty_requested === 6 && r.qty_issued === 6 && r.qty_received === 6 && r.not_received === 0),
      `the transfer of the day, its status in words — ${JSON.stringify(tr.rows[0])}`);
    // every movement since the stock was opened adds up to the stock now, in quantity and at cost — read three ways
    const st = await tot('stock', ['item', 'batch_no', 'store', 'qty', 'cost_value'], {});
    const md = await tot('medicines', ['code', 'item', 'qty', 'batches', 'reorder_level', 'to_reorder', 'cost_value', 'last_received'], {});
    const mv = await tot('stock_moves', ['at', 'item', 'batch_no', 'store', 'kind', 'direction', 'qty', 'qty_in', 'qty_out', 'balance_after', 'value', 'against']);
    same(md.totals.qty, st.totals.qty, 'medicines and the batches in stock'); same(md.totals.cost_value, st.totals.cost_value, 'their value at cost'); agreed += 2;
    same(mv.totals.qty, st.totals.qty, 'the movements add up to the stock now'); same(mv.totals.value, st.totals.cost_value, 'and to its value at cost'); same(mv.totals.qty_in - mv.totals.qty_out, mv.totals.qty, 'in less out'); agreed += 3;
    for (const k of ['Purchase', 'Sale', 'Return', 'Purchase return', 'Transfer out', 'Transfer in']) assert.ok(mv.rows.some((r) => r.kind === k && r.direction === (r.qty < 0 ? 'Out' : 'In')), `a movement of the kind ${k} — ${[...new Set(mv.rows.map((r) => r.kind))].join(', ')}`);
    assert.ok(md.rows.some((r) => r.last_received === day) && md.rows.every((r) => ['Yes', 'No'].includes(r.to_reorder)), 'a medicine says when it last came in and whether it is to be reordered');
    assert.equal(md.no_period, true); assert.ok(!md.filters.includes('range'), 'the medicine list has no period');
    const inOP = await api(A, '/report-builder/preview', { definition: { dataset: 'stock_moves', spec: { columns: ['store', 'item', 'qty'], filters: ['store', 'medicine'] } }, query: { ...today, store: 'OP' } });
    assert.ok(inOP.rows.length && inOP.rows.length < mv.rows.length && inOP.rows.every((r) => r.store === 'OP'), 'the store box narrows the movements');
    const named = await api(A, '/report-builder/preview', { definition: { dataset: 'stock_moves', spec: { columns: ['item', 'qty'], filters: ['medicine'] } }, query: { ...today, medicine: got.item.slice(0, 6) } });
    assert.ok(named.rows.length && named.rows.every((r) => r.item.toLowerCase().includes(got.item.slice(0, 6).toLowerCase()) ) && named.filters_text.includes('Medicine: '), 'and the medicine box, named on the print');
    // the books
    const j = await tot('journal', ['voucher_date', 'voucher_no', 'voucher_type', 'source', 'account', 'account_type', 'debit', 'credit', 'net', 'narration']);
    const book = await fixed('day_book');
    assert.equal(j.rows.length, book.rows.length, 'ledger postings and the day book');
    same(j.totals.debit, book.totals.debit, 'their debit'); same(j.totals.credit, book.totals.credit, 'their credit'); same(j.totals.debit, j.totals.credit, 'debit equals credit'); same(j.totals.net, 0, 'debit less credit'); agreed += 4;
    assert.ok(j.rows.every((r) => r._open?.voucher > 0), 'a posting opens its voucher');
    assert.ok(j.rows.every((r) => /^[A-Z]/.test(r.account_type) && (r.source === '' || /^[A-Z][^_]*$/.test(r.source))), 'the type of an account and what a voucher came from, in words');
    const ex = await tot('expenses', ['spent_on', 'voucher_no', 'head', 'vendor', 'amount', 'mode', 'status', 'entered_by', 'approved_by']);
    const fe = await fixed('fin_expense');
    assert.equal(ex.rows.length, fe.rows.length, 'expense vouchers and the expense report'); same(ex.totals.amount, add(fe.rows, 'amount'), 'their amount'); agreed += 2;
    assert.ok(ex.rows.some((r) => r.head === 'Report builder test' && r.vendor === 'Builder Vendor' && r.amount === 120 && r.mode === 'Cash' && r.status === 'Paid'), `the expense of the day, in words — ${JSON.stringify(ex.rows[0])}`);
    const ab = await tot('all_bills', ['bill_no', 'desk', 'bill_type', 'total', 'paid', 'balance']), rb = await tot('bills', ['bill_no', 'bill_type', 'total']);
    const ofDesk = (rows, d) => rows.filter((r) => r.desk === d);
    assert.deepEqual([...new Set(ab.rows.map((r) => r.desk))].sort(), ['Pharmacy', 'Reception'], 'the bills of every desk name the desk');
    assert.equal(ofDesk(ab.rows, 'Reception').length, rb.rows.length, 'its reception bills are the bills of the reception data set'); same(add(ofDesk(ab.rows, 'Reception'), 'total'), rb.totals.total, 'and add up to them'); agreed += 2;
    assert.ok(ofDesk(ab.rows, 'Pharmacy').length >= 1 && ofDesk(ab.rows, 'Pharmacy').every((r) => r.bill_type === 'PHARM') && ofDesk(ab.rows, 'Reception').every((r) => r.bill_type !== 'PHARM'), 'a pharmacy bill is at the pharmacy desk and nowhere else');
    const ar = await tot('all_receipts', ['receipt_no', 'desk', 'bill_type', 'kind', 'mode', 'amount']), rc = await tot('receipts', ['receipt_no', 'amount']);
    const fc = await fixed('fin_collection');
    assert.equal(ar.rows.length, fc.rows.length, 'receipts of every desk and the collection report'); same(ar.totals.amount, fc.totals.amount, 'their amount'); agreed += 2;
    assert.equal(ofDesk(ar.rows, 'Reception').length, rc.rows.length); same(add(ofDesk(ar.rows, 'Reception'), 'amount'), rc.totals.amount, 'its reception receipts are the receipts of the reception data set'); agreed++;
    assert.ok(ofDesk(ar.rows, 'Pharmacy').length >= 1 && ofDesk(ar.rows, 'Pharmacy').every((r) => r.bill_type === 'PHARM'), 'the pharmacy receipts are with them');
    const rf = await tot('refunds', ['refund_no', 'bill_no', 'desk', 'amount', 'paid_by', 'refund_mode', 'reason', 'approved_by']);
    const fr = await fixed('fin_refunds');
    assert.equal(rf.rows.length, fr.rows.length, 'refunds and the refund report'); same(rf.totals.amount, fr.totals.amount, 'their amount'); agreed += 2;
    assert.ok(rf.rows.length >= 1 && rf.rows.every((r) => r.desk === 'Pharmacy' && r.refund_mode === 'Cash' && r.paid_by === 'Cash' && r.amount > 0 && r._open), `the refund for the returned medicine, its modes in words — ${JSON.stringify(rf.rows[0])}`);
    const sl = await tot('settlements', ['entry_no', 'bill_no', 'uhid', 'kind', 'payer_name', 'reference', 'amount', 'received', 'open', 'status']);
    const owed = await fixed('list_payer_open');
    assert.equal(sl.rows.length, 2, 'the part of a bill an insurer takes and the part given free');
    same(sl.totals.open, owed.totals.outstanding, 'what payers still owe and the list of claims not yet received'); agreed++;
    const ins = sl.rows.find((r) => r.kind === 'Insurance'), free = sl.rows.find((r) => r.kind === 'Free');
    assert.ok(ins && free && ins.bill_no === claimed.bill_no && ins.payer_name === 'Builder Insurer' && ins.reference === 'PRE-' + ts && ins.status === 'Open' && free.status === 'Settled' && free.open === 0, `payer and free, in words — ${JSON.stringify(sl.rows)}`);
    same(ins.open, share, 'the insurer still owes its part'); same(ins.amount + free.amount, claimed.total, 'the two parts are the bill'); agreed += 2;
    assert.ok(sl.rows.every((r) => r._open?.bill > 0), 'a line opens its bill');
  });

  let labBuilt;
  await check('laboratory reports are for the laboratory, the books for accounts and administrators', async () => {
    labBuilt = await keep({ title: 'Lab tests by stage (built)', group_name: 'Laboratory', dataset: 'lab_tests', spec: { group: ['stage'], measures: ['amount'], filters: ['patient'] } });
    assert.equal(labBuilt.perm, 'reports.lab', 'a laboratory report is for the laboratory unless its builder narrows it');
    const out = await run(L, labBuilt.report_id);
    assert.equal(out.status, 200, `the laboratory runs it → ${out.status}`);
    for (const [who, tk] of [['reception', R], ['pharmacy', P], ['HR', H]]) assert.equal((await run(tk, labBuilt.report_id)).status, 403, `${who}: may not open it`);
    assert.equal((await run(O, labBuilt.report_id)).status, 200, 'the owner reads it');
    const inMenu = (await api(L, '/reports/catalog')).reports.find((r) => r.id === labBuilt.report_id);
    assert.ok(inMenu && inMenu.group === 'Laboratory' && inMenu.custom === true && !inMenu.may_edit, 'it is in the Laboratory group of the lab menu; the laboratory reads it and cannot change it');
    assert.equal((await api(A, '/reports/catalog')).reports.find((r) => r.id === labBuilt.report_id).may_edit, true, 'the administrator can');
    for (const row of out.body.rows) {
      const l = row._open?.list; assert.ok(l && l.id === labBuilt.report_id, `${row.stage}: the line names its list`);
      const list = (await run(L, l.id, l.query)).body;
      assert.equal(list.rows.length, row.n, `${row.stage}: as many tests as the figure says`); same(list.totals.amount, row.amount, `${row.stage}: the list adds up to the figure`); agreed++;
    }
    const refused = async (what, d) => assert.equal((await build(A, { spec: { columns: [set(d.dataset).defaults[0]] }, ...d, title: `Refused — ${what}` })).body.error, 'report_right_invalid', what);
    await refused('lab tests cannot be given to the reception desks', { dataset: 'lab_tests', perm: 'reports.reception' });
    await refused('lab values cannot be given to the pharmacy', { dataset: 'lab_values', perm: 'reports.pharmacy' });
    await refused('reception bills cannot be given to the laboratory', { dataset: 'bills', perm: 'reports.lab' });
    await refused('the ledger is not for the management circle', { dataset: 'journal', perm: 'reports.view' });
    await refused('nor for a desk', { dataset: 'journal', perm: 'reports.pharmacy' });
    await refused('the bills of every desk are not for the reception desks', { dataset: 'all_bills', perm: 'reports.reception' });
    await refused('nor payments to suppliers for the pharmacy', { dataset: 'supplier_payments', perm: 'reports.pharmacy' });
    // a report of the books
    const led = await keep({ title: 'Postings by account (built)', group_name: 'Finance', dataset: 'journal', spec: { group: ['account'], measures: ['debit', 'credit'], filters: ['account'] } });
    assert.equal(led.perm, 'finance.view', 'a report of the books is for accounts unless its builder keeps it for administrators');
    const books = await run(AC, led.report_id);
    assert.equal(books.status, 200, `accounts runs it → ${books.status}`);
    for (const [who, tk] of [['reception', R], ['laboratory', L], ['pharmacy', P], ['HR', H]]) assert.equal((await run(tk, led.report_id)).status, 403, `${who}: may not open the books`);
    same(books.body.totals.debit, books.body.totals.credit, 'the books balance in a built report'); agreed++;
    assert.deepEqual(books.body.filters, ['range', 'account'], 'its reader gets the period and the account');
    const behind = (await run(AC, books.body.rows[0]._open.list.id, books.body.rows[0]._open.list.query)).body;
    assert.equal(behind.rows.length, books.body.rows[0].n); assert.ok(behind.rows.every((r) => r._open?.voucher > 0), 'a posting behind a line opens its voucher');
    const acct = (await api(AC, '/reports/catalog')).accounts.find((x) => x.name === books.body.rows[0].account);
    const one = (await run(AC, led.report_id, { ...today, account_id: acct.id })).body;
    assert.ok(one.rows.length === 1 && one.rows[0].account === acct.name && /Account: /.test(one.filters_text), 'the account box narrows it, and the print says so');
    same(one.rows[0].debit, books.body.rows[0].debit, 'to the same figure'); agreed++;
    const kept = await keep({ title: 'Expenses for administrators (built)', dataset: 'expenses', perm: 'admin.view', spec: { columns: ['voucher_no', 'head', 'amount'] } });
    assert.equal((await run(AC, kept.report_id)).status, 403, 'kept for administrators: accounts may not open it');
    assert.equal((await run(O, kept.report_id)).status, 200, 'a login that looks at administration reads it');
  });

  await check('the right to build can be given: the reports officer builds for every desk, a desk only for itself', async () => {
    const draft = { title: 'Refused draft', dataset: 'bills', spec: { columns: ['bill_no'] } };
    // the ready-made role
    const mm = await api(M, '/report-builder/meta');
    assert.equal(mm.can_edit, true, 'the reports officer builds');
    assert.deepEqual(mm.datasets.map((d) => d.id), meta.datasets.map((d) => d.id), 'and is offered every desk');
    const mine = await build(M, { title: 'GRN lines by supplier (built)', group_name: 'Pharmacy', dataset: 'purchase_lines', spec: { group: ['supplier'], measures: ['taxable', 'tax', 'net'] } });
    assert.equal(mine.status, 200, `the reports officer keeps a report → ${mine.status} ${JSON.stringify(mine.body)}`); made.push(mine.body.id);
    assert.equal((await run(M, mine.body.report_id)).status, 200, 'and reads what it built');
    assert.equal((await run(P, mine.body.report_id)).status, 200, 'the pharmacy reads it'); assert.equal((await run(R, mine.body.report_id)).status, 403, 'the reception desk does not');
    assert.ok((await api(M, '/report-builder/reports')).reports.every((r) => r.may_edit === true), 'it may change every built report, as it may read every desk');
    assert.equal((await request(M, `/report-builder/reports/${labBuilt.id}/active`, { active: false })).status, 200); assert.equal((await api(M, `/report-builder/reports/${labBuilt.id}/active`, { active: true })).active, 1);
    const trail = await api(A, `/audit?entity=custom_reports&entity_id=${mine.body.id}&limit=20`);
    assert.ok((trail.rows || trail).some((r) => r.action === 'report_builder.create' && r.user_name === 'Builder Reports Officer'), 'the audit trail says who built it');
    // building is all the role adds: no login, no role and no setting is its to change
    assert.equal((await request(M, '/admin/users', { username: 'build.x1', password: 'build-test-1', name: 'Not Made', role: 'reception' })).status, 403, 'a reports officer creates no login');
    assert.equal((await request(M, '/admin/roles/lab', { perms: ['dash.work', 'report_builder.write'] }, 'PUT')).status, 403, 'and changes no role');
    assert.equal((await request(M, '/admin/operating-mode', { mode: 'paper', reason: 'No', confirm: true })).status, 403, 'nor the way the hospital works');
    // only an administrator gives the role: it is in no team of a manager
    const staff = await api(A, '/admin/users');
    const labUser = staff.find((u) => u.username === 'build.lab');
    assert.equal((await request(H, '/admin/users', { username: 'build.x2', password: 'build-test-1', name: 'Team Member', role: 'lab', department_id: dept('LAB').id })).status, 200, 'HR creates a login of its team');
    const no1 = await request(H, '/admin/users', { username: 'build.x3', password: 'build-test-1', name: 'Not Allowed', role: 'reports_officer' });
    assert.equal(no1.status, 403, 'HR cannot create a reports officer'); assert.equal(no1.body.error, 'staff_outside_department');
    assert.equal((await request(H, `/admin/users/${labUser.id}`, { role: 'reports_officer' }, 'PATCH')).status, 403, 'nor make one of a login it manages');
    assert.ok((await api(A, '/admin/roles')).roles.some((r) => r.role === 'reports_officer' && /Reports Officer/.test(r.label) && r.perms.includes('report_builder.write') && !r.custom), 'the role is on the list of the administrator');
    assert.ok((await api(A, '/admin/roles')).catalog.some(([, list]) => list.some(([k, l]) => k === 'report_builder.write' && /Build reports/.test(l))) , 'and the right is a tick box of the role editor');
    // a desk given the right: "Build reports" ticked on the laboratory role
    const roles = (await api(A, '/admin/roles')).roles;
    const perms = (role) => roles.find((r) => r.role === role).perms;
    assert.ok(perms('lab').includes('reports.lab') && perms('lab_admin').includes('reports.lab') && perms('medical_superintendent').includes('reports.lab'), 'the laboratory roles read laboratory reports');
    assert.ok(perms('radiology').includes('reports.imaging') && perms('imaging_admin').includes('reports.imaging') && perms('medical_superintendent').includes('reports.imaging') && !perms('lab').includes('reports.imaging') && !perms('reception').includes('reports.imaging'), 'the imaging roles read scan reports, the laboratory and the reception do not');
    await api(A, '/admin/roles/lab', { perms: [...perms('lab'), 'report_builder.write'], reason: 'Report builder test' }, 'PUT');
    const lm = await api(L, '/report-builder/meta');
    assert.equal(lm.can_edit, true); assert.deepEqual(lm.datasets.map((d) => d.id), DESK_SETS.Laboratory, 'the laboratory is offered the laboratory data sets and no other');
    const lb = await build(L, { title: 'Tests waiting for release (built)', group_name: 'Laboratory', dataset: 'lab_tests', spec: { columns: ['ordered_at', 'order_no', 'patient', 'test', 'stage', 'waiting'], where: [{ field: 'stage', op: 'is_not', values: ['Released'] }] } });
    assert.equal(lb.status, 200, `the laboratory keeps a report → ${lb.status} ${JSON.stringify(lb.body)}`); made.push(lb.body.id);
    assert.equal(lb.body.perm, 'reports.lab');
    assert.equal((await run(L, lb.body.report_id)).body.rows.length, 2, 'its report: the two tests not yet released');
    assert.equal((await api(L, '/reports/catalog')).reports.find((r) => r.id === lb.body.report_id).may_edit, true, 'the report centre offers it "Edit this report"');
    for (const [what, ds] of [['reception bills', 'bills'], ['pharmacy sales', 'pharmacy_lines'], ['medicine stock', 'stock'], ['the ledger', 'journal'], ['the bills of every desk', 'all_bills']]) {
      const d = { title: `The laboratory builds ${what}`, dataset: ds, spec: { columns: [set(ds).defaults[0]] } };
      for (const r of [await preview(L, d), await build(L, d)]) { assert.equal(r.status, 403, `the laboratory cannot build from ${what}`); assert.equal(r.body.error, 'report_dataset_forbidden'); }
    }
    // the reports of other desks are not in its list, and not its to change, switch off or remove
    const seen = (await api(L, '/report-builder/reports')).reports;
    assert.ok(seen.length === 2 && seen.every((r) => r.desk === 'Laboratory' && r.may_edit === true), `its list holds the laboratory reports only — ${seen.map((r) => r.title).join(', ')}`);
    const takeOver = await request(L, `/report-builder/reports/${dues.id}`, { title: 'Taken over by the laboratory', dataset: 'lab_tests', spec: { columns: ['order_no'] } }, 'PUT');
    assert.equal(takeOver.status, 403, 'a reception report cannot be turned into its own'); assert.equal(takeOver.body.error, 'report_dataset_forbidden');
    assert.equal((await request(L, `/report-builder/reports/${dues.id}/active`, { active: false })).status, 403, 'nor switched off');
    assert.equal((await request(L, `/report-builder/reports/${dues.id}`, undefined, 'DELETE')).status, 403, 'nor removed');
    assert.equal((await request(L, `/report-builder/reports/${lb.body.id}`, { title: 'Bills by the laboratory', dataset: 'bills', spec: { columns: ['bill_no'] } }, 'PUT')).body.error, 'report_dataset_forbidden', 'and its own report cannot be turned into a report of another desk');
    const still = await run(R, dues.report_id);
    assert.equal(still.status, 200, 'the reception report is as it was'); assert.equal(still.body.title, 'Bills not paid in full');
    // its own report it changes; kept for administrators it no longer opens it, and still holds it
    assert.equal((await preview(L, { dataset: 'lab_tests', perm: 'admin.view', spec: { columns: ['order_no'] } })).status, 200, 'a preview is read by the right of its builder, whoever the report is meant for');
    const narrowed = await request(L, `/report-builder/reports/${lb.body.id}`, { title: 'Tests waiting for release (built)', group_name: 'Laboratory', dataset: 'lab_tests', perm: 'admin.view', spec: { columns: ['order_no', 'stage'] } }, 'PUT');
    assert.equal(narrowed.status, 200); assert.equal(narrowed.body.perm, 'admin.view');
    assert.equal((await run(L, lb.body.report_id)).status, 403, 'kept for administrators: the laboratory no longer opens it');
    const held = (await api(L, '/report-builder/reports')).reports.find((r) => r.id === lb.body.id);
    assert.ok(held && held.may_edit === true && held.may_open === false, 'and still holds it in the builder');
    assert.equal((await request(L, '/report-builder/reports', { title: 'Lab values for reception', dataset: 'lab_values', perm: 'reports.reception', spec: { columns: ['order_no'] } })).body.error, 'report_right_invalid', 'a builder gives a report to no wider circle than an administrator could');
    // the right to build alone shows nothing: a login that reads no report has nothing to build from
    await api(A, '/admin/roles/hr', { perms: [...perms('hr'), 'report_builder.write'], reason: 'Report builder test' }, 'PUT');
    const hm = await api(H, '/report-builder/meta');
    assert.ok(hm.can_edit === true && hm.datasets.length === 0, 'HR with the right to build is offered nothing');
    assert.equal((await build(H, draft)).body.error, 'report_dataset_forbidden'); assert.equal((await preview(H, draft)).body.error, 'report_dataset_forbidden');
    assert.equal((await api(H, '/report-builder/reports')).reports.length, 0, 'and sees no built report');
    // the right taken back: the builder closes again
    for (const role of ['lab', 'hr']) await api(A, `/admin/roles/${role}/reset`, {});
    for (const [who, tk] of [['laboratory', L], ['HR', H]]) { assert.equal((await request(tk, '/report-builder/meta')).status, 403, `${who}: the builder is closed again`); assert.equal((await build(tk, draft)).status, 403); }
    assert.equal((await run(L, labBuilt.report_id)).status, 200, 'the laboratory still reads its reports');
  });

  await check('a report of the system is changed without code, and restored as written', async () => {
    const id = 'collections_mode', path = `/report-builder/system/${id}`;
    const listed = (await api(A, '/report-builder/system')).reports;
    assert.ok(listed.length > 40 && listed.every((r) => r.tailored === false && r.active === 1), 'every report of the system is offered, none changed yet');
    assert.ok(!listed.some((r) => /^list_|^custom_/.test(r.id)), 'neither a hidden list nor a built report is among them');
    const d = await api(A, path);
    assert.deepEqual(d.columns.map((c) => c.key), ['label', 'receipts', 'received', 'refunded', 'net'], 'its columns, read from the report itself');
    assert.ok(d.may_edit && !d.dash && d.rights[0][0] === '' && d.rights.some(([k]) => k === 'admin.view'), 'who may open it: as written, or a narrower circle');
    const was = (await run(A, id)).body;
    const changed = await api(A, path, { title: 'Receipts by mode (changed)', group_name: 'Finance', perm: 'admin.view', reason: 'Report builder test',
      columns: [{ key: 'net', label: 'Net taken' }, { key: 'label' }, { key: 'receipts', hide: true }], filters_off: ['segment', 'doctor'] }, 'PUT');
    assert.ok(changed.tailoring && changed.tailoring.title === 'Receipts by mode (changed)' && changed.tailoring.perm === 'admin.view');
    const now = (await run(A, id)).body;
    assert.equal(now.title, 'Receipts by mode (changed)'); assert.equal(now.group, 'Finance');
    assert.deepEqual(now.columns.map((c) => `${c.key}:${c.label}`), ['net:Net taken', 'label:Mode', 'received:Received', 'refunded:Refunded'], 'its columns in the order and under the headings chosen, one left out');
    assert.equal(now.rows.length, was.rows.length); same(now.totals.net, was.totals.net, 'a changed report adds up to what it did'); agreed++;
    assert.deepEqual(now.filters, ['range', 'category', 'mode'], 'its reader is spared two filters');
    const inMenu = (await api(A, '/reports/catalog')).reports.find((r) => r.id === id);
    assert.ok(inMenu && inMenu.title === 'Receipts by mode (changed)' && inMenu.group === 'Finance' && inMenu.may_tailor === true, 'the report centre shows it as changed, with "Edit this report"');
    assert.equal((await run(AC, id)).status, 403, 'kept for administrators: accounts may no longer open it');
    assert.ok(!(await api(AC, '/reports/catalog')).reports.some((r) => r.id === id), 'nor see it in its menu');
    assert.equal((await run(O, id)).status, 200, 'a login that looks at administration still reads it');
    const sys = (await api(A, '/report-builder/system')).reports.find((r) => r.id === id);
    assert.ok(sys.tailored && sys.title !== sys.written_title && sys.changes.join() === 'name,place in the menu,readers,columns,filters' && sys.right_label === 'Administrators only' && sys.updated_by_name, `the list says what was changed — ${JSON.stringify(sys)}`);
    // what is not offered is refused
    const no = async (body, code, what) => { const r = await request(A, path, body, 'PUT'); assert.equal(r.status, 400, what); assert.equal(r.body.error, code, what); };
    await no({ columns: [{ key: 'sql' }] }, 'report_field_unknown', 'a column the report does not draw');
    await no({ columns: [{ key: 'net' }, { key: 'net' }] }, 'report_field_twice', 'a column twice');
    await no({ columns: ['label', 'receipts', 'received', 'refunded', 'net'].map((key) => ({ key, hide: true })) }, 'report_columns_required', 'every column left out');
    await no({ columns: [{ key: 'net', label: 'x'.repeat(41) }] }, 'report_heading_invalid', 'a heading too long');
    await no({ filters_off: ['range'] }, 'report_filter_invalid', 'the period cannot be taken away');
    await no({ filters_off: ['store'] }, 'report_filter_invalid', 'nor a filter the report does not have');
    await no({ perm: 'reports.reception' }, 'report_right_invalid', 'a report is not given to a wider or other circle');
    await no({ title: 'ab' }, 'report_title_invalid', 'a name too short');
    const twin = await request(A, path, { title: 'Revenue by department' }, 'PUT');
    assert.equal(twin.status, 409, 'the name of another report of the system'); assert.equal(twin.body.error, 'report_title_taken');
    assert.equal((await request(A, path, { title: dues.title }, 'PUT')).body.error, 'report_title_taken', 'or of a built report');
    assert.equal((await build(A, { title: 'Receipts by mode (changed)', dataset: 'bills', spec: { columns: ['bill_no'] } })).body.error, 'report_title_taken', 'a built report cannot take the new name of a report of the system');
    assert.equal((await request(A, '/report-builder/system/list_payer_open', { title: 'A hidden list' }, 'PUT')).status, 404, 'a list behind a figure is not a report to change');
    // switched off: out of every menu, and cannot be opened; on again
    assert.equal((await api(A, `${path}/active`, { active: false })).tailoring.active, 0);
    assert.ok(!(await api(A, '/reports/catalog')).reports.some((r) => r.id === id), 'switched off: out of the menu');
    assert.equal((await run(A, id)).status, 404, 'and it cannot be opened');
    assert.equal((await api(A, `${path}/active`, { active: true })).tailoring.active, 1);
    assert.equal((await run(A, id)).status, 200, 'switched on again');
    // a report whose list a dashboard figure opens keeps its readers and stays on; its name may change
    const dash = await request(A, '/report-builder/system/rec_op/active', { active: false });
    assert.equal(dash.status, 400); assert.equal(dash.body.error, 'report_needed_by_dashboard', 'a dashboard list cannot be switched off');
    assert.equal((await request(A, '/report-builder/system/rec_op', { perm: 'admin.view' }, 'PUT')).body.error, 'report_needed_by_dashboard', 'nor given to fewer readers');
    await api(A, '/report-builder/system/rec_op', { title: 'OP visits (changed)' }, 'PUT');
    assert.equal((await run(R, 'rec_op')).body.title, 'OP visits (changed)', 'its new name reaches the desk');
    await api(A, '/report-builder/system/rec_op', undefined, 'DELETE');
    // who may change one: a login that builds and reads it
    for (const [who, tk] of [['the laboratory', L], ['the pharmacy', P], ['accounts', AC], ['HR', H]]) assert.equal((await request(tk, path, { title: 'Not theirs' }, 'PUT')).status, 403, `${who}: may not change a report of the system`);
    assert.equal((await request(O, path, { title: 'Not theirs' }, 'PUT')).status, 403, 'the owner looks and does not change');
    const mis = await api(M, '/report-builder/system/pharm_purchase', { title: 'Purchase register (changed)', columns: [], reason: 'Report builder test' }, 'PUT');
    assert.equal(mis.tailoring.title, 'Purchase register (changed)', 'the reports officer changes a pharmacy report');
    assert.equal((await run(P, 'pharm_purchase')).body.title, 'Purchase register (changed)', 'and the pharmacy reads it so');
    await api(M, '/report-builder/system/pharm_purchase', undefined, 'DELETE');
    // the audit trail keeps every change with before and after
    const trail = await api(A, '/audit?entity=report_tailoring&limit=50');
    const acts = trail.rows.filter((r) => r.entity_id === id && r.before !== undefined).map((r) => r.action);
    for (const a of ['report_builder.tailor', 'report_builder.tailor_switch_off', 'report_builder.tailor_switch_on']) assert.ok(acts.includes(a), `the audit trail holds ${a} — ${acts.join(', ')}`);
    // restored: as it was written
    await api(A, path, undefined, 'DELETE');
    const back = (await run(A, id)).body;
    assert.equal(back.title, was.title); assert.deepEqual(back.columns.map((c) => c.key), was.columns.map((c) => c.key)); assert.deepEqual(back.filters, was.filters, 'restored as written');
    assert.equal((await run(AC, id)).status, 200, 'and accounts reads it again');
    assert.ok((await api(A, '/report-builder/system')).reports.every((r) => !r.tailored), 'nothing is left changed');
    assert.ok((await api(A, '/audit?entity=report_tailoring&limit=50')).rows.filter((r) => r.entity_id === id).map((r) => r.action).includes('report_builder.tailor_restore'), 'the restore is in the audit trail');
  });

  await check('what is not offered is refused; what is typed is only text', async () => {
    const no = async (what, definition, code) => { const r = await preview(A, definition); assert.equal(r.status, 400, `${what} → ${r.status}`); assert.equal(r.body.error, code, what); };
    await no('an unknown data set', { dataset: 'bills; DROP TABLE bills', spec: { columns: ['bill_no'] } }, 'report_dataset_unknown');
    await no('no data set', { spec: { columns: ['bill_no'] } }, 'report_dataset_unknown');
    await no('an unknown column', { dataset: 'bills', spec: { columns: ['bill_no, (SELECT password_hash FROM users)'] } }, 'report_field_unknown');
    await no('no column', { dataset: 'bills', spec: { columns: [] } }, 'report_columns_required');
    await no('a group that cannot be grouped', { dataset: 'bills', spec: { group: ['total'] } }, 'report_group_invalid');
    await no('three groups', { dataset: 'bills', spec: { group: ['doctor', 'month', 'status'] } }, 'report_too_many_choices');
    await no('a sum of words', { dataset: 'bills', spec: { group: ['doctor'], measures: ['patient'] } }, 'report_measure_invalid');
    await no('a sum of a rate', { dataset: 'pharmacy_lines', spec: { group: ['item'], measures: ['rate'] } }, 'report_measure_invalid');
    await no('a condition the column has not', { dataset: 'bills', spec: { columns: ['bill_no'], where: [{ field: 'balance', op: 'contains', value: '1' }] } }, 'report_condition_invalid');
    await no('a condition on an unknown column', { dataset: 'bills', spec: { columns: ['bill_no'], where: [{ field: 'password_hash', op: 'is', values: ['x'] }] } }, 'report_field_unknown');
    await no('a condition without a value', { dataset: 'bills', spec: { columns: ['bill_no'], where: [{ field: 'balance', op: 'gt', value: 'abc' }] } }, 'report_condition_value_required');
    await no('a choice without a value', { dataset: 'bills', spec: { columns: ['bill_no'], where: [{ field: 'bill_type', op: 'is', values: [] }] } }, 'report_condition_value_required');
    await no('a filter the data set has not', { dataset: 'bills', spec: { columns: ['bill_no'], filters: ['store'] } }, 'report_filter_invalid');
    await no('a right that is not offered', { dataset: 'bills', perm: '*', spec: { columns: ['bill_no'] } }, 'report_right_invalid');
    await no('an order by a column not shown', { dataset: 'bills', spec: { columns: ['bill_no'], sort: { field: 'total' } } }, 'report_sort_invalid');
    await no('too long a list', { dataset: 'bills', spec: { columns: ['bill_no'], limit: 999999 } }, 'report_limit_invalid');
    await no('a list of nothing', { dataset: 'bills', spec: { columns: ['bill_no'], limit: 0 } }, 'report_limit_invalid');
    for (const title of ['', 'x', 'y'.repeat(81)]) assert.equal((await build(A, { title, dataset: 'bills', spec: { columns: ['bill_no'] } })).body.error, 'report_title_invalid', `a name of ${title.length} letters`);
    // quotes and SQL words are text: no line matches them, and the bills are all still there
    const count = async () => (await api(A, '/report-builder/preview', { definition: { dataset: 'bills', spec: { columns: ['bill_no'] } }, query: today })).rows.length;
    const before = await count();
    const hostile = await preview(A, { dataset: 'bills', spec: { columns: ['bill_no', 'patient'], where: [{ field: 'patient', op: 'contains', value: "x'; DELETE FROM bills; --" }, { field: 'doctor', op: 'is', values: ["' OR '1'='1"] }] } }, { ...today, patient: "'; DROP TABLE bills; --", doctor_id: '1 OR 1=1', x_ga: "' OR 1=1 --" });
    assert.equal(hostile.status, 200); assert.equal(hostile.body.rows.length, 0, 'no line matches such words');
    const named = await keep({ title: "Robert'); DROP TABLE custom_reports;--", group_name: '<script>alert(1)</script>', dataset: 'bills', spec: { columns: ['bill_no'], where: [{ field: 'patient', op: 'is_not', values: ['"; DELETE FROM payments; --'] }] } });
    const namedOut = (await run(A, named.report_id)).body;
    assert.equal(namedOut.rows.length, before, 'a report named in such words runs, and every bill is still there');
    assert.match(namedOut.file, /^[a-z0-9-]+$/, 'and its files get a plain name');
    assert.equal(await count(), before);
    assert.ok((await api(A, '/report-builder/reports')).reports.length >= 5, 'and so is every built report');
    for (const id of ['custom_999999', 'custom_0', 'custom_1%20OR%201=1', 'custom_-1', 'custom_1e3']) assert.equal((await request(A, `/reports/run/${id}?${qs(today)}`)).status, 404, `${id} is no report`);
  });

  await check('a change, a switch-off and a removal — each in the audit trail with before and after', async () => {
    const id = dues.id, rid = dues.report_id;
    const changed = await request(A, `/report-builder/reports/${id}`, { title: 'OP dues (built)', dataset: 'bills', spec: { columns: ['bill_no', 'patient', 'balance'], where: [{ field: 'balance', op: 'gt', value: 0 }] } }, 'PUT');
    assert.equal(changed.status, 200); assert.equal(changed.body.title, 'OP dues (built)');
    const after = (await run(R, rid)).body;
    assert.deepEqual(after.columns.map((c) => c.key), ['bill_no', 'patient', 'balance'], 'the changed report has its new columns');
    assert.deepEqual(after.filters, ['range'], 'and no longer the boxes that were taken away');
    for (const [who, tk] of [['owner', O], ['reception', R], ['pharmacy', P]]) {
      assert.equal((await request(tk, `/report-builder/reports/${id}`, { title: 'Taken over', dataset: 'bills', spec: { columns: ['bill_no'] } }, 'PUT')).status, 403, `${who}: cannot change it`);
      assert.equal((await request(tk, `/report-builder/reports/${id}/active`, { active: false })).status, 403, `${who}: cannot switch it off`);
      assert.equal((await request(tk, `/report-builder/reports/${id}`, undefined, 'DELETE')).status, 403, `${who}: cannot remove it`);
    }
    assert.equal((await api(A, `/report-builder/reports/${id}/active`, { active: false })).active, 0);
    assert.equal((await run(R, rid)).status, 404, 'switched off: it cannot be run');
    assert.ok(!(await api(R, '/reports/catalog')).reports.some((r) => r.id === rid), 'and it has left the menu');
    assert.ok((await api(A, '/report-builder/reports')).reports.some((r) => r.id === id && r.active === 0 && r.may_open === false), 'the builder still holds it, switched off');
    assert.equal((await api(A, `/report-builder/reports/${id}/active`, { active: true })).active, 1);
    assert.equal((await run(R, rid)).status, 200, 'switched on again');
    assert.equal((await request(A, `/report-builder/reports/${id}`, undefined, 'DELETE')).status, 200);
    assert.equal((await run(A, rid)).status, 404, 'a removed report is gone');
    assert.equal((await request(A, `/report-builder/reports/${id}`, undefined, 'DELETE')).status, 404);
    assert.equal((await request(A, `/report-builder/reports/${id}`, { title: 'Back again', dataset: 'bills', spec: { columns: ['bill_no'] } }, 'PUT')).status, 404);
    const trail = await api(A, `/audit?entity=custom_reports&entity_id=${id}&limit=50`);
    const rows = Array.isArray(trail) ? trail : trail.rows || trail.items || [];
    const acts = rows.map((r) => r.action);
    for (const a of ['report_builder.create', 'report_builder.update', 'report_builder.switch_off', 'report_builder.switch_on', 'report_builder.remove']) assert.ok(acts.includes(a), `${a} is in the audit trail (${acts.join(', ')})`);
    const upd = rows.find((r) => r.action === 'report_builder.update');
    assert.ok(JSON.stringify(upd).includes('Bills not paid in full') && JSON.stringify(upd).includes('OP dues (built)'), 'the change is kept with what it was and what it became');
    // the other built reports go the same way, so nothing of the test is left in a menu
    for (const n of made.filter((x) => x !== id)) assert.equal((await request(A, `/report-builder/reports/${n}`, undefined, 'DELETE')).status, 200);
    // what is left are the scan reports that came ready: a hospital removes them like any other built report
    const left = (await api(A, '/report-builder/reports')).reports;
    assert.ok(left.length === 4 && left.every((r) => r.dataset === 'scans'), `only the ready scan reports are left — ${left.map((r) => r.title).join(', ')}`);
    for (const r of left) assert.equal((await request(A, `/report-builder/reports/${r.id}`, undefined, 'DELETE')).status, 200);
    assert.equal((await api(A, '/report-builder/reports')).reports.length, 0);
    assert.ok(!(await api(A, '/reports/catalog')).reports.some((r) => r.custom), 'no built report is left in the menu');
  });

  await check('a new start does not bring back the ready reports a hospital removed', async () => {
    await stop(); await start();
    const again = await login('admin', 'surely');
    assert.equal((await api(again, '/report-builder/reports')).reports.length, 0, 'they are written once, at the first start after the upgrade');
  });
} catch (e) { failures.push('test run stopped: ' + (e.stack || e.message)); } finally {
  await stop().catch(() => {});
  await wait(300);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* temp folder still locked */ }
}
if (failures.length) { console.log(failures.join('\n')); console.log(`FAIL report builder: ${checks - failures.length} of ${checks} checks`); process.exit(1); }
console.log(`PASS report builder: who may build (administrator, reports officer, a desk for itself), every data set of reception, laboratory, scans and X-ray, pharmacy and accounts, built lists and summaries, ${agreed} figures equal the report or the list behind them, refusals, audit — ${checks} checks`);
