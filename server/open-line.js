/**
 * What a code on a screen names.
 *
 * A patient id (UHID), a bill number, a receipt number, an IP number, a visit number, a voucher, a GRN or an order number
 * is looked up here for the login that asks, so a click on it can open the record it names. A code the login may not open
 * comes back empty — the screen then simply does not offer the click.
 *
 * Two readers: POST /open/resolve (any table of the app, see client/src/open-line.js) and the report engine
 * (server/report-open.js: what a line of a report opens).
 */
import { all } from './db.js';
import { can } from './auth.js';
import { billScope } from './routes/billing.js';
import { scopeSeesStay } from './stay-account.js';

/** A code starts with a letter, carries a digit and has no spaces: P000001, BL-261113-00048, RC-261209-00061, IP-2627-0001. */
const CODE = /^[A-Za-z][A-Za-z0-9/_-]{3,39}$/;
export const isCode = (v) => typeof v === 'string' && CODE.test(v) && /\d/.test(v);
const RECEIPT_RIGHTS = ['billing.view', 'payment.view', 'payment.collect', 'finance.view'];
const CHUNK = 500;

/** What this login may open at all: asked once for a batch. */
export function openRights(user) {
  const scope = user ? billScope(user) : null;
  return {
    patient: can(user, 'patient.view'),
    stay: can(user, 'patient.view') && scopeSeesStay(scope),   // the running bill of a stay: the rule of GET /patients/:id/stay-account
    bill: scope !== null, scope: scope || '',
    receipt: RECEIPT_RIGHTS.some((p) => can(user, p)),
    voucher: can(user, 'finance.view'),
    grn: ['purchase.view', 'inventory.view', 'finance.view'].some((p) => can(user, p)),
    lab: can(user, 'lab.view'), imaging: can(user, 'imaging.view'),   // the work lists these codes open
  };
}

/** One kind of code at a time. Each returns { code: target }. */
const LOOKUP = {
  patient: (R, list, marks) => (R.patient ? all(`SELECT id, uhid code FROM patients WHERE uhid IN (${marks}) AND merged_into IS NULL`, ...list).map((r) => [r.code, { patient: r.id }]) : []),
  // a bill is offered only to a login whose desk covers it (the same rule as GET /bills/:id)
  bill: (R, list, marks) => (R.bill ? all(`SELECT b.id, b.bill_no code, b.patient_id FROM bills b WHERE b.bill_no IN (${marks})${R.scope ? ` AND ${R.scope}` : ''}`, ...list)
    .map((r) => [r.code, { bill: r.id, ...(R.patient ? { patient: r.patient_id } : {}) }]) : []),
  receipt: (R, list, marks) => (R.receipt ? all(`SELECT p.id, p.receipt_no code, p.bill_id, p.patient_id FROM payments p LEFT JOIN bills b ON b.id=p.bill_id
      WHERE p.receipt_no IN (${marks})${R.scope ? ` AND (p.bill_id IS NULL OR ${R.scope})` : ''}`, ...list)   // an advance has no bill: any desk that reads receipts may open it
    .map((r) => [r.code, { receipt: r.id, ...(R.bill && r.bill_id ? { bill: r.bill_id } : {}), ...(R.patient && r.patient_id ? { patient: r.patient_id } : {}) }]) : []),
  stay: (R, list, marks) => (R.patient ? all(`SELECT id, ip_no code, patient_id FROM admissions WHERE ip_no IN (${marks})`, ...list).map((r) => [r.code, { ...(R.stay ? { stay: r.id } : {}), patient: r.patient_id }]) : []),
  visit: (R, list, marks) => (R.patient ? all(`SELECT id, encounter_no code, patient_id FROM encounters WHERE encounter_no IN (${marks})`, ...list).map((r) => [r.code, { visit: r.id, patient: r.patient_id }]) : []),
  voucher: (R, list, marks) => (R.voucher ? all(`SELECT id, voucher_no code FROM journal_vouchers WHERE voucher_no IN (${marks})`, ...list).map((r) => [r.code, { voucher: r.id }]) : []),
  grn: (R, list, marks) => (R.grn ? all(`SELECT id, grn_no code FROM purchases WHERE grn_no IN (${marks})`, ...list).map((r) => [r.code, { grn: r.id, grn_no: r.code }]) : []),
  // an order opens its work list (laboratory or imaging) for the logins that work there; for the others it names the patient
  order: (R, list, marks) => (R.lab || R.imaging || R.patient ? all(`SELECT id, order_no code, category, patient_id FROM orders WHERE order_no IN (${marks})`, ...list)
    .map((r) => { const kind = ['lab', 'imaging'].includes(r.category) ? r.category : '';   // a procedure or a medicine order has no work list of its own
      return [r.code, { ...(kind && R[kind] ? { order: r.id, order_kind: kind } : {}), ...(R.patient ? { patient: r.patient_id } : {}) }]; })
    .filter(([, t]) => Object.keys(t).length) : []),
};
export const KINDS = Object.keys(LOOKUP);

/** { kind: { code: target } } for the kinds asked: `byKind` = { bill: [codes], patient: [codes], … }. */
export function resolveKinds(user, byKind, rights = openRights(user)) {
  const out = {};
  for (const [kind, codes] of Object.entries(byKind || {})) {
    if (!LOOKUP[kind]) continue;
    const list = [...new Set((codes || []).map((c) => String(c ?? '').trim()).filter(isCode))], found = (out[kind] = {});
    for (let i = 0; i < list.length; i += CHUNK) {
      const part = list.slice(i, i + CHUNK);
      for (const [code, t] of LOOKUP[kind](rights, part, part.map(() => '?').join(','))) found[code] = t;
    }
  }
  return out;
}

/**
 * { code: { patient, bill, receipt, stay, visit, voucher, grn, order } } — a code of unknown kind, tried as every kind
 * this login may open. `bill`, `receipt`, `stay` and `visit` also carry the patient they belong to.
 */
export function resolveCodes(user, codes) {
  const list = [...new Set((codes || []).map((c) => String(c ?? '').trim()).filter(isCode))].slice(0, 800);
  const out = {};
  if (!user || !list.length) return out;
  const found = resolveKinds(user, Object.fromEntries(KINDS.map((k) => [k, list])));
  for (const kind of KINDS) for (const [code, t] of Object.entries(found[kind] || {})) out[code] = { ...(out[code] || {}), ...t };
  return out;
}

/** Ids a report carries itself (`_bill_id` …) are offered only when this login may open them. */
export function allowedBills(rights, ids) {
  const ok = new Set();
  if (!rights.bill) return ok;
  const list = [...new Set(ids.map((x) => +x).filter((x) => x > 0))];
  if (!rights.scope) { for (const id of list) ok.add(id); return ok; }
  for (let i = 0; i < list.length; i += CHUNK) {
    const part = list.slice(i, i + CHUNK);
    for (const r of all(`SELECT b.id FROM bills b WHERE b.id IN (${part.map(() => '?').join(',')}) AND ${rights.scope}`, ...part)) ok.add(r.id);
  }
  return ok;
}
