import express from 'express';
import { preloadLabTestInfo } from './lab-test-info.js';
import { preloadLabCatalog } from './lab-catalog.js';
import { preloadLabCatalog2026 } from './lab-catalog-2026-11.js';
import { backfillPayerCases, syncClaimToBills, releaseApprovedOrders } from './payer-cases.js';
import { syncEncounterPayment } from './lib.js';
import { billCaseToPayer } from './payer-billing.js';
import { audit } from './auth.js';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

import { db, all, get, DATA_DIR } from './db.js';
import { seed, isSeeded, ensureHospitalDepartments, ensureOPDServices } from './seed.js';
import { authMiddleware, sessionForToken } from './auth.js';
import { attachRealtime, publish } from './realtime.js';

import { core } from './routes/core.js';
import { staffWork } from './routes/staff-work.js';
import { patients } from './routes/patients.js';
import { opd } from './routes/opd.js';
import { billing } from './routes/billing.js';
import { clinical } from './routes/clinical.js';
import { diagnostics } from './routes/diagnostics.js';
import { operations } from './routes/operations.js';
import { outsourcing } from './routes/outsourcing.js';
import { labops } from './routes/labops.js';
import { casedocs } from './routes/casedocs.js';
import { pharmacy } from './routes/pharmacy.js';
import { ipd } from './routes/ipd.js';
import { backoffice } from './routes/backoffice.js';
import {schemePayments} from './routes/scheme-payments.js';
import { inventory } from './routes/inventory.js';
import { wardReplacements } from './routes/ward-replacements.js';
import { accounts } from './routes/accounts.js';
import { attachments } from './routes/attachments.js';
import { approvals } from './routes/approvals.js';
import { desk } from './routes/desk.js';
import { payers } from './routes/payers.js';
import { messages } from './routes/messages.js';
import { demo, addMissingDemoAccounts } from './routes/demo.js';
import { consumption } from './routes/consumption.js';
import { visiting } from './routes/visiting.js';
import { referrals } from './routes/referrals.js';
import { maintenance } from './routes/maintenance.js';
import { stores } from './routes/stores.js';
import { priceAlerts, escalatePriceAlerts } from './routes/price-alerts.js';
import { portal } from './routes/portal.js';
import { reportShare } from './routes/report-share.js';
import { counselling, resumeTranscriptions } from './routes/counselling.js';
import { usePackageEngine, useVisitingLedger } from './report-defs.js';
import { doctorLedger } from './routes/visiting.js';
import { packageUsage } from './packages.js';
usePackageEngine(packageUsage);
useVisitingLedger(doctorLedger);
import { sendQueued } from './messages.js';
import { runDailyReminders } from './reminders.js';
import { dailyBackup } from './backup.js';
import { adminSettings, serveBrand } from './routes/admin-settings.js';
import { reportBuilder } from './routes/report-builder.js';
import { accrueAll } from './ipd-charges.js';
import { relinkBillsOnEndedStays } from './bill-visit.js';
import { linkEarlierChargeGroups } from './receipt-charges.js';
import { ensureChart } from './accounting.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(__dirname, '..', 'client');
const PORT = Number(process.env.PORT || 4300);
const HOST = process.env.HMS_HOST || '0.0.0.0';
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) throw new Error('Invalid server port');

ensureChart();
if (!isSeeded()) {
  process.stdout.write('  setting up hospital master data … ');
  const t = Date.now();
  seed();
  console.log(`done in ${((Date.now() - t) / 1000).toFixed(1)}s`);
}

ensureHospitalDepartments();
ensureOPDServices();
preloadLabTestInfo(db);
preloadLabCatalog(db);
preloadLabCatalog2026(db);

