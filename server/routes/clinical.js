import { Router } from 'express';
import {
  h, fail, all, get, one, insert, update, run, nextNo, today, where, emit, num, money,
  recalcBill, patientCard, tx, setting, nowIso, requireOrderClearance, dateField, stampField, oneOf,
priceFor, callGate, REQUESTED_BY_SQL, } from '../lib.js';
import { billNewToPayer } from '../payer-billing.js';
import { ipBill } from '../ipd-charges.js';
import { activeAssignment, applyPackage } from '../packages.js';
import { requireAuth, requirePerm, requireAnyPerm, can } from '../auth.js';
import { encounterView } from './opd.js';
import { orderSourceFor, SOURCE_LABEL, paperAllowed, doctorDeskOpenFor } from '../operating-mode.js';
import {visitBillingCategory} from '../payer-context.js';

export const clinical = Router();
const TOPICS = ['clinical', 'queue', 'dashboard'];

/* ---------------------------------------------------------- consultations */

clinical.get('/consultations', requirePerm('patient.clinical'), h((req) => {
  const w = where({
    'c.patient_id = ?': req.query.patient_id,
    'c.doctor_id = ?': req.query.doctor_id,
    'c.encounter_id = ?': req.query.encounter_id,
    'c.status = ?': req.query.status,
    'date(c.created_at) = ?': req.query.date,
  });
  return all(
    `SELECT c.*, p.uhid, p.name patient_name, p.gender, p.age_years, u.name doctor_name,
            e.encounter_no, e.token_no, e.visit_date, e.visit_type,
            (SELECT count(*) FROM consultation_amendments a WHERE a.consultation_id=c.id) amendments
       FROM consultations c JOIN patients p ON p.id=c.patient_id
       LEFT JOIN users u ON u.id=c.doctor_id LEFT JOIN encounters e ON e.id=c.encounter_id
       ${w.sql} ORDER BY c.id DESC LIMIT 300`, ...w.args);
}));

clinical.get('/consultations/:id', requirePerm('patient.clinical'), h((req) => {
  const c = get(
    `SELECT c.*, p.uhid, p.name patient_name, u.name doctor_name, e.encounter_no, e.token_no
       FROM consultations c JOIN patients p ON p.id=c.patient_id
       LEFT JOIN users u ON u.id=c.doctor_id LEFT JOIN encounters e ON e.id=c.encounter_id
      WHERE c.id=?`, +req.params.id);
  if (!c) fail(404, 'consultation_not_found');
  c.amendments = all(
    `SELECT a.*, u.name amended_by_name FROM consultation_amendments a
       LEFT JOIN users u ON u.id=a.amended_by WHERE a.consultation_id=? ORDER BY a.id DESC`, c.id);
  return c;
}));

/** Text typed into a note: a string (or nothing), never an object, and not endless. */
const noteText = (v, max = 20000) => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v === 'object') fail(400, 'text_expected');
  return String(v).slice(0, max);
};
const clip = (v, max = 2000) => (v === null || v === undefined ? null : String(v).slice(0, max));
const WAITING_STAGES = ['registered', 'vitals_pending', 'vitals_done', 'ready'];
const doctorName = (id) => get('SELECT name FROM users WHERE id=?', id)?.name || 'another doctor';

/** Create or update the consultation note for an encounter (upsert per encounter). */
clinical.post('/consultations', requirePerm('consult.write'), h((req) => {
  const b = req.body || {};
  const e = get('SELECT * FROM encounters WHERE id=?', num(b.encounter_id));
  if (!e) fail(400, 'encounter_required');
  // nothing new is written on a cancelled visit
  if (e.stage === 'cancelled') fail(409, 'visit_cancelled');
  // while doctors write on paper the electronic note is closed, as its screen is (operating-mode.js)
  if (!doctorDeskOpenFor(e)) fail(409, 'doctor_desk_on_paper');
  // An OP patient still in the queue is seen only once the desk has cleared them (fee / vitals) — the same
  // gate as calling from the queue. Emergency and inpatient care is never gated.
  const waiting = WAITING_STAGES.includes(e.stage);
  if (e.kind === 'OP' && waiting) {
    const gate = callGate(e);
    if (!gate.ok) fail(409, 'call_blocked', { reasons: gate.reasons });
  }
  const fields = {
    chief_complaint: noteText(b.chief_complaint, 4000), hopi: noteText(b.hopi), past_history: noteText(b.past_history),
    examination: noteText(b.examination), diagnosis: noteText(b.diagnosis, 4000), icd_codes: noteText(b.icd_codes, 500),
    plan: noteText(b.plan), advice: noteText(b.advice),
    follow_up_date: dateField(b.follow_up_date, { code: 'follow_up_date_invalid' }),
  };
  const status = oneOf(b.status, ['draft', 'signed'], { fallback: 'draft', code: 'note_status_invalid' });
  const reason = String(b.amend_reason || '').trim().slice(0, 500);
  const existing = get('SELECT * FROM consultations WHERE encounter_id=? ORDER BY id DESC LIMIT 1', e.id);
  const changed = existing
    ? Object.keys(fields).filter((k) => fields[k] !== undefined && String(fields[k] ?? '') !== String(existing[k] ?? ''))
    : Object.keys(fields).filter((k) => fields[k]);
  let id;
  let detail = { encounter: e.encounter_no, fields: changed };
  if (existing) {
    const locked = ['signed', 'amended'].includes(existing.status);
    const mine = existing.doctor_id === req.user.id, visitDoctor = e.doctor_id === req.user.id;
    // An OP visit's unsigned note is its doctor's own page. Another doctor does not write over it: the desk
    // moves the visit to them (Change doctor), or they amend the signed note with a reason, under their own name.
    if (!locked && e.kind === 'OP' && !mine && !visitDoctor && !can(req.user, 'admin.write')) {
      const who = doctorName(existing.doctor_id);
      fail(403, 'note_belongs_to_other_doctor', { doctor: who,
        detail: `This note was started by ${who}. Ask the desk to move the visit to you, or add an amendment once it is signed.` });
    }
    // A signed note may only change through a reasoned amendment.
    if (locked && !reason && changed.length) fail(409, 'amendment_reason_required', { fields: changed });
    const patch = { ...fields, updated_at: nowIso() };
    if (locked) {
      for (const k of changed) {
        insert('consultation_amendments', {
          consultation_id: existing.id, field: k, old_value: existing[k], new_value: fields[k],
          reason, amended_by: req.user.id,
        });
      }
      if (changed.length || status === 'signed') { patch.status = 'amended'; patch.signed_at = existing.signed_at || nowIso(); }
    } else if (status === 'signed') { patch.status = 'signed'; patch.signed_at = existing.signed_at || nowIso(); }
    // the visit's doctor finishing a draft another doctor began: the note passes to their name
    if (!locked && !mine && visitDoctor) patch.doctor_id = req.user.id;
    update('consultations', existing.id, patch);
    id = existing.id;
    // the audit row keeps the words as they were and as they are (shorter for a doctor's own unsigned draft,
    // which is saved every few seconds while typing)
    const keep = locked || !mine ? 2000 : 300;
    detail = { ...detail,
      before: Object.fromEntries(changed.map((k) => [k, clip(existing[k], keep)])),
      after: Object.fromEntries(changed.map((k) => [k, clip(fields[k], keep)])),
      ...(reason && locked ? { reason } : {}),
      ...(!mine ? { written_by: doctorName(existing.doctor_id) } : {}) };
  } else {
    id = insert('consultations', {
      encounter_id: e.id, patient_id: e.patient_id, doctor_id: req.user.id,
      ...fields,
      status,
      signed_at: status === 'signed' ? nowIso() : null,
    });
  }
  // Opening the note is the doctor seeing the patient: the queue, the waiting-room display and the
  // consultation timings follow, exactly as if the token had been called from the queue.
  let called = false;
  if (e.kind === 'OP' && waiting) {
    update('encounters', e.id, { stage: 'in_consult', called_at: e.called_at || nowIso(), consult_start: e.consult_start || nowIso() });
    called = true;
  }
  if (status === 'signed' && ['in_consult', 'ready', 'vitals_done'].includes(get('SELECT stage FROM encounters WHERE id=?', e.id).stage)) {
    const hasOpenOrders = one(
      `SELECT count(*) FROM orders WHERE encounter_id=? AND status NOT IN ('verified','dispensed','cancelled')`, e.id);
    update('encounters', e.id, {
      stage: hasOpenOrders ? 'services_pending' : 'consulted',
      consult_end: nowIso(),
    });
  }
  if (called) emit(req, { topics: ['queue', 'opd', 'dashboard', 'display', `encounter:${e.id}`], event: 'encounter.stage', data: { id: e.id },
    action: 'encounter.in_consult', entity: 'encounters', entityId: e.id, detail: { before: { stage: e.stage }, after: { stage: 'in_consult' }, reason: 'Consultation opened' } });
  const view = encounterView(e.id);
  emit(req, {
    topics: [...TOPICS, `encounter:${e.id}`, `patient:${e.patient_id}`],
    event: 'consultation.saved', data: view,
    action: status === 'signed' ? 'consultation.sign' : 'consultation.save',
    entity: 'consultations', entityId: id, detail,
  });
  return { consultation: get('SELECT * FROM consultations WHERE id=?', id), encounter: view };
}));

