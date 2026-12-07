import { Router } from 'express';
import {
  h, fail, all, get, one, insert, update, run, nextNo, today, where, emit, num, money,
  patientCard, queueRows, callGate, recalcBill, syncEncounterPayment, setting, tx, nowIso, oneOf, checkVitals,
} from '../lib.js';
import { billNewToPayer } from '../payer-billing.js';
import { takePayment, tagReceiptRows, addSettlement } from '../payments.js';
import { requireAuth, requirePerm, requireAnyPerm, can } from '../auth.js';
import { requestFree } from './approvals.js';
import { collectionPolicy } from '../collection-policy.js';
import { payerCheck, convertPayer, mayChangePayer, mayApprovePayer, needsApproval, dryRunConvert } from '../payer-convert.js';

export const opd = Router();

const QUEUE_TOPICS = ['queue', 'opd', 'dashboard'];

function encounterView(id) {
  const e = get(
    `SELECT e.*, p.uhid, p.name AS patient_name, p.gender, p.age_years, p.mobile, p.blood_group,
            p.payer_type, p.payer_name, p.vip,
            u.name AS doctor_name, u.designation AS doctor_designation, u.op_fee,
            d.name AS dept_name, c.name AS counter_name
       FROM encounters e JOIN patients p ON p.id=e.patient_id
       LEFT JOIN users u ON u.id=e.doctor_id
       LEFT JOIN departments d ON d.id=e.department_id
       LEFT JOIN counters c ON c.id=e.counter_id
      WHERE e.id=?`, id);
  if (!e) return null;
  e.vitals = get('SELECT * FROM vitals WHERE encounter_id=? ORDER BY id DESC LIMIT 1', id);
  e.vitals_history = all('SELECT * FROM vitals WHERE encounter_id=? ORDER BY id DESC', id);
  e.bills = all('SELECT * FROM bills WHERE encounter_id=? ORDER BY id', id);
  for (const b of e.bills) {
    b.items = all('SELECT * FROM bill_items WHERE bill_id=?', b.id);
    Object.assign(b, collectionPolicy(b));
  }
  e.payments = all(`SELECT pm.*, u.name received_by_name FROM payments pm
                      LEFT JOIN users u ON u.id=pm.received_by
                     WHERE pm.encounter_id=? AND pm.cancelled=0 ORDER BY pm.id`, id);
  tagReceiptRows(e.payments);
  e.orders = all(`SELECT o.*, u.name ordered_by_name,
      (SELECT count(*) FROM lab_results r WHERE r.order_id=o.id AND r.flag IS NOT NULL AND r.flag<>'') abnormal_count
    FROM orders o LEFT JOIN users u ON u.id=o.ordered_by
                   WHERE o.encounter_id=? ORDER BY o.id`, id);
  e.consultation = get('SELECT * FROM consultations WHERE encounter_id=? ORDER BY id DESC LIMIT 1', id);
  e.prescription = get('SELECT * FROM prescriptions WHERE encounter_id=? ORDER BY id DESC LIMIT 1', id);
  if (e.prescription) e.prescription.items = all('SELECT * FROM prescription_items WHERE prescription_id=?', e.prescription.id);
  e.patient = patientCard(e.patient_id);
  e.due = one(`SELECT coalesce(sum(balance),0) FROM bills WHERE encounter_id=? AND status IN ('unpaid','partial')`, id) || 0;
  e.patient_due = money(e.bills.filter(b => b.status !== 'cancelled').reduce((sum,b) => sum + b.patient_due,0));
  e.payer_pending = money(e.bills.filter(b => b.status !== 'cancelled').reduce((sum,b) => sum + b.payer_pending,0));
  e.gate = callGate(e);
  return e;
}
export { encounterView };

/* ------------------------------------------------------------------- queue */

opd.get('/queue', requirePerm('patient.view'), h((req) => {
  const date = req.query.date || today();
  const rows = queueRows({
    date,
    doctor_id: req.query.doctor_id ? +req.query.doctor_id : undefined,
    department_id: req.query.department_id ? +req.query.department_id : undefined,
    stage: req.query.stage,
    payment_status: req.query.payment_status,
  });
  const counts = {
    total: rows.length,
    registered: rows.filter((r) => r.stage === 'registered').length,
    vitals: rows.filter((r) => ['registered', 'vitals_pending'].includes(r.stage)).length,
    ready: rows.filter((r) => ['vitals_done', 'ready'].includes(r.stage)).length,
    in_consult: rows.filter((r) => r.stage === 'in_consult').length,
    consulted: rows.filter((r) => ['consulted', 'services_pending'].includes(r.stage)).length,
    closed: rows.filter((r) => r.stage === 'closed').length,
    payment_pending: rows.filter((r) => r.payment_status === 'pending').length,
    due_amount: money(rows.reduce((s, r) => s + (r.due || 0), 0)),
  };
  return { date, rows, counts };
}));

/** Public waiting-room board: now serving + next, per doctor. */
opd.get('/queue/display', h((req) => {
  const date = today();
  const rows = queueRows({ date });
  const byDoctor = {};
  for (const r of rows) {
    if (!r.doctor_id) continue;
    const k = r.doctor_id;
    byDoctor[k] ??= {
      doctor_id: k, doctor: r.doctor_name, dept: r.dept_name, room: null,
      serving: null, next: [], waiting: 0, completed: 0,
    };
    const g = byDoctor[k];
    if (r.stage === 'in_consult') g.serving = { token: r.token_no, name: maskName(r.patient_name) };
    else if (['vitals_done', 'ready'].includes(r.stage)) { g.next.push({ token: r.token_no, name: maskName(r.patient_name) }); g.waiting++; }
    else if (['consulted', 'services_pending', 'closed'].includes(r.stage)) g.completed++;
  }
  const rooms = all(`SELECT doctor_id, room FROM doctor_schedules GROUP BY doctor_id`);
  for (const r of rooms) if (byDoctor[r.doctor_id]) byDoctor[r.doctor_id].room = r.room;
  const list = Object.values(byDoctor).sort((a, b) => a.doctor.localeCompare(b.doctor));
  for (const g of list) g.next = g.next.slice(0, 4);
  return {
    date, serverTime: nowIso(),
    hospital: setting('hospital_name'), campus: setting('campus'),
    counters: list,
    // hospital-wide notices only: a notice addressed to one person or one role (a report that is ready, a task) never goes on a public screen
    announcements: all(`SELECT title, body FROM notifications WHERE role IS NULL AND user_id IS NULL ORDER BY id DESC LIMIT 3`),
  };
}));