// every admission billed to a payer has a case on the Insurance & Payer desk
{
  const n = backfillPayerCases();
  const approved = backfillPayerCases.approved || [];
  if (n) console.log(`  opened ${n} payer case(s) for existing admissions`);
  // cases approved by rule at start-up: release their held work and bill the payer, as an approval at the desk would
  const system = { user: { id: null, name: 'system', role: 'system' }, ip: '' };
  const billed = [];
  for (const no of approved) {
    const c = db.prepare('SELECT id FROM insurance_claims WHERE claim_no=?').get(no);
    if (!c) continue;
    syncClaimToBills(c.id);
    releaseApprovedOrders(c.id);
    try { billed.push(...billCaseToPayer(system, c.id)); } catch (e) { console.error('  payer billing at start-up:', e.message); }
  }
  if (n || approved.length) audit(null, 'payer_case.startup', 'insurance_claims', null,
    { after: { opened: n, approved_automatically: approved, billed_to_payer: billed }, reason: 'Start-up: every payer bill on a case; credit / corporate / trust approved by rule' });
}

// One time: a visit still open says what its bill says today. Older versions left "paid" on a visit after a
// refund or after later charges on a stay; from now on every change to a bill carries through by itself.
if (!db.prepare('SELECT 1 FROM settings WHERE key=?').get('payment_status_resync_2026_12')) {
  const changed = [];
  const open = db.prepare(`SELECT e.id, e.encounter_no, e.payment_status FROM encounters e
    WHERE e.stage NOT IN ('closed','cancelled') OR e.id IN (SELECT encounter_id FROM admissions WHERE status<>'discharged')`).all();
  for (const e of open) {
    try {
      const after = syncEncounterPayment(e.id);
      if (after && after.payment_status !== e.payment_status) changed.push({ visit: e.encounter_no, before: e.payment_status, after: after.payment_status });
    } catch (err) { console.error('  payment status resync:', e.encounter_no, err.message); }
  }
  db.prepare('INSERT OR IGNORE INTO settings (key,value) VALUES (?,?)').run('payment_status_resync_2026_12', '1');
  if (changed.length) {
    console.log(`  payment status brought in line with the bill on ${changed.length} open visit(s)`);
    audit(null, 'encounter.payment_status_resync', 'encounters', null,
      { after: { visits: changed.slice(0, 200), count: changed.length }, reason: 'Start-up, one time: an open visit shows the payment status of its bill' });
  }
}

// One time: a bill raised after a discharge that the billing page had tied to the finished stay goes where it belongs
// (the out-patient visit of that day, a tests-only visit, or no visit). Amounts, receipts and dues are not touched.
if (!db.prepare('SELECT 1 FROM settings WHERE key=?').get('bill_visit_relink_2026_12')) {
  const moved = relinkBillsOnEndedStays();
  db.prepare('INSERT OR IGNORE INTO settings (key,value) VALUES (?,?)').run('bill_visit_relink_2026_12', '1');
  if (moved.length) console.log(`  ${moved.length} bill(s) raised after a discharge moved off the finished stay: ${moved.map((m) => m.bill_no).join(', ')}`);
}

// One time: money taken with charges on a running stay before the charges carried their key is tied to those charges,
// so its receipt prints what it was taken for. Only the link is written; no amount, receipt or due is changed.
if (!db.prepare('SELECT 1 FROM settings WHERE key=?').get('receipt_charges_link_2026_12')) {
  let linked = [];
  try { linked = linkEarlierChargeGroups(); } catch (err) { console.error('  receipt charges link:', err.message); }
  db.prepare('INSERT OR IGNORE INTO settings (key,value) VALUES (?,?)').run('receipt_charges_link_2026_12', '1');
  if (linked.length) {
    console.log(`  ${linked.length} earlier save(s) of charges on a running stay tied to their receipts`);
    audit(null, 'receipt.charges_linked', 'bill_items', null,
      { after: { saves: linked.slice(0, 200), count: linked.length }, reason: 'Start-up, one time: a receipt taken with charges on a running stay lists those charges' });
  }
}

{ const added = addMissingDemoAccounts(); if (added.length) { console.log(`  demo logins added: ${added.join(', ')}`); audit(null, 'demo.accounts_added', 'users', null, { after: { added }, reason: 'New demo roles while demo mode is on' }); } }

