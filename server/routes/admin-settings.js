/**
 * Admin → Settings, the parts that are not simple key / value settings:
 *   - hospital logo and print letterhead banner (uploaded images, served at /branding/logo and /branding/banner)
 *   - document numbering (prefix, digits, reset period of every bill / receipt / UHID series)
 *   - integrations status and tests (SMS gateway, transcription engine, backups, cloud, sync)
 * Every change is audited with before / after.
 */
import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { h, fail, all, get, one, run, emit, setSetting, setting, nowIso } from '../lib.js';
import { requirePerm } from '../auth.js';
import { DATA_DIR } from '../db.js';
import { gatewayConfigured, sendTest } from '../messages.js';
import { backupStatus, backupDir, folderWritable } from '../backup.js';
import { transcriptionStatus } from './counselling.js';

export const adminSettings = Router();
const CLIENT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'client');
const BRAND_DIR = path.join(DATA_DIR, 'branding');
const BRANDS = {
  logo: { label: 'Hospital logo', fallback: path.join(CLIENT, 'assets', 'mgm-hospital-logo.png') },
  banner: { label: 'Print letterhead banner', fallback: path.join(CLIENT, 'assets', 'mgm-estimation-logo.jpeg') },
};
const TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
const sniff = (buf) => buf[0] === 0x89 && buf[1] === 0x50 ? 'png' : buf[0] === 0xff && buf[1] === 0xd8 ? 'jpg'
  : buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP' ? 'webp' : null;
const brandFile = (kind) => Object.keys(TYPES).map((e) => path.join(BRAND_DIR, `${kind}.${e}`)).find((f) => fs.existsSync(f)) || null;

/** GET /branding/:kind — public (the sign-in page shows the logo). The uploaded image, else the built-in one. */
export function serveBrand(req, res) {
  const b = BRANDS[req.params.kind];
  if (!b) return res.status(404).end();
  const file = brandFile(req.params.kind) || b.fallback;
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(file);
}

adminSettings.post('/admin/branding/:kind', requirePerm('admin.write'), h((req) => {
  const kind = req.params.kind, b = BRANDS[kind] || fail(404, 'unknown_image');
  const m = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body?.data || ''));
  if (!m) fail(400, 'image_required', { allowed: 'PNG, JPEG or WEBP' });
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 2 * 1024 * 1024) fail(413, 'image_too_large', { max_mb: 2 });
  const ext = sniff(buf) || fail(400, 'image_required', { allowed: 'PNG, JPEG or WEBP' });
  fs.mkdirSync(BRAND_DIR, { recursive: true });
  const before = brandFile(kind);
  for (const e of Object.keys(TYPES)) fs.rmSync(path.join(BRAND_DIR, `${kind}.${e}`), { force: true });
  fs.writeFileSync(path.join(BRAND_DIR, `${kind}.${ext}`), buf);
  setSetting(`brand_${kind}_v`, String(Date.now()));
  emit(req, { topics: ['system'], event: 'settings.changed', data: { [`brand_${kind}_v`]: setting(`brand_${kind}_v`) }, action: 'settings.branding', entity: 'settings',
    detail: { before: { [kind]: before ? path.basename(before) : 'built-in' }, after: { [kind]: `${kind}.${ext}`, bytes: buf.length }, reason: `${b.label} uploaded` } });
  return { ok: true, url: `/branding/${kind}?v=${setting(`brand_${kind}_v`)}` };
}));

adminSettings.delete('/admin/branding/:kind', requirePerm('admin.write'), h((req) => {
  const kind = req.params.kind, b = BRANDS[kind] || fail(404, 'unknown_image');
  const before = brandFile(kind);
  for (const e of Object.keys(TYPES)) fs.rmSync(path.join(BRAND_DIR, `${kind}.${e}`), { force: true });
  setSetting(`brand_${kind}_v`, String(Date.now()));
  emit(req, { topics: ['system'], event: 'settings.changed', data: {}, action: 'settings.branding', entity: 'settings',
    detail: { before: { [kind]: before ? path.basename(before) : 'built-in' }, after: { [kind]: 'built-in' }, reason: `${b.label} reset to the built-in image` } });
  return { ok: true };
}));

/* ---------------------------------------------------------------- document numbering */
const SERIES = {
  uhid_short: 'Patient UHID', bill_short: 'Bill', encounter: 'Visit', receipt: 'Receipt', refund: 'Refund', order: 'Lab / imaging order',
  ip: 'IP admission', appt: 'Appointment', grn: 'Goods received (GRN)', claim: 'Insurance claim', emergency: 'Emergency case', ot: 'Theatre booking',
  cert: 'Certificate', voucher: 'Expense voucher', incident: 'Quality incident', settlement: 'Due / payer settlement', settlement_receipt: 'Payer receipt',
  supplier_payment: 'Supplier payment', transfer: 'Stock transfer', indent: 'Ward indent', sales_return: 'Sales return', purchase_return: 'Purchase return',
  handover: 'Cash handover', purchase_request: 'Purchase request', counselling: 'Counselling session', payer_request: 'Payer change request',
  accession: 'Lab accession', outsource_dispatch: 'Outsourced dispatch', outsource_invoice: 'Outsourced invoice', outsource_payment: 'Outsourced payment',
  store_move: 'Store movement', store_receipt: 'Store receipt', store_request: 'Store request', store_transfer: 'Store transfer',
};
// every bill and UHID number comes from the short series (db.js insert); these two rows only remain for old data
const UNUSED = new Set(['uhid', 'bill']);
const example = (s) => {
  const d = new Date(), y = d.getFullYear(), fy = d.getMonth() >= 3 ? y : y - 1;
  const scope = s.period === 'day' ? `${String(y).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}` : s.period === 'year' ? `${String(fy).slice(2)}${String(fy + 1).slice(2)}` : '';
  return `${String(s.prefix).replace('{P}', scope)}${String(s.next_val).padStart(s.width, '0')}`;
};
adminSettings.get('/admin/sequences', requirePerm('admin.view'), h(() => all('SELECT * FROM sequences ORDER BY name')
  .filter((s) => !UNUSED.has(s.name))
  .map((s) => ({ ...s, label: SERIES[s.name] || (s.name.startsWith('vch_') ? `Accounts voucher ${s.name.slice(4)}` : s.name), example: example(s) }))));