/* ----------------------------------------------------------------- orders */

clinical.get('/orders', requirePerm('order.view'), h((req) => {
  const extra = [], args = [];
  if (req.query.category && req.query.category !== 'all') { extra.push('o.category = ?'); args.push(req.query.category); }
  if (req.query.status && req.query.status !== 'all') {
    if (req.query.status === 'open') extra.push("o.status NOT IN ('verified','dispensed','cancelled')");
    else { extra.push('o.status = ?'); args.push(req.query.status); }
  }
  if (req.query.encounter_id) { extra.push('o.encounter_id = ?'); args.push(+req.query.encounter_id); }
  if (req.query.patient_id) { extra.push('o.patient_id = ?'); args.push(+req.query.patient_id); }
  if (req.query.priority && req.query.priority !== 'all') { extra.push('o.priority = ?'); args.push(req.query.priority); }
  if (req.query.date) { extra.push('date(o.ordered_at) = ?'); args.push(req.query.date); }
  if (req.query.q) { extra.push('(o.order_no LIKE ? OR o.label LIKE ? OR p.name LIKE ? OR p.uhid LIKE ? OR o.sample_id LIKE ?)');
    const l = `%${req.query.q}%`; args.push(l, l, l, l, l); }
  const w = extra.length ? `WHERE ${extra.join(' AND ')}` : '';
  return all(
    `SELECT o.*, p.uhid, p.name patient_name, p.gender, p.age_years, p.mobile,
            u.name ordered_by_name, ${REQUESTED_BY_SQL} requested_by_name, v.name verified_by_name, s.name service_name, s.price, s.tat_minutes, s.sample_type,
            e.token_no, e.encounter_no, e.kind encounter_kind,
            (SELECT count(*) FROM lab_results r WHERE r.order_id=o.id) result_count,
            (SELECT count(*) FROM lab_results r WHERE r.order_id=o.id AND r.flag='critical') critical_count,
            (SELECT b.status FROM bill_items bi JOIN bills b ON b.id=bi.bill_id WHERE bi.order_id=o.id LIMIT 1) bill_status,
            (SELECT b.payer_type FROM bill_items bi JOIN bills b ON b.id=bi.bill_id WHERE bi.order_id=o.id LIMIT 1) bill_payer,
            (SELECT b.claim_status FROM bill_items bi JOIN bills b ON b.id=bi.bill_id WHERE bi.order_id=o.id LIMIT 1) claim_status
       FROM orders o JOIN patients p ON p.id=o.patient_id
       LEFT JOIN users u ON u.id=o.ordered_by LEFT JOIN users v ON v.id=o.verified_by
       LEFT JOIN services s ON s.id=o.service_id
       LEFT JOIN encounters e ON e.id=o.encounter_id
       ${w} ORDER BY o.priority='stat' DESC, o.priority='urgent' DESC, o.id DESC LIMIT ?`,
    ...args, Math.min(num(req.query.limit, 250), 800));
}));

/** Place one or more clinical orders; optionally bill them straight away. */
clinical.post('/orders', requirePerm('order.create'), h((req) => {
  const b = req.body || {};
  const e = get('SELECT * FROM encounters WHERE id=?', num(b.encounter_id));
  if (!e) fail(400, 'encounter_required');
  return placeOrders(req, e, b);
}));

/**
 * Bill orders on a visit: the running IP / ER bill when there is one, otherwise a new lab / imaging /
 * OP bill. billable: [{ order_id, service }]. Shared by placeOrders and the reception investigation
 * queue's "Generate bill" for orders placed without one.
 */
