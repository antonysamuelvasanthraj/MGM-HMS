import { roleSummary, roleDashboard, defaultView, VIEWS, VIEW_PERM } from '../dashboards.js';
import { Router } from 'express';
import {
  h, fail, all, get, one, insert, update, run, today, setting, setSetting, emit, where, nowIso, visibleSettings, SECRET_SETTING, SECRET_MASK, settingInt, dateField,
} from '../lib.js';
import { validateSetting, settingsSchema, SETTING_BY_KEY } from '../settings-schema.js';
import { mergeEdit } from '../edit-merge.js';
import { folderWritable } from '../backup.js';
import { resetAuthSettings } from '../auth.js';
import { login, logout, publicUser, requireAuth, requirePerm, can, ROLE_PERMS, sessionCookie, verifyPassword, hashPassword } from '../auth.js';
import { checkPassword } from '../password-policy.js';
import { demoBlocked } from './demo.js';
import { unreadTotal } from './staff-work.js';
import { billScope } from './billing.js';
import { clientCount } from '../realtime.js';
import { goLiveCheck } from '../go-live.js';
import { gatewayConfigured } from '../messages.js';
import { WORKFLOW_KEYS, deriveMode } from '../operating-mode.js';

export const core = Router();

/* ------------------------------------------------------------------ session */

/* Wrong-password throttle: the server may be reachable from the internet (demo tunnel). */
const FAILS = new Map();            // key -> [timestamps]
// Settings → Security: how many wrong passwords, and for how long sign-in then pauses
const LIMIT = () => settingInt('login_max_attempts', 8, 3, 50);
const LOCK_MINUTES = () => settingInt('login_lock_minutes', 10, 1, 1440);
const WINDOW = 24 * 60 * 60 * 1000;                     // cleanup horizon; the live window is LOCK_MINUTES
const recent = (k) => (FAILS.get(k) || []).filter((t) => Date.now() - t < LOCK_MINUTES() * 60e3);
setInterval(() => { for (const [k] of FAILS) if (!recent(k).length) FAILS.delete(k); }, WINDOW).unref();

core.post('/auth/login', h((req, res) => {
  const { password, counter_id } = req.body || {};
  const username = String(req.body?.username ?? '').trim();
  // Counted per computer, and per user name on that computer — so wrong tries from elsewhere do not lock a colleague out.
  // A name guessed from many computers is still slowed, at five times the limit.
  const name = username.toLowerCase(), wide = `user:${name}`;
  const keys = [`ip:${req.ip}`, `user:${name}@${req.ip}`];
  if (keys.some((k) => recent(k).length >= LIMIT()) || recent(wide).length >= LIMIT() * 5) return res.status(429).json({ error: 'too_many_attempts', retry_after_minutes: LOCK_MINUTES() });
  keys.push(wide);
  const failed = () => { for (const k of keys) FAILS.set(k, [...recent(k), Date.now()]); return res.status(401).json({ error: 'invalid_credentials' }); };
  if (demoBlocked(username)) return failed();   // demo accounts only work in demo mode
  const r = login(username || '', password || '', {
    counter_id: counter_id || null,
    agent: req.headers['user-agent'] || '',
    ip: req.ip,
  });
  if (!r) return failed();
  for (const k of keys) FAILS.delete(k);
  // Sign-in and restored sessions expose the same selected cash desk.
  // Views render immediately after login, before /auth/me is called again.
  r.user.counter = counter_id ? get('SELECT * FROM counters WHERE id=?', counter_id) : null;
  insert('audit_log', { user_id: r.user.id, user_name: r.user.name, action: 'login', entity: 'session', ip: req.ip });
  res.setHeader('Set-Cookie', sessionCookie(req, r.token));
  res.json(r);
}));

core.post('/auth/logout', h((req, res) => { if (req.token) logout(req.token); res.setHeader('Set-Cookie', sessionCookie(req, '')); return { ok: true }; }));