// daily database copy (kept 30 days) and the patient message sender
dailyBackup().then(f => { if (f) console.log(`  daily backup written: ${f}`); });
setInterval(dailyBackup, 60 * 60 * 1000).unref();
setInterval(() => { try { escalatePriceAlerts(); } catch (e) { console.error('[price-alerts]', e); } }, 60 * 60 * 1000).unref();
setInterval(() => { sendQueued().catch(() => {}); }, 60 * 1000).unref();
// daily reminder texts (Settings → Reminder texts): checked every 10 minutes, sent once a day
setInterval(() => { try { runDailyReminders(); } catch (e) { console.error('[reminders]', e); } }, 10 * 60 * 1000).unref();

const app = express();
app.disable('x-powered-by');
// Headers that keep a slipped-through script from loading code from elsewhere, sending data elsewhere, or being framed.
// Screens use inline handlers and styles, so 'unsafe-inline' stays; everything else is this server only.
app.use((req, res, next) => {
  const host = String(req.headers.host || '').replace(/[^A-Za-z0-9.:\-\[\]]/g, '');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:", "font-src 'self' data:", "media-src 'self' blob: data:",
    `connect-src 'self'${host ? ` ws://${host} wss://${host}` : ''}`, "frame-src 'self' blob: data:", "worker-src 'self' blob:",
    "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'self'",
  ].join('; '));
  next();
});
app.set('trust proxy', process.env.HMS_TRUST_PROXY === '1' ? 'loopback' : false);
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version;
const deploymentId = `${APP_VERSION}-${Date.now()}`;
app.get('/api/app-revision', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ revision: deploymentId });
});
/**
 * Health for uptime monitors and the demo tunnel. Says which part failed — application, database or
 * file storage — without paths, URLs or secrets. 200 when healthy, 503 otherwise.
 */
// Which build of the screens is on the server: the newest file time under client/. Open tabs compare it and offer a reload.
let versionCache = { at: 0, v: '' };
function newestClientFile(dir) {
  let newest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'assets') newest = Math.max(newest, newestClientFile(full)); }
    else if (/\.(js|html|css)$/.test(entry.name)) newest = Math.max(newest, fs.statSync(full).mtimeMs);
  }
  return newest;
}
app.get('/api/app-version', (req, res) => {
  if (Date.now() - versionCache.at > 5000) versionCache = { at: Date.now(), v: String(Math.round(newestClientFile(CLIENT))) };
  res.setHeader('Cache-Control', 'no-store');
  res.json({ v: versionCache.v });
});
app.get('/api/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  let database = 'connected', storage = 'writable';
  try { db.prepare('SELECT 1').get(); } catch { database = 'connection_failed'; }
  try { const probe = path.join(DATA_DIR, '.health-probe'); fs.writeFileSync(probe, String(Date.now())); fs.unlinkSync(probe); } catch { storage = 'unavailable'; }
  const healthy = database === 'connected' && storage === 'writable';
  res.status(healthy ? 200 : 503).json({
    status: healthy ? 'ok' : 'unavailable',   // kept as before for the installer / supervisor scripts
    health: healthy ? 'healthy' : database !== 'connected' ? 'database_failure' : 'file_storage_failure',
    api: 'running', database, storage,
    service: 'mgm-hms', version: APP_VERSION, environment: process.env.HMS_ENV || 'local',
    instance: process.env.HMS_INSTANCE || null, serverTime: new Date().toISOString(), uptimeSeconds: Math.floor(process.uptime()),
  });
});
// Image uploads are larger than ordinary API bodies; they get their own limit.
// A streamed video is the body itself, so it must reach its route unparsed —
// handing it to the JSON parser would buffer the whole clip and then reject it.
const attachmentJson = express.json({ limit: '60mb' });
app.use('/api/attachments', (req, res, next) => (req.path.endsWith('/stream') ? next() : attachmentJson(req, res, next)));
app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(authMiddleware);

