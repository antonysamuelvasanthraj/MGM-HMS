#!/usr/bin/env node
/**
 * The doctor of a charge on a stay (server/line-doctor.js).
 *
 * A charge added to a running stay counts under the stay's consultant unless the duty or emergency doctor who ordered it is
 * chosen, on the billing page or in the ward's charge window; a daily charge keeps its doctor for every day. Its revenue posting
 * carries the same doctor, so the doctor-wise reports — the doctors' revenue sheet, doctor-wise revenue, the category-wise
 * report — split the stay charge by charge, and the list behind a figure adds up to the figure. The doctor of a charge is changed
 * afterwards only with a reason, audited; nothing written earlier changes.
 *
 * Builds its own demonstration hospital (tools/fixtures/demo-hospital.mjs). Port 4440.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { demoHospital, startServer } from './fixtures/demo-hospital.mjs';

const PORT = 4440, S = demoHospital('linedoctor');
const db = new DatabaseSync(path.join(S, 'surelyhms.db'));
const log = [];

const admin = db.prepare("SELECT id FROM users WHERE role='admin' AND active=1 ORDER BY id LIMIT 1").get();
db.prepare('INSERT INTO sessions(token,user_id) VALUES(?,?)').run('ld-admin', admin.id);
const doctors = db.prepare("SELECT id, name FROM users WHERE role='doctor' AND active=1 ORDER BY id LIMIT 2").all();
assert.equal(doctors.length, 2, 'two doctors');
const [consultant, duty] = doctors;
const bed = db.prepare("SELECT id FROM beds WHERE status='vacant' ORDER BY id LIMIT 1").get();
assert.ok(bed, 'a free bed');
const patient = db.prepare("SELECT id FROM patients WHERE id NOT IN (SELECT patient_id FROM admissions WHERE status<>'discharged') ORDER BY id LIMIT 1").get();
const [service, service2] = db.prepare("SELECT id FROM services WHERE active=1 AND category NOT IN ('lab','imaging','pharmacy','package') AND coalesce(gst_pct,0)=0 ORDER BY id LIMIT 2").all();
assert.ok(patient && service && service2, 'a patient and two services');
const earlierWithDoctor = db.prepare('SELECT count(*) n FROM journal_lines WHERE doctor_id IS NOT NULL').get().n;

const srv = await startServer(S, PORT);
async function api(route, body, method) {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${route}`, { method: method || (body === undefined ? 'GET' : 'POST'), headers: { 'content-type': 'application/json', 'x-session': 'ld-admin' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const ok = async (p, what) => { const r = await p; assert.equal(r.status, 200, `${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); return r.body; };
const refused = async (p, status, error, what) => { const r = await p; assert.equal(r.status, status, `${what}: expected ${status}, got ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); if (error) assert.equal(r.body.error, error, what); };
const day = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const run = (id, q = {}) => ok(api(`/reports/run/${id}?${new URLSearchParams({ from: day, to: day, ...q })}`), id);
const total = (rows, key) => Math.round(rows.reduce((s, r) => s + (+r[key] || 0), 0) * 100) / 100;
/** What the books hold for the stay's bill, by the doctor each posting counts under. */
const booked = (billId) => Object.fromEntries(db.prepare(`SELECT coalesce(l.doctor_id, 0) d, round(sum(l.credit-l.debit),2) net FROM journal_lines l
  JOIN journal_vouchers v ON v.id=l.voucher_id JOIN accounts a ON a.id=l.account_id WHERE v.source='bill' AND v.source_id=? AND a.subtype='revenue' GROUP BY 1`).all(billId).map((r) => [r.d, r.net]));