const maskName = (n) => (n || '').split(' ').map((w, i) => (i === 0 ? w : w[0] + '.')).join(' ');

/* ------------------------------------------------------------- registration */

/**
 * Register today's OP visit. Creates the encounter, allots the token and — unless
 * an explicitly approved free visit — raises the consultation bill. Payment may be
 * taken now or left for the collection desk; the visit is created either way.
 */
opd.post('/encounters', requirePerm('op.register'), h((req) => {
  const b = req.body || {};
  const patient = get('SELECT * FROM patients WHERE id=?', num(b.patient_id));
  if (!patient) fail(400, 'patient_required');
  // the attending doctor is a doctor's login in service — never a desk login, which would open the visit with no fee
  const doctor = b.doctor_id ? get("SELECT * FROM users WHERE id=? AND role='doctor' AND active=1", num(b.doctor_id)) : null;
  if (!doctor) fail(400, 'doctor_required');
  const kind = oneOf(b.kind, ['OP', 'EMG', 'DAYCARE'], { fallback: 'OP', code: 'visit_kind_invalid' });
  const priority = oneOf(b.priority, ['normal', 'urgent', 'emergency'], { fallback: 'normal', code: 'priority_invalid' });
  if (b.visit_type !== undefined && b.visit_type !== null && b.visit_type !== '' && !['new', 'followup', 'review'].includes(b.visit_type)) fail(400, 'visit_type_invalid');
  // a second visit to the same doctor while today's first one is still open is nearly always a slip: the desk confirms it
  if (kind === 'OP' && !b.confirm_repeat) {
    const open = get(`SELECT encounter_no, token_no, stage FROM encounters WHERE patient_id=? AND doctor_id=? AND kind='OP' AND visit_date=?
      AND stage NOT IN ('closed','cancelled') ORDER BY id DESC LIMIT 1`, patient.id, doctor.id, today());
    if (open) fail(409, 'visit_already_open_today', { encounter_no: open.encounter_no, token_no: open.token_no, doctor: doctor.name });
  }
  if (b.appointment_id) {
    const appointment = get('SELECT * FROM appointments WHERE id=?', num(b.appointment_id));
    if (!appointment) fail(404, 'appointment_not_found');
    if (appointment.encounter_id || ['converted', 'cancelled', 'no_show'].includes(appointment.status)) fail(409, 'appointment_not_available');
    if (appointment.patient_id && appointment.patient_id !== patient.id) fail(400, 'appointment_patient_mismatch');
  }

  const visit_type = b.visit_type === 'followup' ? 'followup' : 'new';
  let freeRequested = b.payment_status === 'free';
  if (freeRequested && !String(b.free_reason || '').trim()) fail(400, 'free_reason_required');
  // Without approval rights the visit is saved with its bill and a free request; an approver decides later.
  const freePending = freeRequested && setting('free_visit_requires_approval') === '1' && !can(req.user, 'payment.approve_free');
  if (freePending) freeRequested = false;

  // Fee: follow-up tariff inside the window, else the doctor's standard OP fee. It is never taken from the request —
  // a lower fee is a discount on the bill, a free visit is an approved free visit.
  let fee = null;
  {
    if (visit_type === 'followup') {
      const last = get(
        `SELECT * FROM encounters WHERE patient_id=? AND doctor_id=? AND id<>0
          ORDER BY opened_at DESC LIMIT 1`, patient.id, doctor.id);
      const withinWindow = last && daysBetween(last.visit_date, today()) <= (doctor.followup_days ?? 7);
      fee = withinWindow ? 0 : money(doctor.followup_fee ?? doctor.op_fee ?? 0);
    } else fee = money(doctor.op_fee || 0);
  }

  return tx(() => {
    const token_no = nextToken(doctor.id);
    const encounter_no = nextNo('encounter');
    const eid = insert('encounters', {
      encounter_no, patient_id: patient.id, kind, visit_type,
      department_id: doctor.department_id, doctor_id: doctor.id,
      referred_by: b.referred_by === undefined || b.referred_by === null ? null : String(b.referred_by).trim().slice(0, 120),
      stage: 'registered',
      payment_status: freeRequested ? 'free' : fee > 0 ? 'pending' : 'free',
      free_reason: freeRequested ? b.free_reason : fee > 0 ? null : 'No consultation fee configured',
      free_approved_by: freeRequested ? req.user.id : null,
      token_no, token_prefix: /^[A-Za-z]{1,3}$/.test(String(b.token_prefix || '')) ? String(b.token_prefix).toUpperCase() : 'A',
      priority,
      counter_id: (b.counter_id && get('SELECT id FROM counters WHERE id=?', num(b.counter_id))?.id) || req.user.counter_id || null,
      created_by: req.user.id,
      remarks: b.remarks === undefined || b.remarks === null ? null : String(b.remarks).trim().slice(0, 500),
    });

    let bill = null;
    if (fee > 0 && !freeRequested && (setting('op_auto_bill') === '1' || freePending)) {
      const bill_no = nextNo('bill');
      const bid = insert('bills', {
        bill_no, patient_id: patient.id, encounter_id: eid, bill_type: 'OP',
        status: 'unpaid', payer_type: patient.payer_type,
        counter_id: b.counter_id || req.user.counter_id || null,
        created_by: req.user.id,
      });
      const svc = get(
        `SELECT * FROM services WHERE category='consultation' AND department_id=? AND active=1
           ORDER BY coalesce(billing_unit,'once')='day', code NOT LIKE 'CON-%', id LIMIT 1`,
        doctor.department_id);   // the OP consultation, never an inpatient per-day visit charge
      const agreed = svc && patient.payer_id && patient.payer_type !== 'self'
        ? get('SELECT price FROM service_rates WHERE payer_id=? AND service_id=?', patient.payer_id, svc.id) : null;
      const rate = agreed ? agreed.price : fee;
      insert('bill_items', {
        bill_id: bid, service_id: svc?.id || null,
        description: `${visit_type === 'followup' ? 'Follow-up c' : 'C'}onsultation — ${doctor.name}${agreed ? ' (agreed rate)' : ''}`,
        category: 'consultation', qty: 1, rate, amount: rate,
      });
      bill = recalcBill(bid);

      // Optional collect-at-registration
      if (b.collect && b.mode) {
        takePayment(req, { bill_id: bid, amount: get('SELECT balance FROM bills WHERE id=?', bid).balance, mode: b.mode, reference: b.reference });
        bill = get('SELECT * FROM bills WHERE id=?', bid);
      } else if (billNewToPayer(req, [bid]).length) {
        bill = get('SELECT * FROM bills WHERE id=?', bid);
      }
    }
    syncEncounterPayment(eid);
    if (freePending && bill) bill = requestFree(req, bill.id, b.free_reason);

    if (b.appointment_id) update('appointments', num(b.appointment_id), { status: 'converted', encounter_id: eid });

    const view = encounterView(eid);
    emit(req, {
      topics: [...QUEUE_TOPICS, 'billing', `patient:${patient.id}`],
      event: 'encounter.created', data: view,
      action: 'op.register', entity: 'encounters', entityId: eid,
      detail: { uhid: patient.uhid, doctor: doctor.name, token: token_no, fee, free_request: freePending ? b.free_reason : undefined },
    });
    return { encounter: view, bill, approval_pending: freePending && !!bill };
  });
}));

