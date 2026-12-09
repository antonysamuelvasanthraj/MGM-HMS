/**
 * Reports an administrator builds on a screen (server/report-builder.js, server/routes/report-builder.js):
 *  - only an administrator builds; a login that may look at administration may look and open; a desk has no builder
 *  - every data set runs with its usual and with all its columns, and agrees with the report of the same lines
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
const same = (a, b, what) => assert.ok(Math.abs(r2(a) - r2(b)) < 0.006, `${what}: ${a} is not ${b}`);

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
  for (const [username, name, role, code] of [['build.owner', 'Builder Owner', 'owner', 'ADMIN'], ['build.recp', 'Builder Reception', 'reception', 'RECP'], ['build.lab', 'Builder Lab', 'lab', 'LAB'], ['build.pharm', 'Builder Pharmacy', 'pharmacy', 'PHAR']])
    await api(A, '/admin/users', { username, password: 'build-test-1', name, role, department_id: (dept(code) || dept('RECP')).id, designation: 'Test' });
  const O = await login('build.owner', 'build-test-1'), R = await login('build.recp', 'build-test-1'), L = await login('build.lab', 'build-test-1'), P = await login('build.pharm', 'build-test-1');
  const ts = String(Date.now()).slice(-7);
  const patient = async (n) => api(R, '/patients', { name: `Builder Patient ${n} ${ts}`, gender: n % 2 ? 'Male' : 'Female', age_years: 30 + n, mobile: `9${n}${ts.padStart(8, '4')}`, address: 'Srikalahasti' });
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

  const meta = await api(A, '/report-builder/meta');
  const set = (id) => meta.datasets.find((d) => d.id === id);
  const made = [];   // what this test built, by number
  const keep = async (d) => { const r = await build(A, d); assert.equal(r.status, 200, `${d.title} → ${r.status} ${JSON.stringify(r.body)}`); made.push(r.body.id); return r.body; };

  await check('only an administrator builds; administration may look; a desk has no builder', async () => {
    assert.deepEqual(meta.datasets.map((d) => d.id), ['visits', 'patients', 'admissions', 'bills', 'charges', 'receipts', 'pharmacy_lines', 'stock'], 'the eight data sets');
    assert.equal(meta.can_edit, true);
    assert.ok(!/\bSELECT\b|\bFROM \w+ /.test(JSON.stringify(meta)), 'no SQL leaves the server');
    for (const d of meta.datasets) {
      assert.ok(d.fields.length >= 10 && d.defaults.every((k) => d.fields.some((f) => f.key === k)), `${d.id}: its usual columns are among its fields`);
      assert.ok(d.rights.length === 4 && ['reports.reception', 'reports.pharmacy'].includes(d.rights[0][0]), `${d.id}: its own right first, then the narrower circles`);
    }
    // the owner looks (administration, view only) and may not build
    const om = await api(O, '/report-builder/meta'); assert.equal(om.can_edit, false, 'the owner is told it may only look');
    assert.equal((await request(O, '/report-builder/reports')).status, 200);
    const draft = { title: 'Refused draft', dataset: 'bills', spec: { columns: ['bill_no'] } };
    for (const [who, tk] of [['owner', O], ['reception', R], ['laboratory', L], ['pharmacy', P]]) {
      assert.equal((await preview(tk, draft)).status, 403, `${who}: no preview`);
      assert.equal((await build(tk, draft)).status, 403, `${who}: cannot build`);
    }
    for (const [who, tk] of [['reception', R], ['laboratory', L], ['pharmacy', P]]) {
      assert.equal((await request(tk, '/report-builder/meta')).status, 403, `${who}: the builder is closed`);
      assert.equal((await request(tk, '/report-builder/reports')).status, 403, `${who}: the list of built reports is closed`);
    }
    assert.equal((await request(null, '/report-builder/meta')).status, 401, 'no login, no builder');
    assert.equal((await request(null, '/report-builder/preview', { definition: draft })).status, 401);
  });

  await check('every data set runs, with its usual columns and with all of them', async () => {
    for (const d of meta.datasets) {
      const usual = await preview(A, { dataset: d.id, spec: { columns: d.defaults } });
      const every = await preview(A, { dataset: d.id, spec: { columns: d.fields.map((f) => f.key) } });
      assert.equal(usual.status, 200, `${d.id} → ${usual.status} ${JSON.stringify(usual.body).slice(0, 200)}`);
      assert.equal(every.status, 200, `${d.id}, every column → ${every.status} ${JSON.stringify(every.body).slice(0, 200)}`);
      assert.ok(every.body.rows.length > 0, `${d.id}: the day at the test hospital left lines in it`);
      assert.equal(every.body.columns.length, d.fields.length);
      for (const row of every.body.rows) for (const f of d.fields) {
        assert.notEqual(row[f.key], undefined, `${d.id}.${f.key} is on every line`);
        if (['money', 'number'].includes(f.type)) assert.ok(typeof row[f.key] === 'number' || row[f.key] === '' || row[f.key] === null, `${d.id}.${f.key} is a number (${JSON.stringify(row[f.key])})`);
      }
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
      assert.match(list.subtitle, new RegExp(`Showing only Category: ${row.category.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.`), 'the list says what it shows');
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
    assert.equal((await api(A, '/report-builder/reports')).reports.length, 0);
    assert.ok(!(await api(A, '/reports/catalog')).reports.some((r) => r.custom), 'no built report is left in the menu');
  });
} catch (e) { failures.push('test run stopped: ' + (e.stack || e.message)); } finally {
  server?.kill();
  await new Promise((r) => setTimeout(r, 300));
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* temp folder still locked */ }
}
if (failures.length) { console.log(failures.join('\n')); console.log(`FAIL report builder: ${checks - failures.length} of ${checks} checks`); process.exit(1); }
console.log(`PASS report builder: who may build, every data set, built lists and summaries, ${agreed} figures equal the report or the list behind them, refusals, audit — ${checks} checks`);
