/**
 * A line opens what is behind it (server/report-open.js, server/report-lists.js, server/open-line.js):
 *  - every report runs, and every list a line names runs
 *  - what a line asks its list for arrives whole: no empty value and never the word "all" (the browser's query builder drops both)
 *  - the list behind a figure adds up to the figure; a figure of nothing opens nothing
 *  - a line that names a bill, a receipt or a patient opens that record, and only for a login that may open it
 *  - a list opened from a line is kept to what the login may see: a one-desk login reads its own desk, a login without reports reads none
 *  - a code on a screen (patient id, bill, receipt, IP number, visit, voucher) is resolved by right, never for a caller without a login
 * Runs on a disposable surelyhms-test-* database only.
 *   node tools/report-open-test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'surelyhms-test-'));
const port = process.env.HMS_TEST_PORT_OPEN || '4387';
let server, output = '', checks = 0, agreed = 0;
const failures = [];
const check = async (label, fn) => { checks++; try { await fn(); } catch (e) { failures.push(`${label}: ${e.message}`); } };
const r2 = (v) => Math.round((+v || 0) * 100) / 100;

/** The lists that are opened from a line and are not in the menu. */
const HIDDEN = ['list_revenue', 'list_bills', 'list_payer_open', 'list_money', 'list_pharmacy_lines', 'list_stock_moves', 'list_journal', 'list_prescriptions'];
/** The history of a medicine or of an account is worth opening even when the figure of the period is nothing. */
const HISTORY = ['list_stock_moves', 'ledger'];
/**
 * A figure and the list that must add up to it:
 * [report, figure column, cell (null = the line itself), column of the list to add up ('#' = count its lines, '-x' = minus x, 'a|b' = the first of these the list has)]
 */