export function billOrderRows(req, e, billable) {
  const admission = e.kind === 'IP' ? get("SELECT * FROM admissions WHERE encounter_id=? AND status<>'discharged'", e.id) : null;
  const running = admission ? ipBill(admission)
    : e.kind === 'EMG' ? get("SELECT * FROM bills WHERE encounter_id=? AND bill_type='ER' AND status<>'cancelled' ORDER BY id DESC LIMIT 1", e.id) : null;
  const bid = running ? running.id : insert('bills', {
    bill_no: nextNo('bill'), patient_id: e.patient_id, encounter_id: e.id,
    bill_type: e.kind === 'EMG' ? 'ER' : billable[0].service.category === 'lab' ? 'LAB'
             : billable[0].service.category === 'imaging' ? 'IMAGING' : 'OP',
    status: 'unpaid', payer_type: visitBillingCategory(e.patient_id,e.id),
    created_by: req.user.id, ...(e.kind === 'EMG' ? { source: 'emergency', source_id: get('SELECT id FROM emergency_cases WHERE encounter_id=?', e.id)?.id || null } : {}),
  });
  for (const { order_id, service } of billable) {
    insert('bill_items', {
      bill_id: bid, service_id: service.id, order_id,
      description: service.name, category: service.category,
      qty: 1, rate: priceFor(service, e.patient_id), gst_pct: service.gst_pct, amount: priceFor(service, e.patient_id),
    });
    update('orders', order_id, { billed: 1 });
  }
  return recalcBill(bid);
}

/**
 * Create orders on a visit and (unless b.bill === false) bill them. Shared by the doctor's
 * order screen and reception billing of lab / imaging tests (manual workflow).
 * opts.referredBy: who asked for the test when the orderer is not the doctor (paper prescription).
 */
export function placeOrders(req, e, b, opts = {}) {
  const items = Array.isArray(b.items) ? b.items : [b];
  if (!items.length) fail(400, 'items_required');

  // nothing new is ordered on a cancelled visit or on a stay that has ended: that is a new visit, with a bill of its own
  if (e.stage === 'cancelled') fail(409, 'visit_cancelled');
  if (e.kind === 'IP' && !get("SELECT 1 FROM admissions WHERE encounter_id=? AND status NOT IN ('discharged','cancelled')", e.id)) fail(409, 'stay_ended');
  const source = orderSourceFor(req.user, opts.source);
  const patientPayer = visitBillingCategory(e.patient_id,e.id);
  const emergency = e.kind === 'EMG' || e.priority === 'emergency';
  return tx(() => {
    const created = [];
    const billable = [];
    const duplicates = [];
    for (const it of items) {
      const svc = it.service_id ? get('SELECT * FROM services WHERE id=?', num(it.service_id)) : null;
      const category = it.category || svc?.category || 'procedure';
      // Hybrid working means the same test can arrive twice — once from the doctor's screen and once
      // from the paper slip at reception. An open order for the same test on this visit is held back
      // unless the person confirms a second one is really wanted.
      let duplicateOf = null;
      if (svc && ['lab', 'imaging'].includes(category) && setting('duplicate_order_guard') !== '0') {
        const open = get(`SELECT id, order_no, label, order_source, ordered_at, status FROM orders WHERE encounter_id=? AND service_id=?
          AND status NOT IN ('cancelled','verified','dispensed') ORDER BY id DESC LIMIT 1`, e.id, svc.id);
        if (open && !(it.confirm_duplicate || b.confirm_duplicate)) { duplicates.push({ ...open, source_label: SOURCE_LABEL[open.order_source] || open.order_source }); continue; }
        duplicateOf = open?.id || null;
      }
      // Work the hospital sends out. A tie-up lab still bills here as usual; a scan the hospital has no
      // machine for is paid by the patient at the outside centre, so it must raise no charge and must
      // never be held for a payment this hospital is not collecting.
      const providerId = num(it.provider_id, 0) || svc?.provider_id || null;
      const provider = providerId ? get('SELECT * FROM diagnostic_providers WHERE id=? AND active=1', providerId) : null;
      const paidOutside = provider?.billing === 'outside';
      const oid = insert('orders', {
        order_no: nextNo('order'), encounter_id: e.id, patient_id: e.patient_id,
        service_id: svc?.id || null, category, provider_id: provider?.id || null,
        label: it.label || svc?.name || 'Service',
        priority: it.priority || 'routine', clinical_note: it.clinical_note,
        // inpatient and emergency work is never held for money: it goes on the running IP / ER bill
        status: !paidOutside && ['lab','imaging'].includes(category) && !['EMG', 'IP'].includes(e.kind) && e.priority !== 'emergency' && (!svc || svc.price > 0)
          && setting('release_op_rule') !== 'immediate' ? 'awaiting_payment' : 'ordered',
        ordered_by: req.user.id, referred_by: opts.referredBy || null,
        order_source: source, duplicate_of: duplicateOf,
        auth_status: emergency ? 'emergency_override' : ['insurance', 'aarogyasri', 'corporate', 'trust'].includes(patientPayer) && ['lab', 'imaging'].includes(category) ? 'pending' : 'not_required',
        sample_id: category === 'lab' ? `S${Date.now().toString().slice(-8)}${Math.floor(Math.random() * 90 + 10)}` : null,
        modality: category === 'imaging' ? (svc?.name || '').match(/USG|CT|MRI|ECG|Echo/i)?.[0]?.toUpperCase() || 'XR' : null,
      });
      created.push(oid);
      if (svc && !paidOutside) billable.push({ order_id: oid, service: svc });
    }
    if (duplicates.length) fail(409, 'duplicate_order', { duplicates });

    let bill = b.bill !== false && billable.length ? billOrderRows(req, e, billable) : null;

    if (e.stage === 'consulted') update('encounters', e.id, { stage: 'services_pending' });
    const view = encounterView(e.id);
    emit(req, {
      topics: [...TOPICS, 'lab', 'imaging', 'billing', `encounter:${e.id}`, `patient:${e.patient_id}`],
      event: 'orders.created', data: { encounter: view, order_ids: created, bill },
      action: 'order.create', entity: 'orders', entityId: created[0],
      detail: { count: created.length, labels: items.map((i) => i.label || i.service_id) },
    });
    if (bill?.id && billNewToPayer(req, [bill.id]).length) bill = get('SELECT * FROM bills WHERE id=?', bill.id);
    if (bill?.id && applyPackage(req, activeAssignment({ encounterId: e.id }))) bill = get('SELECT * FROM bills WHERE id=?', bill.id);
    // what this slip itself added: on a running IP / ER bill the bill total is the whole stay, not these tests
    const addedTotal = bill?.id && created.length
      ? get(`SELECT coalesce(sum(amount),0) AS v FROM bill_items WHERE bill_id=? AND order_id IN (${created.map(() => '?').join(',')})`, bill.id, ...created).v : 0;
    return { encounter: view, orders: created.map((id) => get('SELECT * FROM orders WHERE id=?', id)), bill, added_total: Math.round(addedTotal * 100) / 100 };
  });
}