/** Change my own password: the current one is asked for, and every other session of mine is signed out. */
core.post('/auth/password', requireAuth, h((req) => {
  const b = req.body || {};
  const u = get('SELECT * FROM users WHERE id=?', req.user.id);
  const key = `pw:${u.id}`;
  if (recent(key).length >= LIMIT()) fail(429, 'too_many_attempts', { retry_after_minutes: LOCK_MINUTES() });
  if (!verifyPassword(String(b.current ?? ''), u.password_hash)) { FAILS.set(key, [...recent(key), Date.now()]); fail(403, 'current_password_wrong'); }
  FAILS.delete(key);
  const next = String(b.password ?? '');
  checkPassword(next, { required: true, username: u.username });
  if (next === String(b.current)) fail(400, 'password_unchanged');
  run('UPDATE users SET password_hash=? WHERE id=?', hashPassword(next), u.id);
  run('DELETE FROM sessions WHERE user_id=? AND token<>?', u.id, req.token || '');
  emit(req, { topics: ['admin'], event: 'user.saved', data: { id: u.id }, action: 'user.password.change', entity: 'users', entityId: u.id,
    detail: { before: null, after: { password: '***' }, reason: 'Changed by the user' } });
  return { ok: true };
}));

core.get('/auth/me', h((req, res) => {
  if (!req.user) return res.status(401).json({ error: 'not_authenticated' });
  const u = get('SELECT * FROM users WHERE id=?', req.user.id);
  const counter = req.user.counter_id ? get('SELECT * FROM counters WHERE id=?', req.user.counter_id) : null;
  // every start of the app renews the cookie in its script-proof form (older sign-ins left a readable one)
  if (req.token) res.setHeader('Set-Cookie', sessionCookie(req, req.token));
  res.json({ user: { ...publicUser(u), counter } });
}));

/* Public counter list — used on the login page before authentication. */
core.get('/counters', h(() => all('SELECT id, code, name FROM counters WHERE active=1 ORDER BY name')));


core.get('/auth/roles', h(() => ({ roles: Object.keys(ROLE_PERMS), perms: ROLE_PERMS })));

/* -------------------------------------------------------------------- meta */

core.get('/meta', requireAuth, h((req) => ({
  environment: process.env.HMS_ENV || 'local',   // 'demo' shows the DEMO ENVIRONMENT badge; never set it in production
  settings: visibleSettings(req.user, can),
  departments: all('SELECT * FROM departments WHERE active=1 ORDER BY name'),
  doctors: all(`SELECT u.id, u.name, u.role, u.designation, u.qualification, u.op_fee, u.followup_fee,
                       u.department_id, u.reg_no, u.staff_code, d.name AS dept_name, d.code AS dept_code
                  FROM users u LEFT JOIN departments d ON d.id=u.department_id
                 WHERE u.active=1 AND u.role IN ('doctor','radiology','admin') ORDER BY u.name`),
  staff: all(`SELECT id, name, role, designation, staff_code, department_id FROM users WHERE active=1 ORDER BY name`),
  counters: all('SELECT * FROM counters WHERE active=1'),
  wards: all('SELECT * FROM wards ORDER BY name'),
  services: all('SELECT * FROM services WHERE active=1 ORDER BY category, name'),
  packages: all('SELECT * FROM packages WHERE active=1'),
  payers: all('SELECT id, code, name, payer_type FROM payers WHERE active=1 ORDER BY name'),
  serverTime: nowIso(),
})));

/** Go-live checklist (Settings, administrators). Read-only. */
core.get('/admin/go-live', requirePerm('admin.view'), h(() => goLiveCheck()));

core.get('/settings', requireAuth, h((req) => {
  const date=new Date(),year=date.getFullYear()-(date.getMonth()<3?1:0);
  return {...visibleSettings(req.user, can),server_timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,server_financial_year:`${year}-${String(year+1).slice(-2)}`};
}));