const SUMS = [
  ['revenue_department', 'net', null, 'net'], ['revenue_category', 'gross', null, 'gross'], ['collections_mode', 'net', null, 'net'], ['doctor_revenue', 'revenue', null, 'gross'],
  ['daily_trend', 'revenue', null, 'net'], ['daily_trend', 'collected', 'collected', 'net'], ['daily_trend', 'expense', 'expense', 'amount'], ['expense_category', 'amount', null, 'amount'],
  ['patient_category', 'billed', null, 'total'], ['patient_category', 'bills', null, '#'], ['op_ip_stats', 'op', 'op', '#'], ['op_ip_stats', 'op_new', 'op_new', '#'], ['op_ip_stats', 'op_followup', 'op_followup', '#'],
  ['op_ip_stats', 'er', 'er', '#'], ['op_ip_stats', 'admissions', 'admissions', '#'], ['op_ip_stats', 'discharges', 'discharges', '#'],
  ['mode_reconciliation', 'collected', null, 'net'], ['receivables_summary', 'balance', null, 'open'],
  ['pharm_daily', 'net', null, 'amount'], ['pharm_daily', 'op', 'op', 'amount'], ['pharm_daily', 'ip', 'ip', 'amount'], ['pharm_daily', 'returns', 'returns', '-amount'],
  ['pharm_medicine_sales', 'net', null, 'amount'], ['pharm_generic_sales', 'net', null, 'amount'], ['pharm_brand_sales', 'net', null, 'amount'], ['pharm_dept_sales', 'net', null, 'amount'], ['pharm_patient', 'net', null, 'amount'],
  ['pharm_ip_consumption', 'amount', null, 'amount'], ['pharm_payment_mode', 'amount', null, 'net|balance|outstanding'], ['pharm_fast', 'value', null, 'amount'], ['pharm_fast', 'qty', null, 'qty'], ['pharm_margin', 'qty', null, 'qty'],
  ['pharm_supplier_purchase', 'total', null, 'total'], ['pharm_supplier_purchase', 'grns', null, '#'], ['pharm_supplier_outstanding', 'open_grns', null, '#'], ['pharm_valuation', 'cost', null, 'value'], ['pharm_valuation', 'batches', null, '#'],
  ['pharmacy_company_summary', 'products', null, '#'],
  ['rec_doctor_op', 'visits', null, '#'], ['rec_doctor_op', 'new_visits', 'new_visits', '#'], ['rec_doctor_op', 'followups', 'followups', '#'], ['rec_doctor_op', 'paid', 'paid', '#'], ['rec_doctor_op', 'free', 'free', '#'],
  ['rec_dept_op', 'visits', null, '#'], ['rec_category', 'visits', null, '#'], ['ops_dept_patients', 'visits', null, '#'],
  ['rec_discharge_category_list', 'billed', null, 'total'], ['rec_discharge_category_list', 'bills', null, '#'], ['rec_discharge_category_summary', 'billed', null, 'total'], ['rec_discharge_category_summary', 'due', null, 'balance'],
  ['rec_payment_mode', 'amount', null, 'net'], ['pay_cash', 'gross', null, 'gross'], ['pay_cash', 'bills', null, '#'], ['pay_insurance', 'gross', null, 'gross'], ['rec_insurance', 'collected', null, 'paid'],
  ['category_wise', 'amount', null, 'amount'], ['category_wise', 'qty', null, 'qty'], ['doctor_wise', 'total', null, 'amount'],
  ['exe_daily_summary', 'billed', null, 'total'], ['exe_daily_summary', 'revenue', 'revenue', 'net'], ['exe_daily_summary', 'collected', 'collected', 'net'], ['exe_daily_summary', 'refunds', 'refunds', 'refunded'],
  ['exe_daily_summary', 'expense', 'expense', 'amount'], ['exe_daily_summary', 'due', 'due', 'balance'], ['exe_daily_summary', 'op', 'op', '#'], ['exe_daily_summary', 'admissions', 'admissions', '#'],
  ['exe_revenue', 'net', null, 'net'], ['fin_revenue', 'gross', null, 'gross'], ['exe_departments', 'net', null, 'net'], ['revenue_today_departments', 'net', null, 'net'],
  ['exe_collection', 'net', null, 'net'], ['exe_collection', 'cash', 'cash', 'net'], ['exe_collection', 'upi', 'upi', 'net'], ['exe_collection', 'card', 'card', 'net'], ['exe_collection', 'bank', 'bank', 'net'], ['exe_collection', 'other', 'other', 'net'],
  ['exe_collection', 'refunded', 'refunded', 'refunded'], ['exe_expense', 'amount', null, 'amount'], ['exe_outstanding', 'outstanding', null, 'open'], ['fin_receivables', 'outstanding', null, 'open'],
  ['exe_monthly', 'billed', null, 'billed'], ['exe_monthly', 'collected', null, 'collected'],
  ['ops_occupancy', 'occupied', null, '#'], ['ops_los', 'discharged', null, '#'], ['ops_doctor_activity', 'op', null, '#'], ['ops_doctor_activity', 'admissions', 'admissions', '#'],
  ['att_department', 'staff', null, '#'], ['doctor_collection_reconciliation', 'billed', null, 'total'], ['doctor_collection_reconciliation', 'bills', null, '#'],
  ['doctor_department_matrix', 'total', null, 'net'], ['doctor_department_matrix', 'OP', 'OP', 'net'], ['doctor_department_matrix', 'IP', 'IP', 'net'], ['doctor_department_matrix', 'AGS', 'AGS', 'net'], ['doctor_department_matrix', 'LAB', 'LAB', 'net'],
  ['doctor_department_matrix', 'PHAR', 'PHAR', 'net'], ['doctor_department_matrix', 'OTHER', 'OTHER', 'net'], ['referral_analytics', 'revenue', null, 'proceeds'],
  ['cash_closing_reception', 'total', null, 'received'], ['cash_closing_reception', 'returns', 'returns', 'refunded'], ['cash_closing_reception', 'cash', 'cash', 'received'], ['cash_closing_reception', 'upi', 'upi', 'received'],
  ['cash_closing_reception', 'card', 'card', 'received'], ['cash_closing_reception', 'online', 'online', 'received'], ['cash_closing_pharmacy', 'total', null, 'received'],
  ['expense_head_summary', 'amount', null, 'amount'], ['trial_balance', 'debit', null, 'debit'], ['gst_summary', 'debit', null, 'debit'],
];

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
  const key = () => 'open-' + Date.now() + '-' + Math.random().toString(36).slice(2, 12);
  const now = new Date(), day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const today = { preset: 'custom', from: day, to: day };
  /** The query string as the browser builds it (client/src/api.js qs): an empty value and the word "all" are not sent. */
  const qs = (o) => { const u = new URLSearchParams(); for (const [k, v] of Object.entries(o || {})) { if (v === undefined || v === null || v === '' || v === 'all') continue; u.set(k, v); } return u.toString(); };
  const run = (tk, id, query = today) => request(tk, `/reports/run/${id}?${qs(query)}`);
  const plain = (out) => (out.rows || []).filter((r) => r._head === undefined && !r.bold);

  /* ---- a small day at the hospital: OP bills paid and unpaid, tests, a stay with an advance and a refund, a medicine sale, an expense */
  const A = await login('admin', 'surely');
  await api(A, '/admin/operating-mode', { mode: 'hybrid', reason: 'Report lines test', confirm: true });
  const meta = await api(A, '/meta');
  const dept = (code) => meta.departments.find((d) => d.code === code);
  const svc = (code) => meta.services.find((s) => s.code === code);
  const doc = meta.doctors.find((d) => d.role === 'doctor') || meta.doctors[0];
  // open.desk does the day's work; open.recp is a reception login and nothing more (no insurance desk, so no pharmacy bills)
  for (const [username, name, role, code] of [['open.desk', 'Lines Desk', 'front_office', 'RECP'], ['open.recp', 'Lines Reception', 'reception', 'RECP'], ['open.lab', 'Lines Lab', 'lab', 'LAB'], ['open.pharm', 'Lines Pharmacy', 'pharmacy', 'PHAR']])
    await api(A, '/admin/users', { username, password: 'open-test-1', name, role, department_id: (dept(code) || dept('RECP')).id, designation: 'Test' });
  const R = await login('open.desk', 'open-test-1'), Rc = await login('open.recp', 'open-test-1'), L = await login('open.lab', 'open-test-1'), P = await login('open.pharm', 'open-test-1');
  const ts = String(Date.now()).slice(-7);
  const patient = async (n) => api(R, '/patients', { name: `Lines Patient ${n} ${ts}`, gender: 'Male', age_years: 30 + n, mobile: `9${n}${ts.padStart(8, '3')}`, address: 'Srikalahasti' });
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
  const adm = await api(A, '/ipd/admissions', { patient_id: p2.id, bed_id: beds.beds.find((b) => b.status === 'vacant').id, consultant_id: doc.id, diagnosis: 'Report lines test stay' });
  const mon = (await api(A, '/ipd/charge-catalog')).find((c) => c.code === 'IPC-MON');
  await api(A, `/ipd/admissions/${adm.id}/charges`, { service_id: mon.id });
  const stay = await api(A, `/ipd/admissions/${adm.id}/charges`);
  await api(R, `/bills/${stay.bill.id}/settle`, { request_key: key(), lines: [{ mode: 'cash', amount: stay.bill.total + 500 }] });   // an advance above the bill so far
  await api(R, '/refunds', { bill_id: stay.bill.id, amount: 200, mode: 'cash', excess: true });
  const stock = await api(A, '/pharmacy/stock?location=OP');
  const batch = (stock.rows || stock.batches || []).find((b) => b.qty > 3 && b.expiry > day && b.location === 'OP');
  assert.ok(batch, 'the test hospital has medicine stock at the OP pharmacy');
  const sale = await api(P, '/pharmacy/dispense', { patient_id: p1.id, rx_note: 'Paper prescription', items: [{ medicine_id: batch.medicine_id, batch_id: batch.id, qty: 2 }], mode: 'cash' });
  const expense = await api(A, '/finance/expenses', { head: 'Stationery', vendor: 'Lines test vendor', amount: 150 });
  await api(A, `/finance/expenses/${expense.id}`, { status: 'approved' }, 'PATCH');
  await api(A, `/finance/expenses/${expense.id}`, { status: 'paid' }, 'PATCH');

  /* ---- every report, as the administrator */
  const cat = await api(A, '/reports/catalog');
  const known = new Set([...cat.reports.map((r) => r.id), ...HIDDEN]);
  const results = new Map();
  await check('every report and every hidden list runs', async () => {
    assert.ok(cat.reports.length > 100, `only ${cat.reports.length} reports in the menu`);
    for (const id of HIDDEN) assert.ok(!cat.reports.some((r) => r.id === id), `${id} is a list behind a line; it does not belong in the menu`);
    for (const id of known) {
      const out = await run(A, id);
      assert.equal(out.status, 200, `${id} → ${out.status} ${JSON.stringify(out.body).slice(0, 200)}`);
      assert.ok(Array.isArray(out.body.columns) && Array.isArray(out.body.rows), `${id}: columns and rows`);
      results.set(id, out.body);
    }
    for (const id of HIDDEN) assert.equal(results.get(id).hidden, true, `${id} says it is a list behind a line`);
  });

  /** Every list a line of this result names: [target, where it was named]. */
  const targetsOf = (out) => {
    const list = [];
    for (const t of [out, ...(out.blocks || [])]) for (const row of t.rows || []) {
      const o = row._open; if (!o) continue;
      if (o.list) list.push([o.list, 'line']);
      for (const [k, c] of Object.entries(o.cells || {})) if (c?.list) list.push([c.list, k]);
    }
    return list;
  };

  await check('what a line asks its list for is a report this login has, with a title, and nothing the browser would drop', async () => {
    let seen = 0;
    for (const [id, out] of results) for (const [t, where] of targetsOf(out)) {
      seen++;
      assert.ok(known.has(t.id), `${id} (${where}) names the list ${t.id}, which does not exist`);
      assert.ok(t.title && String(t.title).trim(), `${id} (${where}) → ${t.id}: a list without a title`);
      assert.ok(t.query && typeof t.query === 'object' && !Array.isArray(t.query), `${id} (${where}) → ${t.id}: no query`);
      for (const [k, v] of Object.entries(t.query)) {
        assert.ok(['string', 'number'].includes(typeof v), `${id} (${where}) → ${t.id}: ${k} is ${JSON.stringify(v)}`);
        assert.ok(String(v) !== '' && String(v) !== 'all', `${id} (${where}) → ${t.id}: ${k}=${JSON.stringify(v)} is dropped by the browser`);
        assert.ok(String(v).length <= 160, `${id} (${where}) → ${t.id}: ${k} is too long to keep in the address`);
      }
      // a list of a period carries the dates of its line (a list of what is in stock now has no period)
      if (['preset', 'from', 'to'].some((k) => k in t.query)) assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(String(t.query.to || '')) && t.query.preset === 'custom', `${id} (${where}) → ${t.id}: the period of the line is not carried (${JSON.stringify(t.query)})`);
      else assert.ok(Object.keys(t.query).length > 0, `${id} (${where}) → ${t.id}: neither a period nor anything to narrow the list to`);
    }
    assert.ok(seen > 60, `only ${seen} lines name a list`);
    assert.ok(results.get('category_wise').opens && results.get('collections_mode').opens, 'a report whose lines open something says so (opens)');
  });

  await check('a figure of nothing opens nothing', async () => {
    for (const [id, out] of results) {
      const figures = (out.columns || []).filter((c) => ['money', 'number'].includes(c.type) && !['sno', 'sl'].includes(c.key)).map((c) => c.key);
      for (const row of plain(out)) {
        const o = row._open; if (!o) continue;
        if (o.list && figures.length && figures.every((k) => !+row[k])) assert.ok(HISTORY.includes(o.list.id), `${id}: a line with no figure opens ${o.list.id}`);
        for (const k of Object.keys(o.cells || {})) if (figures.includes(k)) assert.ok(+row[k], `${id}: the figure ${k} is nothing and still opens a list`);
      }
    }
    // a month of days: only the days with something behind them open
    const month = (await api(A, `/reports/run/exe_daily_summary?preset=30d`));
    const empty = plain(month).filter((r) => !+r.billed && !+r.collected && !+r.revenue && !+r.op && !+r.expense && !+r.refunds && !+r.due && !+r.admissions);
    assert.ok(empty.length > 5, 'the month has days without work');
    for (const r of empty) assert.ok(!r._open?.list, `an empty day (${r.d}) opens a list`);
    assert.ok(plain(month).some((r) => r._open?.list), 'the day with work opens its list');
  });

  await check('the list behind a figure adds up to the figure', async () => {
    const wrong = [];
    for (const [id, fig, cell, sumKey] of SUMS) {
      const out = results.get(id);
      if (!out) { wrong.push(`${id}: the report is gone`); continue; }
      for (const row of plain(out).filter((r) => +r[fig]).slice(0, 3)) {
        const t = cell ? row._open?.cells?.[cell]?.list : row._open?.list;
        if (!t) { wrong.push(`${id}.${fig}${cell ? ` [${cell}]` : ''} = ${row[fig]}: the line names no list`); continue; }
        const res = await run(A, t.id, t.query);
        if (res.status !== 200) { wrong.push(`${id}.${fig} → ${t.id}?${qs(t.query)} → ${res.status}`); continue; }
        const lines = plain(res.body);
        const k = sumKey.replace(/^-/, '').split('|').find((c) => lines.some((r) => r[c] !== undefined)) || sumKey.replace(/^-/, '');
        const got = sumKey === '#' ? lines.length : r2(lines.reduce((s, r) => s + (+r[k] || 0), 0)) * (sumKey.startsWith('-') ? -1 : 1);
        if (Math.abs(got - r2(row[fig])) > 0.02) wrong.push(`${id}.${fig}${cell ? ` [${cell}]` : ''} = ${r2(row[fig])}, the list ${t.id} gives ${r2(got)} (${lines.length} lines; ${qs(t.query).slice(0, 140)})`);
        else agreed++;
      }
    }
    assert.equal(wrong.length, 0, `\n  ${wrong.join('\n  ')}`);
    assert.ok(agreed >= 100, `only ${agreed} figures were compared with their list`);
  });

  await check('every list a first line names runs, and a list is not a dead end', async () => {
    let ran = 0;
    for (const [id, out] of results) {
      const first = targetsOf({ rows: (out.rows || []).filter((r) => r._open).slice(0, 2), blocks: [] });
      for (const [t] of first) {
        const res = await run(A, t.id, t.query); ran++;
        assert.equal(res.status, 200, `${id} → ${t.id}?${qs(t.query)} → ${res.status} ${JSON.stringify(res.body).slice(0, 160)}`);
        assert.ok(String(res.body.filters_text || '').length > 0 || !Object.keys(t.query).some((k) => k.startsWith('x_')), `${id} → ${t.id}: the print does not say what the list was narrowed to`);
      }
    }
    assert.ok(ran > 40, `only ${ran} lists were opened`);
    // the lines of the lists themselves lead on: to the bill, the receipt, the patient
    const bills = plain((await run(A, 'list_bills')).body);
    assert.ok(bills.length >= 5 && bills.every((r) => r._open?.bill && r._open?.patient), 'every line of the bills list opens its bill and names its patient');
    const moneyIn = plain((await run(A, 'list_money', { ...today, x_source: 'payers' })).body);
    assert.ok(moneyIn.length >= 4 && moneyIn.filter((r) => r.receipt_no).every((r) => r._open?.receipt), 'every receipt line of the money list opens its receipt');
  });

  /* ---- rights */
  const billNo = (id) => api(A, `/bills/${id}`).then((b) => b.bill_no);
  const opBill = await billNo(paid.id), pharmBill = sale.bill?.bill_no || await billNo(sale.bill_id || sale.bill.id), ipBill = await billNo(stay.bill.id);
  const receipts = plain((await run(A, 'list_money', { ...today, x_source: 'payers' })).body).filter((r) => r.receipt_no);
  const opReceipt = receipts.find((r) => r.bill_no === opBill)?.receipt_no;
  const journal = plain((await run(A, 'list_journal')).body);
  const voucher = journal.find((r) => r.voucher_no)?.voucher_no;
  const stayRow = (await api(A, `/ipd/admissions/${adm.id}`));
  const ipNo = stayRow.ip_no || stayRow.admission?.ip_no;
  const visitNo = visit.encounter.encounter_no;
  const resolve = async (tk, codes) => (await api(tk, '/open/resolve', { codes })).found;

  await check('a code on a screen is resolved for the administrator: patient, bill, receipt, stay, visit, voucher', async () => {
    assert.ok(opBill && pharmBill && ipBill && opReceipt && voucher && ipNo && visitNo, `material: ${JSON.stringify({ opBill, pharmBill, ipBill, opReceipt, voucher, ipNo, visitNo })}`);
    const f = await resolve(A, [p1.uhid, opBill, opReceipt, ipNo, visitNo, voucher, 'NOPE-000001', 'x', 12, null, '']);
    assert.deepEqual(f[p1.uhid], { patient: p1.id });
    assert.equal(f[opBill].bill, paid.id); assert.equal(f[opBill].patient, p1.id);
    assert.ok(f[opReceipt].receipt > 0 && f[opReceipt].bill === paid.id && f[opReceipt].patient === p1.id, 'a receipt names itself, its bill and its patient');
    assert.equal(f[ipNo].stay, adm.id); assert.equal(f[ipNo].patient, p2.id);
    assert.equal(f[visitNo].visit, visit.encounter.id);
    assert.ok(f[voucher].voucher > 0);
    assert.equal(f['NOPE-000001'], undefined);
    assert.equal(Object.keys(f).length, 6, 'nothing else is made up');
  });

  await check('a code is resolved by right: a desk sees its own bills, a caller without a login nothing', async () => {
    assert.equal((await request(null, '/open/resolve', { codes: [opBill] })).status, 401);
    const codes = [opBill, pharmBill, ipBill, opReceipt, voucher, ipNo, visitNo, p1.uhid];
    const desk = await resolve(Rc, codes);
    assert.equal(desk[opBill]?.bill, paid.id, 'the reception desk opens a reception bill');
    assert.equal(desk[pharmBill], undefined, 'the reception desk is not offered a pharmacy bill');
    assert.equal(desk[voucher], undefined, 'a desk without the accounts is not offered a voucher');
    assert.deepEqual(desk[p1.uhid], { patient: p1.id });
    const pharm = await resolve(P, codes);
    assert.ok(pharm[pharmBill]?.bill > 0, 'the pharmacy opens a pharmacy bill');
    assert.ok(!pharm[opBill]?.bill, 'the pharmacy is not offered a reception bill');
    assert.ok(!pharm[ipBill]?.bill, 'the pharmacy is not offered an in-patient bill');
    assert.ok(!pharm[ipNo]?.stay, 'the pharmacy is not offered the bill of a stay');
    assert.ok(!pharm[opReceipt]?.receipt, 'the pharmacy is not offered a reception receipt');
    const lab = await resolve(L, codes);
    assert.ok(!lab[opBill]?.bill && !lab[pharmBill]?.bill && !lab[ipNo]?.stay && !lab[voucher], 'the laboratory is offered no bill, no stay bill and no voucher');
    assert.deepEqual(lab[p1.uhid], { patient: p1.id });
    // whatever is offered can be opened, and a bill that is not offered is refused when asked for by hand
    const opensIt = { bill: (t) => `/bills/${t.bill}`, receipt: (t) => `/payments/${t.receipt}/receipt`, patient: (t) => `/patients/${t.patient}`, stay: (t) => `/patients/${t.patient}/stay-account?admission_id=${t.stay}`,
      voucher: (t) => `/accounts/journals/${t.voucher}`, visit: (t) => `/encounters/${t.visit}` };
    for (const [who, tk, found] of [['administrator', A, await resolve(A, codes)], ['reception', Rc, desk], ['pharmacy', P, pharm], ['laboratory', L, lab]])
      for (const [code, t] of Object.entries(found)) for (const kind of Object.keys(opensIt)) {
        if (!t[kind]) continue;
        const res = await request(tk, opensIt[kind](t));
        assert.equal(res.status, 200, `${who}: ${code} is offered as a ${kind} and ${opensIt[kind](t)} answers ${res.status}`);
      }
    assert.notEqual((await request(Rc, `/bills/${sale.bill?.id || sale.bill_id}`)).status, 200, 'the reception desk cannot read a pharmacy bill by hand either');
    assert.notEqual((await request(L, `/bills/${paid.id}`)).status, 200, 'the laboratory cannot read a bill by hand either');
    // more codes than one screen holds are not a way to load the server
    const many = await resolve(A, Array.from({ length: 2000 }, (_, i) => `ZZ-${100000 + i}`).concat(opBill));
    assert.deepEqual(many, {}, 'only the first codes of a long request are read');
  });

  await check('a list behind a line is kept to what the login may see', async () => {
    const lines = (out) => plain(out.body);
    // the reception desk: its own bills and receipts, whatever the line asked for
    const deskBills = await run(R, 'list_bills', { ...today, x_desk: 'pharmacy' });
    assert.equal(deskBills.status, 200);
    assert.ok(lines(deskBills).length >= 4 && lines(deskBills).every((r) => r.bill_type && r.bill_type !== 'PHARM'), 'the reception desk reads reception bills even when asked for the pharmacy');
    assert.match(String(deskBills.body.filters_text || ''), /reception/i, 'the print says which desk was read');
    const deskMoney = await run(R, 'list_money', { ...today, x_desk: 'pharmacy', x_source: 'payers' });
    assert.equal(deskMoney.status, 200);
    assert.ok(lines(deskMoney).length >= 3 && !lines(deskMoney).some((r) => r.bill_no === pharmBill), 'the reception desk does not read pharmacy receipts');
    for (const id of ['list_revenue', 'list_journal', 'list_pharmacy_lines', 'list_stock_moves']) assert.equal((await run(R, id)).status, 403, `${id} stays closed to the reception desk`);
    // the pharmacy: pharmacy bills only
    const pharmBills = await run(P, 'list_bills', { ...today, x_desk: 'reception' });
    assert.equal(pharmBills.status, 200);
    assert.ok(lines(pharmBills).length >= 1 && lines(pharmBills).every((r) => r.bill_type === 'PHARM'), 'the pharmacy reads pharmacy bills even when asked for the reception');
    assert.match(String(pharmBills.body.filters_text || ''), /pharmacy/i, 'the print says which desk was read');
    assert.equal((await run(P, 'list_pharmacy_lines')).status, 200);
    for (const id of ['list_revenue', 'list_journal']) assert.equal((await run(P, id)).status, 403, `${id} stays closed to the pharmacy`);
    // a login without reports
    for (const id of HIDDEN) assert.equal((await run(L, id)).status, 403, `${id} stays closed to the laboratory`);
    // what a line offers is what the login may open: a pharmacy bill is not offered to the reception desk on its own reports
    const deskCat = await run(R, 'category_wise', { ...today, report_type: 'detailed' });
    assert.equal(deskCat.status, 200);
    for (const [t] of targetsOf(deskCat.body)) assert.equal((await run(R, t.id, t.query)).status, 200, `the reception desk is offered ${t.id}, which it may not open`);
    const deskSummary = await run(R, 'category_wise', { ...today, report_type: 'summary' });
    const offered = targetsOf(deskSummary.body);
    assert.ok(offered.length > 0, 'the category lines of the reception desk open their lists');
    for (const [t] of offered.slice(0, 6)) assert.equal((await run(R, t.id, t.query)).status, 200, `the reception desk is offered ${t.id}, which it may not open`);
  });

  /* ---- the pharmacy sales report: the register behind "Sales today (net)" (last, so the day above stays as it was) */
  await check('the pharmacy sales report adds up to the board; a return and an in-patient issue are lines of their own', async () => {
    const near = (a, b, what) => assert.ok(Math.abs((+a || 0) - (+b || 0)) < 0.006, `${what}: ${a} against ${b}`);
    const issue = await api(P, '/pharmacy/dispense', { patient_id: p2.id, admission_id: adm.id, location: 'OP', items: [{ medicine_id: batch.medicine_id, batch_id: batch.id, qty: 1 }] });
    assert.ok(issue.charge_group, 'an issue to an in-patient carries its key');
    const saleBill = await api(A, `/bills/${sale.bill?.id || sale.bill_id}`);
    const soldLine = saleBill.items.find((i) => i.category === 'pharmacy' && i.batch_id);
    await api(P, '/pharmacy/sales-returns', { bill_item_id: soldLine.id, qty: 1, reason: 'Report lines test return', refund_mode: 'cash' });
    const board = await api(P, `/dashboard/role?view=pharmacy&${qs(today)}`);
    const sum = (await run(P, 'pharmacy_sales')).body, det = (await run(P, 'pharmacy_sales', { ...today, report_type: 'detailed' })).body;
    assert.ok(board.kpis.sales > 0 && board.kpis.returns > 0, 'the day has sales and a return');
    for (const [name, out] of [['summary', sum], ['detailed', det]]) {
      near(out.totals.net, board.kpis.sales, `${name}: net amount against the board`);
      near(out.kpis.find((k) => k.label === 'Returns').value, board.kpis.returns, `${name}: returns against the board`);
      for (const r of out.rows) near(r.billed - r.discount + (r.round_off || 0) + r.tax, r.net, `${name}: billed − discount + round off + tax of ${r.bill_no}`);
      near(out.totals.billed - out.totals.discount + (out.totals.round_off || 0) + out.totals.tax, out.totals.net, `${name}: the same on the total`);
    }
    near(det.totals.tax, sum.totals.tax, 'both types carry the same tax');
    assert.equal(det.rows.length, 3, 'detailed: one line an item — sold, issued, taken back');
    assert.equal(sum.rows.length, 3, 'summary: one line a sale');
    // the counter sale, what was taken back from it, and the issue to the in-patient: three lines
    const counter = sum.rows.find((r) => r.bill_no === pharmBill && r.mode !== 'Return'), back = sum.rows.find((r) => r.bill_no === pharmBill && r.mode === 'Return'), ward = sum.rows.find((r) => r.bill_no === ipBill);
    assert.ok(counter && back && ward, 'the sale, the return and the in-patient issue are each a line');
    assert.equal(counter.visit, 'OP'); assert.match(counter.mode, /Cash/, 'the counter sale names how it was paid');
    assert.ok(back.net < 0 && back.tax <= 0, 'a return is in minus');
    assert.equal(ward.visit, 'IP'); assert.equal(ward.file_id, ipNo, 'the in-patient issue names the IP number'); assert.equal(ward.mode, 'IP bill');
    near(ward.net, issue.issued_total, 'the in-patient line is this issue and nothing else of the stay');
    assert.equal(sum.rows[0].company, (await api(A, '/reports/catalog')).companies[0], 'the company is the hospital');
    // what a line opens follows the login: the pharmacy opens its counter bill; the bill of a stay is not offered to it
    assert.ok(counter._open?.bill > 0, 'the pharmacy opens the counter bill from its line');
    assert.ok(!ward._open?.bill && ward._open?.patient > 0, 'the pharmacy is offered the patient, not the bill of the stay');
    const asAdmin = (await run(A, 'pharmacy_sales')).body;
    assert.ok(asAdmin.rows.find((r) => r.bill_no === ipBill)?._open?.bill > 0, 'the administrator opens the bill of the stay from the same line');
    // filters narrow it and the print says so
    const ip = (await run(P, 'pharmacy_sales', { ...today, encounter_type: 'IP' })).body, op = (await run(P, 'pharmacy_sales', { ...today, encounter_type: 'OP' })).body;
    assert.ok(ip.rows.length && ip.rows.every((r) => r.visit === 'IP') && op.rows.length && op.rows.every((r) => r.visit === 'OP'), 'OP and IP apart');
    near(ip.totals.net + op.totals.net, sum.totals.net, 'OP and IP add up to all');
    const store = (await run(P, 'pharmacy_sales', { ...today, store: 'OP', report_type: 'detailed' })).body;
    assert.ok(store.rows.length && store.rows.every((r) => r.store === 'OP'), 'one store');
    assert.match(store.filters_text, /Report type: Detailed/); assert.match(store.filters_text, /Store: OP/);
    assert.equal((await run(P, 'pharmacy_sales', { ...today, company: 'Another company' })).body.rows.length, 0, 'another company has no sales here');
    assert.equal((await run(P, 'pharmacy_sales', { ...today, patient: p2.uhid })).body.rows.length, 1, 'one patient');
    const cat2 = await api(P, '/reports/catalog');
    assert.ok(cat2.stores.includes('OP') && cat2.companies.length === 1, 'the report centre knows the stores and the company');
    // the reception desk and the laboratory do not read pharmacy sales
    for (const [who, tk] of [['reception', Rc], ['laboratory', L]]) assert.equal((await run(tk, 'pharmacy_sales')).status, 403, `${who}: pharmacy sales stay closed`);
  });
} catch (e) { failures.push('test run stopped: ' + (e.stack || e.message)); } finally {
  server?.kill();
  await new Promise((r) => setTimeout(r, 300));
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* temp folder still locked */ }
}
if (failures.length) { console.log(failures.join('\n')); console.log(`FAIL report lines: ${checks - failures.length} of ${checks} checks`); process.exit(1); }
console.log(`PASS report lines: every report and list runs, ${agreed} figures equal the list behind them, nothing opens on nothing, rights of lists and codes — ${checks} checks`);