/**
 * Manual workflow (Settings → workflow_lab = 'reception'): reception bills lab / imaging tests
 * from a paper prescription or an outside doctor's slip. The tests reach the lab worklist exactly
 * like a doctor's order; the lab portal is unchanged. A walk-in without a visit today gets a
 * diagnostics-only visit (no consultation, no token).
 */
clinical.post('/reception/diagnostics', requireAuth, h((req) => {
  if (!paperAllowed('lab')) fail(409, 'reception_lab_billing_disabled');
  if (!can(req.user, 'billing.create') && !can(req.user, 'op.register')) fail(403, 'forbidden', { need: 'billing.create' });
  const b = req.body || {};
  const patient = get('SELECT * FROM patients WHERE id=?', num(b.patient_id)) || fail(400, 'patient_required');
  const items = (Array.isArray(b.items) ? b.items : []).map((it) => {
    const svc = get('SELECT * FROM services WHERE id=? AND active=1', num(it.service_id));
    if (!svc || !['lab', 'imaging'].includes(svc.category)) fail(400, 'lab_or_imaging_only');
    return { service_id: svc.id, priority: ['urgent', 'stat'].includes(it.priority) ? it.priority : 'routine', clinical_note: b.clinical_note || null };
  });
  if (!items.length) fail(400, 'items_required');
  const doctor = b.doctor_id ? get("SELECT id, name, department_id FROM users WHERE id=? AND role='doctor'", num(b.doctor_id)) : null;
  const referredBy = String(b.referred_by || '').trim() || (doctor ? doctor.name : '');
  if (!referredBy) fail(400, 'referred_by_required');
  return tx(() => {
    let e = b.encounter_id ? get('SELECT * FROM encounters WHERE id=? AND patient_id=?', num(b.encounter_id), patient.id) : null;
    if (b.encounter_id && !e) fail(404, 'encounter_not_found');
    // asked from the page of a cancelled visit or of a stay that has ended: the tests belong to the present visit instead
    if (e && (e.stage === 'cancelled' || (e.kind === 'IP' && !get("SELECT 1 FROM admissions WHERE encounter_id=? AND status NOT IN ('discharged','cancelled')", e.id)))) e = null;
    // an admitted or emergency patient's tests go on the running IP / ER bill (never held for money),
    // otherwise on today's open OP visit
    if (!e) e = get(`SELECT e.* FROM admissions a JOIN encounters e ON e.id=a.encounter_id WHERE a.patient_id=? AND a.status<>'discharged' ORDER BY a.id DESC LIMIT 1`, patient.id)
      || get(`SELECT e.* FROM emergency_cases c JOIN encounters e ON e.id=c.encounter_id WHERE c.patient_id=? AND c.closed_at IS NULL AND e.stage NOT IN ('closed','cancelled') ORDER BY c.id DESC LIMIT 1`, patient.id)
      || get(`SELECT * FROM encounters WHERE patient_id=? AND kind='OP' AND visit_date=? AND stage NOT IN ('closed','cancelled') ORDER BY id DESC LIMIT 1`, patient.id, today());
    let created = false;
    if (!e) {
      const eid = insert('encounters', {
        encounter_no: nextNo('encounter'), patient_id: patient.id, kind: 'OP', visit_type: 'new',
        department_id: doctor?.department_id || get("SELECT id FROM departments WHERE code='LAB'")?.id || null, doctor_id: doctor?.id || null,
        referred_by: referredBy, stage: 'services_pending', payment_status: 'pending',
        counter_id: req.user.counter_id || null, created_by: req.user.id, remarks: 'Diagnostics only — billed at reception (no consultation)',
      });
      e = get('SELECT * FROM encounters WHERE id=?', eid); created = true;
      emit(req, { topics: ['queue', 'opd', 'billing', `patient:${patient.id}`], event: 'encounter.created', data: { id: eid },
        action: 'op.register.diagnostics', entity: 'encounters', entityId: eid,
        detail: { before: null, after: { encounter_no: e.encounter_no, referred_by: referredBy }, reason: 'Walk-in for tests billed at reception' } });
    }
    const r = placeOrders(req, e, { items, bill: true, confirm_duplicate: !!b.confirm_duplicate }, { referredBy, source: 'paper_prescription' });
    return { ...r, created_visit: created };
  });
}));

// What a desk may set an order's work state to by hand. Reports are released through their own windows,
// a test is cancelled only through Cancel (with its reason), and "awaiting payment" is the system's own.
const HAND_STATUS = {
  lab: ['collected', 'in_progress'], imaging: ['scheduled', 'in_progress'],
  other: ['ordered', 'scheduled', 'in_progress', 'reported', 'verified', 'dispensed'],
};

clinical.patch('/orders/:id', requirePerm('order.update'), h((req) => {
  const id = +req.params.id;
  const o = get('SELECT * FROM orders WHERE id=?', id);
  if (!o) fail(404, 'order_not_found');
  const b = req.body || {};
  const patch = {};
  const short = (v, max) => (v === null || v === undefined ? null : String(typeof v === 'object' ? '' : v).trim().slice(0, max) || null);
  if ('status' in b && ['lab', 'imaging'].includes(o.category) && ['reported', 'verified'].includes(b.status)) fail(409, 'use_report_workflow');
  if ('status' in b) patch.status = oneOf(b.status, HAND_STATUS[o.category] || HAND_STATUS.other, { code: 'order_status_invalid' }) || fail(400, 'order_status_invalid');
  if ('priority' in b) patch.priority = oneOf(b.priority, ['routine', 'urgent', 'stat'], { code: 'priority_invalid' }) || fail(400, 'priority_invalid');
  if ('scheduled_at' in b) patch.scheduled_at = stampField(b.scheduled_at, { code: 'schedule_time_invalid' });
  if ('room' in b) patch.room = short(b.room, 60);
  if ('modality' in b) patch.modality = short(b.modality, 40);
  if ('clinical_note' in b) patch.clinical_note = short(b.clinical_note, 2000);
  if ('sample_id' in b) patch.sample_id = short(b.sample_id, 60);
  if (!Object.keys(patch).length) return o;
  // a cancelled or released order is closed: nothing on it moves
  if (o.status === 'cancelled') fail(409, 'order_cancelled');
  if (patch.status && ['verified', 'dispensed'].includes(o.status)) fail(409, 'verified_order_locked');
  if (patch.status && ['lab','imaging'].includes(o.category)) {
    requireOrderClearance(o);
    if (!can(req.user, o.category === 'lab' ? 'lab.collect' : 'imaging.schedule')) fail(403, 'forbidden');
  }
  const nowStamp = nowIso();
  if (patch.status === 'collected') patch.collected_at = nowStamp;
  if (['reported', 'verified'].includes(patch.status)) patch.completed_at = o.completed_at || nowStamp;
  if (patch.status === 'verified') { patch.verified_by = req.user.id; patch.verified_at = nowStamp; }
  update('orders', id, patch);
  const row = get('SELECT * FROM orders WHERE id=?', id);
  closeEncounterIfDone(o.encounter_id);
  emit(req, {
    topics: [...TOPICS, 'lab', 'imaging', `encounter:${o.encounter_id}`, `patient:${o.patient_id}`],
    event: 'order.updated', data: row,
    action: 'order.update', entity: 'orders', entityId: id,
    detail: { before: Object.fromEntries(Object.keys(patch).map((k) => [k, o[k]])), after: patch },
  });
  return row;
}));