function nextToken(doctorId) {
  const max = setting('token_reset','daily') === 'never'
    ? one('SELECT max(token_no) FROM encounters WHERE doctor_id=?',doctorId)
    : one('SELECT max(token_no) FROM encounters WHERE visit_date=? AND doctor_id=?', today(), doctorId);
  return (max || 0) + 1;
}
function daysBetween(a, b) {
  return Math.round((new Date(b) - new Date(a)) / 86400000);
}

opd.get('/encounters/:id', requirePerm('patient.view'), h((req) => {
  const v = encounterView(+req.params.id);
  if (!v) fail(404, 'encounter_not_found');
  if(!can(req.user,'patient.clinical'))v.consultation=null;
  if(!can(req.user,'patient.clinical')&&!can(req.user,'pharmacy.view'))v.prescription=null;
  v.referral_name=get("SELECT rf.name FROM patients p JOIN referral_sources rf ON rf.id=p.referral_doctor_id WHERE p.id=?",v.patient_id)?.name||'';
  return v;
}));

opd.get('/encounters', requirePerm('patient.view'), h((req) => {
  const w = where({
    'e.visit_date = ?': req.query.date,
    'e.patient_id = ?': req.query.patient_id,
    'e.doctor_id = ?': req.query.doctor_id,
    'e.kind = ?': req.query.kind,
    'e.stage = ?': req.query.stage,
  });
  return all(
    `SELECT e.*, p.uhid, p.name patient_name, p.gender, p.age_years, u.name doctor_name, d.name dept_name
       FROM encounters e JOIN patients p ON p.id=e.patient_id
       LEFT JOIN users u ON u.id=e.doctor_id LEFT JOIN departments d ON d.id=e.department_id
       ${w.sql} ORDER BY e.id DESC LIMIT 400`, ...w.args);
}));

/* ------------------------------------------------------- stage transitions */

const STAGE_ORDER = ['registered', 'vitals_pending', 'vitals_done', 'ready', 'in_consult', 'consulted', 'services_pending', 'closed'];
const WAITING = ['registered', 'vitals_pending', 'vitals_done', 'ready'];
/**
 * Which stage a desk or a doctor may move a visit to by hand. The system's own moves (vitals recorded, note
 * signed, tests finished) do not come through here. Closed and cancelled are final; a visit is cancelled only
 * before the doctor has seen the patient; "consulted" only follows "in consultation".
 */
function stageMoveAllowed(from, to) {
  if (from === 'cancelled' || from === 'closed') return false;
  if (to === 'cancelled' || to === 'in_consult') return WAITING.includes(from);
  if (to === 'consulted') return ['in_consult', 'services_pending'].includes(from);
  if (to === 'services_pending') return ['in_consult', 'consulted'].includes(from);
  return to === 'closed';
}

opd.post('/encounters/:id/stage', requireAuth, h((req) => {
  if (!can(req.user,'queue.manage') && !can(req.user,'consult.write')) fail(403,'visit_stage_permission_required');
  if (req.body.force && !can(req.user,'admin.write')) fail(403,'admin_override_required');
  const id = +req.params.id;
  const e = get('SELECT * FROM encounters WHERE id=?', id);
  if (!e) fail(404, 'encounter_not_found');
  const to = req.body.stage;
  if (!STAGE_ORDER.includes(to) && to !== 'cancelled') fail(400, 'bad_stage');
  if (to === e.stage) fail(409, 'stage_unchanged', { stage: e.stage });
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  if (e.stage === 'cancelled') fail(409, 'visit_cancelled');
  // an administrator's override may set any stage (never out of a cancelled visit); everyone else follows the table
  if (!req.body.force && !stageMoveAllowed(e.stage, to)) fail(409, 'stage_move_not_allowed', { from: e.stage, to });
  if (to === 'cancelled' && !reason) fail(400, 'reason_required');

  // The money/vitals gate applies only when calling a patient in to the doctor.
  if (to === 'in_consult' && !req.body.force) {
    const g = callGate(e);
    if (!g.ok) fail(409, 'call_blocked', { reasons: g.reasons });
  }

  const patch = { stage: to };
  const nowStamp = nowIso();
  if (to === 'ready') patch.called_at = nowStamp;
  if (to === 'in_consult') { patch.called_at = e.called_at || nowStamp; patch.consult_start = nowStamp; }
  if (to === 'consulted') patch.consult_end = nowStamp;
  if (to === 'closed') patch.closed_at = nowStamp;
  if (to === 'cancelled') { patch.closed_at = nowStamp; patch.remarks = [e.remarks, `Cancelled: ${reason}`].filter(Boolean).join(' · ').slice(0, 500); }
  update('encounters', id, patch);

  const view = encounterView(id);
  emit(req, {
    topics: [...QUEUE_TOPICS, 'display', `encounter:${id}`, `patient:${e.patient_id}`],
    event: 'encounter.stage', data: view,
    action: `encounter.${to}`, entity: 'encounters', entityId: id,
    detail: { from: e.stage, to, before: { stage: e.stage }, after: { stage: to }, ...(reason ? { reason } : {}), ...(req.body.force ? { forced: true } : {}) },
  });
  return view;
}));

