/**
 * Where a medicine's stock sits, and moving it to a counter's store in one step.
 * Runs on its own disposable demonstration hospital (tools/fixtures/demo-hospital.mjs): never the database in data/.
 *
 *  - the counter of one store is told which other stores hold a medicine, what is asked for it and what is on its way
 *    (GET /pharmacy/medicines?where=1, GET /pharmacy/stock-where); expired stock is nobody's stock;
 *  - one approval completes a stock transfer: approve, issue and receive in one act (`complete`), a request raised and moved
 *    at once (`now`), an emergency move with a reason that the in-charge approves afterwards;
 *  - nothing is kept of a move that cannot be made; a save sent twice moves once; a transfer is in whole units; the separate
 *    steps still work; the setting switches one-step off; an emergency move is not approved by the one who made it;
 *  - a sale the counter's store cannot give names the store that holds the medicine.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { demoHospital, startServer } from './fixtures/demo-hospital.mjs';

const PORT = 4437, S = demoHospital('stockmove');
const db = new DatabaseSync(path.join(S, 'surelyhms.db'));
const log = [];

// one login of each kind the rules tell apart
const taken = new Set();
function login(role) {
  let u = db.prepare('SELECT id FROM users WHERE role=? AND active=1 ORDER BY id LIMIT 1').get(role);
  if (!u) {   // the demonstration has no such login: a spare one takes the role
    u = db.prepare(`SELECT id FROM users WHERE active=1 AND role NOT IN ('admin','pharmacy','pharmacy_admin','owner','reception') AND id NOT IN (${[...taken].join(',') || 0}) ORDER BY id DESC LIMIT 1`).get();
    assert.ok(u, `a spare login for the role ${role}`);
    db.prepare('UPDATE users SET role=? WHERE id=?').run(role, u.id);
  }
  taken.add(u.id);
  const token = `stockmove-${role}`;
  db.prepare('INSERT INTO sessions(token,user_id) VALUES(?,?)').run(token, u.id);
  return token;
}
// two roles of this test's own, so the rights are told apart whatever the demonstration grants: a counter login without
// any stock right, and a desk that has nothing to do with the pharmacy
const ownRole = db.prepare('INSERT OR REPLACE INTO role_permissions (role, label, perms, custom) VALUES (?,?,?,1)');
ownRole.run('sm_counter', 'Counter without stock rights', JSON.stringify(['pharmacy.view', 'pharmacy.dispense', 'patient.view']));
ownRole.run('sm_other', 'Another desk', JSON.stringify(['patient.view']));
const T = { staff: login('pharmacy'), incharge: login('pharmacy_admin'), owner: login('owner'), admin: login('admin'), counter: login('sm_counter'), other: login('sm_other') };

// five medicines whose stock this test sets itself
const meds = db.prepare("SELECT id, name FROM medicines WHERE active=1 ORDER BY id LIMIT 5").all();
assert.equal(meds.length, 5, 'the demonstration hospital has medicines');
const [A, B, C, D, E] = meds.map((m) => m.id), nameOf = Object.fromEntries(meds.map((m) => [m.id, m.name]));
db.prepare(`UPDATE medicine_batches SET qty=0 WHERE medicine_id IN (${meds.map((m) => m.id).join(',')})`).run();
const batch = (medicine_id, location, qty, expiry = '2031-01-31', tag = '') => Number(db.prepare(
  'INSERT INTO medicine_batches (medicine_id, batch_no, expiry, mrp, purchase_rate, qty, location) VALUES (?,?,?,?,?,?,?)').run(medicine_id, `SM-${medicine_id}-${location}${tag}`, expiry, 10, 6, qty, location).lastInsertRowid);
batch(A, 'Central', 100); batch(A, 'OP', 50, '2020-01-31', '-OLD');   // the OP batch is long expired: it is not stock
batch(B, 'IP', 40);
batch(D, 'Central', 20);
const eOp = batch(E, 'OP', 30); batch(E, 'Central', 60);
if (db.prepare("SELECT 1 FROM pragma_table_info('medicine_batches') WHERE name='selling_price'").get()) db.prepare("UPDATE medicine_batches SET selling_price=mrp WHERE batch_no LIKE 'SM-%'").run();
const usable = (medicine_id, location) => db.prepare("SELECT coalesce(sum(qty),0) q FROM medicine_batches WHERE medicine_id=? AND location=? AND qty>0 AND expiry>date('now','localtime')").get(medicine_id, location).q;
const transfers = () => db.prepare('SELECT count(*) n FROM stock_transfers').get().n;
const acts = (id) => db.prepare("SELECT action FROM audit_log WHERE entity='stock_transfers' AND entity_id=? ORDER BY id").all(String(id)).map((r) => r.action);

const srv = await startServer(S, PORT);
async function api(token, route, body, method) {
  const r = await fetch(`http://127.0.0.1:${PORT}/api${route}`, { method: method || (body === undefined ? 'GET' : 'POST'), headers: { 'content-type': 'application/json', 'x-session': token }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const ok = async (p, what) => { const r = await p; assert.equal(r.status, 200, `${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); return r.body; };
const refused = async (p, status, error, what) => { const r = await p; assert.equal(r.status, status, `${what}: expected ${status}, got ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); if (error) assert.equal(r.body.error, error, what); return r.body; };
const move = (token, lines, extra = {}) => api(token, '/pharmacy/transfers', { source: 'Central', destination: 'OP', lines, reason: 'stock move test', ...extra });
const where = async (token, location, ...ids) => ok(api(token, `/pharmacy/stock-where?location=${location}&ids=${ids.join(',')}`), 'stock-where');

try {
  /* ------------------------------------------------------------------ where the stock sits */
  {
    const rows = (await ok(api(T.staff, '/pharmacy/medicines?limit=1000&active=1&location=OP&where=1'), 'medicines with where')).rows;
    const row = (id) => rows.find((r) => r.id === id);
    assert.equal(row(A).location_stock, 0, 'expired stock in OP is not OP stock');
    assert.deepEqual({ here: row(A).where.here, elsewhere: row(A).where.elsewhere, on_the_way: row(A).where.on_the_way, asked: row(A).where.asked }, { here: 0, elsewhere: [{ location: 'Central', qty: 100 }], on_the_way: 0, asked: 0 });
    assert.ok(Array.isArray(row(A).where.transfers), 'a login that reads transfers is given them');
    assert.deepEqual(row(B).where.elsewhere, [{ location: 'IP', qty: 40 }], 'a medicine held only by the IP store');
    assert.deepEqual(row(C).where.elsewhere, [], 'a medicine no store holds');
    assert.deepEqual([row(E).where.here, row(E).where.elsewhere], [30, [{ location: 'Central', qty: 60 }]], 'held here and in Central');
    const plain = (await ok(api(T.staff, '/pharmacy/medicines?limit=5&location=OP'), 'medicines without where')).rows;
    assert.ok(plain.every((r) => r.where === undefined), 'the list carries where only when asked');
    const w = await where(T.staff, 'IP', A, B, C);
    assert.deepEqual([w[A].here, w[A].elsewhere, w[B].here, w[B].elsewhere, w[C].elsewhere], [0, [{ location: 'Central', qty: 100 }], 40, [], []], 'the same reading for the IP counter');
    await refused(api(T.staff, `/pharmacy/stock-where?location=Nowhere&ids=${A}`), 400, 'location_invalid', 'a store that does not exist');
    // a counter login without the stock rights is told where the stock sits, never which transfer brings it, and moves nothing
    const seen = (await ok(api(T.counter, '/pharmacy/medicines?limit=1000&active=1&location=OP&where=1'), 'a counter without stock rights')).rows.find((r) => r.id === A);
    assert.deepEqual([seen.where.here, seen.where.elsewhere, seen.where.asked, seen.where.on_the_way, seen.where.transfers], [0, [{ location: 'Central', qty: 100 }], 0, 0, undefined]);
    assert.equal((await where(T.counter, 'OP', A))[A].transfers, undefined, 'the same by id');
    await refused(move(T.counter, [{ medicine_id: A, qty: 1 }]), 403, null, 'it may not ask for a transfer');
    // a login of another desk reads the medicine list (a prescription needs it) but is not told where stock sits
    await refused(api(T.other, `/pharmacy/stock-where?location=OP&ids=${A}`), 403, null, 'another desk');
    const list = (await ok(api(T.other, '/pharmacy/medicines?limit=5&location=OP&where=1'), 'the medicine list for another desk')).rows;
    assert.ok(list.length && list.every((r) => r.where === undefined), 'where is for the pharmacy and the stores');
    log.push('1 the counter is told which store holds a medicine; expired stock is not stock; a login without stock rights is not told the transfers, another desk nothing');
  }

  /* ------------------------------------------------------------------ raised and moved in one act */
  {
    const before = transfers();
    await refused(move(T.staff, [{ medicine_id: A, qty: 30 }], { now: 'approve' }), 403, 'forbidden', 'a login that cannot approve cannot move on approval');
    await refused(move(T.staff, [{ medicine_id: A, qty: 30 }], { now: 'emergency' }), 400, 'reason_required', 'an emergency move needs its reason');
    assert.equal(transfers(), before, 'a refused move leaves no request behind');
    assert.equal(usable(A, 'Central'), 100);

    const em = await ok(move(T.staff, [{ medicine_id: A, qty: 30 }], { now: 'emergency', emergency_reason: 'night shift, in-charge away' }), 'emergency move');
    assert.deepEqual([em.status, em.emergency, em.ratified_by, em.lines[0].qty_issued, em.lines[0].qty_received], ['received', 1, null, 30, 30]);
    assert.deepEqual([usable(A, 'Central'), usable(A, 'OP')], [70, 30], 'the stock left Central and is in OP');
    assert.deepEqual(acts(em.id), ['transfer.request', 'transfer.emergency_move'], 'the request and the move are both in the audit trail');
    assert.deepEqual(db.prepare("SELECT move_type, qty, location FROM stock_moves WHERE ref_type='transfer' AND ref_id=? ORDER BY id").all(em.id).map((m) => `${m.move_type} ${m.qty} ${m.location}`), ['transfer_out -30 Central', 'transfer_in 30 OP']);
    const w = (await where(T.staff, 'OP', A))[A];
    assert.deepEqual([w.here, w.elsewhere, w.on_the_way, w.asked], [30, [{ location: 'Central', qty: 70 }], 0, 0]);
    await refused(api(T.staff, `/pharmacy/transfers/${em.id}/ratify`, {}), 403, 'forbidden', 'the in-charge approves an emergency move');
    await ok(api(T.incharge, `/pharmacy/transfers/${em.id}/ratify`, {}), 'ratify');
    await refused(api(T.incharge, `/pharmacy/transfers/${em.id}/ratify`, {}), 409, 'nothing_to_ratify', 'ratified once');

    const now = await ok(move(T.incharge, [{ medicine_id: A, qty: 20 }, { medicine_id: E, qty: 5 }], { now: 'approve' }), 'transfer now by the in-charge');
    assert.deepEqual([now.status, now.emergency, now.lines.map((l) => l.qty_received)], ['received', 0, [20, 5]]);
    assert.deepEqual([usable(A, 'Central'), usable(A, 'OP'), usable(E, 'Central'), usable(E, 'OP')], [50, 50, 55, 35]);
    assert.deepEqual(acts(now.id), ['transfer.request', 'transfer.approve_move']);
    assert.ok(now.approved_by && now.issued_by && now.received_by, 'who approved, issued and received is kept');

    // more than the sending store holds: refused in words, and nothing of it is kept
    const count = transfers();
    const short = await refused(move(T.incharge, [{ medicine_id: A, qty: 10 }, { medicine_id: D, qty: 25 }], { now: 'approve' }), 409, 'insufficient_stock', 'more than Central holds');
    assert.ok(/Central holds 20/.test(short.detail) && short.short === 5 && short.medicine === nameOf[D], `the refusal names the medicine and what the store holds: ${short.detail}`);
    assert.deepEqual([transfers(), usable(A, 'Central'), usable(D, 'Central'), usable(D, 'OP')], [count, 50, 20, 0], 'a move that cannot be made changes nothing');
    assert.equal(db.prepare("SELECT count(*) n FROM audit_log WHERE entity='stock_transfers' AND entity_id=?").get(String(count + 1)).n, 0, 'and leaves no audit line');
    // a save sent twice — the reply was lost and the button pressed again — is one transfer: the key of the window is kept with it
    const key = 'stockmove-window-0001', n = transfers();
    const first = await ok(move(T.incharge, [{ medicine_id: A, qty: 2 }], { now: 'approve', request_key: key }), 'transfer now, with the key of its window');
    const again = await ok(move(T.incharge, [{ medicine_id: A, qty: 2 }], { now: 'approve', request_key: key }), 'the same save sent again');
    assert.deepEqual([again.id, again.status, transfers(), usable(A, 'Central'), usable(A, 'OP')], [first.id, 'received', n + 1, 48, 52], 'sent twice, moved once');
    await refused(move(T.incharge, [{ medicine_id: A, qty: 3 }], { now: 'approve', request_key: key }), 409, 'request_key_conflict', 'the same key with other lines');
    await refused(move(T.staff, [{ medicine_id: A, qty: 2 }], { request_key: key }), 409, 'request_key_conflict', 'the same key from another login');
    await refused(move(T.incharge, [{ medicine_id: A, qty: 2 }], { request_key: 'short' }), 400, 'request_key_required', 'a key that is no key');
    // a refused move keeps no key: the same window is saved again once the quantity is right
    await refused(move(T.incharge, [{ medicine_id: A, qty: 9999 }], { now: 'approve', request_key: 'stockmove-window-0002' }), 409, 'insufficient_stock', 'more than Central holds');
    assert.equal((await ok(move(T.incharge, [{ medicine_id: A, qty: 1 }], { now: 'approve', request_key: 'stockmove-window-0002' }), 'the same window, corrected')).status, 'received');
    // whole units only, as at the counter: a fraction would be rounded on each side by itself
    for (const q of [0.5, 0.005, 2.5]) await refused(move(T.incharge, [{ medicine_id: A, qty: q }], { now: 'approve' }), 400, 'whole_units_only', `a transfer of ${q}`);
    assert.deepEqual([transfers(), usable(A, 'Central'), usable(A, 'OP')], [n + 2, 47, 53], 'a fraction moves nothing and leaves nothing');
    log.push('2 a transfer is raised and moved in one act: on the in-charge\'s approval, or as an emergency with a reason; a refused move leaves nothing; a save sent twice moves once; whole units only');
  }

  /* ------------------------------------------------------------------ one approval completes a request */
  {
    const asked = await ok(move(T.staff, [{ medicine_id: D, qty: 8 }]), 'request');
    assert.equal(asked.status, 'requested');
    let w = (await where(T.staff, 'OP', D))[D];
    assert.deepEqual([w.here, w.asked, w.on_the_way, w.transfers.map((x) => [x.id, x.status, x.qty, x.on_the_way])], [0, 8, 0, [[asked.id, 'requested', 8, 0]]], 'what is asked for the store is told, still counted in Central');
    const plain = (await where(T.counter, 'OP', D))[D];
    assert.deepEqual([plain.asked, plain.transfers], [8, undefined], 'without the stock right: how much is asked, not by which transfer');
    assert.equal((await where(T.staff, 'IP', D))[D].asked, 0, 'what is asked for OP is not told to the IP counter as coming');
    await refused(api(T.staff, `/pharmacy/transfers/${asked.id}/approve`, { complete: true }), 403, 'forbidden', 'approval is the in-charge\'s');
    await refused(api(T.incharge, `/pharmacy/transfers/${asked.id}/approve`, { lines: [{ id: asked.lines[0].id, qty_approved: 2.5 }] }), 400, 'whole_units_only', 'approved in whole units');
    await refused(move(T.owner, [{ medicine_id: D, qty: 1 }]), 403, null, 'the owner has no right to move stock');
    // the owner approves without the right to edit stock: the approval is what moves it
    const done = await ok(api(T.owner, `/pharmacy/transfers/${asked.id}/approve`, { complete: true, lines: [{ id: asked.lines[0].id, qty_approved: 6 }] }), 'approve and move');
    assert.deepEqual([done.status, done.lines[0].qty_approved, done.lines[0].qty_received], ['received', 6, 6]);
    assert.deepEqual([usable(D, 'Central'), usable(D, 'OP')], [14, 6]);
    assert.deepEqual(acts(asked.id), ['transfer.request', 'transfer.approve_move']);
    w = (await where(T.staff, 'OP', D))[D];
    assert.deepEqual([w.here, w.asked, w.on_the_way, w.transfers], [6, 0, 0, []]);

    // approved for nothing: there is nothing to move, and the approval is not kept either
    const none = await ok(move(T.staff, [{ medicine_id: D, qty: 4 }]), 'request');
    await refused(api(T.incharge, `/pharmacy/transfers/${none.id}/approve`, { complete: true, lines: [{ id: none.lines[0].id, qty_approved: 0 }] }), 409, 'nothing_to_issue', 'approved for nothing');
    assert.equal(db.prepare('SELECT status FROM stock_transfers WHERE id=?').get(none.id).status, 'requested');
    await ok(api(T.incharge, `/pharmacy/transfers/${none.id}/reject`, { reason: 'not needed' }), 'reject');

    // a request older than the whole-units rule that asks for less than stock is kept in (two decimals): never moved, in one
    // step or in two — each side would be rounded by itself and OP would gain what Central never lost
    const fine = await ok(move(T.staff, [{ medicine_id: D, qty: 1 }]), 'request');
    db.prepare('UPDATE stock_transfer_lines SET qty_requested=0.005 WHERE transfer_id=?').run(fine.id);
    const stock = [usable(D, 'Central'), usable(D, 'OP')];
    await refused(api(T.incharge, `/pharmacy/transfers/${fine.id}/approve`, { complete: true }), 400, 'whole_units_only', 'a quantity finer than stock is kept is not moved');
    assert.equal(db.prepare('SELECT status FROM stock_transfers WHERE id=?').get(fine.id).status, 'requested', 'and the approval is not kept');
    await ok(api(T.incharge, `/pharmacy/transfers/${fine.id}/approve`, {}), 'approved by itself, as it was asked');
    await refused(api(T.incharge, `/pharmacy/transfers/${fine.id}/issue`, {}), 400, 'whole_units_only', 'nor issued afterwards');
    assert.deepEqual([usable(D, 'Central'), usable(D, 'OP')], stock, 'no store gained or lost anything');
    assert.equal(db.prepare("SELECT count(*) n FROM stock_moves WHERE ref_type='transfer' AND ref_id=?").get(fine.id).n, 0);
    await ok(api(T.incharge, `/pharmacy/transfers/${fine.id}/cancel`, { reason: 'asked in a quantity that cannot be moved' }), 'cancel');
    // an older request for half a unit still moves, exactly, on both sides
    const half = await ok(move(T.staff, [{ medicine_id: D, qty: 1 }]), 'request');
    db.prepare('UPDATE stock_transfer_lines SET qty_requested=0.5 WHERE transfer_id=?').run(half.id);
    const moved = await ok(api(T.incharge, `/pharmacy/transfers/${half.id}/approve`, { complete: true }), 'an older request for half a unit');
    assert.equal(moved.status, 'received');
    assert.deepEqual([usable(D, 'Central'), usable(D, 'OP')], [stock[0] - 0.5, stock[1] + 0.5]);
    // put back exactly, so nothing after this reads half a unit
    for (const m of db.prepare("SELECT batch_id, qty FROM stock_moves WHERE ref_type='transfer' AND ref_id=?").all(half.id)) db.prepare('UPDATE medicine_batches SET qty=qty-? WHERE id=?').run(m.qty, m.batch_id);
    assert.deepEqual([usable(D, 'Central'), usable(D, 'OP')], stock);
    log.push('3 one approval completes a request (approve, issue and receive together), also by an approver without the stock right');
  }

  /* ------------------------------------------------------------------ the separate steps still stand */
  {
    const t = await ok(move(T.staff, [{ medicine_id: E, qty: 10 }]), 'request');
    assert.equal((await ok(api(T.incharge, `/pharmacy/transfers/${t.id}/approve`, {}), 'approve')).status, 'approved');
    const issued = await ok(api(T.staff, `/pharmacy/transfers/${t.id}/issue`, {}), 'issue');
    assert.equal(issued.status, 'issued');
    // issued and not yet received: in no store, and told to the counter as on its way
    const w = (await where(T.staff, 'OP', E))[E];
    assert.deepEqual([usable(E, 'Central'), usable(E, 'OP'), w.here, w.on_the_way, w.asked, w.transfers.map((x) => [x.id, x.status, x.on_the_way])], [45, 35, 35, 10, 0, [[t.id, 'issued', 10]]]);
    await refused(api(T.staff, `/pharmacy/transfers/${t.id}/receive`, { issues: [{ id: issued.lines[0].issues[0].id, qty: 1.5 }] }), 400, 'whole_units_only', 'a part receipt in whole units');
    const part = await ok(api(T.staff, `/pharmacy/transfers/${t.id}/receive`, { issues: [{ id: issued.lines[0].issues[0].id, qty: 4 }] }), 'part receipt');
    assert.equal(part.status, 'partially_received');
    assert.equal((await where(T.staff, 'OP', E))[E].on_the_way, 6);
    assert.equal((await ok(api(T.staff, `/pharmacy/transfers/${t.id}/receive`, {}), 'receive the rest')).status, 'received');
    assert.deepEqual([usable(E, 'Central'), usable(E, 'OP')], [45, 45]);
    assert.deepEqual(acts(t.id), ['transfer.request', 'transfer.approve', 'transfer.issue', 'transfer.receive', 'transfer.receive']);

    // a transfer approved earlier is finished in one act
    const old = await ok(move(T.staff, [{ medicine_id: E, qty: 5 }]), 'request');
    await ok(api(T.incharge, `/pharmacy/transfers/${old.id}/approve`, {}), 'approve');
    assert.equal((await ok(api(T.staff, `/pharmacy/transfers/${old.id}/issue`, { complete: true }), 'issue and receive')).status, 'received');
    assert.deepEqual([usable(E, 'Central'), usable(E, 'OP'), acts(old.id).pop()], [40, 50, 'transfer.issue_receive']);
    // an emergency on a request, in one act
    const urgent = await ok(move(T.staff, [{ medicine_id: E, qty: 2 }]), 'request');
    const moved = await ok(api(T.staff, `/pharmacy/transfers/${urgent.id}/emergency`, { complete: true, reason: 'ward is waiting' }), 'emergency in one act');
    assert.deepEqual([moved.status, moved.emergency, acts(urgent.id).pop()], ['received', 1, 'transfer.emergency_move']);
    // and step by step, as before
    const slow = await ok(move(T.staff, [{ medicine_id: E, qty: 2 }]), 'request');
    assert.deepEqual([(await ok(api(T.staff, `/pharmacy/transfers/${slow.id}/emergency`, { reason: 'ward is waiting' }), 'emergency issue')).status, acts(slow.id).pop()], ['issued', 'transfer.emergency_issue']);
    await ok(api(T.staff, `/pharmacy/transfers/${slow.id}/receive`, {}), 'receive');
    log.push('4 the separate steps work as before; issued stock is told as on its way until received');
  }

  /* ------------------------------------------------------------------ the switches */
  {
    const schema = await ok(api(T.admin, '/settings/schema'), 'settings schema');
    assert.ok(schema.settings.some((s) => s.key === 'transfer_one_step'), 'the switch is on the Settings page');
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='transfer_one_step'").get()?.value, '1', 'on unless switched off');
    await ok(api(T.admin, '/settings', { transfer_one_step: '0' }, 'PATCH'), 'switch one-step off');
    const off = await ok(move(T.incharge, [{ medicine_id: E, qty: 1 }], { now: 'approve' }), 'asked to move at once while switched off');
    assert.equal(off.status, 'requested', 'switched off, a transfer is only requested');
    assert.equal((await ok(api(T.incharge, `/pharmacy/transfers/${off.id}/approve`, { complete: true }), 'approve while switched off')).status, 'approved', 'and an approval only approves');
    await ok(api(T.incharge, `/pharmacy/transfers/${off.id}/cancel`, { reason: 'test' }), 'cancel');
    await ok(api(T.admin, '/settings', { transfer_one_step: '1', transfer_self_approve: '0' }, 'PATCH'), 'one-step on, own approval off');
    const count = transfers();
    await refused(move(T.incharge, [{ medicine_id: E, qty: 1 }], { now: 'approve' }), 403, 'cannot_approve_own_request', 'own approval switched off');
    assert.equal(transfers(), count, 'nothing is kept of it');
    assert.equal((await ok(move(T.admin, [{ medicine_id: E, qty: 1 }], { now: 'approve' }), 'the administrator approves their own')).status, 'received');
    // with own approval off, an emergency move is not approved afterwards by the one who made it
    const own = await ok(move(T.incharge, [{ medicine_id: E, qty: 1 }], { now: 'emergency', emergency_reason: 'alone on duty' }), 'emergency move by the in-charge');
    await refused(api(T.incharge, `/pharmacy/transfers/${own.id}/ratify`, {}), 403, 'cannot_approve_own_request', 'the in-charge\'s own emergency move');
    await ok(api(T.owner, `/pharmacy/transfers/${own.id}/ratify`, {}), 'another approver approves it');
    await ok(api(T.admin, '/settings', { transfer_self_approve: '1' }, 'PATCH'), 'own approval back on');
    const mine = await ok(move(T.incharge, [{ medicine_id: E, qty: 1 }], { now: 'emergency', emergency_reason: 'alone on duty' }), 'emergency move by the in-charge');
    assert.ok((await ok(api(T.incharge, `/pharmacy/transfers/${mine.id}/ratify`, {}), 'with own approval on, the in-charge approves it')).ratified_by, 'approved');
    log.push('5 Settings switch one-step transfers off; the rule against approving one\'s own request holds for "transfer now" and for an emergency move too');
  }

  /* ------------------------------------------------------------------ a sale the store cannot give names the store that holds it */
  {
    const patient = db.prepare('SELECT id FROM patients WHERE merged_into IS NULL ORDER BY id LIMIT 1').get();
    assert.ok(patient, 'the demonstration hospital has a patient');
    const hereNow = usable(E, 'OP'), central = usable(E, 'Central');
    const sale = (items) => api(T.staff, '/pharmacy/dispense', { patient_id: patient.id, location: 'OP', rx_note: 'paper prescription, stock move test', collect: false, mode: 'cash', items });
    const billsBefore = db.prepare('SELECT count(*) n FROM bills').get().n;
    const over = await refused(sale([{ medicine_id: E, qty: hereNow + 3, rate: 10 }]), 409, 'insufficient_stock', 'more than the OP store holds');
    assert.deepEqual([over.short, over.asked, over.here, over.location, over.elsewhere, over.medicine_id, over.batch_id], [3, hereNow + 3, 0, 'OP', [{ location: 'Central', qty: central }], E, null]);
    assert.ok(over.detail.includes(`Central ${central}`) && /move it to OP first/.test(over.detail), `the refusal says where it is: ${over.detail}`);
    assert.equal(usable(E, 'OP'), hereNow, 'nothing was taken');
    assert.equal(db.prepare('SELECT count(*) n FROM bills').get().n, billsBefore, 'and no bill was made');
    const named = await refused(sale([{ medicine_id: E, qty: 32, rate: 10, batch_id: eOp }]), 409, 'insufficient_stock', 'more than the named batch holds');
    assert.ok(/batch SM-.* holds 30/.test(named.detail) && /Other batches in OP hold/.test(named.detail), `a short batch is told apart from a short store: ${named.detail}`);
    assert.deepEqual([named.batch_id, named.short, named.here > 0], [eOp, 2, true], 'the batch that was short, and that the store holds more');
    const nowhere = await refused(api(T.staff, '/pharmacy/dispense', { patient_id: patient.id, location: 'IP', rx_note: 'paper prescription', collect: false, items: [{ medicine_id: C, qty: 1, rate: 10 }] }), 409, null, 'a medicine no store holds');
    if (nowhere.error === 'insufficient_stock') assert.ok(/No other store holds it/.test(nowhere.detail), nowhere.detail);
    // a prescription line is given, and marked as given, only for the patient it was written for
    const buyer = db.prepare('SELECT id FROM patients WHERE merged_into IS NULL AND id<>? ORDER BY id LIMIT 1').get(patient.id);
    assert.ok(buyer, 'the demonstration hospital has a second patient');
    const enc = { patient_id: patient.id, id: Number(db.prepare("INSERT INTO encounters (encounter_no, patient_id) VALUES ('SM-VISIT-1', ?)").run(patient.id).lastInsertRowid) };
    const rxId = Number(db.prepare("INSERT INTO prescriptions (encounter_id, patient_id, status) VALUES (?,?,'active')").run(enc.id, enc.patient_id).lastInsertRowid);
    const rxLine = Number(db.prepare('INSERT INTO prescription_items (prescription_id, medicine_id, drug, qty) VALUES (?,?,?,2)').run(rxId, E, nameOf[E]).lastInsertRowid);
    const given = () => db.prepare('SELECT dispensed_qty q FROM prescription_items WHERE id=?').get(rxLine).q;
    const sell = (patient_id, extra = {}) => api(T.staff, '/pharmacy/dispense', { patient_id, location: 'OP', rx_note: 'paper prescription, stock move test', collect: false, mode: 'cash', items: [{ medicine_id: E, qty: 2, rate: 10, prescription_item_id: rxLine }], ...extra });
    await refused(sell(buyer.id), 400, 'prescription_patient_mismatch', 'a prescription line of another patient');
    await refused(sell(buyer.id, { prescription_id: rxId }), 400, 'prescription_patient_mismatch', 'the prescription of another patient');
    assert.deepEqual([given(), usable(E, 'OP'), db.prepare('SELECT count(*) n FROM bills').get().n], [0, hereNow, billsBefore], 'nothing was given, taken or billed');
    await ok(sell(enc.patient_id, { prescription_id: rxId }), 'the patient it was written for is given it');
    assert.deepEqual([given(), usable(E, 'OP')], [2, hereNow - 2], 'the line is marked as given and the stock has left the OP store');
    log.push('6 a sale the store cannot give is refused with the store that holds the medicine; a prescription line is given only to its own patient');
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
