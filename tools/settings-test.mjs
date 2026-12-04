/**
 * Settings must really work: every registered setting is stored, validated, audited and read by the code,
 * and the behavioural ones (sign-out after inactivity, login lockout, password length, numbering, logo upload,
 * message texts, backup folder, integrations status) change what the HMS does — with no code change.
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
const port = process.env.HMS_TEST_PORT_SETTINGS || '4398';
let server, token, output = '', checks = 0;
const failures = [];
const check = async (label, fn) => { checks++; try { await fn(); } catch (e) { failures.push(`${label}: ${e.message}`); } };

/* ---- static: every registered setting is read by the application somewhere */
const { SETTINGS } = await import('../server/settings-schema.js');
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
const code = [...walk(path.join(root, 'server')), ...walk(path.join(root, 'client', 'src'))]
  .filter((f) => /\.(m?js)$/.test(f) && !/settings-schema\.js$|views[\\/]settings\.js$/.test(f)).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
for (const s of SETTINGS) await check(`setting ${s.key} is used by the code`, () => assert.ok(code.includes(`'${s.key}'`) || code.includes(`"${s.key}"`) || code.includes(`.${s.key}`), 'never read'));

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
  const request = async (p, body, method = body === undefined ? 'GET' : 'POST', tk = token) => {
    const r = await fetch(`${base}/api${p}`, { method, headers: { 'Content-Type': 'application/json', ...(tk ? { 'X-Session': tk } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const api = async (...a) => { const r = await request(...a); assert.equal(r.status, 200, `${a[0]} → ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
  const login = async (u, pw = 'surely') => (await api('/auth/login', { username: u, password: pw })).token;
  const db = (rw = false) => new DatabaseSync(path.join(dataDir, 'surelyhms.db'), { readOnly: !rw });
  const admin = token = await login('admin');
  const reception = await login('reception');

  /* ---- storage, validation, audit, permissions */
  const all = await api('/settings');
  for (const s of SETTINGS.filter((x) => !x.mode)) await check(`setting ${s.key} has a stored value`, () => assert.ok(s.key in all, 'missing'));
  await check('schema served to the settings screen', async () => { const sc = await api('/settings/schema'); assert.ok(sc.groups.length >= 8 && sc.settings.length >= 50); });
  await check('unknown key refused', async () => { const r = await request('/settings', { made_up_key: '1' }, 'PATCH'); assert.equal(r.status, 400); assert.equal(r.body.problems[0].reason, 'unknown_setting'); });
  await check('out-of-range number refused, nothing saved', async () => {
    const r = await request('/settings', { reminder_hour: '3', hospital_name: 'Should not save' }, 'PATCH'); assert.equal(r.status, 400);
    assert.notEqual((await api('/settings')).hospital_name, 'Should not save');
  });
  await check('bad e-mail / URL / GSTIN / enum refused', async () => {
    const r = await request('/settings', { email: 'x', cloud_base_url: 'ftp://x', gstin: '123', release_op_rule: 'whenever', sms_gateway_url: 'https://x.example/send' }, 'PATCH');
    assert.equal(r.status, 400); assert.equal(r.body.problems.length, 5);
  });
  await check('internal flags cannot be changed from settings', async () => assert.equal((await request('/settings', { hospital_mode: 'paperless' }, 'PATCH')).status, 400));
  await check('valid change saved and audited with before / after', async () => {
    await api('/settings', { hospital_name: 'Settings Test Hospital', phone: '040-1234567', payer_auto_approve: 'Trust, corporate' }, 'PATCH');
    const s = await api('/settings'); assert.equal(s.hospital_name, 'Settings Test Hospital'); assert.equal(s.payer_auto_approve, 'trust,corporate');
    const d = db(); try { const a = d.prepare("SELECT detail FROM audit_log WHERE action='settings.update' ORDER BY id DESC LIMIT 1").get(); const x = JSON.parse(a.detail); assert.equal(x.after.hospital_name, 'Settings Test Hospital'); assert.ok('hospital_name' in x.before); } finally { d.close(); }
  });
  await check('reception cannot change settings', async () => assert.equal((await request('/settings', { phone: '1' }, 'PATCH', reception)).status, 403));
  await check('gateway secret hidden from non-administrators', async () => {
    await api('/settings', { sms_gateway_header: 'Authorization: Bearer SECRET-123' }, 'PATCH');
    const s = await api('/settings', undefined, 'GET', reception); assert.ok(!JSON.stringify(s).includes('SECRET-123'));
  });

  /* ---- security settings change behaviour */
  await check('password shorter than the minimum is refused', async () => {
    await api('/settings', { password_min_length: '10' }, 'PATCH');
    const r = await request('/admin/users', { username: 'shortpw', name: 'Short', role: 'reception', password: 'abc12' }); assert.equal(r.status, 400); assert.equal(r.body.error, 'password_too_short'); assert.equal(r.body.min, 10);
    const n = await request('/admin/users', { username: 'nopw', name: 'No password', role: 'reception' }); assert.equal(n.status, 400); assert.equal(n.body.error, 'password_required');
    await api('/admin/users', { username: 'longpw', name: 'Long', role: 'reception', password: 'Long-enough-1' });
    await api('/settings', { password_min_length: '6' }, 'PATCH');
  });
  await check('an idle session is signed out', async () => {
    await api('/settings', { session_idle_minutes: '5' }, 'PATCH');
    await new Promise((r) => setTimeout(r, 5200));            // the idle setting is re-read every 5 seconds at most
    const t = await login('nurse');
    const d = db(true); try { d.prepare("UPDATE sessions SET last_seen=datetime('now','localtime','-10 minutes') WHERE token=?").run(t); } finally { d.close(); }
    assert.equal((await request('/auth/me', undefined, 'GET', t)).status, 401);
    const fresh = await login('nurse'); assert.equal((await request('/auth/me', undefined, 'GET', fresh)).status, 200);
    await api('/settings', { session_idle_minutes: '720' }, 'PATCH');
  });

  /* ---- document numbering */
  const p = await api('/patients', { name: 'Settings test patient', gender: 'Male', age_years: 30, mobile: '9876500999' });
  await check('bill numbers follow the numbering set in Settings', async () => {
    const seq = (await api('/admin/sequences')).find((s) => s.name === 'bill_short');
    await api('/admin/sequences/bill_short', { prefix: 'INV-{P}/', width: 4, period: 'day', next_val: seq.next_val + 100, reason: 'Test format' }, 'PATCH');
    const b = await api('/bills', { patient_id: p.id, bill_type: 'OP', items: [{ description: 'Test', category: 'procedure', qty: 1, rate: 100 }] });
    assert.match(b.bill_no, /^INV-\d{6}\/\d{4}$/);
    assert.equal((await request('/admin/sequences/bill_short', { period: '', reason: 'x' }, 'PATCH')).status, 400);   // {P} with no date part
    await api('/admin/sequences/bill_short', { prefix: 'B', width: 6, period: '', reason: 'Back to the standard' }, 'PATCH');
    const u = await api('/patients', { name: 'Numbering check', gender: 'Female', age_years: 20 }); assert.match(u.uhid, /^P\d{6}$/);
    assert.equal((await request('/admin/sequences/bill_short', { next_val: 1, reason: 'x' }, 'PATCH')).status, 409);
    assert.equal((await request('/admin/sequences/bill_short', { prefix: 'BAD PREFIX!', reason: 'x' }, 'PATCH')).status, 400);
    assert.equal((await request('/admin/sequences/bill_short', { width: 4 }, 'PATCH')).status, 400);   // reason required
  });

  /* ---- message texts */
  await check('a due reminder uses the text set in Settings', async () => {
    await api('/settings', { msg_tpl_bill_due: 'Hello {patient}: Rs {amount} pending on {bill_no} at {hospital}{call}.' }, 'PATCH');
    const b = (await api(`/bills?patient_id=${p.id}`)).rows[0];
    await api(`/bills/${b.id}/remind`, {});
    const d = db(); try { const m = d.prepare("SELECT body FROM patient_messages WHERE ref_type='bill_due' ORDER BY id DESC LIMIT 1").get();
      assert.equal(m.body, `Hello Settings test patient: Rs 100.00 pending on ${b.bill_no} at Settings Test Hospital or call 040-1234567.`); } finally { d.close(); }
    await api('/settings', { msg_tpl_bill_due: '' }, 'PATCH');
    await api(`/bills/${b.id}/remind`, {});
    const d2 = db(); try { assert.match(d2.prepare("SELECT body FROM patient_messages WHERE ref_type='bill_due' ORDER BY id DESC LIMIT 1").get().body, /^Dear Settings test patient, an amount of Rs 100\.00 is due on bill/); } finally { d2.close(); }
  });

  /* ---- logo upload */
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await check('uploaded logo is served everywhere; reset brings back the built-in one', async () => {
    const builtIn = Buffer.from(await (await fetch(`${base}/branding/logo`)).arrayBuffer());
    await api('/admin/branding/logo', { data: `data:image/png;base64,${png.toString('base64')}` });
    const served = Buffer.from(await (await fetch(`${base}/branding/logo`)).arrayBuffer());
    assert.ok(served.equals(png), 'uploaded image not served');
    assert.ok((await api('/settings')).brand_logo_v, 'no cache-busting version');
    assert.equal((await request('/admin/branding/logo', { data: 'data:image/png;base64,PHN2Zz4=' })).status, 400);   // not really an image
    assert.equal((await request('/admin/branding/logo', { data: `data:image/png;base64,${png.toString('base64')}` }, 'POST', reception)).status, 403);
    await api('/admin/branding/logo', undefined, 'DELETE');
    assert.ok(Buffer.from(await (await fetch(`${base}/branding/logo`)).arrayBuffer()).equals(builtIn));
  });

  /* ---- backups & integrations */
  await check('a backup folder that cannot be written is refused', async () => {
    const file = path.join(dataDir, 'not-a-folder.txt'); fs.writeFileSync(file, 'x');
    const r = await request('/settings', { backup_dir: path.join(file, 'sub') }, 'PATCH'); assert.equal(r.status, 400); assert.equal(r.body.problems[0].reason, 'folder_not_writable');
  });
  await check('backup folder and count follow Settings', async () => {
    const dir = path.join(dataDir, 'elsewhere-backups');
    await api('/settings', { backup_dir: dir, backup_keep: '12' }, 'PATCH');
    const st = await api('/system/backups'); assert.equal(path.resolve(st.folder), path.resolve(dir)); assert.equal(st.auto_kept, 12);
    const i = await api('/admin/integrations'); assert.equal(i.backups.writable, true); assert.equal(i.backups.keep, 12);
  });
  await check('transcription engine path follows Settings', async () => {
    await api('/settings', { whisper_dir: path.join(dataDir, 'no-whisper'), whisper_model: 'ggml-base.bin' }, 'PATCH');
    const i = await api('/admin/integrations'); assert.equal(i.transcription.ready, false); assert.ok(i.transcription.model.endsWith('ggml-base.bin')); assert.ok(i.transcription.folder.includes('no-whisper'));
    assert.equal((await request('/settings', { whisper_model: '../../evil' }, 'PATCH')).status, 400);
  });
  await check('SMS test explains a missing gateway', async () => { await api('/settings', { sms_gateway_url: '' }, 'PATCH'); const r = await api('/admin/integrations/sms-test', { mobile: '9876500999' }); assert.equal(r.ok, false); });
  await check('integrations status is for administrators only', async () => assert.equal((await request('/admin/integrations', undefined, 'GET', reception)).status, 403));

  /* ---- last: the lockout also pauses this test computer's address */
  await check('login pauses after the set number of wrong passwords', async () => {
    await api('/settings', { login_max_attempts: '3', login_lock_minutes: '7' }, 'PATCH');
    for (let i = 0; i < 3; i++) assert.equal((await request('/auth/login', { username: 'longpw', password: 'wrong' }, 'POST', null)).status, 401);
    const r = await request('/auth/login', { username: 'longpw', password: 'Long-enough-1' }, 'POST', null);
    assert.equal(r.status, 429); assert.equal(r.body.retry_after_minutes, 7);
  });
} catch (e) {
  failures.push(`setup: ${e.stack || e.message}`);
} finally {
  server?.kill();
  await new Promise((r) => setTimeout(r, 300));
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
}
if (failures.length) { console.error(`FAIL settings: ${failures.length} of ${checks} checks failed\n - ${failures.join('\n - ')}`); process.exit(1); }
console.log(`PASS settings: ${checks} of ${checks} checks (every setting stored, validated, audited and used; security, numbering, branding, messages, backups, integrations)`);
