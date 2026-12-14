/**
 * Hard regression test for bill corrections: % / line / overall discounts, admin-only edit and cancel,
 * waiving (daily charge-plan lines and lines on paid bills), payment-status roll back, discount visibility
 * in lists, audit rows with before/after, and balanced double-entry books after every step.
 * Runs on a disposable surelyhms-test-* database only.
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
const port = process.env.HMS_TEST_PORT_BILLCORR || '4397';
let server, token, output = '', checks = 0;
const failures = [];
const check = async (label, fn) => { checks++; try { await fn(); } catch (e) { failures.push(`${label}: ${e.message}`); } };
const near = (a, b, label = '') => assert.ok(Math.abs(Number(a) - Number(b)) < 0.01, `${label} expected ${b}, got ${a}`);

try {
  const fixture = spawnSync(process.execPath, ['tools/fixtures/hospital.mjs'], { cwd: root, env: { ...process.env, NODE_ENV: 'test', SURELY_DATA: dataDir }, windowsHide: true, encoding: 'utf8' });
  assert.equal(fixture.status, 0, fixture.stderr);
  server = spawn(process.execPath, ['server/index.js'], { cwd: root, env: { ...process.env, SURELY_DATA: dataDir, PORT: port }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', (d) => { output += d; });
  server.stderr.on('data', (d) => { output += d; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Test server startup timeout: ' + output)), 30000);
    server.stdout.on('data', () => { if (output.includes('sign in')) { clearTimeout(timer); resolve(); } });
    server.on('exit', (code) => { clearTimeout(timer); reject(Error('Test server exited: ' + code)); });
  });
  const request = async (p, body, method = body === undefined ? 'GET' : 'POST') => {
    const r = await fetch(`http://127.0.0.1:${port}/api${p}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Session': token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const api = async (...args) => { const r = await request(...args); assert.equal(r.status, 200, `${args[0]} → ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
  const login = async (u) => { token = (await api('/auth/login', { username: u, password: 'surely' })).token; return token; };
  const db = () => new DatabaseSync(path.join(dataDir, 'surelyhms.db'), { readOnly: true });
  const booksBalanced = () => { const d = db(); try { const r = d.prepare('SELECT round(coalesce(sum(debit),0)-coalesce(sum(credit),0),2) diff FROM journal_lines').get(); return r.diff; } finally { d.close(); } };
  const auditOf = (action, id) => { const d = db(); try { return d.prepare('SELECT * FROM audit_log WHERE action=? AND entity_id=? ORDER BY id DESC LIMIT 1').get(action, id); } finally { d.close(); } };

  const admin = await login('admin');
  const reception = await login('reception');
  token = admin;
  const p = await api('/patients', { name: 'Corrections test patient', gender: 'Female', age_years: 44 });

  /* ---------------- 1. OP bill with a line % discount and an overall discount */
  let bill;
  await check('discount without a reason is refused', async () => {
    const r = await request('/bills', { patient_id: p.id, bill_type: 'OP', items: [{ description: 'Dressing', category: 'procedure', qty: 2, rate: 200, discount: 40 }] });
    assert.equal(r.status, 400, JSON.stringify(r.body));
  });
  bill = await api('/bills', { patient_id: p.id, bill_type: 'OP', discount: 10, discount_reason: 'Senior citizen',
    items: [{ description: 'Dressing', category: 'procedure', qty: 2, rate: 200, discount: 40, discount_reason: 'Senior citizen (entered in %)' },
      { description: 'Injection charge', category: 'procedure', qty: 1, rate: 300 }] });
  await check('OP total = 400 − 40 + 300 − 10 = 650', () => { near(bill.total, 650, 'total'); near(bill.discount, 10, 'bill discount'); });
  await check('bill list carries the line (service) discount', async () => {
    const list = await api(`/bills?patient_id=${p.id}`); const row = list.rows.find((x) => x.id === bill.id);
    near(row.line_discount, 40, 'line_discount');
  });
  await check('patient record carries the line discount', async () => {
    const t = await api(`/patients/${p.id}/timeline`); near(t.bills.find((x) => x.id === bill.id).line_discount, 40, 'timeline line_discount');
  });
  await check('a pharmacy line never takes a discount', async () => {
    const r = await request(`/bills/${bill.id}/items`, { description: 'Paracetamol', category: 'pharmacy', qty: 1, rate: 50, discount: 5, discount_reason: 'x' });
    assert.notEqual(r.status, 200, 'pharmacy discount accepted');
  });

  /* ---------------- 2. permissions: edit / remove / roll back are admin-only by default */
  const [lineA, lineB] = bill.items;
  token = reception;
  await check('reception cannot edit a line', async () => assert.equal((await request(`/bills/${bill.id}/items/${lineA.id}`, { qty: 1, rate: 200, reason: 'x' }, 'PATCH')).status, 403));
  await check('reception cannot remove a line', async () => assert.equal((await request(`/bills/${bill.id}/items/${lineA.id}?reason=x`, undefined, 'DELETE')).status, 403));
  await check('reception cannot cancel a bill', async () => assert.equal((await request(`/bills/${bill.id}/cancel`, { reason: 'x' })).status, 403));
  await check('reception cannot roll back payments', async () => assert.equal((await request(`/bills/${bill.id}/rollback-payments`, { reason: 'x' })).status, 403));
  token = admin;

  /* ---------------- 3. admin edits a line (qty) with before / after audit */
  await check('edit needs a reason', async () => assert.equal((await request(`/bills/${bill.id}/items/${lineB.id}`, { qty: 2, rate: 300 }, 'PATCH')).status, 400));
  bill = await api(`/bills/${bill.id}/items/${lineB.id}`, { qty: 2, rate: 300, reason: 'Two injections given' }, 'PATCH');
  await check('edited total = 360 + 600 − 10 = 950', () => near(bill.total, 950, 'total'));
  await check('edit audited with before / after', () => { const a = auditOf('bill.item.edit', bill.id); assert.ok(a, 'no audit row'); const d = JSON.parse(a.detail); assert.ok(d.before && d.after && d.reason); });
  await check('books balanced after edit', () => near(booksBalanced(), 0, 'debit − credit'));

  /* ---------------- 4. take money: edits lock, waive still works */
  const k1 = `corrections-${Date.now()}`;
  bill = (await api(`/bills/${bill.id}/settle`, { request_key: k1, lines: [{ mode: 'cash', amount: 300 }] })).bill || await api(`/bills/${bill.id}`);
  await check('part paid after ₹300 cash', () => { assert.equal(bill.status, 'partial'); near(bill.paid, 300, 'paid'); });
  await check('a paid bill cannot be edited line by line', async () => {
    const r = await request(`/bills/${bill.id}/items/${lineB.id}`, { qty: 1, rate: 300, reason: 'x' }, 'PATCH'); assert.equal(r.status, 409); assert.equal(r.body.error, 'bill_has_collections_use_credit_note');
  });
  bill = await api(`/bills/${bill.id}/items/${lineB.id}/waive`, { reason: 'Charged twice' });
  await check('waive on a paid bill takes the line off (950 − 600 = 350)', () => { near(bill.total, 350, 'total'); assert.ok(bill.items.some((i) => i.waiver_of === lineB.id && Number(i.amount) < 0)); });
  await check('cannot waive the same line twice', async () => assert.notEqual((await request(`/bills/${bill.id}/items/${lineB.id}/waive`, { reason: 'again' })).status, 200));
  await check('books balanced after waive', () => near(booksBalanced(), 0, 'debit − credit'));

  /* ---------------- 5. approved due for the rest, then roll back the payment status */
  bill = (await api(`/bills/${bill.id}/settle`, { request_key: `${k1}-due`, lines: [{ mode: 'due', amount: 50, reason: 'Pays tomorrow' }] })).bill || await api(`/bills/${bill.id}`);
  await check('due recorded', () => assert.ok((bill.settlements || []).some((s) => s.mode === 'due' && s.status !== 'cancelled')));
  await check('roll back needs a reason', async () => assert.equal((await request(`/bills/${bill.id}/rollback-payments`, {})).status, 400));
  const rb = await api(`/bills/${bill.id}/rollback-payments`, { reason: 'Wrong patient collected' });
  bill = rb.bill;
  await check('roll back cancels 1 receipt + 1 due entry', () => { assert.equal(rb.receipts, 1); assert.equal(rb.settlements, 1); });
  await check('bill pending again after roll back', () => { near(bill.paid, 0, 'paid'); near(bill.covered_amount || 0, 0, 'covered'); assert.equal(bill.status, 'unpaid'); near(bill.balance, 350, 'balance'); });
  await check('roll back audited with every receipt', () => { const a = auditOf('bill.payment_rollback', bill.id); assert.ok(a); const d = JSON.parse(a.detail); assert.equal(d.receipts.length, 1); assert.ok(d.before && d.after); });
  await check('nothing left to roll back', async () => assert.equal((await request(`/bills/${bill.id}/rollback-payments`, { reason: 'x' })).status, 409));
  await check('cancelled receipt leaves the day collection', () => { const d = db(); try { assert.equal(d.prepare('SELECT count(*) n FROM payments WHERE bill_id=? AND cancelled=0', ).get(bill.id).n, 0); } finally { d.close(); } });
  await check('books balanced after roll back', () => near(booksBalanced(), 0, 'debit − credit'));
  await check('after roll back the line can be edited again', async () => {
    const r = await api(`/bills/${bill.id}/items/${lineA.id}`, { qty: 1, rate: 200, discount: 20, reason: 'Only one dressing' }, 'PATCH');
    near(r.total, 170, 'total after edit (180 + 600 − 600 − 10)');
  });
  await check('a removed line goes; the bill re-totals', async () => {
    const extra = await api(`/bills/${bill.id}/items`, { description: 'Extra line', category: 'procedure', qty: 1, rate: 100 });
    const id = extra.items.at(-1).id; const r = await api(`/bills/${bill.id}/items/${id}?reason=${encodeURIComponent('Entered by mistake')}`, undefined, 'DELETE');
    near(r.total, 170, 'total'); assert.ok(!r.items.some((i) => i.id === id));
  });

  /* ---------------- 6. refunds block a roll back */
  const b2 = await api('/bills', { patient_id: p.id, bill_type: 'OP', items: [{ description: 'Procedure', category: 'procedure', qty: 1, rate: 500 }] });
  await api(`/bills/${b2.id}/settle`, { request_key: `${k1}-b2`, lines: [{ mode: 'cash', amount: 500 }] });
  const refunded = await request('/refunds', { bill_id: b2.id, amount: 100, mode: 'cash', reason: 'Partly not done' });
  if (refunded.status === 200) {
    await check('roll back refused while a refund exists', async () => { const r = await request(`/bills/${b2.id}/rollback-payments`, { reason: 'x' }); assert.equal(r.status, 409); assert.equal(r.body.error, 'refund_before_cancel'); });
  }

  /* ---------------- 7. IP daily charge-plan lines: never deleted, waived instead */
  const bed = (await api('/ipd/beds')).beds.find((b) => b.status === 'vacant');
  if (bed) {
    const p2 = await api('/patients', { name: 'Corrections IP patient', gender: 'Male', age_years: 60 });
    const consultant = (await api('/meta')).doctors[0];
    const adm = await api('/ipd/admissions', { patient_id: p2.id, bed_id: bed.id, consultant_id: consultant.id, diagnosis: 'Test' });
    const ipBills = (await api(`/bills?patient_id=${p2.id}`)).rows.filter((b) => b.bill_type === 'IP');
    const ip = ipBills.length ? await api(`/bills/${ipBills[0].id}`) : null;
    const daily = ip?.items.find((i) => i.admission_charge_id && Number(i.amount) > 0);
    if (daily) {
      await check('a daily charge-plan line cannot be deleted', async () => { const r = await request(`/bills/${ip.id}/items/${daily.id}?reason=x`, undefined, 'DELETE'); assert.equal(r.status, 409); assert.equal(r.body.error, 'recurring_charge_use_stop_or_waiver'); });
      await check('a daily charge-plan line can be waived', async () => { const r = await api(`/bills/${ip.id}/items/${daily.id}/waive`, { reason: 'Bed not used that day' }); near(r.total, Number(ip.total) - Number(daily.amount), 'IP total'); });
      await check('books balanced after IP waive', () => near(booksBalanced(), 0, 'debit − credit'));
    } else failures.push(`IP admission ${adm.id}: no daily charge line accrued to test`);
  }

  /* ---------------- 7b. a daily charge of a running stay is corrected by days, rate and discount, an advance does not lock it */
  const bed2 = (await api('/ipd/beds')).beds.find((b) => b.status === 'vacant');
  if (bed2) {
    const p3 = await api('/patients', { name: 'Daily charge correction patient', gender: 'Female', age_years: 50 });
    const doc = (await api('/meta')).doctors[0];
    const adm3 = await api('/ipd/admissions', { patient_id: p3.id, bed_id: bed2.id, consultant_id: doc.id, diagnosis: 'Test' });
    const admId = adm3.id || adm3.admission?.id;
    const w = new DatabaseSync(path.join(dataDir, 'surelyhms.db'));
    try {   // the stay began five days and an hour ago
      w.prepare("UPDATE admissions SET admitted_at=datetime(admitted_at,'-5 days','-1 hour') WHERE id=?").run(admId);
      w.prepare("UPDATE admission_charges SET started_at=datetime(started_at,'-5 days','-1 hour') WHERE admission_id=?").run(admId);
    } finally { w.close(); }
    const ipRow = (await api(`/bills?patient_id=${p3.id}`)).rows.find((b) => b.bill_type === 'IP');
    let ip3 = await api(`/bills/${ipRow.id}`);
    const live = (x) => x.items.filter((i) => Number(i.amount) > 0 && !i.waiver_of && !x.items.some((v) => v.waiver_of === i.id));
    const days = new Map(); for (const i of live(ip3)) if (i.admission_charge_id && i.charge_unit !== 'hour') days.set(i.admission_charge_id, [...(days.get(i.admission_charge_id) || []), i]);
    const [cid, lines] = [...days.entries()].find(([, l]) => l.length === 6) || [];
    await check('a stay of five days and an hour carries six days of each daily charge', () => assert.ok(cid, JSON.stringify([...days.values()].map((l) => l.length))));
    if (cid) {
      ip3 = (await api(`/bills/${ip3.id}/settle`, { request_key: `${k1}-adv`, lines: [{ mode: 'cash', amount: 500 }] })).bill || await api(`/bills/${ip3.id}`);
      await check('₹500 received on the running bill', () => near(ip3.paid, 500, 'paid'));
      const extra = await api(`/bills/${ip3.id}/items`, { description: 'ECG', category: 'procedure', qty: 100, rate: 250 });
      const ecg = extra.items.at(-1);
      await check('money on a running stay does not lock its lines: ECG 100 → 1', async () => {
        const r = await api(`/bills/${ip3.id}/items/${ecg.id}`, { qty: 1, rate: 250, reason: 'Typed 100 for 1' }, 'PATCH');
        near(r.items.find((i) => i.id === ecg.id).amount, 250, 'ECG');
      });
      const was = await api(`/bills/${ip3.id}`), oldSum = lines.reduce((t, l) => t + Number(l.amount), 0);
      await check('a correction needs a reason', async () => assert.equal((await request(`/bills/${ip3.id}/charges/${cid}`, { days: 2 }, 'PATCH')).status, 400));
      await check('days above those billed are refused', async () => { const r = await request(`/bills/${ip3.id}/charges/${cid}`, { days: 7, reason: 'x' }, 'PATCH'); assert.equal(r.status, 400); assert.equal(r.body.error, 'charge_days_invalid'); });
      await check('a daily charge is corrected only on a stay bill', async () => { const r = await request(`/bills/${bill.id}/charges/${cid}`, { days: 1, reason: 'x' }, 'PATCH'); assert.equal(r.status, 409); assert.equal(r.body.error, 'daily_charge_on_stay_only'); });
      const after = await api(`/bills/${ip3.id}/charges/${cid}`, { days: 2, rate: 1000, discount: 150, reason: 'Used two days at the ward rate' }, 'PATCH');
      await check('two days kept at ₹1,000 less ₹150, four days waived', () => {
        const kept = live(after).filter((i) => i.admission_charge_id === cid);
        assert.equal(kept.length, 2); near(kept.reduce((t, i) => t + Number(i.amount), 0), 1850, 'kept');
        near(kept.reduce((t, i) => t + Number(i.discount), 0), 150, 'discount');
        assert.equal(after.items.filter((i) => i.waiver_of && i.admission_charge_id === cid).length, 4);
        near(after.total, Number(was.total) - oldSum + 1850, 'bill total');
      });
      await check('the running charge ends after its second day and accrues no more', async () => {
        const again = await api(`/bills/${ip3.id}`);
        assert.equal(live(again).filter((i) => i.admission_charge_id === cid).length, 2);
        const d = db(); try { const c = d.prepare('SELECT * FROM admission_charges WHERE id=?').get(cid); assert.equal(c.status, 'stopped'); near(c.rate, 1000, 'rate');
          assert.equal(Math.round((new Date(c.ended_at.replace(' ', 'T')) - new Date(c.started_at.replace(' ', 'T'))) / 86400000), 2); } finally { d.close(); }
      });
      await check('the correction is audited with before and after', () => { const a = auditOf('bill.charge.edit', ip3.id); assert.ok(a); const d = JSON.parse(a.detail); assert.equal(d.before.charge.days, 6); assert.equal(d.after.charge.days, 2); assert.ok(d.reason); });
      await check('books balanced after the daily charge correction', () => near(booksBalanced(), 0, 'debit − credit'));
    }
  } else failures.push('no second vacant bed for the daily charge correction');

  /* ---------------- 8. bill cancel is admin-only and needs a reason */
  const b3 = await api('/bills', { patient_id: p.id, bill_type: 'OP', items: [{ description: 'Mistaken bill', category: 'procedure', qty: 1, rate: 100 }] });
  await check('cancel needs a reason', async () => assert.notEqual((await request(`/bills/${b3.id}/cancel`, {})).status, 200));
  await check('admin cancels an unpaid bill', async () => { await api(`/bills/${b3.id}/cancel`, { reason: 'Raised twice' }); assert.equal((await api(`/bills/${b3.id}`)).status, 'cancelled'); });
  await check('no edits on a cancelled bill', async () => assert.notEqual((await request(`/bills/${b3.id}/items`, { description: 'x', category: 'procedure', qty: 1, rate: 1 })).status, 200));
  await check('books balanced at the end', () => near(booksBalanced(), 0, 'debit − credit'));

  /* ---------------- 9. reports: every discount and every correction is listed */
  const day = new Date(); const ymd = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
  await check('line discount keeps its own reason and who gave it', () => { const d = db(); try { const r = d.prepare('SELECT discount_reason, discount_by FROM bill_items WHERE bill_id=? AND discount>0 AND waiver_of IS NULL').get(bill.id); assert.ok(r?.discount_reason && r.discount_by, JSON.stringify(r)); } finally { d.close(); } });
  await check('discount register lists line and overall discounts', async () => {
    const r = await api(`/reports/run/discount_register?from=${ymd}&to=${ymd}`);
    assert.ok(r.rows.some((x) => x.bill_no === bill.bill_no && x.kind === 'Line' && x.reason), 'line row');
    assert.ok(r.rows.some((x) => x.bill_no === bill.bill_no && x.kind === 'Bill'), 'overall row');
  });
  await check('corrections report lists edit, waive, remove, roll back and cancel', async () => {
    const r = await api(`/reports/run/bill_corrections?from=${ymd}&to=${ymd}`);
    for (const c of ['Line corrected', 'Daily charge corrected', 'Charge waived', 'Line removed', 'Payment status rolled back', 'Bill cancelled']) assert.ok(r.rows.some((x) => x.change === c), c);
    const rb = r.rows.find((x) => x.change === 'Payment status rolled back'); near(rb.money_reversed, 300, 'money reversed'); assert.ok(rb.reason && rb.by);
  });
  token = reception;
  await check('reception cannot read the corrections report', async () => assert.notEqual((await request(`/reports/run/bill_corrections?from=${ymd}&to=${ymd}`)).status, 200));
  token = admin;
} catch (e) {
  failures.push(`setup: ${e.stack || e.message}`);
} finally {
  server?.kill();
  await new Promise((r) => setTimeout(r, 300));
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
}
if (failures.length) { console.error(`FAIL bill corrections: ${failures.length} of ${checks} checks failed\n - ${failures.join('\n - ')}`); process.exit(1); }
console.log(`PASS bill corrections: ${checks} of ${checks} checks (discounts, admin-only edit/cancel, waive, payment roll back, audit, balanced books)`);
