/**
 * Two logins on one record, an open screen across a change of hospital mode, and what is waiting to be sent or copied:
 *  - two edit windows on one record (server/edit-merge.js): what each of them changed is kept, a detail both changed is
 *    refused with both values and the name of who saved, and either answer to that question saves; a save that says
 *    nothing about what it was drawn from works as it always did; nothing of `_was` is ever kept
 *  - the same guard on the records an administrator keeps: a tariff line, a staff record, a ward, the Settings page
 *    (only what a page changed is written; a secret is never compared), the rights of a role (compared by what they
 *    give), a lab parameter with its ranges, a referring doctor
 *  - doctors on paper: a new electronic note or prescription is refused by the server, a consultation begun on the
 *    screen before the change is finished, and both are accepted again when the hospital leaves Paper
 *  - a bill of another desk is named as that, a bill that does not exist is not found
 *  - the Patient Messages count in the menu is what that screen lists for the login; the go-live list names
 *    messages nobody sent, and knows when a backup last left the computer (tools/pull-backup.mjs leaves the note)
 * Runs on a disposable surelyhms-test-* database only.
 *   node tools/edit-merge-test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'surelyhms-test-'));
const port = process.env.HMS_TEST_PORT_EDIT || '4385';
let server, output = '', checks = 0;
const failures = [];
const check = async (label, fn) => { checks++; try { await fn(); } catch (e) { failures.push(`${label}: ${e.message}`); } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (n) => String(n).padStart(2, '0');
const stamp = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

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
  const api = async (...a) => { const r = await request(...a); assert.equal(r.status, 200, `${a[3] || (a[2] === undefined ? 'GET' : 'POST')} ${a[1]} → ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); return r.body; };
  const patch = (tk, p, body) => request(tk, p, body, 'PATCH');
  const login = async (username, password) => (await api(null, '/auth/login', { username, password })).token;
  const key = () => `em-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;

  const A = await login('admin', 'surely');
  await api(A, '/admin/operating-mode', { mode: 'hybrid', reason: 'Edit guard test', confirm: true });
  const meta = await api(A, '/meta');
  const dept = (code) => meta.departments.find((d) => d.code === code);
  const doc = meta.doctors.find((d) => d.role === 'doctor') || meta.doctors[0];
  // two reception counters, a second administrator, and the desks of the fixture
  for (const [username, name, role, code] of [['em.desk1', 'Counter One', 'front_office', 'RECP'], ['em.desk2', 'Counter Two', 'front_office', 'RECP'], ['em.admin2', 'Second Administrator', 'admin', 'ADMIN']])
    await api(A, '/admin/users', { username, password: 'em-test-1', name, role, department_id: (dept(code) || dept('RECP')).id, designation: 'Test' });
  const R1 = await login('em.desk1', 'em-test-1'), R2 = await login('em.desk2', 'em-test-1'), A2 = await login('em.admin2', 'em-test-1');
  const D = await login('doctor', 'surely'), PH = await login('pharmacy', 'surely'), LB = await login('lab', 'surely'), N = await login('nurse', 'surely');
  const ts = String(Date.now()).slice(-7);
  const newPatient = (n, more = {}) => api(R1, '/patients', { name: `Edit Guard ${n} ${ts}`, gender: 'Male', age_years: 40 + n, mobile: `9${n}${ts.padStart(8, '4')}`, address: 'First street', city: 'Oldtown', ...more });
  const card = async (id) => { const c = await api(A, `/patients/${id}`); return c.patient || c; };
  const FORM = ['name', 'gender', 'age_years', 'mobile', 'address', 'city', 'kin_name', 'kin_mobile', 'blood_group', 'allergies'];
  /** An edit window as it was opened: the whole form of the record, and the same values as what it was drawn from. */
  const windowOf = (rec, keys = FORM) => { const form = Object.fromEntries(keys.map((k) => [k, rec[k] ?? ''])); return { form, was: { ...form } }; };

  /* ---------------------------------------------------------------- two counters, one patient */
  const p = await newPatient(1);
  await check('two counters change different details of one patient: both are kept', async () => {
    const one = windowOf(await card(p.id)), two = windowOf(await card(p.id));          // both windows opened before anything was saved
    const first = await patch(R1, `/patients/${p.id}`, { ...one.form, mobile: '9000000011', _was: one.was });
    assert.equal(first.status, 200, JSON.stringify(first.body).slice(0, 200));
    const second = await patch(R2, `/patients/${p.id}`, { ...two.form, address: 'Second street, typed at counter two', _was: two.was });
    assert.equal(second.status, 200, `the second window saves — ${JSON.stringify(second.body).slice(0, 200)}`);
    const now = await card(p.id);
    assert.equal(now.mobile, '9000000011', 'the mobile saved by the first counter is not undone by the second');
    assert.equal(now.address, 'Second street, typed at counter two');
    assert.ok(!('_was' in second.body) && !JSON.stringify(second.body).includes('_was'), 'the answer carries nothing of _was');
  });

  await check('the same detail changed at both counters is refused, with both values and who saved', async () => {
    const one = windowOf(await card(p.id)), two = windowOf(await card(p.id));
    assert.equal((await patch(R1, `/patients/${p.id}`, { ...one.form, city: 'Alpha', _was: one.was })).status, 200);
    const clash = await patch(R2, `/patients/${p.id}`, { ...two.form, city: 'Beta', kin_name: 'Typed by counter two', _was: two.was });
    assert.equal(clash.status, 409, JSON.stringify(clash.body).slice(0, 200));
    assert.equal(clash.body.error, 'changed_meanwhile');
    assert.deepEqual(clash.body.clashes.map((c) => [c.field, c.label, c.theirs, c.yours]), [['city', 'City', 'Alpha', 'Beta']], 'only the detail both changed is asked about');
    assert.equal(clash.body.by, 'Counter One', 'the question names who saved meanwhile');
    assert.ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(clash.body.at || ''), 'and when');
    const kept = await card(p.id);
    assert.ok(kept.city === 'Alpha' && !kept.kin_name, 'a refused save writes nothing, not even the details that did not clash');

    // "Save what I typed": the window now knows the other value and sends its own again
    const mine = await patch(R2, `/patients/${p.id}`, { ...two.form, city: 'Beta', kin_name: 'Typed by counter two', _was: { ...two.was, city: 'Alpha' } });
    assert.equal(mine.status, 200, JSON.stringify(mine.body).slice(0, 200));
    let now = await card(p.id);
    assert.ok(now.city === 'Beta' && now.kin_name === 'Typed by counter two', 'what was typed is saved');

    // "Keep what was saved": the detail is left out, everything else of the window is saved
    const three = windowOf(await card(p.id)), four = windowOf(await card(p.id));
    assert.equal((await patch(R1, `/patients/${p.id}`, { ...three.form, city: 'Gamma', _was: three.was })).status, 200);
    const again = await patch(R2, `/patients/${p.id}`, { ...four.form, city: 'Delta', blood_group: 'O+', _was: four.was });
    assert.equal(again.status, 409);
    const { city: _c, ...formWithout } = { ...four.form, blood_group: 'O+' }; const { city: _w, ...wasWithout } = four.was;
    assert.equal((await patch(R2, `/patients/${p.id}`, { ...formWithout, _was: wasWithout })).status, 200);
    now = await card(p.id);
    assert.ok(now.city === 'Gamma' && now.blood_group === 'O+', `the saved value stays and the rest is kept — ${now.city} ${now.blood_group}`);
  });

  await check('no false alarm: the same value typed twice, a number sent as text, an empty box', async () => {
    const one = windowOf(await card(p.id)), two = windowOf(await card(p.id));
    assert.equal((await patch(R1, `/patients/${p.id}`, { ...one.form, city: 'Epsilon', _was: one.was })).status, 200);
    assert.equal((await patch(R2, `/patients/${p.id}`, { ...two.form, city: 'Epsilon', _was: two.was })).status, 200, 'both typed the same city: nothing to ask');
    const rec = await card(p.id);
    // a form sends its numbers as text and its empty boxes as '': that is not a change by someone else
    const asText = await patch(R2, `/patients/${p.id}`, { age_years: String(rec.age_years + 1), kin_mobile: '', _was: { age_years: String(rec.age_years), kin_mobile: '' } });
    assert.equal(asText.status, 200, JSON.stringify(asText.body).slice(0, 200));
    assert.equal((await card(p.id)).age_years, rec.age_years + 1);
  });

  await check('a save that says nothing about what it was drawn from works as before, and _was is never kept', async () => {
    const plain = await patch(R1, `/patients/${p.id}`, { city: 'Zeta' });
    assert.equal(plain.status, 200);
    assert.equal((await card(p.id)).city, 'Zeta');
    for (const odd of ['text', 7, ['city'], null]) assert.equal((await patch(R1, `/patients/${p.id}`, { city: 'Zeta', _was: odd })).status, 200, `an odd _was (${JSON.stringify(odd)}) is ignored`);
    // a detail outside the form is neither compared nor answered
    const outside = await patch(R2, `/patients/${p.id}`, { city: 'Eta', uhid: 'P999999', _was: { city: 'not what it was', uhid: 'x', id: 1 } });
    assert.equal(outside.status, 409); assert.deepEqual(outside.body.clashes.map((c) => c.field), ['city'], 'only details of the form are compared');
    const trail = (await api(A, `/audit?entity=patients&entity_id=${p.id}&limit=50`));
    const rows = trail.rows || trail;
    assert.ok(rows.length > 0 && !JSON.stringify(rows).includes('_was'), 'the audit trail holds no _was');
    assert.ok(rows.every((r) => r.action !== 'patient.update' || !JSON.stringify(r.detail || r).includes('Delta')), 'a refused value was never written');
  });

  await check('who pays is asked about in words, not codes', async () => {
    const q = await newPatient(2);
    const one = windowOf(await card(q.id), ['payer_type', 'payer_name']), two = windowOf(await card(q.id), ['payer_type', 'payer_name']);
    const first = await patch(R1, `/patients/${q.id}`, { payer_type: 'aarogyasri', payer_name: '', _was: one.was });
    assert.equal(first.status, 200, JSON.stringify(first.body).slice(0, 200));
    const clash = await patch(R2, `/patients/${q.id}`, { payer_type: 'corporate', payer_name: 'A company', _was: two.was });
    assert.ok(clash.status === 409 && clash.body.error === 'changed_meanwhile', `${clash.status} ${JSON.stringify(clash.body).slice(0, 200)}`);
    const c = clash.body.clashes.find((x) => x.field === 'payer_type');
    assert.ok(c && c.label === 'Payer' && c.theirs === 'aarogyasri' && c.theirs_text === 'Aarogyasri' && c.yours === 'corporate' && c.yours_text === 'Corporate', `the code is kept for the answer and shown in words — ${JSON.stringify(c)}`);
  });

  /* ---------------------------------------------------------------- the records an administrator keeps */
  await check('a tariff line, a staff record and a ward are guarded the same way', async () => {
    const guard = async (label, { open, save, x, y }) => {
      const rec = await open();
      const body = (keys) => Object.fromEntries(keys.filter((k) => k in rec).map((k) => [k, rec[k] ?? '']));
      const keys = [...new Set([x.field, y.field, ...(x.form || [])])];
      const was = body(keys);
      assert.equal((await save(A, { [x.field]: x.first })).status, 200, `${label}: the first administrator saves`);
      const both = await save(A2, { ...body(keys), [y.field]: y.value, _was: was });
      assert.equal(both.status, 200, `${label}: the second window saves — ${JSON.stringify(both.body).slice(0, 200)}`);
      const now = await open();
      assert.ok(String(now[x.field]) === String(x.first) && String(now[y.field]) === String(y.value), `${label}: both changes are kept — ${now[x.field]} / ${now[y.field]}`);
      const clash = await save(A2, { ...body(keys), [x.field]: x.second, _was: was });
      assert.ok(clash.status === 409 && clash.body.error === 'changed_meanwhile' && clash.body.clashes[0].field === x.field && String(clash.body.clashes[0].theirs) === String(x.first),
        `${label}: the detail both changed is refused with what was saved — ${clash.status} ${JSON.stringify(clash.body).slice(0, 200)}`);
      assert.ok(/^[A-Z]/.test(clash.body.clashes[0].label), `${label}: the detail is named in words (${clash.body.clashes[0].label})`);
      assert.equal(String((await open())[x.field]), String(x.first), `${label}: a refused save changes nothing`);
    };
    const svc = await api(A, '/services', { code: 'EMG' + ts.slice(-5), name: 'Edit guard procedure', category: 'procedure', price: 500, gst_pct: 0 });
    await guard('tariff line', { open: async () => (await api(A, '/services?category=procedure')).find((s) => s.id === svc.id), save: (tk, b) => patch(tk, `/services/${svc.id}`, b),
      x: { field: 'price', first: 650, second: 700, form: ['name', 'gst_pct'] }, y: { field: 'name', value: 'Edit guard procedure renamed' } });
    const staff = async () => { const r = await api(A, '/admin/users'); return (r.rows || r.users || r).find((u) => u.username === 'em.desk2'); };
    const uid = (await staff()).id;
    await guard('staff record', { open: staff, save: (tk, b) => patch(tk, `/admin/users/${uid}`, b),
      x: { field: 'designation', first: 'Senior counter', second: 'Counter in charge', form: ['name', 'mobile'] }, y: { field: 'qualification', value: 'B.Com' } });
    const wards = async () => (await api(A, '/ipd/wards')).wards;
    const ward = (await wards()).find((w) => ['general', 'special', 'private', 'icu'].includes(w.kind)) || (await wards())[0];
    await guard('ward', { open: async () => (await wards()).find((w) => w.id === ward.id), save: (tk, b) => patch(tk, `/ipd/wards/${ward.id}`, b),
      x: { field: 'floor', first: 'Third floor', second: 'Fourth floor', form: ['kind'] }, y: { field: 'name', value: `${ward.name} (east)` } });
  });

  await check('the Settings page: only what a page changed is written, a setting both changed is asked about, a secret never', async () => {
    const s0 = await api(A, '/settings');
    const was = (keys) => Object.fromEntries(keys.map((k) => [k, s0[k] ?? '']));
    assert.equal((await patch(A, '/settings', { phone: '08578-111111', _was: was(['phone']) })).status, 200);
    // a page drawn before that, saved late with every box it shows
    const late = await patch(A2, '/settings', { phone: s0.phone ?? '', address: 'Typed on the second page', hospital_name: s0.hospital_name ?? '', _was: was(['phone', 'address', 'hospital_name']) });
    assert.equal(late.status, 200, JSON.stringify(late.body).slice(0, 200));
    let s1 = await api(A, '/settings');
    assert.ok(s1.phone === '08578-111111' && s1.address === 'Typed on the second page', `the telephone saved meanwhile is kept — ${s1.phone} / ${s1.address}`);
    const clash = await patch(A2, '/settings', { phone: '08578-222222', _was: was(['phone']) });
    assert.ok(clash.status === 409 && clash.body.error === 'changed_meanwhile' && clash.body.clashes.length === 1 && clash.body.clashes[0].label === 'Telephone' && clash.body.clashes[0].theirs === '08578-111111' && clash.body.by,
      `the same setting is asked about by its name — ${JSON.stringify(clash.body).slice(0, 240)}`);
    assert.equal((await api(A, '/settings')).phone, '08578-111111', 'a refused save writes nothing');
    assert.equal((await patch(A2, '/settings', { phone: '08578-222222', _was: { phone: clash.body.clashes[0].theirs } })).status, 200, 'the answer "save what I typed" is accepted');
    // a secret: saved without being compared, and never part of an answer
    assert.equal((await patch(A, '/settings', { sms_gateway_header: 'Authorization: first-key', _was: { sms_gateway_header: 'not what it holds' } })).status, 200);
    const other = await patch(A2, '/settings', { sms_gateway_header: 'Authorization: second-key', phone: '1', _was: { sms_gateway_header: 'not what it holds', phone: 'not what it holds' } });
    assert.ok(other.status === 409 && other.body.clashes.length === 1 && other.body.clashes[0].field === 'phone' && !JSON.stringify(other.body).includes('first-key'), `a clash says nothing of a secret — ${JSON.stringify(other.body).slice(0, 200)}`);
    assert.equal((await patch(A, '/settings', { not_a_setting: '1', _was: { not_a_setting: '2' } })).status, 400, 'an unknown setting is still refused');
    const trail = await api(A, '/audit?entity=settings&limit=20'); const rows = trail.rows || trail;
    assert.ok(!JSON.stringify(rows).includes('_was'), 'nothing of _was in the audit trail');
    await api(A, '/settings', { phone: s0.phone ?? '', address: s0.address ?? '', sms_gateway_header: '' }, 'PATCH');
  });

  await check('the rights of a role: a list saved late does not undo what was given meanwhile', async () => {
    const view = async () => (await api(A, '/admin/roles'));
    const all0 = await view();
    const r0 = all0.roles.find((r) => r.role === 'nurse') || all0.roles.find((r) => !r.locked);
    const role = r0.role, names = new Map(all0.catalog.flatMap(([, list]) => list));
    const gives = (list, k) => list.includes(k) || list.includes(`${k.split('.')[0]}.*`);
    const [x, y] = [...names.keys()].filter((k) => !gives(r0.perms, k) && !k.startsWith('admin.') && !k.startsWith('hospital_mode.'));
    const put = (tk, body) => request(tk, `/admin/roles/${role}`, body, 'PUT');
    const now = async () => (await view()).roles.find((r) => r.role === role);
    assert.equal((await put(A, { perms: [...r0.perms, x], label: r0.label, reason: 'first administrator', _was: { perms: r0.perms, label: r0.label } })).status, 200);
    const late = await put(A, { perms: [...r0.perms, y], label: r0.label, reason: 'second window', _was: { perms: r0.perms, label: r0.label } });
    const c = late.body.clashes?.[0];
    assert.ok(late.status === 409 && c?.field === 'perms' && c.label === 'Rights of the role' && c.theirs_text.includes(names.get(x)) && c.yours_text.includes(names.get(y)), `asked, with the right each list has more — ${JSON.stringify(late.body).slice(0, 300)}`);
    assert.ok((await now()).perms.includes(x) && !(await now()).perms.includes(y), 'a refused save writes nothing');
    const named = await put(A, { label: 'Ward nursing', reason: 'only the name', _was: { perms: r0.perms, label: r0.label } });
    assert.equal(named.status, 200, JSON.stringify(named.body).slice(0, 200));
    assert.ok((await now()).label === 'Ward nursing' && (await now()).perms.includes(x), 'a save of the name alone keeps the right given meanwhile');
    const cur = await now();
    assert.equal((await put(A, { perms: [...cur.perms].reverse(), reason: 'the same rights in another order', _was: { perms: cur.perms } })).status, 200, 'the same rights written another way are no change');
    assert.equal((await put(A, { perms: [...r0.perms, y], reason: 'my list', _was: { perms: c.theirs } })).status, 200, 'the answer "save what I typed" is accepted');
    assert.ok((await now()).perms.includes(y) && !(await now()).perms.includes(x));
    assert.equal((await put(A, { perms: [...r0.perms, x, y], reason: 'a save that says nothing about what it was drawn from' })).status, 200);
    await api(A, `/admin/roles/${role}/reset`, {});
  });

  await check('a lab parameter and a referring doctor: a range or a number saved meanwhile is kept', async () => {
    const lab = meta.services.filter((v) => v.category === 'lab');
    let p0 = null, sid = 0;
    for (const t of lab) { const list = await api(A, `/lab/params?service_id=${t.id}`); p0 = list.find((q) => q.result_type !== 'heading' && q.active !== 0); if (p0) { sid = t.id; break; } }
    assert.ok(p0, 'a lab test of the fixture has a parameter');
    const NUM = ['seq', 'ref_low', 'ref_high', 'ref_low_m', 'ref_high_m', 'ref_low_f', 'ref_high_f', 'ref_low_child', 'ref_high_child', 'child_max_age', 'crit_low', 'crit_high'], TXT = ['name', 'unit', 'method', 'ref_text', 'interpretation'];
    const rules0 = JSON.parse(p0.reference_rules || '[]');
    /** the parameter window as it sends itself: every box as text, the ranges as a list */
    const form = (p, rules) => ({ result_type: p.result_type === 'text' ? 'text' : 'numeric', ...Object.fromEntries([...TXT, ...NUM].map((k) => [k, p[k] == null ? '' : String(p[k])])), active: p.active !== 0, reference_rules: rules });
    const drawn = (p, body, rules) => Object.fromEntries(Object.keys(body).filter((k) => k in p).map((k) => [k, k === 'reference_rules' ? rules : p[k] ?? '']));
    const param = async () => (await api(A, `/lab/params?service_id=${sid}`)).find((q) => q.id === p0.id);
    const save = (tk, body, was) => patch(tk, `/lab/params/${p0.id}`, was ? { ...body, _was: was } : body);
    const high = (p0.ref_high ?? 100) + 1;
    assert.equal((await save(A, { ref_high: high })).status, 200);
    let body = { ...form(p0, rules0), method: 'Typed in the window drawn before' };
    assert.equal((await save(A2, body, drawn(p0, body, rules0))).status, 200);
    let p1 = await param();
    assert.ok(p1.ref_high === high && p1.method === 'Typed in the window drawn before', `the range saved meanwhile is kept — ${p1.ref_high} / ${p1.method}`);
    body = { ...form(p0, rules0), ref_high: String(high + 5) };
    const clash = await save(A2, body, drawn(p0, body, rules0));
    assert.ok(clash.status === 409 && clash.body.clashes.length === 1 && clash.body.clashes[0].label === 'General high' && Number(clash.body.clashes[0].theirs) === high, `the same range is asked about — ${JSON.stringify(clash.body).slice(0, 220)}`);
    assert.equal((await save(A, { reference_rules: [...rules0, { label: 'Adult male', sex: 'Male', min_age: 18, low: 1, high: 2 }] })).status, 200);
    body = { ...form(p0, rules0), interpretation: 'Typed while the ranges changed' };
    assert.equal((await save(A2, body, drawn(p0, body, rules0))).status, 200, 'the window that did not touch the ranges saves');
    p1 = await param();
    assert.ok(JSON.parse(p1.reference_rules || '[]').length === rules0.length + 1 && p1.interpretation === 'Typed while the ranges changed', 'and the ranges saved meanwhile stay');
    body = { ...form(p0, rules0), reference_rules: [...rules0, { label: 'Child', max_age: 12, low: 3, high: 4 }] };
    const rc = (await save(A2, body, drawn(p0, body, rules0))).body.clashes?.find((c) => c.field === 'reference_rules');
    assert.ok(rc && rc.label === 'Age / sex / pregnancy ranges' && /Adult male/.test(rc.theirs_text) && /Child/.test(rc.yours_text), `ranges changed in both windows are asked about in words — ${JSON.stringify(rc)}`);
    const fresh = await param(), fr = JSON.parse(fresh.reference_rules || '[]');
    body = form(fresh, fr);
    assert.equal((await save(A2, body, drawn(fresh, body, fr))).status, 200, 'a window drawn now saves without a question');

    const src = await api(A, '/referral-sources', { kind: 'doctor', name: `Dr. Edit Guard Referrer ${ts}`, hospital: 'Outside clinic', mobile: '9000000001' });
    const rform = (r) => ({ name: r.name || '', hospital: r.hospital || '', speciality: r.speciality || '', mobile: r.mobile || '', remarks: r.remarks || '', active: !!r.active });
    const rwas = (b) => Object.fromEntries(Object.keys(b).map((k) => [k, src[k] ?? '']));
    assert.equal((await patch(R1, `/referral-sources/${src.id}`, { mobile: '9000000002' })).status, 200);
    let rb = { ...rform(src), remarks: 'Sends cardiac cases' };
    assert.equal((await patch(R2, `/referral-sources/${src.id}`, { ...rb, _was: rwas(rb) })).status, 200);
    const r1 = (await api(A, '/referral-sources')).find((r) => r.id === src.id);
    assert.ok(r1.mobile === '9000000002' && r1.remarks === 'Sends cardiac cases' && r1.active === 1, `both counters' changes are kept — ${r1.mobile} / ${r1.remarks}`);
    rb = { ...rform(src), mobile: '9000000003' };
    const rcl = await patch(R2, `/referral-sources/${src.id}`, { ...rb, _was: rwas(rb) });
    assert.ok(rcl.status === 409 && rcl.body.clashes[0].label === 'Mobile' && rcl.body.clashes[0].theirs === '9000000002' && rcl.body.by === 'Counter One', `the same number is asked about — ${JSON.stringify(rcl.body).slice(0, 200)}`);
  });

  /* ---------------------------------------------------------------- doctors on paper */
  const visit = async (n) => {
    const q = await newPatient(n);
    const v = await api(R1, '/encounters', { patient_id: q.id, doctor_id: doc.id });
    if (v.bill?.balance > 0) await api(R1, `/bills/${v.bill.id}/settle`, { request_key: key(), lines: [{ mode: 'cash', amount: v.bill.balance }] });
    await api(N, '/vitals', { encounter_id: v.encounter.id, bp_sys: 120, bp_dia: 80, pulse: 76, temp_f: 98.6, spo2: 98 });   // the doctor's gate
    return v.encounter;
  };
  const note = (tk, e, text) => request(tk, '/consultations', { encounter_id: e.id, chief_complaint: text, status: 'draft' });
  const rx = (tk, e) => request(tk, '/prescriptions', { encounter_id: e.id, items: [{ drug: 'Paracetamol 500 mg', dose: '1 tab', frequency: '1-0-1', duration_days: 3 }], replace: true });
  await check('doctors on paper: new electronic work is refused, a consultation begun before is finished', async () => {
    const begun = await visit(3), waiting = await visit(4);
    const first = await note(D, begun, 'Begun on the screen before the hospital went to paper');
    assert.equal(first.status, 200, `a note in Hybrid — ${JSON.stringify(first.body).slice(0, 200)}`);
    await wait(1100);                                                // the change of mode is told apart from the note by its second
    await api(A, '/admin/operating-mode', { mode: 'paper', reason: 'Edit guard test: doctors write on paper', confirm: true });

    const more = await note(D, begun, 'Begun on the screen before the hospital went to paper, and finished after');
    assert.equal(more.status, 200, `the consultation begun before the change can be finished — ${JSON.stringify(more.body).slice(0, 200)}`);
    assert.equal((await rx(D, begun)).status, 200, 'with its prescription');
    const refused = await note(D, waiting, 'New electronic work while on paper');
    assert.ok(refused.status === 409 && refused.body.error === 'doctor_desk_on_paper', `a new note is refused — ${refused.status} ${JSON.stringify(refused.body).slice(0, 160)}`);
    const refusedRx = await rx(D, waiting);
    assert.ok(refusedRx.status === 409 && refusedRx.body.error === 'doctor_desk_on_paper', `a new prescription is refused — ${refusedRx.status} ${JSON.stringify(refusedRx.body).slice(0, 160)}`);
    const seenLater = await visit(5);                                // registered after the change: on paper from the start
    assert.equal((await note(D, seenLater, 'Registered in Paper mode')).status, 409);

    await api(A, '/admin/operating-mode', { mode: 'hybrid', reason: 'Edit guard test: back to both', confirm: true });
    assert.equal((await note(D, waiting, 'Seen on the screen again')).status, 200, 'out of Paper, the screen works again');
    assert.equal((await rx(D, waiting)).status, 200);
    await api(A, '/admin/operating-mode', { mode: 'paperless', reason: 'Edit guard test: paperless', confirm: true });
    assert.equal((await note(D, seenLater, 'Seen in Paperless')).status, 200, 'Paperless accepts it too');
    await api(A, '/admin/operating-mode', { mode: 'hybrid', reason: 'Edit guard test: back to both', confirm: true });
  });

  /* ---------------------------------------------------------------- a bill of another desk */
  let opBill;
  await check('a bill of another desk is named as that; a number that does not exist is not found', async () => {
    const q = await newPatient(6);
    const v = await api(R1, '/encounters', { patient_id: q.id, doctor_id: doc.id });
    opBill = v.bill;
    assert.ok(opBill?.id && opBill.balance > 0, 'an unpaid consultation bill');
    const other = await request(PH, `/bills/${opBill.id}`);
    assert.ok(other.status === 403 && other.body.error === 'bill_of_another_desk' && other.body.desk === 'reception' && /reception/.test(other.body.detail || ''), `the pharmacy is told whose bill it is — ${other.status} ${JSON.stringify(other.body).slice(0, 200)}`);
    assert.ok(!JSON.stringify(other.body).includes(q.name) && !('items' in other.body) && !('total' in other.body), 'and nothing of the bill itself');
    const none = await request(PH, '/bills/99999999');
    assert.ok(none.status === 404 && none.body.error === 'bill_not_found', `a bill that does not exist — ${none.status} ${none.body.error}`);
    assert.equal((await request(R1, `/bills/${opBill.id}`)).status, 200, 'its own desk opens it');
  });

  /* ---------------------------------------------------------------- what waits to be sent, what was copied away */
  await check('the Patient Messages count is what that screen lists, and the go-live list names messages nobody sent', async () => {
    const badge = async (tk) => (await api(tk, '/dashboard/badges')).messages;
    const listed = async (tk) => (await api(tk, '/messages')).rows.filter((m) => m.status !== 'sent').length;
    const item = async (k) => (await api(A, '/admin/go-live')).items.find((i) => i.key === k);
    assert.equal(await badge(R1), await listed(R1), 'nothing waiting at the start');
    const before = await badge(A);
    const sent = await api(R1, `/bills/${opBill.id}/remind`, {});
    assert.equal(sent.status, 'queued', 'with no SMS gateway a reminder waits');
    assert.equal(await badge(R1), (await listed(R1)), 'the reception counts what its screen lists');
    assert.ok(await badge(R1) >= 1);
    assert.equal(await badge(A), before + 1, 'an administrator counts every waiting message');
    assert.equal(await badge(PH), await listed(PH), 'the pharmacy counts only reminders of its own bills');
    assert.equal(await badge(PH), 0);
    assert.equal(await badge(LB), 0, 'a desk that sends no messages has no count');
    const waiting = await item('messages');
    assert.ok(waiting && waiting.ok === false && /1 message/.test(waiting.detail) && /WhatsApp/.test(waiting.detail), `the go-live list says a message is waiting — ${JSON.stringify(waiting).slice(0, 200)}`);
    await api(R1, `/messages/${sent.id}/sent`, { via: 'whatsapp' });
    assert.equal(await badge(R1), 0, 'sent by WhatsApp: the count is gone');
    assert.equal((await item('messages')).ok, true);
  });

  await check('the go-live list knows when a backup last left the computer', async () => {
    const item = async () => (await api(A, '/admin/go-live')).items.find((i) => i.key === 'offsite');
    const status = async () => (await api(A, '/system/backups')).offsite;
    const folder = (await api(A, '/system/backups')).folder || path.join(dataDir, 'backups');
    const noteFile = path.join(folder, 'offsite-copy.json');
    fs.mkdirSync(folder, { recursive: true });
    assert.equal(await status(), null, 'no copy has left yet');
    assert.ok((await item()).ok === false && /npm run backup:pull/.test((await item()).detail), 'and the list says how to take one');
    fs.writeFileSync(noteFile, JSON.stringify({ at: stamp(new Date()), name: 'hms-test-backup', to: 'the owner\'s computer' }));
    const fresh = await status();
    assert.ok(fresh && fresh.name === 'hms-test-backup' && fresh.to === 'the owner\'s computer', `the note is read — ${JSON.stringify(fresh)}`);
    assert.equal((await item()).ok, true, 'a copy of this week is in order');
    fs.writeFileSync(noteFile, JSON.stringify({ at: stamp(new Date(Date.now() - 20 * 864e5)), name: 'hms-old-backup', to: 'the owner\'s computer' }));
    const old = await item();
    assert.ok(old.ok === false && /more than a week ago/.test(old.detail), `a copy of three weeks ago is not — ${JSON.stringify(old).slice(0, 200)}`);
    for (const bad of ['not json', JSON.stringify({ at: 'yesterday' }), JSON.stringify({ name: 'no date' })]) { fs.writeFileSync(noteFile, bad); assert.equal(await status(), null, `a note that cannot be read counts as no copy (${bad.slice(0, 20)})`); }
    fs.rmSync(noteFile, { force: true });
  });
} catch (e) { failures.push('test run stopped: ' + (e.stack || e.message)); } finally {
  await stop().catch(() => {});
  await wait(300);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* temp folder still locked */ }
}
if (failures.length) { console.log(failures.join('\n')); console.log(`FAIL edit guard: ${checks - failures.length} of ${checks} checks`); process.exit(1); }
console.log(`PASS edit guard: two logins on one record keep each other's changes and are asked only about a real clash; doctors on paper are held by the server; a bill of another desk is named; waiting messages and the off-computer backup are counted — ${checks} checks`);