/**
 * Send an OP visit straight to the doctor's queue, skipping the vitals station.
 * An explicit desk choice (ticked while collecting the fee) — offered only while
 * the 'op_direct_doctor_option' setting is on. Payment is not inferred: the stage
 * becomes 'ready' only if the fee is settled, else 'vitals_done' as after vitals.
 */
opd.post('/encounters/:id/direct-to-doctor', requireAuth, h((req) => {
  if (!can(req.user, 'queue.manage') && !can(req.user, 'op.register') && !can(req.user, 'payment.collect')) fail(403, 'forbidden', { need: 'op.register' });
  if (setting('op_direct_doctor_option') === '0') fail(409, 'direct_to_doctor_disabled');
  // strict vitals: every OP patient is observed before the doctor, in every working mode
  if (setting('vitals_strict', '1') === '1') fail(409, 'vitals_required_strict');
  const e = get('SELECT * FROM encounters WHERE id=?', +req.params.id);
  if (!e) fail(404, 'encounter_not_found');
  if (e.kind !== 'OP') fail(400, 'op_visit_only');
  if (!['registered', 'vitals_pending'].includes(e.stage)) fail(409, 'visit_already_past_vitals', { stage: e.stage });
  const settled = ['paid', 'free', 'waived'].includes(e.payment_status)
    || one(`SELECT count(*) FROM bills WHERE encounter_id=? AND bill_type='OP' AND status<>'cancelled' AND authorization_status='approved'`, e.id) > 0;
  const after = { stage: settled ? 'ready' : 'vitals_done', direct_to_doctor: 1, direct_by: req.user.id, direct_at: nowIso() };
  update('encounters', e.id, after);
  const view = encounterView(e.id);
  emit(req, {
    topics: [...QUEUE_TOPICS, 'display', `encounter:${e.id}`, `patient:${e.patient_id}`], event: 'encounter.stage', data: view,
    action: 'encounter.direct_to_doctor', entity: 'encounters', entityId: e.id,
    detail: { before: { stage: e.stage, direct_to_doctor: e.direct_to_doctor || 0 }, after, reason: req.body?.reason || 'Sent directly to the doctor at fee collection (vitals skipped)' },
  });
  return view;
}));

/* ----------------------------------------------------- change payer (OP / IP) */

/** What a payer change would touch: money received, payer entries to reverse, entries that block it. */
opd.get('/encounters/:id/payer-check', requireAuth, h((req) => {
  const c = payerCheck(+req.params.id);
  if (!mayChangePayer(req.user, !!c.admission_id)) fail(403, 'forbidden', { need: 'billing.payer_change' });
  return c;
}));

/** Self-pay ⇄ credit ⇄ insurance / Aarogyasri / corporate / trust for one visit (an admitted visit converts its admission). */
opd.post('/encounters/:id/payer', requireAuth, h((req) => tx(() => {
  const id = +req.params.id;
  const e = get('SELECT * FROM encounters WHERE id=?', id) || fail(404, 'encounter_not_found');
  const adm = get("SELECT id FROM admissions WHERE encounter_id=? AND status<>'discharged'", id);
  if (!mayChangePayer(req.user, !!adm)) fail(403, 'forbidden', { need: 'billing.payer_change' });
  if (needsApproval(req.user)) fail(409, 'payer_change_needs_approval');
  const r = convertPayer(req, id, req.body || {});
  const view = encounterView(id);
  emit(req, {
    topics: [...QUEUE_TOPICS, 'billing', 'insurance', 'accounts','lab','imaging','pharmacy', `encounter:${id}`, `patient:${e.patient_id}`], event: 'encounter.updated', data: view,
    action: 'encounter.payer.convert', entity: 'encounters', entityId: id, detail: { before: r.before, after: r.after, reason: r.reason },
  });
  return { ...view, conversion: r.after };
})));

/* ---------------------------------------- payer change: request -> approve */

const PCR_TOPICS = ['billing', 'insurance', 'approvals', 'dashboard'];
const requestRow = (id) => get(`SELECT r.*, p.name patient_name, p.uhid, e.encounter_no, e.kind, a.ip_no, py.name payer_name,
    u.name requested_by_name, d.name decided_by_name
  FROM payer_change_requests r JOIN patients p ON p.id=r.patient_id JOIN encounters e ON e.id=r.encounter_id
  LEFT JOIN admissions a ON a.id=r.admission_id LEFT JOIN payers py ON py.id=r.payer_id
  LEFT JOIN users u ON u.id=r.requested_by LEFT JOIN users d ON d.id=r.decided_by WHERE r.id=?`, id);
const shapeRequest = (r) => r && { ...r, body: JSON.parse(r.body_json || '{}'), result: r.result_json ? JSON.parse(r.result_json) : null };