const hideSecrets = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, SECRET_SETTING(k) && v ? SECRET_MASK : v]));
core.get('/settings/schema', requireAuth, h(() => settingsSchema()));

core.patch('/settings', requirePerm('admin.write'), h((req) => {
  // two administrators with Settings open at once: what the other saved meanwhile and this page left alone is kept, a
  // setting both changed is asked about (server/edit-merge.js). A secret is never compared, so it is never answered.
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    const was = req.body._was;
    if (was && typeof was === 'object' && !Array.isArray(was)) for (const k of Object.keys(was)) if (SECRET_SETTING(k) || !SETTING_BY_KEY.has(k)) delete was[k];
    const keys = Object.keys(req.body).filter((k) => SETTING_BY_KEY.has(k) && !SECRET_SETTING(k));
    const stored = Object.fromEntries(keys.map((k) => [k, get('SELECT value FROM settings WHERE key=?', k)?.value ?? '']));
    const shown = (k, v) => { const f = SETTING_BY_KEY.get(k); return f.type === 'bool' ? (['1', 'true', 'on'].includes(String(v)) ? 'On' : 'Off') : f.type === 'enum' ? (f.options.find(([o]) => o === String(v))?.[1] ?? null) : null; };
    mergeEdit(req, stored, { fields: keys, labels: Object.fromEntries(keys.map((k) => [k, SETTING_BY_KEY.get(k).label])), words: shown,
      // the audit row of a settings save keeps only what it changed, so the last save naming this setting is the one meant
      who: (clashes, me) => { const find = (others) => get(`SELECT user_name, at FROM audit_log WHERE entity='settings' AND action='settings.update' AND detail LIKE ?${others ? ' AND user_id IS NOT ?' : ''} ORDER BY id DESC LIMIT 1`, `%"${clashes[0].field}":%`, ...(others ? [me] : []));
        return find(true) || find(false); } });
  }
  // every key must be a known setting with a value it can take; nothing half-saves
  const problems = [];
  for (const [k, v] of Object.entries(req.body || {})) {
    if (SECRET_SETTING(k) && v === SECRET_MASK) continue;
    try { req.body[k] = validateSetting(k, v); } catch (e) { problems.push({ key: k, reason: e.reason || 'invalid' }); }
  }
  if (req.body?.backup_dir && !folderWritable(req.body.backup_dir)) problems.push({ key: 'backup_dir', reason: 'folder_not_writable' });
  if (problems.length) fail(400, 'invalid_setting', { problems });
  // the hospital operating mode and the department switches it drives belong to the Hospital Admin only
  const modeKeys = Object.keys(req.body || {}).filter((k) => k === 'hospital_mode' || WORKFLOW_KEYS.includes(k) || k === 'dept_entry_enabled' || k === 'duplicate_order_guard');
  if (modeKeys.length && !can(req.user, 'hospital_mode.manage')) fail(403, 'hospital_mode_admin_only', { keys: modeKeys });
  if ('hospital_mode' in (req.body || {})) fail(400, 'use_operating_mode_screen');
  const before = Object.fromEntries(Object.keys(req.body || {}).map((k) => [k, all('SELECT value FROM settings WHERE key=?', k)[0]?.value ?? null]));
  // a masked secret coming back from the form is "unchanged"; only an administrator with write rights may set one
  for (const k of Object.keys(req.body || {})) if (SECRET_SETTING(k) && (req.body[k] === SECRET_MASK || !can(req.user, 'admin.write'))) { delete req.body[k]; delete before[k]; }
  for (const [k, v] of Object.entries(req.body || {})) setSetting(k, v);
  resetAuthSettings();
  let released = 0;
  if (req.body?.release_op_rule === 'immediate' && before.release_op_rule !== 'immediate') {
    released = all("SELECT id FROM orders WHERE status='awaiting_payment' AND category IN ('lab','imaging')").length;
    run("UPDATE orders SET status='ordered' WHERE status='awaiting_payment' AND category IN ('lab','imaging')");
  }
  if (modeKeys.some((k) => WORKFLOW_KEYS.includes(k))) setSetting('hospital_mode', deriveMode(Object.fromEntries(WORKFLOW_KEYS.map((k) => [k, setting(k)]))));
  // the audit row keeps only what actually changed (the form sends every field)
  const changed = Object.keys(req.body || {}).filter((k) => String(before[k] ?? '') !== String(req.body[k] ?? ''));
  const pick = (o) => Object.fromEntries(changed.map((k) => [k, o[k] ?? null]));
  emit(req, { topics: ['system'], event: 'settings.changed', data: hideSecrets(req.body),
    action: 'settings.update', entity: 'settings', detail: { before: hideSecrets(pick(before)), after: hideSecrets(pick(req.body)), changed: changed.length, released_orders: released } });
  return { ok: true };
}));