try {
  const adm = await ok(api('/ipd/admissions', { patient_id: patient.id, bed_id: bed.id, consultant_id: consultant.id, diagnosis: 'Line doctor test' }), 'admit');
  const admission = db.prepare('SELECT * FROM admissions WHERE patient_id=? AND status<>\'discharged\'').get(patient.id);
  assert.ok(admission && adm, 'admitted');
  const charge = (doctor_id, rate, key) => api('/bills', { patient_id: patient.id, admission_id: admission.id, bill_type: 'IP', doctor_id, request_key: key,
    items: [{ service_id: service.id, qty: 1, rate }] });

  /* ---------------------------------------------------- the billing page */
  {
    const one = await ok(charge(duty.id, 1000, 'ld-1'), 'a charge the duty doctor ordered');
    await ok(charge(consultant.id, 500, 'ld-2'), 'a charge of the consultant');
    await ok(charge(null, 250, 'ld-3'), 'a charge with no doctor chosen');
    const bill = one.id;
    const lines = db.prepare('SELECT rate, doctor_id FROM bill_items WHERE bill_id=? AND service_id=? ORDER BY id').all(bill, service.id);
    assert.deepEqual(lines.map((l) => [l.rate, l.doctor_id]), [[1000, duty.id], [500, null], [250, null]], 'only the duty doctor\'s charge carries a doctor; the others follow the stay');
    assert.equal(booked(bill)[duty.id], 1000, 'its revenue posting carries the duty doctor');
    await refused(charge(999999, 10, 'ld-4'), 400, 'active_doctor_required', 'a doctor who is not an active doctor is refused');
    log.push('1 a charge on a stay counts under the duty doctor chosen for it, the consultant otherwise, and its posting carries that doctor');
  }

  /* ---------------------------------------------------- the ward's charge window, a daily charge */
  {
    await ok(api(`/ipd/admissions/${admission.id}/charges`, { service_id: service.id, rate: 300, unit: 'day', doctor_id: duty.id, request_key: 'ld-ward-1' }), 'the ward starts a daily charge ordered by the duty doctor');
    const ac = db.prepare('SELECT * FROM admission_charges WHERE admission_id=? AND rate=300').get(admission.id);
    assert.equal(ac.doctor_id, duty.id, 'the running charge keeps the doctor');
    await ok(api(`/ipd/admissions/${admission.id}/charges`), 'the plan is read (accrued)');
    const days = db.prepare('SELECT doctor_id FROM bill_items WHERE admission_charge_id=?').all(ac.id);
    assert.ok(days.length >= 1 && days.every((d) => d.doctor_id === duty.id), 'every day of it counts under that doctor');
    await ok(api(`/ipd/admissions/${admission.id}/charges`, { service_id: service2.id, rate: 40, unit: 'once', doctor_id: consultant.id, request_key: 'ld-ward-2' }), 'the consultant chosen in the ward window');
    assert.equal(db.prepare('SELECT doctor_id FROM admission_charges WHERE admission_id=? AND rate=40').get(admission.id).doctor_id, null, 'the consultant chosen is the stay\'s own doctor: nothing kept');
    log.push('2 the ward window keeps the doctor of a daily charge for every day; choosing the consultant keeps nothing');
  }

  const billId = db.prepare("SELECT id FROM bills WHERE encounter_id=? AND bill_type='IP'").get(admission.encounter_id).id;

  /* ---------------------------------------------------- the reports split the stay, and the lists add up */
  async function reportsAgree(dutyNet, what) {
    assert.equal(booked(billId)[duty.id], dutyNet, `${what}: the books`);
    const matrix = await run('doctor_department_matrix');
    assert.equal(matrix.rows.find((r) => r.doctor === duty.name)?.total, dutyNet, `${what}: the doctors' revenue sheet`);
    const revenue = await run('doctor_revenue');
    assert.equal(revenue.rows.find((r) => r._doctor_id === duty.id)?.revenue, dutyNet, `${what}: doctor-wise revenue`);
    const list = await run('list_revenue', { doctor_id: duty.id });
    assert.equal(total(list.rows, 'net'), dutyNet, `${what}: the list behind the figure adds up to it`);
    assert.ok(list.rows.every((r) => r.doctor === duty.name), `${what}: the list names the doctor of the charge`);
    const lines = await run('category_wise', { report_type: 'detailed', doctor_id: duty.id });
    assert.equal(total(lines.rows.filter((r) => !r._head), 'amount'), dutyNet, `${what}: the category-wise lines of the doctor`);
    // the consultant keeps the rest of the stay
    const whole = Object.values(booked(billId)).reduce((s, v) => s + v, 0);
    assert.equal(Math.round((matrix.rows.find((r) => r.doctor === consultant.name)?.total ?? 0) * 100) / 100 >= Math.round((whole - dutyNet) * 100) / 100 - 0.01, true, `${what}: the consultant keeps the rest`);
  }
  {
    const dutyNet = booked(billId)[duty.id];
    assert.ok(dutyNet >= 1300, 'the duty doctor\'s charges: 1000 and at least one day of 300');
    await reportsAgree(dutyNet, 'after billing');
    log.push('3 the doctors\' revenue sheet, doctor-wise revenue, the revenue list and the category-wise lines split the stay by the doctor of each charge');
  }

  /* ---------------------------------------------------- the doctor of a charge, changed afterwards */
  {
    const line = db.prepare('SELECT id FROM bill_items WHERE bill_id=? AND rate=500').get(billId);
    await refused(api(`/bills/${billId}/items/${line.id}/doctor`, { doctor_id: duty.id }, 'PATCH'), 400, 'reason_required', 'a change needs a reason');
    const before = booked(billId)[duty.id];
    await ok(api(`/bills/${billId}/items/${line.id}/doctor`, { doctor_id: duty.id, reason: 'ordered by the duty doctor at night' }, 'PATCH'), 'the charge moves to the duty doctor');
    assert.equal(booked(billId)[duty.id], before + 500, 'its posting moves with it');
    await reportsAgree(before + 500, 'after the change');
    const audit = db.prepare("SELECT detail FROM audit_log WHERE action='bill.line_doctor' ORDER BY id DESC LIMIT 1").get();
    const detail = JSON.parse(audit.detail);
    assert.deepEqual([detail.before.doctor_id, detail.after.doctor_id, detail.reason], [null, duty.id, 'ordered by the duty doctor at night'], 'audited with before, after and reason');
    await ok(api(`/bills/${billId}/items/${line.id}/doctor`, { doctor_id: null, reason: 'back to the consultant' }, 'PATCH'), 'back to the stay\'s doctor');
    assert.equal(db.prepare('SELECT doctor_id FROM bill_items WHERE id=?').get(line.id).doctor_id, null);
    assert.equal(booked(billId)[duty.id], before, 'and its posting with it');
    // the daily charge: changing one day changes the days to come
    const dayLine = db.prepare('SELECT id, admission_charge_id FROM bill_items WHERE bill_id=? AND admission_charge_id IS NOT NULL AND rate=300 LIMIT 1').get(billId);
    await ok(api(`/bills/${billId}/items/${dayLine.id}/doctor`, { doctor_id: consultant.id, reason: 'the consultant ordered it' }, 'PATCH'), 'a day of the daily charge');
    assert.equal(db.prepare('SELECT doctor_id FROM admission_charges WHERE id=?').get(dayLine.admission_charge_id).doctor_id, null, 'the running charge follows');
    // only a stay's charges, never a medicine
    const op = db.prepare("SELECT b.id, i.id item FROM bills b JOIN bill_items i ON i.bill_id=b.id WHERE b.bill_type<>'IP' AND b.status<>'cancelled' LIMIT 1").get();
    if (op) await refused(api(`/bills/${op.id}/items/${op.item}/doctor`, { doctor_id: duty.id, reason: 'x' }, 'PATCH'), 400, 'line_doctor_on_stay_only', 'not on an out-patient bill');
    log.push('4 the doctor of a charge is changed only with a reason, audited; its posting and the reports follow; a daily charge keeps the new doctor');
  }

  /* ---------------------------------------------------- nothing written earlier changes */
  {
    const others = db.prepare('SELECT count(*) n FROM journal_lines l JOIN journal_vouchers v ON v.id=l.voucher_id WHERE l.doctor_id IS NOT NULL AND NOT (v.source=\'bill\' AND v.source_id=?)').get(billId).n;
    assert.equal(others, earlierWithDoctor, 'no posting of another bill carries a doctor of its own');
    log.push('5 postings of every other bill are as they were');
  }

  console.log(JSON.stringify({ ok: true, checks: log.length, log }, null, 1));
} catch (e) {
  console.error('FAIL', e.message); console.error(log.join('\n')); if (srv.errOut) console.error(srv.errOut.slice(-1500)); console.error(`Its hospital is kept in ${S}`); process.exitCode = 1;
} finally {
  srv.kill(); db.close();
  await new Promise((done) => (srv.exitCode !== null || srv.signalCode ? done() : srv.once('exit', done)));
  if (!process.exitCode) try { fs.rmSync(S, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* the sweep of a later run takes it */ }
}