/** Raise a request. The conversion is validated now (dry run), so guard errors surface at the desk, not at approval. */
opd.post('/encounters/:id/payer-request', requireAuth, h((req) => tx(() => {
  const id = +req.params.id;
  const e = get('SELECT * FROM encounters WHERE id=?', id) || fail(404, 'encounter_not_found');
  const adm = get("SELECT id FROM admissions WHERE encounter_id=? AND status<>'discharged'", id);
  if (!mayChangePayer(req.user, !!adm)) fail(403, 'forbidden', { need: 'billing.payer_change' });
  if (get("SELECT 1 FROM payer_change_requests WHERE encounter_id=? AND status='pending'", id)) fail(409, 'payer_request_already_pending');
  const b = req.body || {};
  const preview = dryRunConvert(req, id, b);
  const refundAllowed = b.money_action === 'refund' && (can(req.user, 'payment.collect') || can(req.user, 'payment.refund')) ? 1 : 0;
  const rid = insert('payer_change_requests', {
    request_no: nextNo('payer_request'), encounter_id: id, admission_id: adm?.id || null, patient_id: e.patient_id,
    from_category: preview.before.category, to_category: preview.after.category, payer_id: preview.after.payer_id,
    body_json: JSON.stringify({ category: b.category, payer_id: b.payer_id || null, policy_no: b.policy_no || null, money_action: b.money_action || null,
      refund_mode: b.refund_mode || null, reverse_payer_entries: !!b.reverse_payer_entries }),
    reason: preview.reason, refund_allowed: refundAllowed, requested_by: req.user.id,
  });
  const row = shapeRequest(requestRow(rid));
  emit(req, { topics: [...PCR_TOPICS, `encounter:${id}`], event: 'payer_request.created', data: { id: rid, encounter_id: id },
    action: 'payer.request', entity: 'payer_change_requests', entityId: rid,
    detail: { before: preview.before, after: { ...preview.after, status: 'pending' }, reason: preview.reason } });
  return row;
})));

opd.get('/payer-requests', requireAuth, h((req) => {
  // read by the desks that raise requests and by anyone who sees the Insurance or Approvals screens
  if (!mayChangePayer(req.user, true) && !mayApprovePayer(req.user) && !can(req.user, 'insurance.view') && !can(req.user, 'payment.approve_free')) fail(403, 'forbidden', { need: 'billing.payer_change' });
  const status = req.query.status || 'pending';
  const enc = req.query.encounter_id ? +req.query.encounter_id : null;
  const ids = all(`SELECT id FROM payer_change_requests r WHERE (?='all' OR r.status=?) ${enc ? 'AND r.encounter_id=?' : ''} ORDER BY r.id DESC LIMIT 200`,
    status, status, ...(enc ? [enc] : []));
  return { rows: ids.map((r) => shapeRequest(requestRow(r.id))), can_approve: mayApprovePayer(req.user) };
}));

opd.post('/payer-requests/:id/approve', requireAuth, h((req) => tx(() => {
  if (!mayApprovePayer(req.user)) fail(403, 'forbidden', { need: 'insurance.write' });
  const r = get('SELECT * FROM payer_change_requests WHERE id=?', +req.params.id) || fail(404, 'request_not_found');
  if (r.status !== 'pending') fail(409, 'request_already_decided', { status: r.status });
  const note = String(req.body?.note || '').trim();
  const body = { ...JSON.parse(r.body_json), reason: `${r.reason}${note ? ` — approved: ${note}` : ''}` };
  const result = convertPayer(req, r.encounter_id, body, { refundAuthorized: !!r.refund_allowed });
  update('payer_change_requests', r.id, { status: 'approved', decided_by: req.user.id, decided_at: nowIso(), decision_note: note || null,
    result_json: JSON.stringify(result.after) });
  const e = get('SELECT patient_id FROM encounters WHERE id=?', r.encounter_id);
  emit(req, { topics: [...PCR_TOPICS, ...QUEUE_TOPICS, 'accounts','lab','imaging','pharmacy', `encounter:${r.encounter_id}`, `patient:${e.patient_id}`], event: 'encounter.updated', data: encounterView(r.encounter_id),
    action: result.admission_id ? 'ipd.payer.convert' : 'encounter.payer.convert', entity: 'encounters', entityId: r.encounter_id,
    detail: { before: result.before, after: { ...result.after, request_no: r.request_no, requested_by: r.requested_by }, reason: result.reason } });
  return shapeRequest(requestRow(r.id));
})));

opd.post('/payer-requests/:id/reject', requireAuth, h((req) => {
  if (!mayApprovePayer(req.user)) fail(403, 'forbidden', { need: 'insurance.write' });
  const r = get('SELECT * FROM payer_change_requests WHERE id=?', +req.params.id) || fail(404, 'request_not_found');
  if (r.status !== 'pending') fail(409, 'request_already_decided', { status: r.status });
  const reason = String(req.body?.reason || '').trim();
  if (!reason) fail(400, 'reason_required');
  update('payer_change_requests', r.id, { status: 'rejected', decided_by: req.user.id, decided_at: nowIso(), decision_note: reason });
  emit(req, { topics: [...PCR_TOPICS, `encounter:${r.encounter_id}`], event: 'payer_request.decided', data: { id: r.id, approved: false },
    action: 'payer.request.reject', entity: 'payer_change_requests', entityId: r.id,
    detail: { before: { status: 'pending' }, after: { status: 'rejected' }, reason } });
  return shapeRequest(requestRow(r.id));
}));

/** The requester (or an approver) withdraws a pending request. */
opd.post('/payer-requests/:id/cancel', requireAuth, h((req) => {
  const r = get('SELECT * FROM payer_change_requests WHERE id=?', +req.params.id) || fail(404, 'request_not_found');
  if (r.status !== 'pending') fail(409, 'request_already_decided', { status: r.status });
  if (r.requested_by !== req.user.id && !mayApprovePayer(req.user)) fail(403, 'forbidden');
  const why = String(req.body?.reason || '').trim() || 'Withdrawn by the desk';
  update('payer_change_requests', r.id, { status: 'cancelled', decided_by: req.user.id, decided_at: nowIso(), decision_note: why });
  emit(req, { topics: [...PCR_TOPICS, `encounter:${r.encounter_id}`], event: 'payer_request.decided', data: { id: r.id, approved: false },
    action: 'payer.request.cancel', entity: 'payer_change_requests', entityId: r.id,
    detail: { before: { status: 'pending' }, after: { status: 'cancelled' }, reason: why } });
  return shapeRequest(requestRow(r.id));
}));