/* ------------------------------------------------------------ global search */

core.get('/search', requireAuth, h((req) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return { results: [] };
  const like = `%${q}%`;
  const results = [];
  if (can(req.user,'patient.view')) for (const p of all(
    `SELECT id, uhid, name, mobile, gender, age_years FROM patients
      WHERE uhid LIKE ? OR name LIKE ? OR mobile LIKE ? ORDER BY name LIMIT 8`, like, like, like))
    results.push({ type: 'patient', id: p.id, title: p.name, sub: `${p.uhid} · ${p.gender} ${p.age_years}y · ${p.mobile || '—'}`, route: `/patient/${p.id}`, icon: 'person' });
  const scope = billScope(req.user);
  if (scope !== null) for (const b of all(
    `SELECT b.id, b.bill_no, b.total, b.balance, b.status, p.name FROM bills b JOIN patients p ON p.id=b.patient_id
      WHERE b.bill_no LIKE ? ${scope ? `AND (${scope})` : ''} ORDER BY b.id DESC LIMIT 5`, like))
    results.push({ type: 'bill', id: b.id, title: b.bill_no, sub: `${b.name} · ₹${b.total} · ${b.status}`, route: `/bills?bill=${b.id}`, icon: 'receipt_long' });
  if (can(req.user,'patient.view')) for (const e of all(
    `SELECT e.id, e.encounter_no, e.token_no, p.name FROM encounters e JOIN patients p ON p.id=e.patient_id
      WHERE e.encounter_no LIKE ? ORDER BY e.id DESC LIMIT 5`, like))
    results.push({ type: 'encounter', id: e.id, title: e.encounter_no, sub: `${e.name} · Token ${e.token_no ?? '—'}`, route: `/visit/${e.id}`, icon: 'badge' });
  if (can(req.user,'patient.view') && /^\d+$/.test(q)) {
    for (const e of all(
      `SELECT e.id, e.token_no, p.name, u.name doctor FROM encounters e JOIN patients p ON p.id=e.patient_id
         LEFT JOIN users u ON u.id=e.doctor_id
        WHERE e.visit_date=? AND e.token_no=? LIMIT 5`, today(), +q))
      results.push({ type: 'token', id: e.id, title: `Token ${e.token_no}`, sub: `${e.name} · ${e.doctor || '—'}`, route: `/visit/${e.id}`, icon: 'confirmation_number' });
  }
  return { results };
}));

/* --------------------------------------------------------------- dashboards */