clinical.post('/orders/:id/cancel', requirePerm('order.update'), h((req) => {
  const id = +req.params.id;
  const before = get('SELECT * FROM orders WHERE id=?', id) || fail(404, 'order_not_found');
  const reason = String(req.body?.reason || '').trim().slice(0, 500);
  if (!reason) fail(400, 'reason_required');
  if (before.status === 'cancelled') fail(409, 'order_cancelled');
  // a released report stands: it is corrected by an amendment (with its reason and version), never by cancelling the test
  if (['verified', 'dispensed'].includes(before.status)) fail(409, 'released_order_locked');
  // the reason is kept beside the doctor's note, never over it
  update('orders', id, { status: 'cancelled', cancel_reason: reason, cancelled_by: req.user.id, cancelled_at: nowIso() });
  closeEncounterIfDone(before.encounter_id);
  const row = get('SELECT * FROM orders WHERE id=?', id);
  const billing_review = all(`SELECT DISTINCT b.id, b.bill_no, b.status FROM bills b JOIN bill_items i ON i.bill_id=b.id
    WHERE i.order_id=? AND b.status<>'cancelled' AND i.amount>0 AND NOT EXISTS (SELECT 1 FROM bill_items w WHERE w.waiver_of=i.id)`, id);
  emit(req, { topics: [...TOPICS, 'lab', 'imaging', 'billing'], event: 'order.updated', data: row,
    action: 'order.cancel', entity: 'orders', entityId: id, detail: {before,after:row,reason,billing_review} });
  return {...row,billing_review};
}));

export function closeEncounterIfDone(encounterId) {
  if (!encounterId) return;
  const e = get('SELECT * FROM encounters WHERE id=?', encounterId);
  if (!e || e.stage !== 'services_pending') return;
  const open = one(
    `SELECT count(*) FROM orders WHERE encounter_id=? AND status NOT IN ('verified','dispensed','cancelled')`, encounterId);
  if (open) return;
  // a tests-only visit billed at reception has no consultation to come back to: it is finished
  const testsOnly = /^Diagnostics only/.test(e.remarks || '') && !one('SELECT count(*) FROM consultations WHERE encounter_id=?', encounterId);
  update('encounters', encounterId, testsOnly ? { stage: 'closed', closed_at: nowIso() } : { stage: 'consulted' });
}

/* ---------------------------------------------------------- prescriptions */

clinical.get('/prescriptions', requirePerm('patient.view'), h((req) => {
  const extra = [], args = [];
  if (req.query.status && req.query.status !== 'all') { extra.push('r.status = ?'); args.push(req.query.status); }
  if (req.query.patient_id) { extra.push('r.patient_id = ?'); args.push(+req.query.patient_id); }
  if (req.query.encounter_id) { extra.push('r.encounter_id = ?'); args.push(+req.query.encounter_id); }
  if (req.query.date) { extra.push('date(r.created_at) = ?'); args.push(req.query.date); }
  if (req.query.q) { extra.push('(p.name LIKE ? OR p.uhid LIKE ?)'); const l = `%${req.query.q}%`; args.push(l, l); }
  const w = extra.length ? `WHERE ${extra.join(' AND ')}` : '';
  const rows = all(
    `SELECT r.*, p.uhid, p.name patient_name, p.gender, p.age_years, p.mobile, u.name doctor_name,
            e.token_no, e.encounter_no,
            (SELECT count(*) FROM prescription_items i WHERE i.prescription_id=r.id) item_count
       FROM prescriptions r JOIN patients p ON p.id=r.patient_id
       LEFT JOIN users u ON u.id=r.doctor_id LEFT JOIN encounters e ON e.id=r.encounter_id
       ${w} ORDER BY r.id DESC LIMIT 200`, ...args);
  for (const r of rows) r.items = all('SELECT * FROM prescription_items WHERE prescription_id=?', r.id);
  return rows;
}));

/** A short piece of text on a prescription line: trimmed, capped, never an object. */
const rxText = (v, max) => (v === undefined || v === null || typeof v === 'object' ? null : String(v).trim().slice(0, max) || null);

