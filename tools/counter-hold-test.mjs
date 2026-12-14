/**
 * Stock on an open bill is kept for that bill (server/counter-holds.js).
 * Runs on its own disposable demonstration hospital (tools/fixtures/demo-hospital.mjs): never the database in data/.
 *
 *  - two counters, one medicine, five units: the counter that put them on its bill first keeps them, the other is shown
 *    none at once — in the medicine list, the batches, "where the stock sits" — without the first bill being completed;
 *  - the second counter asking for them is given what is left and told who holds the rest; its sale is refused in words and
 *    nothing is billed; a sale that names no counter takes no held unit either;
 *  - a bill made smaller gives stock back; a sale, a cancelled bill and a counter gone silent give it all back;
 *  - a counter's key belongs to its login; held stock is not offered to another store for a move;
 *  - a reading that asks as no counter (the medicine master, the stock pages) is the stock as it is.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { demoHospital, startServer } from './fixtures/demo-hospital.mjs';

const PORT = 4439, S = demoHospital('counterhold');
const db = new DatabaseSync(path.join(S, 'surelyhms.db'));
const log = [];

const ownRole = db.prepare('INSERT OR REPLACE INTO role_permissions (role, label, perms, custom) VALUES (?,?,?,1)');
ownRole.run('ch_counter', 'Counter', JSON.stringify(['pharmacy.view', 'pharmacy.dispense', 'patient.view', 'inventory.view']));
ownRole.run('ch_other', 'Another desk', JSON.stringify(['patient.view', 'pharmacy.view']));
const spare = db.prepare("SELECT id, name FROM users WHERE active=1 AND role NOT IN ('admin','owner') ORDER BY id DESC LIMIT 3").all();
assert.equal(spare.length, 3, 'three spare logins');
const login = (u, role, token) => { db.prepare('UPDATE users SET role=? WHERE id=?').run(role, u.id); db.prepare('INSERT INTO sessions(token,user_id) VALUES(?,?)').run(token, u.id); return token; };
const T = { one: login(spare[0], 'ch_counter', 'ch-one'), two: login(spare[1], 'ch_counter', 'ch-two'), other: login(spare[2], 'ch_other', 'ch-other') };
const K = { one: 'counter-one-key-0001', two: 'counter-two-key-0002', ip: 'counter-ip-key-00003' };

const meds = db.prepare('SELECT id, name FROM medicines WHERE active=1 ORDER BY id LIMIT 3').all();
assert.equal(meds.length, 3, 'the demonstration hospital has medicines');
const [A, B, C] = meds.map((m) => m.id);
db.prepare(`UPDATE medicines SET schedule=NULL WHERE id IN (${A},${B},${C})`).run();
db.prepare(`UPDATE medicine_batches SET qty=0 WHERE medicine_id IN (${A},${B},${C})`).run();
const batch = (medicine_id, location, qty, expiry = '2031-01-31', tag = '') => Number(db.prepare(
  'INSERT INTO medicine_batches (medicine_id, batch_no, expiry, mrp, purchase_rate, qty, location) VALUES (?,?,?,?,?,?,?)').run(medicine_id, `CH-${medicine_id}-${location}${tag}`, expiry, 10, 6, qty, location).lastInsertRowid);
const aOp = batch(A, 'OP', 5);                                   // five units, nowhere else
const bOp = batch(B, 'OP', 4), bIp = batch(B, 'IP', 1);          // held in OP, asked about from IP
const cOld = batch(C, 'OP', 9, '2020-01-31', '-OLD');            // long expired: nobody's stock
if (db.prepare("SELECT 1 FROM pragma_table_info('medicine_batches') WHERE name='selling_price'").get()) db.prepare("UPDATE medicine_batches SET selling_price=mrp WHERE batch_no LIKE 'CH-%'").run();
const qtyOf = (id) => db.prepare('SELECT qty FROM medicine_batches WHERE id=?').get(id).qty;
const bills = () => db.prepare('SELECT count(*) n FROM bills').get().n;
const patients = db.prepare('SELECT id FROM patients ORDER BY id LIMIT 2').all().map((p) => p.id);
assert.equal(patients.length, 2, 'two patients');

const srv = await startServer(S, PORT, { env: { COUNTER_HOLD_SILENT_SECONDS: '5' } });
async function api(token, route, body, method) {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${route}`, { method: method || (body === undefined ? 'GET' : 'POST'), headers: { 'content-type': 'application/json', 'x-session': token }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const ok = async (p, what) => { const r = await p; assert.equal(r.status, 200, `${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); return r.body; };
const refused = async (p, status, error, what) => { const r = await p; assert.equal(r.status, status, `${what}: expected ${status}, got ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); if (error) assert.equal(r.body.error, error, what); return r.body; };
const hold = (token, key, lines, location = 'OP') => api(token, '/pharmacy/counter-hold', { key, location, lines }, 'PUT');
const line = (r, id) => r.lines.find((l) => l.batch_id === id);
const listed = async (token, key, id, location = 'OP') => (await ok(api(token, `/pharmacy/medicines?limit=1000&active=1&location=${location}&where=1${key === null ? '' : `&hold_key=${key}`}`), 'medicine list')).rows.find((r) => r.id === id);
const batches = (token, key, id, location = 'OP') => ok(api(token, `/pharmacy/batches?medicine_id=${id}&location=${location}${key === null ? '' : `&hold_key=${key}`}`), 'batches');
const where = async (token, key, id, location = 'OP') => (await ok(api(token, `/pharmacy/stock-where?location=${location}&ids=${id}&hold_key=${key}`), 'stock-where'))[id];
const sell = (token, patient_id, medicine_id, qty, extra = {}) => api(token, '/pharmacy/dispense', { patient_id, location: 'OP', rx_note: 'paper prescription, counter hold test', collect: false, mode: 'cash', items: [{ medicine_id, qty, rate: 10 }], ...extra });

try {
  /* ---------------------------------------------------- first come, first kept — without completing the bill */
  {
    assert.equal((await listed(T.two, K.two, A)).location_stock, 5, 'before any bill, the second counter is shown five');
    const r = await ok(hold(T.one, K.one, [{ batch_id: aOp, qty: 5 }]), 'counter one puts five on its bill');
    assert.deepEqual([line(r, aOp).asked, line(r, aOp).held], [5, 5], 'all five are kept for it');
    const two = await listed(T.two, K.two, A);
    assert.deepEqual([two.location_stock, two.on_other_bills, two.where.here, two.where.on_other_bills], [0, 5, 0, 5], 'the second counter is shown none, and why');
    assert.deepEqual(await batches(T.two, K.two, A), [], 'no batch of it is offered to the second counter');
    const w = await where(T.two, K.two, A);
    assert.deepEqual([w.here, w.on_other_bills, w.elsewhere], [0, 5, []], 'where the stock sits says the same');
    const one = await listed(T.one, K.one, A);
    assert.deepEqual([one.location_stock, one.on_other_bills ?? 0, (await batches(T.one, K.one, A))[0].qty], [5, 0, 5], 'the first counter still reads its five');
    assert.equal(qtyOf(aOp), 5, 'nothing has left the store: the bill is not completed');
    log.push('1 five units put on an open bill are shown as none to a second counter at once, the bill not completed');
  }

  /* ---------------------------------------------------- the second counter asks anyway */
  {
    const r = await ok(hold(T.two, K.two, [{ batch_id: aOp, qty: 3 }]), 'counter two asks for three');
    assert.deepEqual([line(r, aOp).held, line(r, aOp).free, line(r, aOp).others.map((o) => o.qty)], [0, 0, [5]], 'it is given none and told who holds them');
    assert.equal(line(r, aOp).others[0].by, spare[0].name, 'the holder is named');
    const before = bills();
    const no = await refused(sell(T.two, patients[1], A, 3, { hold_key: K.two }), 409, 'insufficient_stock', 'a sale of units kept for another bill');
    assert.ok(no.on_other_bills === 3 && /another counter/.test(no.detail), `the refusal says the units are on another bill: ${no.detail}`);
    await refused(sell(T.two, patients[1], A, 1), 409, 'insufficient_stock', 'a sale that names no counter takes no held unit either');
    await refused(sell(T.two, patients[1], A, 1, { hold_key: K.one }), 409, 'insufficient_stock', 'the key of another login opens nothing');
    assert.deepEqual([bills(), qtyOf(aOp)], [before, 5], 'nothing was billed, nothing left the store');
    log.push('2 the second counter is given nothing, told who holds the units, and its sale is refused in words with nothing billed');
  }

  /* ---------------------------------------------------- a smaller bill gives stock back; the first asker keeps the rest */
  {
    await ok(hold(T.one, K.one, [{ batch_id: aOp, qty: 2 }]), 'counter one lowers its line to two');
    assert.equal((await listed(T.two, K.two, A)).location_stock, 3, 'three are free for the second counter');
    const r = await ok(hold(T.two, K.two, [{ batch_id: aOp, qty: 3 }]), 'counter two takes the three');
    assert.equal(line(r, aOp).held, 3);
    const back = await ok(hold(T.one, K.one, [{ batch_id: aOp, qty: 5 }]), 'counter one asks for five again');
    assert.deepEqual([line(back, aOp).held, line(back, aOp).free, line(back, aOp).others.map((o) => o.qty)], [2, 2, [3]], 'it keeps its two: the three are on the other bill now');
    // two lines of one batch on a bill are one hold: a bill never holds more of a batch than it has
    const twice = await ok(hold(T.one, K.one, [{ batch_id: aOp, qty: 1 }, { batch_id: aOp, qty: 4 }]), 'the same batch asked on two lines');
    assert.deepEqual([twice.lines.length, line(twice, aOp).asked, line(twice, aOp).held], [1, 5, 2], 'the lines are added up and held to what the batch gives');
    log.push('3 a bill made smaller gives stock back; asking again gives only what the other bill leaves; one batch is one hold');
  }

  /* ---------------------------------------------------- the sale ends the hold */
  {
    const sale = await ok(sell(T.one, patients[0], A, 2, { hold_key: K.one }), 'counter one completes its bill of two');
    assert.ok(sale.bill?.id, 'a bill was made');
    assert.equal(qtyOf(aOp), 3, 'two left the store');
    const one = await listed(T.one, K.one, A);
    assert.deepEqual([one.location_stock, one.on_other_bills], [0, 3], 'what is left is on the second bill: the first counter reads none');
    assert.equal((await listed(T.two, K.two, A)).location_stock, 3, 'the second counter reads its three');
    await ok(sell(T.two, patients[1], A, 3, { hold_key: K.two }), 'counter two completes its bill of three');
    assert.equal(qtyOf(aOp), 0, 'the store is empty: five were sold, never six');
    log.push('4 a completed bill ends its hold; five units were sold as two and three, never more than the store held');
  }

  /* ---------------------------------------------------- cancel, another store, a key of someone else, a silent counter */
  {
    await ok(hold(T.one, K.one, [{ batch_id: bOp, qty: 4 }]), 'counter one holds the four of B in OP');
    const ip = await where(T.two, K.ip, B, 'IP');
    assert.deepEqual([ip.here, ip.elsewhere], [1, []], 'the IP counter is not offered the OP units for a move: they are on a bill');
    await refused(hold(T.two, K.one, [{ batch_id: bOp, qty: 1 }]), 409, 'hold_key_taken', 'the key of another counter');
    assert.equal((await listed(T.two, K.one, B)).location_stock, 0, 'reading with the key of another login shows nothing of its stock');
    await refused(hold(T.one, 'short', []), 400, 'hold_key_invalid', 'a key that is no key');
    await refused(hold(T.one, K.one, [], 'Nowhere'), 400, 'location_invalid', 'a store that does not exist');
    await refused(hold(T.other, 'another-desk-key-0001', [{ batch_id: bOp, qty: 1 }]), 403, null, 'a login that does not dispense');
    const odd = await ok(hold(T.two, K.two, [{ batch_id: cOld, qty: 1 }, { batch_id: bIp, qty: 1 }, { batch_id: 99999999, qty: 1 }, { batch_id: bOp, qty: 0 }]), 'lines that cannot be held');
    assert.deepEqual(odd.lines.map((l) => l.held), [0, 0, 0], 'an expired batch, a batch of another store and an unknown batch hold nothing; a quantity of nothing is no line');
    // the medicine master and the stock pages ask as no counter: they read the stock as it is
    assert.equal((await listed(T.two, null, B)).location_stock, 4, 'a reading that asks as no counter is the stock as it is');
    assert.equal((await batches(T.two, null, B))[0].qty, 4);
    const gone = await ok(api(T.one, `/pharmacy/counter-hold/${K.one}`, undefined, 'DELETE'), 'counter one cancels its bill');
    assert.equal(gone.released, true);
    assert.equal((await listed(T.two, K.two, B)).location_stock, 4, 'a cancelled bill gives its stock back');
    assert.equal((await ok(api(T.two, `/pharmacy/counter-hold/${K.one}`, undefined, 'DELETE'), 'releasing a key that is not there')).released, false);
    await ok(hold(T.one, K.one, [{ batch_id: bOp, qty: 4 }]), 'counter one holds them again, and its browser is closed');
    assert.equal((await listed(T.two, K.two, B)).location_stock, 0);
    // a bill nobody has touched for longer than the setting keeps nothing, however often its counter repeats it
    const idle = await ok(api(T.one, '/pharmacy/counter-hold', { key: K.one, location: 'OP', lines: [{ batch_id: bOp, qty: 4 }], idle_seconds: 31 * 60 }, 'PUT'), 'the bill is repeated after 31 minutes untouched');
    assert.deepEqual([idle.idle, idle.lines], [true, []], 'the counter is told its bill keeps nothing now');
    assert.equal((await listed(T.two, K.two, B)).location_stock, 4, 'an untouched bill gives its stock back');
    await ok(hold(T.one, K.one, [{ batch_id: bOp, qty: 4 }]), 'touched again, it holds again');
    assert.equal((await listed(T.two, K.two, B)).location_stock, 0);
    await new Promise((done) => setTimeout(done, 6500));
    assert.equal((await listed(T.two, K.two, B)).location_stock, 4, 'a counter that went silent gives its stock back');
    assert.equal(db.prepare("SELECT count(*) n FROM audit_log WHERE action LIKE 'counter%'").get().n, 0, 'a hold is working state of a counter, not a record');
    log.push('5 a cancelled bill, an untouched bill and a silent counter give stock back; a key belongs to its login; held stock is not offered to another store; other readings are unchanged');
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