core.get('/dashboard/summary', requireAuth, h((req) => {
  const scoped=roleSummary(req.user,req.query.date); if(scoped)return scoped;
  const d = dateField(req.query.date, { fallback: today(), code: 'report_date_invalid' });
  const opd = one('SELECT count(*) FROM encounters WHERE visit_date=? AND kind=?', d, 'OP') || 0;
  const pending = one("SELECT count(*) FROM encounters WHERE visit_date=? AND payment_status='pending'", d) || 0;
  // collections and dues are for the logins that work with money; everyone else gets the counts only
  const seesMoney = ['finance.view', 'reports.collection', 'payment.collect', 'payment.view', 'dash.owner', 'dash.reception'].some((p) => can(req.user, p));
  const collections = seesMoney ? one('SELECT coalesce(sum(amount),0) FROM payments WHERE pay_date=? AND cancelled=0', d) || 0 : null;
  const cash = seesMoney ? one("SELECT coalesce(sum(amount),0) FROM payments WHERE pay_date=? AND cancelled=0 AND mode='cash'", d) || 0 : null;
  const digital = seesMoney ? collections - cash : null;
  const outstanding = seesMoney ? one("SELECT coalesce(sum(balance),0) FROM bills WHERE status IN ('unpaid','partial')") || 0 : null;
  const beds = get(`SELECT count(*) total,
                           sum(status='occupied') occupied,
                           sum(status='vacant') vacant,
                           sum(status='reserved') reserved,
                           sum(status='cleaning') cleaning FROM beds`);
  return {
    date: d,
    opd_today: opd,
    new_patients: one('SELECT count(*) FROM patients WHERE date(created_at)=?', d) || 0,
    payment_pending: pending,
    waiting: one("SELECT count(*) FROM encounters WHERE visit_date=? AND stage IN ('registered','vitals_pending','vitals_done','ready')", d) || 0,
    in_consult: one("SELECT count(*) FROM encounters WHERE visit_date=? AND stage='in_consult'", d) || 0,
    completed: one("SELECT count(*) FROM encounters WHERE visit_date=? AND stage IN ('consulted','services_pending','closed')", d) || 0,
    collections, cash, digital, outstanding,
    bills_today: one('SELECT count(*) FROM bills WHERE bill_date=?', d) || 0,
    admitted: one("SELECT count(*) FROM admissions WHERE status NOT IN ('discharged')") || 0,
    discharges_today: one('SELECT count(*) FROM admissions WHERE date(discharged_at)=?', d) || 0,
    beds,
    occupancy: beds.total ? Math.round((beds.occupied / beds.total) * 100) : 0,
    lab_pending: one("SELECT count(*) FROM orders WHERE category='lab' AND status NOT IN ('verified','cancelled')") || 0,
    lab_critical: one("SELECT count(DISTINCT o.id) FROM orders o JOIN lab_results r ON r.order_id=o.id WHERE r.flag='critical' AND o.status<>'verified'") || 0,
    imaging_pending: one("SELECT count(*) FROM orders WHERE category='imaging' AND status NOT IN ('verified','cancelled')") || 0,
    emergency_active: one("SELECT count(*) FROM emergency_cases WHERE status NOT IN ('discharged','admitted','referred','lama','death')") || 0,
    emergency_red: one("SELECT count(*) FROM emergency_cases WHERE triage IN ('1','2') AND status NOT IN ('discharged','admitted','referred','lama','death')") || 0,
    ot_today: one('SELECT count(*) FROM ot_bookings WHERE date(scheduled_at)=?', d) || 0,
    rx_pending: one("SELECT count(*) FROM prescriptions WHERE status='active'") || 0,
    expiring_batches: one("SELECT count(*) FROM medicine_batches WHERE qty>0 AND expiry <= date('now','localtime','+90 day')") || 0,
    low_stock: one(`SELECT count(*) FROM (SELECT m.id FROM medicines m LEFT JOIN medicine_batches b ON b.medicine_id=m.id
                      GROUP BY m.id HAVING coalesce(sum(b.qty),0) <= m.reorder_level)`) || 0,
    sync_queued: one("SELECT count(*) FROM sync_queue WHERE status='queued'") || 0,
    sync_failed: one("SELECT count(*) FROM sync_queue WHERE status='failed'") || 0,
    claims_open: one("SELECT count(*) FROM insurance_claims WHERE status NOT IN ('settled','rejected')") || 0,
    stations_online: clientCount(),
  };
}));