app.use('/api', core);
app.use('/api', staffWork);
app.use('/api/patients', patients);
app.use('/api', opd);
app.use('/api', billing);
app.use('/api', clinical);
app.use('/api', diagnostics);
app.use('/api', operations);
app.use('/api', outsourcing);
app.use('/api', labops);
app.use('/api', casedocs);
app.use('/api/pharmacy', pharmacy);
app.use('/api/pharmacy', inventory);
app.use('/api/pharmacy', wardReplacements);
app.use('/api/ipd', ipd);
app.use('/api', backoffice);
app.use('/api',schemePayments);
app.use('/api', accounts);
app.use('/api', attachments);
app.use('/api', approvals);
app.use('/api', desk);
app.use('/api', payers);
app.use('/api', messages);
app.use('/api', demo);
app.use('/api', consumption);
app.use('/api', visiting);
app.use('/api', referrals);
app.use('/api', maintenance);
app.use('/api', stores);
app.use('/api', priceAlerts);
app.use('/api', portal);
app.use('/api', reportShare);
app.use('/api', counselling);
app.use('/api', adminSettings);
app.use('/api', reportBuilder);
resumeTranscriptions();

app.use('/api', (req, res) => res.status(404).json({ error: 'unknown_endpoint', path: req.originalUrl }));
// body that is not valid JSON (or too large): answer in JSON without exposing the stack or file paths
app.use((err, req, res, next) => {
  if (!err) return next();
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'request_too_large' });
  console.error('[unhandled]', err);
  return res.status(err.status || 500).json({ error: 'server_error' });
});

// uploaded hospital logo / letterhead banner (Settings → Hospital & branding), built-in images otherwise
app.get('/branding/:kind', serveBrand);
// static client
const NO_CACHE = process.env.NODE_ENV !== 'production';
app.use(express.static(CLIENT, {
  extensions: ['html'],
  etag: true,
  setHeaders(res, file) {
    if (/\.(html|js|css|json)$/.test(file)) res.setHeader('Cache-Control', 'no-cache');
    else res.setHeader('Cache-Control', NO_CACHE ? 'no-store' : 'public, max-age=604800');
  },
}));
if (process.env.NODE_ENV !== 'production' && !['demo', 'staging'].includes(process.env.HMS_ENV)) app.use('/design-source', express.static(path.join(__dirname, '..', 'design-source')));

// SPA fallback — every non-API route renders the shell. Asset folders must 404
// instead, so a missing view controller is a clean 404 and not an HTML payload
// handed to <script type="module">.
const ASSET_PREFIX = /^\/(src|views|assets)\//;
// the patient portal is its own page — patients never load the staff application
app.get(['/my-health', '/my-health/*'], (req, res) => res.sendFile(path.join(CLIENT, 'my-health.html')));
// a lab report opened from its QR: read-only, no staff application, no login
app.get('/r/:token', (req, res) => { res.set('Cache-Control', 'no-store'); res.sendFile(path.join(CLIENT, 'report-view.html')); });
app.get('*', (req, res) => {
  if (ASSET_PREFIX.test(req.path) || path.extname(req.path)) return res.status(404).type('text/plain').send('not found');
  res.sendFile(path.join(CLIENT, 'index.html'));
});

const server = http.createServer(app);
const sockets = attachRealtime(server, sessionForToken);

server.listen(PORT, HOST, () => {
  const ips = Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log(`\n  MGM HMS  ·  ${get('SELECT value FROM settings WHERE key=?', 'hospital_name')?.value || ''}`);
  console.log(`  local      http://localhost:${PORT}`);
  ips.forEach((ip) => console.log(`  LAN        http://${ip}:${PORT}`));
  console.log('  sign in    using your hospital staff account');
});

// A heartbeat so dashboards and boards stay live even with no user activity.
const heartbeat = setInterval(() => publish(['system'], 'tick', { at: Date.now() }), 30000);
// Inpatient daily charges roll over every hour even if nobody opens the bill.
const accrual = setInterval(() => { try { if (accrueAll()) publish(['ipd', 'billing', 'dashboard'], 'admission.charges', {}); } catch (e) { console.error('[accrual]', e); } }, 3600000);

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(heartbeat); clearInterval(accrual);
  for (const client of sockets.clients) client.terminate();
  sockets.close();
  server.close(() => { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close(); } catch {} process.exit(0); });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('message', message => { if (message === 'shutdown') shutdown(); });
// A lost supervisor must not leave an unmonitored child using the database.
if (process.connected) process.on('disconnect', shutdown);