adminSettings.patch('/admin/sequences/:name', requirePerm('admin.write'), h((req) => {
  const before = get('SELECT * FROM sequences WHERE name=?', req.params.name) || fail(404, 'series_not_found');
  if (UNUSED.has(before.name)) fail(400, 'series_not_in_use');
  const b = req.body || {}, patch = {};
  if (b.prefix !== undefined) {
    const p = String(b.prefix).trim();
    if (!/^[A-Za-z0-9/_-]{0,16}(\{P\}[A-Za-z0-9/_-]{0,8})?$/.test(p) || !p) fail(400, 'prefix_invalid', { hint: 'Letters, digits, - / _ and optionally {P} for the date or year part, up to 24 characters' });
    patch.prefix = p;
  }
  if (b.width !== undefined) { const w = parseInt(b.width, 10); if (!(w >= 3 && w <= 8)) fail(400, 'width_invalid', { min: 3, max: 8 }); patch.width = w; }
  if (b.period !== undefined) { if (!['day', 'year', ''].includes(b.period ?? '')) fail(400, 'period_invalid'); patch.period = b.period || null; }
  if (b.next_val !== undefined) {
    const n = parseInt(b.next_val, 10);
    if (!(n >= 1)) fail(400, 'next_number_invalid');
    if (n < before.next_val) fail(409, 'next_number_cannot_go_back', { current: before.next_val });   // never re-issue a number
    patch.next_val = n;
  }
  if (!Object.keys(patch).length) fail(400, 'nothing_to_change');
  const final = { ...before, ...patch };
  if (String(final.prefix).includes('{P}') && !final.period) fail(400, 'choose_a_date_part_for_{P}', { hint: '{P} needs "Every day" or "Every financial year"' });
  const reason = String(b.reason || '').trim() || fail(400, 'reason_required');
  run(`UPDATE sequences SET ${Object.keys(patch).map((k) => `${k}=?`).join(',')} WHERE name=?`, ...Object.values(patch), before.name);
  const after = get('SELECT * FROM sequences WHERE name=?', before.name);
  emit(req, { topics: ['system'], event: 'settings.changed', data: { sequence: after.name }, action: 'settings.numbering', entity: 'sequences',
    detail: { before, after, reason, example: example(after) } });
  return { ...after, label: SERIES[after.name] || after.name, example: example(after) };
}));

/* ---------------------------------------------------------------- integrations */
adminSettings.get('/admin/integrations', requirePerm('admin.view'), h(() => {
  const msg = get(`SELECT sum(status='queued') queued, sum(status='failed') failed, max(CASE WHEN status='sent' AND sent_via='gateway' THEN sent_at END) last_sent FROM patient_messages`) || {};
  const lastError = get("SELECT error, created_at FROM patient_messages WHERE status='failed' AND error IS NOT NULL ORDER BY id DESC LIMIT 1");
  const t = transcriptionStatus(), bk = backupStatus();
  const cloudUrl = setting('cloud_base_url', '');
  return {
    sms: { configured: gatewayConfigured(), method: setting('sms_gateway_method', 'GET'), queued: msg.queued || 0, failed: msg.failed || 0, last_sent: msg.last_sent || null, last_error: lastError?.error || null,
      reminders: setting('reminders_enabled', '0') === '1' },
    transcription: { ready: t.program_found && t.model_found, ...t },
    backups: { folder: backupDir(), writable: folderWritable(backupDir()), count: bk.count, latest: bk.latest, keep: bk.auto_kept },
    cloud: { enabled: setting('cloud_enabled', '0') === '1', url: cloudUrl, ok: setting('cloud_enabled', '0') !== '1' || /^https?:\/\//.test(cloudUrl) },
    sync: { enabled: setting('sync_queue_enabled', '0') === '1', queued: one("SELECT count(*) FROM sync_queue WHERE status='queued'") || 0 },
    branding: Object.fromEntries(Object.keys(BRANDS).map((k) => [k, brandFile(k) ? 'uploaded' : 'built-in'])),
    checked_at: nowIso(),
  };
}));

// async: h() answers synchronously, so this handler replies itself once the gateway has answered
adminSettings.post('/admin/integrations/sms-test', requirePerm('admin.write'), async (req, res) => {
  try {
    const body = `${setting('hospital_name', 'Hospital')}: test message from the HMS settings screen. No action is needed.`;
    const r = await sendTest(req.body?.mobile, body);
    emit(req, { topics: ['system'], event: 'settings.tested', data: {}, action: 'settings.sms_test', entity: 'settings',
      detail: { after: { ok: r.ok, status: r.status || null, error: r.error || null }, reason: 'SMS gateway test' } });
    res.json(r);
  } catch (e) { console.error('[sms-test]', e); res.status(500).json({ error: 'server_error' }); }
});