/** Role dashboard. `view` defaults to the caller's own; others need that dashboard's permission. */
core.get('/dashboard/role', requireAuth, h((req) => {
  const available = Object.keys(VIEWS).filter((v) => can(req.user, VIEW_PERM[v]));
  const preferred = defaultView(req.user.role);
  const view = req.query.view || (available.includes(preferred) ? preferred : available[0]);
  if (!view || !VIEWS[view]) fail(404, 'no_dashboard_for_role');
  if (!can(req.user, VIEW_PERM[view])) fail(403, 'forbidden', { need: VIEW_PERM[view] });
  const query = { ...req.query };
  if (req.user.role === 'doctor') delete query.doctor_id;   // a doctor sees only their own queue
  return {
    ...roleDashboard(view, req.user, query),
    available,
  };
}));

core.get('/dashboard/badges', requireAuth, h((req) => {
  const d = today();
  return {
    'op-registration': one('SELECT count(*) FROM encounters WHERE visit_date=? AND kind=?', d, 'OP') || 0,
    'op-fee-collection': one("SELECT count(*) FROM encounters WHERE visit_date=? AND payment_status='pending'", d) || 0,
    'vitals-queue': one("SELECT count(*) FROM encounters WHERE visit_date=? AND stage IN ('registered','vitals_pending')", d) || 0,
    'doctor-queue': one("SELECT count(*) FROM encounters WHERE visit_date=? AND stage IN ('vitals_done','ready')", d) || 0,
    'visit-tracking': one("SELECT count(*) FROM encounters WHERE visit_date=? AND stage NOT IN ('closed','cancelled')", d) || 0,
    'laboratory': one("SELECT count(*) FROM orders WHERE category='lab' AND status NOT IN ('verified','cancelled')") || 0,
    'imaging': one("SELECT count(*) FROM orders WHERE category='imaging' AND status NOT IN ('verified','cancelled')") || 0,
    'pharmacy-sales': one("SELECT count(*) FROM prescriptions WHERE status='active'") || 0,
    'emergency': one("SELECT count(*) FROM emergency_cases WHERE status NOT IN ('discharged','admitted','referred','lama','death')") || 0,
    'admissions': one("SELECT count(*) FROM admissions WHERE status NOT IN ('discharged')") || 0,
    'discharge': one("SELECT count(*) FROM admissions WHERE status IN ('discharge_initiated','clinically_cleared')") || 0,
    'icu': one(`SELECT count(*) FROM admissions a JOIN beds b ON b.id=a.bed_id JOIN wards w ON w.id=b.ward_id
                 WHERE w.kind IN ('icu','nicu','picu','hdu') AND a.status<>'discharged'`) || 0,
    'nursing': one("SELECT count(*) FROM med_admin WHERE status='due'") || 0,
    'bills': (() => { const sc = billScope(req.user); return sc === null ? 0 : one(`SELECT count(*) FROM bills b WHERE b.status IN ('unpaid','partial')${sc ? ` AND ${sc}` : ''}`) || 0; })(),
    'insurance': one("SELECT count(*) FROM insurance_claims WHERE status NOT IN ('settled','rejected')") || 0,
    'ot-schedule': one('SELECT count(*) FROM ot_bookings WHERE date(scheduled_at)=?', d) || 0,
    'maternity': one("SELECT count(*) FROM maternity_cases WHERE stage<>'postnatal'") || 0,
    'appointments': one('SELECT count(*) FROM appointments WHERE date(slot_start)=?', d) || 0,
    // no count while the cloud sync queue is switched off: old queued rows are not work waiting for anyone
    'local-sync': setting('sync_queue_enabled', '0') === '1' ? (one("SELECT count(*) FROM sync_queue WHERE status IN ('queued','failed')") || 0) : 0,
    'quality': one("SELECT count(*) FROM quality_incidents WHERE status<>'closed'") || 0,
    'stock': one("SELECT count(*) FROM medicine_batches WHERE qty>0 AND expiry <= date('now','localtime','+90 day')") || 0,
    'service-payments': one("SELECT count(DISTINCT coalesce(bi.bill_id, -o.id)) FROM orders o LEFT JOIN bill_items bi ON bi.order_id=o.id WHERE o.status='awaiting_payment'") || 0,
    'approvals': one("SELECT count(*) FROM bills WHERE approval_request IS NOT NULL AND status<>'cancelled'") || 0,
    'indents': (one("SELECT count(*) FROM ward_indents WHERE status IN ('requested','partially_dispensed')") || 0)+(one("SELECT count(*) FROM ward_replacements WHERE status NOT IN ('replaced','reversed')")||0),
    'transfers': one("SELECT count(*) FROM stock_transfers WHERE status IN ('requested','approved','issued','partially_received')") || 0,
    'staff-workspace': unreadTotal(req.user.id),
    'housekeeping': one("SELECT count(*) FROM beds WHERE status='cleaning'") || 0,
    // patient messages that somebody has to send: without a gateway every waiting one (they go by WhatsApp from the
    // Patient Messages screen), with a gateway only those it gave up on
    // — counted as the Patient Messages screen lists them for this login (a desk sees the reminders of its own bills),
    // and never a portal sign-in code, which nobody can send by hand
    'messages': (() => {
      if (!(can(req.user, 'payment.collect') || can(req.user, 'finance.view') || can(req.user, 'admin.view'))) return 0;
      const sc = billScope(req.user);
      return one(`SELECT count(*) FROM patient_messages m WHERE m.status IN (${gatewayConfigured() ? "'failed'" : "'queued','failed'"}) AND substr(coalesce(m.ref_type,''),1,7) <> 'portal_'
        ${sc ? `AND m.ref_type='bill_due' AND m.ref_id IN (SELECT b.id FROM bills b WHERE ${sc})` : ''}`) || 0;
    })(),
    // reviewers: summaries waiting for their signature; counsellors: transcripts waiting for a summary
    'counselling': can(req.user, 'counsel.review') ? one("SELECT count(*) FROM counselling_sessions WHERE status='summary_draft' AND doctor_id=?", req.user.id) || 0
      : can(req.user, 'counsel.write') ? one("SELECT count(*) FROM counselling_sessions WHERE status='transcribed' AND counsellor_id=?", req.user.id) || 0 : 0,
    'grn': can(req.user, 'inventory.approve') || can(req.user, 'purchase.view') ? one("SELECT count(*) FROM price_alerts WHERE status IN ('open','escalated')") || 0 : 0,
    // the store sees requests to act on; everyone else sees their department's issued requests still to confirm
    'stores': can(req.user, 'stores.view') || can(req.user, 'stores.write')
      ? one("SELECT count(*) FROM store_requests WHERE status IN ('pending','partly_issued')") || 0
      : one("SELECT count(*) FROM store_requests WHERE status IN ('issued','partly_issued') AND received_at IS NULL AND (requested_by=? OR department_id=?)", req.user.id, req.user.department_id || -1) || 0,
  };
}));