clinical.post('/prescriptions', requirePerm('rx.write'), h((req) => {
  const b = req.body || {};
  const e = get('SELECT * FROM encounters WHERE id=?', num(b.encounter_id));
  if (!e) fail(400, 'encounter_required');
  if (e.stage === 'cancelled') fail(409, 'visit_cancelled');
  // while doctors write on paper there is no electronic prescription: a screen left open from before is told so
  if (!doctorDeskOpenFor(e)) fail(409, 'doctor_desk_on_paper');
  // The pharmacy acts on a prescription, so it follows the same desk clearance (fee / vitals) as seeing the
  // patient. Emergency and inpatient care is never gated.
  if (e.kind === 'OP' && WAITING_STAGES.includes(e.stage)) {
    const gate = callGate(e);
    if (!gate.ok) fail(409, 'call_blocked', { reasons: gate.reasons });
  }
  if (b.items !== undefined && !Array.isArray(b.items)) fail(400, 'items_invalid');
  if ((b.items || []).length > 100) fail(400, 'too_many_lines', { limit: 100 });
  const lines = (b.items || []).map((it, n) => {
    const line = n + 1;
    if (!it || typeof it !== 'object') fail(400, 'items_invalid', { line });
    // A typed name that matches the pharmacy master is linked, so the pharmacy can dispense it.
    const typed = rxText(it.drug, 200);
    const med = it.medicine_id ? get('SELECT id, name FROM medicines WHERE id=?', num(it.medicine_id))
      : typed ? get('SELECT id, name FROM medicines WHERE lower(trim(name))=lower(trim(?)) AND active=1', typed) : null;
    if (it.medicine_id && !med) fail(400, 'medicine_not_found', { line });
    // a line always names its drug: nothing is saved as a blank "Medicine"
    const drug = typed || med?.name;
    if (!drug) fail(400, 'drug_required', { line });
    const days = it.duration_days === undefined || it.duration_days === null || it.duration_days === '' ? null : Number(it.duration_days);
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 365)) fail(400, 'duration_invalid', { line, drug });
    const perDay = (String(it.frequency || '').match(/[1-9]/g) || ['1']).reduce((s, d) => s + +d, 0);
    const qty = it.qty === undefined ? perDay * (days || 1) : it.qty === '' || it.qty === null ? 0 : Number(it.qty);
    if (!Number.isFinite(qty) || qty < 0 || qty > 10000) fail(400, 'qty_invalid', { line, drug });
    return { medicine_id: med?.id || null, drug, dose: rxText(it.dose, 100), route: rxText(it.route, 40) || 'Oral',
      frequency: rxText(it.frequency, 60), duration_days: days, qty, instructions: rxText(it.instructions, 500) };
  });
  const rx = get("SELECT * FROM prescriptions WHERE encounter_id=? AND status='active' ORDER BY id DESC LIMIT 1", e.id);
  const mine = !rx || !rx.doctor_id || rx.doctor_id === req.user.id, visitDoctor = e.doctor_id === req.user.id;
  // An OP visit's prescription is its doctor's. Another doctor does not rewrite it: the desk moves the visit
  // to them first (Change doctor). In-patient and emergency care is a team's, so any treating doctor may write.
  if (rx && e.kind === 'OP' && !mine && !visitDoctor && !can(req.user, 'admin.write')) {
    const who = doctorName(rx.doctor_id);
    fail(403, 'prescription_belongs_to_other_doctor', { doctor: who,
      detail: `This prescription was written by ${who}. Ask the desk to move the visit to you before changing it.` });
  }
  const notes = b.notes === undefined ? undefined : rxText(b.notes, 2000);
  const LINE = 'id, medicine_id, drug, dose, route, frequency, duration_days, qty, instructions';
  const before = rx ? all(`SELECT ${LINE} FROM prescription_items WHERE prescription_id=? ORDER BY id`, rx.id) : [];
  const id = tx(() => {
    const pid = rx ? rx.id : insert('prescriptions', { encounter_id: e.id, patient_id: e.patient_id, doctor_id: req.user.id, notes: notes ?? null });
    if (b.replace) {
      // a line that stays keeps its row (and the doses the ward has scheduled against it); the rest go
      const left = [...before];
      for (const ln of lines) {
        const at = left.findIndex((o) => (ln.medicine_id && o.medicine_id === ln.medicine_id) || String(o.drug).trim().toLowerCase() === ln.drug.toLowerCase());
        if (at >= 0) update('prescription_items', left.splice(at, 1)[0].id, ln);
        else insert('prescription_items', { prescription_id: pid, ...ln });
      }
      for (const o of left) {
        run('UPDATE med_admin SET prescription_item_id=NULL WHERE prescription_item_id=?', o.id);
        run('DELETE FROM prescription_items WHERE id=?', o.id);
      }
    } else for (const ln of lines) insert('prescription_items', { prescription_id: pid, ...ln });
    const patch = {};
    if (rx && notes !== undefined) patch.notes = notes;
    // the visit's doctor rewriting a prescription another doctor began: it passes to their name
    if (rx && !mine && visitDoctor && b.replace) patch.doctor_id = req.user.id;
    if (Object.keys(patch).length) update('prescriptions', pid, patch);
    return pid;
  });
  const row = get('SELECT * FROM prescriptions WHERE id=?', id);
  row.items = all('SELECT * FROM prescription_items WHERE prescription_id=?', id);
  const strip = (l) => { const { id: _id, ...rest } = l; return rest; };
  emit(req, {
    topics: [...TOPICS, 'pharmacy', `encounter:${e.id}`, `patient:${e.patient_id}`],
    event: 'prescription.saved', data: row,
    action: 'prescription.save', entity: 'prescriptions', entityId: id,
    detail: { items: lines.length, before: before.map(strip),
      after: all(`SELECT ${LINE} FROM prescription_items WHERE prescription_id=? ORDER BY id`, id).map(strip),
      ...(rx && !mine ? { written_by: doctorName(rx.doctor_id) } : {}) },
  });
  return row;
}));

/* -------------------------------------------------------------- templates */

clinical.get('/templates', requireAuth, h((req) => all(
  `SELECT t.*, u.name owner_name FROM templates t LEFT JOIN users u ON u.id=t.owner_id
    WHERE (t.owner_id=? OR t.scope<>'private') ${req.query.kind ? 'AND t.kind=?' : ''}
    ORDER BY t.kind, t.name`, req.user.id, ...(req.query.kind ? [req.query.kind] : []))));

const TEMPLATE_KINDS = ['consultation', 'procedure', 'lab', 'prescription', 'usg', 'imaging', 'nursing', 'certificate'];
const TEMPLATE_SCOPES = ['private', 'department', 'hospital'];

clinical.post('/templates', requirePerm('template.write'), h((req) => {
  const b = req.body || {};
  const cur = b.id ? get('SELECT * FROM templates WHERE id=?', num(b.id)) : null;
  if (b.id && !cur) fail(404, 'template_not_found');
  // a template is changed by the person who wrote it (or an administrator), exactly as it is deleted
  if (cur && cur.owner_id !== req.user.id && req.user.role !== 'admin') fail(403, 'template_not_yours');
  const name = rxText(b.name, 120), body = b.body === undefined || b.body === null || typeof b.body === 'object' ? '' : String(b.body).slice(0, 40000);
  if (!name) fail(400, 'template_name_required');
  if (!body.trim()) fail(400, 'template_text_required');
  const kind = oneOf(b.kind, TEMPLATE_KINDS, { fallback: cur?.kind || 'consultation', code: 'template_kind_invalid' });
  const scope = oneOf(b.scope, TEMPLATE_SCOPES, { fallback: cur?.scope || 'private', code: 'template_scope_invalid' });
  const id = cur ? (update('templates', cur.id, { name, body, kind, scope, updated_at: nowIso() }), cur.id)
    : insert('templates', { owner_id: req.user.id, kind, name, body, scope });
  const row = get('SELECT * FROM templates WHERE id=?', id);
  emit(req, { topics: ['clinical'], event: 'template.saved', data: row,
    action: 'template.save', entity: 'templates', entityId: id,
    detail: cur ? { name, before: { name: cur.name, kind: cur.kind, scope: cur.scope, body: clip(cur.body, 1000) }, after: { name, kind, scope, body: clip(body, 1000) } } : { name } });
  return row;
}));