/** Call the next waiting patient for a doctor (doctor queue "Call next"). */
opd.post('/queue/call-next', requireAuth, h((req) => {
  // same rule as moving a visit stage: queue staff, or a doctor calling their own patients
  if (!can(req.user, 'queue.manage') && !can(req.user, 'consult.write')) fail(403, 'visit_stage_permission_required');
  const doctorId = num(req.body.doctor_id, req.user.id);
  if (doctorId !== req.user.id && !can(req.user, 'queue.manage')) fail(403, 'call_own_queue_only');
  const current = get(
    `SELECT * FROM encounters WHERE visit_date=? AND doctor_id=? AND stage='in_consult' LIMIT 1`, today(), doctorId);
  if (current && req.body.complete_current !== false) {
    update('encounters', current.id, { stage: 'consulted', consult_end: nowIso() });
  }
  const rows = queueRows({ date: today(), doctor_id: doctorId })
    .filter((r) => ['vitals_done', 'ready'].includes(r.stage))
    .filter((r) => callGate(r).ok);
  if (!rows.length) {
    emit(req, { topics: QUEUE_TOPICS, event: 'queue.changed', data: { doctor_id: doctorId } });
    return { called: null, message: 'No eligible patient waiting' };
  }
  const next = rows[0];
  update('encounters', next.id, {
    stage: 'in_consult',
    called_at: nowIso(),
    consult_start: nowIso(),
  });
  const view = encounterView(next.id);
  emit(req, {
    topics: [...QUEUE_TOPICS, 'display', `encounter:${next.id}`],
    event: 'queue.called', data: { encounter: view, doctor_id: doctorId },
    action: 'queue.call', entity: 'encounters', entityId: next.id,
    detail: { token: next.token_no },
  });
  return { called: view };
}));

/**
 * Approve an OP visit as free from the visit page. The same act as approving a free request in Approvals: what is
 * still due on the consultation bill is settled as free treatment through the payment engine, so the books show it
 * as a waiver. Money already received stays on the bill as received — nothing is cancelled and nothing vanishes.
 */
opd.post('/encounters/:id/free', requirePerm('payment.approve_free'), h((req) => tx(() => {
  const id = +req.params.id;
  const e = get('SELECT * FROM encounters WHERE id=?', id);
  if (!e) fail(404, 'encounter_not_found');
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  if (!reason) fail(400, 'reason_required');
  if (e.kind !== 'OP') fail(400, 'op_visit_only');
  if (e.stage === 'cancelled') fail(409, 'visit_cancelled');
  const before = { payment_status: e.payment_status, bills: [] };
  for (const b of all(`SELECT * FROM bills WHERE encounter_id=? AND bill_type='OP' AND status IN ('unpaid','partial')`, id)) {
    before.bills.push({ bill_no: b.bill_no, total: b.total, paid: b.paid, balance: b.balance });
    if (b.balance > 0.005) addSettlement(req, { bill_id: b.id, mode: 'free', amount: money(b.balance), reason: `Approved free visit: ${reason}` });
    update('bills', b.id, { approval_request: null, authorized_by: req.user.id, authorized_at: nowIso() });
    recalcBill(b.id);
  }
  update('encounters', id, {
    payment_status: 'free', free_reason: reason, free_approved_by: req.user.id,
    ...(e.stage === 'vitals_done' ? { stage: 'ready' } : {}),
  });
  const view = encounterView(id);
  emit(req, {
    topics: [...QUEUE_TOPICS, 'billing', 'accounts', 'approvals', `encounter:${id}`], event: 'encounter.stage', data: view,
    action: 'encounter.free_approved', entity: 'encounters', entityId: id,
    detail: { before, after: { payment_status: 'free', waived: money(before.bills.reduce((t, b) => t + b.balance, 0)) }, reason },
  });
  return view;
})));