/* ------------------------------------------------------------ notifications */

core.get('/notifications', requireAuth, h((req) => all(
  `SELECT * FROM notifications WHERE (user_id=? OR user_id IS NULL) AND (role IS NULL OR role=?)
    ORDER BY id DESC LIMIT 50`, req.user.id, req.user.role)));

core.post('/notifications/:id/read', requireAuth, h((req) => {
  if (!get('SELECT id FROM notifications WHERE id=? AND (user_id=? OR user_id IS NULL) AND (role IS NULL OR role=?)', +req.params.id,req.user.id,req.user.role)) fail(404,'notification_not_found');
  update('notifications', +req.params.id, { read_at: nowIso() });
  return { ok: true };
}));

/* ------------------------------------------------------------------- audit */

/**
 * A desk downloaded a table as CSV or Excel. Only the report centre recorded its
 * exports, so the 29 other download buttons — bills, collections, audit,
 * attendance, consultation history — took patient and money data off the system
 * leaving no trace of who took it. The shared download helpers in
 * client/src/ui.js and client/src/excel.js post here, so the trail does not
 * depend on each screen remembering to ask.
 *
 * Nothing is gated on the result: refusing the entry would only mean the file
 * leaves without a record, which is the worse outcome.
 */
// a login records at most EXPORTS_A_MINUTE files a minute: enough for any real use, and the trail cannot be flooded
const EXPORTS_A_MINUTE = 30;
const exportsBy = new Map();   // user id -> times of the last records
core.post('/audit/export', requireAuth, h((req) => {
  const b = req.body || {};
  const now = Date.now();
  const times = (exportsBy.get(req.user.id) || []).filter((t) => now - t < 60000);
  if (times.length >= EXPORTS_A_MINUTE) fail(429, 'too_many_exports');
  exportsBy.set(req.user.id, [...times, now]);
  emit(req, { topics: ['audit'], event: 'data.exported', action: 'data.export', entity: 'exports', entityId: null,
    detail: { filename: String(b.filename || '').slice(0, 160), rows: Math.min(10000000, Math.max(0, Math.trunc(Number(b.rows) || 0))), format: b.format === 'excel' ? 'excel' : 'csv' } });
  return { ok: true };
}));