clinical.delete('/templates/:id', requirePerm('template.write'), h((req) => {
  const cur = get('SELECT * FROM templates WHERE id=?', +req.params.id);
  if (!cur) fail(404, 'template_not_found');
  if (cur.owner_id !== req.user.id && req.user.role !== 'admin') fail(403, 'template_not_yours');
  run('DELETE FROM templates WHERE id=?', cur.id);
  emit(req, { topics: ['clinical'], event: 'template.deleted', data: { id: cur.id },
    action: 'template.delete', entity: 'templates', entityId: cur.id, detail: { before: { name: cur.name, kind: cur.kind, scope: cur.scope } } });
  return { ok: true };
}));

// counts a use of a template this login may see (its own, or one shared with a department or the hospital) — never another's private one
clinical.post('/templates/:id/use', requireAuth, h((req) => {
  const t = get("SELECT * FROM templates WHERE id=? AND (owner_id=? OR scope<>'private')", +req.params.id, req.user.id);
  if (!t) fail(404, 'template_not_found');
  run('UPDATE templates SET uses = uses + 1 WHERE id=?', t.id);
  return { ...t, uses: (t.uses || 0) + 1 };
}));

/* ----------------------------------------------------------- certificates */

const CERT_KINDS = ['fitness', 'sickness', 'medical', 'insurance', 'birth', 'death'];
const certRow = (id) => get(
  `SELECT c.*, p.uhid, p.name patient_name, p.gender, p.age_years, u.name issued_by_name, x.name cancelled_by_name, r.cert_no replaces_no
     FROM certificates c JOIN patients p ON p.id=c.patient_id LEFT JOIN users u ON u.id=c.issued_by
     LEFT JOIN users x ON x.id=c.cancelled_by LEFT JOIN certificates r ON r.id=c.replaces_id WHERE c.id=?`, id);

clinical.get('/certificates', requirePerm('certificate.view'), h((req) => {
  const w = where({ 'c.patient_id = ?': req.query.patient_id, 'c.kind = ?': req.query.kind, 'c.status = ?': req.query.status });
  return all(
    `SELECT c.*, p.uhid, p.name patient_name, p.gender, p.age_years, u.name issued_by_name, x.name cancelled_by_name, r.cert_no replaces_no
       FROM certificates c JOIN patients p ON p.id=c.patient_id
       LEFT JOIN users u ON u.id=c.issued_by LEFT JOIN users x ON x.id=c.cancelled_by
       LEFT JOIN certificates r ON r.id=c.replaces_id ${w.sql} ORDER BY c.id DESC LIMIT 200`, ...w.args);
}));

/** The typed parts of a certificate, checked: a known type, real dates in order, and some text. */
function certificateFields(b, cur = {}) {
  const kind = oneOf('kind' in b ? b.kind : cur.kind, CERT_KINDS, { code: 'certificate_kind_invalid' }) || fail(400, 'certificate_kind_invalid');
  const from = dateField('from_date' in b ? b.from_date : cur.from_date, { code: 'certificate_date_invalid' });
  const to = dateField('to_date' in b ? b.to_date : cur.to_date, { code: 'certificate_date_invalid' });
  if (from && to && to < from) fail(400, 'certificate_dates_reversed');
  const raw = 'body' in b ? b.body : cur.body;
  const body = raw === undefined || raw === null || typeof raw === 'object' ? '' : String(raw).trim().slice(0, 20000);
  if (!body) fail(400, 'certificate_text_required');
  return { kind, from_date: from, to_date: to, body };
}

/** Cancel an issued certificate: the paper stays on record, struck out, with who and why. */
function cancelCertificate(req, c, reason) {
  if (c.issued_by !== req.user.id && !can(req.user, 'admin.write')) {
    fail(403, 'certificate_belongs_to_other_doctor', { doctor: doctorName(c.issued_by),
      detail: `This certificate was issued by ${doctorName(c.issued_by)}. Only that doctor or an administrator cancels it.` });
  }
  update('certificates', c.id, { status: 'cancelled', cancel_reason: reason, cancelled_by: req.user.id, cancelled_at: nowIso() });
  emit(req, { topics: ['clinical', `patient:${c.patient_id}`], event: 'certificate.saved', data: certRow(c.id),
    action: 'certificate.cancel', entity: 'certificates', entityId: c.id,
    detail: { before: { status: c.status }, after: { status: 'cancelled' }, reason, cert_no: c.cert_no } });
}

clinical.post('/certificates', requirePerm('certificate.write'), h((req) => {
  const b = req.body || {};
  const p = get('SELECT id FROM patients WHERE id=?', num(b.patient_id));
  if (!p) fail(400, 'patient_not_found');
  const enc = b.encounter_id ? get('SELECT id, patient_id FROM encounters WHERE id=?', num(b.encounter_id)) : null;
  if (b.encounter_id && (!enc || enc.patient_id !== p.id)) fail(400, 'visit_patient_mismatch');
  const f = certificateFields(b);
  const status = oneOf(b.status, ['draft', 'issued'], { fallback: 'draft', code: 'certificate_status_invalid' });
  // a corrected certificate: the one it replaces is cancelled in the same act, with the reason
  const old = b.replaces_id ? get('SELECT * FROM certificates WHERE id=?', num(b.replaces_id)) : null;
  if (b.replaces_id && (!old || old.patient_id !== p.id)) fail(400, 'certificate_not_found');
  const reason = String(b.reason || '').trim().slice(0, 300);
  if (old && old.status === 'issued' && reason.length < 5) fail(400, 'reason_required');
  if (old && old.status === 'issued' && status !== 'issued') fail(400, 'issue_the_corrected_certificate');
  const id = tx(() => {
    if (old && old.status === 'issued') cancelCertificate(req, old, reason);
    return insert('certificates', {
      cert_no: nextNo('cert'), patient_id: p.id, encounter_id: enc?.id || old?.encounter_id || null, ...f,
      status, issued_by: req.user.id, issued_at: status === 'issued' ? nowIso() : null, replaces_id: old?.id || null,
    });
  });
  const row = certRow(id);
  emit(req, { topics: ['clinical', `patient:${p.id}`], event: 'certificate.saved', data: row,
    action: 'certificate.create', entity: 'certificates', entityId: id,
    detail: { kind: f.kind, status, cert_no: row.cert_no, ...(old ? { replaces: old.cert_no, reason } : {}) } });
  return row;
}));