opd.patch('/encounters/:id', requireAuth, h((req) => {
  if (!can(req.user,'queue.manage') && !can(req.user,'op.register')) fail(403,'visit_update_permission_required');
  const id = +req.params.id;
  const e = get('SELECT * FROM encounters WHERE id=?', id);
  if (!e) fail(404, 'encounter_not_found');
  if (['closed', 'cancelled'].includes(e.stage)) fail(409, 'visit_closed');
  const b = req.body || {}, patch = {};
  if ('visit_type' in b) patch.visit_type = oneOf(b.visit_type, ['new', 'followup', 'review'], { code: 'visit_type_invalid' }) || fail(400, 'visit_type_invalid');
  if ('priority' in b) patch.priority = oneOf(b.priority, ['normal', 'urgent', 'emergency'], { code: 'priority_invalid' }) || fail(400, 'priority_invalid');
  for (const k of ['remarks', 'referred_by']) if (k in b) patch[k] = b[k] === null ? null : String(b[k]).trim().slice(0, k === 'remarks' ? 500 : 120);
  if ('counter_id' in b) patch.counter_id = b.counter_id === null || b.counter_id === '' ? null : (get('SELECT id FROM counters WHERE id=?', num(b.counter_id))?.id || fail(400, 'counter_not_found'));
  if ('doctor_id' in b && num(b.doctor_id) !== e.doctor_id) {
    const doctor = get("SELECT * FROM users WHERE id=? AND role='doctor' AND active=1", num(b.doctor_id));
    if (!doctor) fail(400, 'doctor_required');
    // the consultation was billed for the first doctor: another doctor is a plain change only while the fee is the same
    const bill = get(`SELECT * FROM bills WHERE encounter_id=? AND bill_type='OP' AND status<>'cancelled' ORDER BY id LIMIT 1`, id);
    const line = bill ? get(`SELECT * FROM bill_items WHERE bill_id=? AND category='consultation' AND amount>0 ORDER BY id LIMIT 1`, bill.id) : null;
    if (line) {
      const newFee = money((e.visit_type === 'followup' ? doctor.followup_fee ?? doctor.op_fee : doctor.op_fee) || 0);
      if (Math.abs(newFee - money(line.rate)) > 0.005) fail(409, 'doctor_change_fee_differs', { billed: line.rate, new_fee: newFee, bill_no: bill.bill_no,
        detail: `The visit was billed ${money(line.rate).toFixed(2)}; ${doctor.name}'s fee is ${newFee.toFixed(2)}. Cancel this visit and register a new one for the other doctor.` });
      const old = get('SELECT name FROM users WHERE id=?', e.doctor_id)?.name;
      if (old && String(line.description || '').includes(old)) update('bill_items', line.id, { description: line.description.replace(old, doctor.name) });
      if (bill.doctor_id) update('bills', bill.id, { doctor_id: doctor.id });
    }
    patch.doctor_id = doctor.id; patch.department_id = doctor.department_id;
  } else if ('department_id' in b && !('doctor_id' in b)) {
    patch.department_id = get('SELECT id FROM departments WHERE id=?', num(b.department_id))?.id || fail(400, 'department_invalid');
  }
  if (!Object.keys(patch).length) fail(400, 'nothing_to_change');
  const beforeVals = Object.fromEntries(Object.keys(patch).map((k) => [k, e[k]]));
  update('encounters', id, patch);
  const view = encounterView(id);
  emit(req, { topics: [...QUEUE_TOPICS, `encounter:${id}`], event: 'encounter.updated', data: view,
    action: 'encounter.update', entity: 'encounters', entityId: id, detail: { before: beforeVals, after: patch } });
  return view;
}));

/* ------------------------------------------------------------------ vitals */

opd.post('/vitals', requirePerm('vitals.record'), h((req) => {
  const b = req.body || {};
  const e = get('SELECT * FROM encounters WHERE id=?', num(b.encounter_id));
  if (!e) fail(400, 'encounter_required');
  if (e.stage === 'cancelled') fail(409, 'visit_cancelled');
  // values no living person shows are refused (checkVitals in lib.js); at least one reading is needed
  if (!checkVitals(b)) fail(400, 'vitals_required');
  const w = num(b.weight_kg, null), ht = num(b.height_cm, null);
  const id = insert('vitals', {
    encounter_id: e.id, patient_id: e.patient_id,
    bp_sys: num(b.bp_sys, null), bp_dia: num(b.bp_dia, null), pulse: num(b.pulse, null),
    temp_f: num(b.temp_f, null), spo2: num(b.spo2, null), resp_rate: num(b.resp_rate, null),
    weight_kg: w, height_cm: ht,
    bmi: w && ht ? +(w / ((ht / 100) ** 2)).toFixed(1) : null,
    grbs: num(b.grbs, null), pain_score: num(b.pain_score, null),
    notes: b.notes === undefined || b.notes === null ? null : String(b.notes).trim().slice(0, 1000), recorded_by: req.user.id,
  });
  if (['registered', 'vitals_pending'].includes(e.stage)) {
    const gate = callGate({ ...e, id: e.id });
    update('encounters', e.id, { stage: ['paid', 'free', 'waived'].includes(e.payment_status) ? 'ready' : 'vitals_done' });
  }
  const view = encounterView(e.id);
  emit(req, {
    topics: [...QUEUE_TOPICS, `encounter:${e.id}`, `patient:${e.patient_id}`],
    event: 'vitals.recorded', data: view,
    action: 'vitals.record', entity: 'vitals', entityId: id, detail: { encounter: e.encounter_no },
  });
  return view;
}));

/* ------------------------------------------------------------ appointments */

opd.get('/appointments', requireAnyPerm('appt.view', 'appt.create', 'op.register', 'queue.view', 'consult.write'), h((req) => {
  const date = req.query.date || today();
  const w = where({ 'a.doctor_id = ?': req.query.doctor_id, 'a.status = ?': req.query.status },
    ['date(a.slot_start) = ?']);
  const rows = all(
    `SELECT a.*, u.name doctor_name, d.name dept_name, p.uhid
       FROM appointments a LEFT JOIN users u ON u.id=a.doctor_id
       LEFT JOIN departments d ON d.id=a.department_id
       LEFT JOIN patients p ON p.id=a.patient_id
       ${w.sql} ORDER BY a.slot_start`, date, ...w.args);
  return {
    date, rows,
    counts: {
      total: rows.length,
      booked: rows.filter((r) => r.status === 'booked').length,
      confirmed: rows.filter((r) => r.status === 'confirmed').length,
      arrived: rows.filter((r) => r.status === 'arrived').length,
      converted: rows.filter((r) => r.status === 'converted').length,
      no_show: rows.filter((r) => r.status === 'no_show').length,
    },
    slots: all(`SELECT s.*, u.name doctor_name FROM doctor_schedules s JOIN users u ON u.id=s.doctor_id
                 WHERE s.weekday = ?`, new Date(date).getDay()),
  };
}));

opd.get('/appointments/:id', requirePerm('appt.view'), h((req) => {
  const row = get('SELECT * FROM appointments WHERE id=?', +req.params.id);
  if (!row) fail(404, 'appointment_not_found');
  return row;
}));