core.get('/audit', requirePerm('audit.view'), h((req) => {
  const w = [], a = [];
  if (req.query.from) { w.push('date(l.at) >= ?'); a.push(req.query.from); }
  if (req.query.to) { w.push('date(l.at) <= ?'); a.push(req.query.to); }
  if (req.query.user_id && req.query.user_id !== 'all') { w.push('l.user_id = ?'); a.push(+req.query.user_id); }
  if (req.query.entity && req.query.entity !== 'all') { w.push('l.entity = ?'); a.push(req.query.entity); }
  if (req.query.action) { w.push('l.action LIKE ?'); a.push(`%${req.query.action}%`); }
  if (req.query.entity_id) { w.push('l.entity_id = ?'); a.push(+req.query.entity_id); }
  if (req.query.q) { w.push('(l.detail LIKE ? OR l.reason LIKE ? OR l.user_name LIKE ?)'); const q = `%${req.query.q}%`; a.push(q, q, q); }
  const rows = all(`SELECT l.* FROM audit_log l ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY l.id DESC LIMIT ?`,
    ...a, Math.min(+req.query.limit || 300, 2000));
  const parse = (t) => { try { return t ? JSON.parse(t) : null; } catch { return t; } };
  for (const r of rows) { r.before = parse(r.before_json); r.after = parse(r.after_json); r.detail = parse(r.detail); delete r.before_json; delete r.after_json; }
  return {
    rows,
    entities: all('SELECT entity, count(*) n FROM audit_log WHERE entity IS NOT NULL GROUP BY entity ORDER BY n DESC').map((r) => r.entity),
    users: all('SELECT DISTINCT u.id, u.name FROM audit_log l JOIN users u ON u.id=l.user_id ORDER BY u.name'),
  };
}));

/* ------------------------------------------------------------- system info */

// Anyone may ask whether the server is up; what it is connected to is for signed-in staff.
core.get('/system/health', h((req) => (!req.user ? { ok: true, serverTime: nowIso() } : {
  ok: true,
  stations_online: clientCount(),
  db: 'sqlite (local)',
  lan_ip: setting('lan_ip'),
  cloud_endpoint: setting('cloud_endpoint'),
  sync_queued: one("SELECT count(*) FROM sync_queue WHERE status='queued'") || 0,
  sync_failed: one("SELECT count(*) FROM sync_queue WHERE status='failed'") || 0,
  uptime_s: Math.round(process.uptime()),
  serverTime: nowIso(),
})));