clinical.patch('/certificates/:id', requirePerm('certificate.write'), h((req) => {
  const id = +req.params.id;
  const c = get('SELECT * FROM certificates WHERE id=?', id);
  if (!c) fail(404, 'certificate_not_found');
  const b = req.body || {};
  if (c.status === 'cancelled') fail(409, 'certificate_cancelled');
  const status = oneOf(b.status, ['draft', 'issued', 'cancelled'], { fallback: c.status, code: 'certificate_status_invalid' });
  const reason = String(b.reason || '').trim().slice(0, 300);
  if (c.status === 'issued') {
    // An issued certificate is a paper in someone's hand: it is never rewritten. It is cancelled with a
    // reason, and a corrected one is issued under a new number.
    if (status !== 'cancelled') fail(409, 'issued_certificate_locked');
    if (reason.length < 5) fail(400, 'reason_required');
    cancelCertificate(req, c, reason);
    return certRow(id);
  }
  // a draft is its writer's
  if (c.issued_by !== req.user.id && !can(req.user, 'admin.write')) {
    fail(403, 'certificate_belongs_to_other_doctor', { doctor: doctorName(c.issued_by),
      detail: `This draft was written by ${doctorName(c.issued_by)}.` });
  }
  if (status === 'cancelled') {
    update('certificates', id, { status: 'cancelled', cancel_reason: reason || 'Draft discarded', cancelled_by: req.user.id, cancelled_at: nowIso() });
    emit(req, { topics: ['clinical', `patient:${c.patient_id}`], event: 'certificate.saved', data: certRow(id),
      action: 'certificate.cancel', entity: 'certificates', entityId: id,
      detail: { before: { status: c.status }, after: { status: 'cancelled' }, reason: reason || 'Draft discarded', cert_no: c.cert_no } });
    return certRow(id);
  }
  const f = certificateFields(b, c);
  const patch = { ...f, status };
  if (status === 'issued') { patch.issued_at = nowIso(); patch.issued_by = req.user.id; }
  update('certificates', id, patch);
  const row = certRow(id);
  const keys = ['kind', 'from_date', 'to_date', 'body', 'status'].filter((k) => String(c[k] ?? '') !== String(patch[k] ?? ''));
  emit(req, { topics: ['clinical', `patient:${c.patient_id}`], event: 'certificate.saved', data: row,
    action: status === 'issued' ? 'certificate.issue' : 'certificate.update', entity: 'certificates', entityId: id,
    detail: { cert_no: c.cert_no, before: Object.fromEntries(keys.map((k) => [k, clip(c[k])])), after: Object.fromEntries(keys.map((k) => [k, clip(patch[k])])) } });
  return row;
}));

/* ------------------------------------------------------- doctor workspace */

clinical.get('/doctor/workspace', requireAnyPerm('queue.view','consult.write'), h((req) => {
  const doctorId = req.user.role === 'doctor' ? req.user.id : num(req.query.doctor_id, req.user.id);
  const date = req.query.date || today();
  const queue = all(
    `SELECT e.*, p.uhid, p.name patient_name, p.gender, p.age_years, p.blood_group, p.vip,
            (SELECT count(*) FROM allergies a WHERE a.patient_id=p.id) allergy_count,
            (SELECT count(*) FROM vitals v WHERE v.encounter_id=e.id) vitals_count,
            (SELECT count(*) FROM orders o WHERE o.encounter_id=e.id AND o.status='verified') results_ready
       FROM encounters e JOIN patients p ON p.id=e.patient_id
      WHERE e.visit_date=? AND e.doctor_id=? AND e.stage NOT IN ('closed','cancelled')
      ORDER BY e.stage='in_consult' DESC, e.token_no`, date, doctorId);
  return {
    date, doctor: get('SELECT id,name,designation,qualification,reg_no,op_fee FROM users WHERE id=?', doctorId),
    queue,
    stats: {
      total: one('SELECT count(*) FROM encounters WHERE visit_date=? AND doctor_id=?', date, doctorId) || 0,
      seen: one("SELECT count(*) FROM encounters WHERE visit_date=? AND doctor_id=? AND stage IN ('consulted','services_pending','closed')", date, doctorId) || 0,
      waiting: queue.filter((q) => ['registered', 'vitals_pending', 'vitals_done', 'ready'].includes(q.stage)).length,
      in_consult: queue.filter((q) => q.stage === 'in_consult').length,
      followups: one("SELECT count(*) FROM encounters WHERE visit_date=? AND doctor_id=? AND visit_type='followup'", date, doctorId) || 0,
      revenue: one(`SELECT coalesce(sum(b.total),0) FROM bills b JOIN encounters e ON e.id=b.encounter_id
                     WHERE e.visit_date=? AND e.doctor_id=? AND b.status<>'cancelled'`, date, doctorId) || 0,
      avg_consult_min: (() => {
        const v = one(`SELECT avg((julianday(consult_end)-julianday(consult_start))*1440) FROM encounters
                        WHERE visit_date=? AND doctor_id=? AND consult_end IS NOT NULL`, date, doctorId);
        return v === null || v === undefined ? null : Math.round(v);
      })(),
      pending_reports: one(`SELECT count(*) FROM orders o JOIN encounters e ON e.id=o.encounter_id
                             WHERE e.doctor_id=? AND o.status NOT IN ('verified','cancelled','dispensed')`, doctorId) || 0,
    },
    followups_due: all(
      `SELECT c.follow_up_date, p.id patient_id, p.uhid, p.name patient_name, p.mobile, c.diagnosis
         FROM consultations c JOIN patients p ON p.id=c.patient_id
        WHERE c.doctor_id=? AND c.follow_up_date BETWEEN date('now','localtime') AND date('now','localtime','+14 day')
        ORDER BY c.follow_up_date LIMIT 40`, doctorId),
    recent: all(
      `SELECT c.id, c.diagnosis, c.created_at, p.name patient_name, p.uhid
         FROM consultations c JOIN patients p ON p.id=c.patient_id
        WHERE c.doctor_id=? ORDER BY c.id DESC LIMIT 10`, doctorId),
  };
}));