opd.post('/appointments', requirePerm('appt.create'), h((req) => {
  const b = req.body || {};
  if (!b.doctor_id || !b.slot_start) fail(400, 'doctor_and_slot_required');
  const doctor = get("SELECT * FROM users WHERE id=? AND active=1 AND role='doctor'", num(b.doctor_id));
  if (!doctor) fail(400, 'doctor_required');
  // the same checks a reschedule makes: a real date and time, a slot of sensible length
  const slotMin = b.slot_minutes === undefined || b.slot_minutes === null || b.slot_minutes === '' ? 15 : Number(b.slot_minutes);
  const start = String(b.slot_start).replace('T', ' ').slice(0, 16);
  const when = new Date(start.replace(' ', 'T')), pad = (n) => String(n).padStart(2, '0');
  const actual = Number.isFinite(when.getTime()) ? `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}` : '';
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(start) || actual !== start || !Number.isInteger(slotMin) || slotMin < 5 || slotMin > 120) fail(400, 'valid_appointment_slot_required');
  if (start.slice(0, 10) < today()) fail(400, 'appointment_in_past');
  if (when.getTime() - Date.now() > 370 * 864e5) fail(400, 'appointment_too_far_ahead');
  const patient = b.patient_id ? get('SELECT id, name, mobile FROM patients WHERE id=?', num(b.patient_id)) : null;
  if (b.patient_id && !patient) fail(400, 'patient_not_found');
  const patientName = String(b.patient_name || patient?.name || '').trim().slice(0, 120);
  if (!patientName) fail(400, 'patient_name_required');
  const mobile = String(b.mobile || '').replace(/[\s-]/g, '').replace(/^(\+?91|0)(?=\d{10}$)/, '');
  if (mobile && !/^[6-9]\d{9}$/.test(mobile)) fail(400, 'mobile_invalid');
  const channel = oneOf(b.channel, ['phone', 'online', 'walkin', 'referral', 'whatsapp', 'portal'], { fallback: 'phone', code: 'channel_invalid' });
  const apptType = oneOf(b.visit_type, ['new', 'followup', 'review'], { fallback: 'new', code: 'visit_type_invalid' });
  const clash = get(`SELECT appt_no, patient_name FROM appointments WHERE doctor_id=? AND status NOT IN ('cancelled','no_show')
      AND datetime(replace(slot_start,'T',' ')) < datetime(?, '+' || ? || ' minutes')
      AND datetime(?) < datetime(replace(slot_start,'T',' '), '+' || coalesce(slot_minutes,15) || ' minutes')`, doctor.id, start, slotMin, start);
  if (clash && !b.overbook) fail(409, 'slot_taken', { appt_no: clash.appt_no, patient: clash.patient_name });
  const id = insert('appointments', {
    appt_no: nextNo('appt'),
    patient_id: patient?.id || null,
    patient_name: patientName,
    mobile: mobile || patient?.mobile || null,
    doctor_id: doctor.id, department_id: doctor.department_id,
    slot_start: start, slot_minutes: slotMin,
    channel, visit_type: apptType,
    status: 'booked', notes: b.notes === undefined || b.notes === null ? null : String(b.notes).trim().slice(0, 500),
  });
  const row = get('SELECT a.*, u.name doctor_name FROM appointments a LEFT JOIN users u ON u.id=a.doctor_id WHERE a.id=?', id);
  emit(req, { topics: ['appointments', 'dashboard'], event: 'appointment.created', data: row,
    action: 'appointment.create', entity: 'appointments', entityId: id, detail: { ...row, ...(clash ? { overbooked: true, alongside: clash.appt_no } : {}) } });
  return row;
}));

opd.patch('/appointments/:id', requirePerm('appt.edit'), h((req) => {
  const id = +req.params.id;
  const before=get('SELECT * FROM appointments WHERE id=?',id)||fail(404,'appointment_not_found');
  const patch = {};
  for (const k of ['status', 'slot_start', 'slot_minutes', 'doctor_id', 'notes', 'visit_type']) if (k in req.body) patch[k] = req.body[k];
  if('status' in patch&&!['booked','confirmed','arrived','no_show','cancelled'].includes(patch.status)) fail(400,'appointment_status_invalid');
  if(before.status==='converted') fail(409,'converted_appointment_locked');
  const revived=('status' in patch)&&['cancelled','no_show'].includes(before.status)&&!['cancelled','no_show'].includes(patch.status);
  if('notes' in patch&&patch.notes!==null)patch.notes=String(patch.notes).trim().slice(0,500);
  if('visit_type' in patch&&!['new','followup','review'].includes(patch.visit_type))fail(400,'visit_type_invalid');
  if(revived||['slot_start','slot_minutes','doctor_id'].some(k=>k in patch)) {
    const next={...before,...patch},start=String(next.slot_start).replace('T',' ').slice(0,16),mins=+next.slot_minutes;
    const date=new Date(start.replace(' ','T'));
    const pad=n=>String(n).padStart(2,'0');
    const actual=`${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    if(!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(start)||!Number.isFinite(date.getTime())||actual!==start||!Number.isInteger(mins)||mins<5||mins>120) fail(400,'valid_appointment_slot_required');
    const doctor=get("SELECT * FROM users WHERE id=? AND active=1 AND role='doctor'",+next.doctor_id)||fail(400,'doctor_required');
    const clash=get("SELECT id FROM appointments WHERE doctor_id=? AND id<>? AND status NOT IN ('cancelled','no_show') AND datetime(replace(slot_start,'T',' ')) < datetime(?, '+' || ? || ' minutes') AND datetime(?) < datetime(replace(slot_start,'T',' '), '+' || coalesce(slot_minutes,15) || ' minutes')",doctor.id,id,start,mins,start);
    if(clash) fail(409,'slot_taken');
    patch.slot_start=start;patch.slot_minutes=mins;patch.doctor_id=doctor.id;patch.department_id=doctor.department_id;
  }
  update('appointments', id, patch);
  const row = get('SELECT a.*, u.name doctor_name FROM appointments a LEFT JOIN users u ON u.id=a.doctor_id WHERE a.id=?', id);
  emit(req, { topics: ['appointments'], event: 'appointment.updated', data: row,
    action: 'appointment.update', entity: 'appointments', entityId: id, detail: {before,after:row,reason:patch.notes} });
  return row;
}));

/* -------------------------------------------------- payment helper (shared) */

export { takePayment };
