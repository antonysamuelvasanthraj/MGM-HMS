/**
 * One in-patient stay as the billing desk reads it — what the patient record shows as the running bill:
 *   - every bed and room the patient has been in (ward, theatre / recovery, ICU, room), when they moved and what each cost;
 *   - the daily, hourly and one-time charges put on the stay;
 *   - theatre cases, with their charges on the bill or still waiting for the case to be completed;
 *   - every line on the stay's bills in the order the care was given, with who added it;
 *   - advances, payments and refunds, and what is still owed.
 *
 * Read-only apart from the usual accrual of the days already started. Every figure is the bill's own
 * (recalcBill / collectionPolicy / tagPayments): nothing here works money out a second way.
 */
import { all, get } from './db.js';
import { itemMoney } from './accounting.js';
import { accrueAdmission, stamp } from './ipd-charges.js';
import { tagPayments } from './payments.js';
import { collectionPolicy } from './collection-policy.js';
import { receiptCharges } from './receipt-charges.js';

const DAY = 86400000;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const ms = (s) => new Date(String(s).replace(' ', 'T')).getTime();
const PAYERS = ['insurance', 'aarogyasri', 'corporate', 'trust'];

/** Does this login's bill scope (billScope: '' = every bill, null = none) include in-patient bills? */
export function scopeSeesStay(scope) {
  if (scope === null || scope === undefined) return false;
  return scope === '' || !!get(`SELECT 1 ok FROM (SELECT 'IP' AS bill_type) b WHERE ${scope}`);
}

/** The stay a patient is in now (admitted, or on the way to discharge). */
export function currentStayId(patientId) {
  return get("SELECT id FROM admissions WHERE patient_id=? AND status NOT IN ('discharged','requested','cancelled') ORDER BY id DESC LIMIT 1", patientId)?.id || null;
}

/** Where the patient has been during a stay — bed by bed, without money (ward and clinical logins read this too). */
export function bedPath(admissionId) {
  return all(`SELECT c.id, c.created_at moved_in_at, b.bed_no, w.name ward_name, w.kind ward_kind
      FROM admission_charges c LEFT JOIN beds b ON b.id=c.bed_id LEFT JOIN wards w ON w.id=b.ward_id
     WHERE c.admission_id=? AND c.kind='bed' AND c.status<>'cancelled' ORDER BY c.id`, admissionId);
}

/** What kind of charge a bill line is: the word shown beside it. */
function lineSource(i) {
  if (i.waiver_of) return 'waiver';
  if (i.admission_charge_id) return i.charge_kind === 'bed' ? 'room' : i.charge_unit === 'once' ? 'added' : i.charge_unit === 'hour' ? 'hourly' : 'daily';
  if (i.ot_booking_id) return 'ot';
  if (i.batch_id || i.category === 'pharmacy' || i.revenue_head === 'PHARMACY') return 'pharmacy';
  if (i.consumption_id) return 'consumable';
  if (i.category === 'package') return 'package';
  const byCategory = { lab: 'lab', imaging: 'scan', procedure: 'procedure', bed: 'room', consultation: 'doctor', professional: 'doctor',
    emergency: 'emergency', ot: 'ot', surgery: 'ot', anaesthesia: 'ot', nursing: 'nursing', equipment: 'equipment' };
  return byCategory[i.order_category] || byCategory[i.category] || 'other';
}

function bedMoves(a) {
  const rows = all(`SELECT c.id, c.description, c.rate, c.started_at, c.ended_at, c.status, c.stop_reason, c.created_at,
        u.name moved_by, b.bed_no, b.class bed_class, w.name ward_name, w.kind ward_kind,
        (SELECT count(*) FROM bill_items bi WHERE bi.admission_charge_id=c.id AND bi.charge_cycle IS NOT NULL) days_billed,
        (SELECT coalesce(sum(bi.amount),0) FROM bill_items bi WHERE bi.admission_charge_id=c.id) amount
      FROM admission_charges c LEFT JOIN beds b ON b.id=c.bed_id LEFT JOIN wards w ON w.id=b.ward_id LEFT JOIN users u ON u.id=c.added_by
     WHERE c.admission_id=? AND c.kind='bed' AND c.status<>'cancelled' ORDER BY c.id`, a.id);
  return rows.map((c, k) => {
    const next = rows[k + 1];
    // a bed left before its first bed-day began (ward -> theatre -> room on the same day) is never charged
    const neverCharged = c.status === 'stopped' && !c.days_billed;
    return {
      id: c.id, bed_no: c.bed_no || null, ward_name: c.ward_name || null, ward_kind: c.ward_kind || null, bed_class: c.bed_class || null,
      label: c.description, moved_in_at: c.created_at, moved_out_at: next ? next.created_at : a.discharged_at || null,
      charge_from: neverCharged ? null : c.started_at, charge_to: neverCharged ? null : c.ended_at,
      rate: c.rate, days_billed: c.days_billed, amount: r2(c.amount), status: c.status, never_charged: neverCharged,
      note: c.stop_reason || null, moved_by: c.moved_by || null, current: !next && a.status !== 'discharged',
    };
  });
}

function otCases(a, running) {
  // a case booked before the admission is still this stay's surgery when its day falls inside the stay
  const rows = all(`SELECT o.id, o.booking_no, o.admission_id, o.theatre, o.procedure, o.status, o.scheduled_at, o.started_at, o.ended_at, o.anaesthesia,
        o.charges, o.bill_id, o.billed_at, coalesce(s.name, vs.name) surgeon_name, coalesce(an.name, va.name) anaesthetist_name, bl.bill_no
      FROM ot_bookings o LEFT JOIN users s ON s.id=o.surgeon_id LEFT JOIN visiting_doctors vs ON vs.id=o.visiting_surgeon_id
      LEFT JOIN users an ON an.id=o.anaesthetist_id LEFT JOIN visiting_doctors va ON va.id=o.visiting_anaesthetist_id
      LEFT JOIN bills bl ON bl.id=o.bill_id
     WHERE (o.admission_id=? OR (o.admission_id IS NULL AND o.patient_id=? AND date(o.scheduled_at)>=date(?)
              AND (? IS NULL OR date(o.scheduled_at)<=date(?))))
       AND (o.status<>'cancelled' OR o.billed_at IS NOT NULL)
     ORDER BY o.scheduled_at, o.id`, a.id, a.patient_id, a.admitted_at, a.discharged_at, a.discharged_at);
  return rows.map((o) => {
    let lines = [];
    try { lines = JSON.parse(o.charges || '[]'); } catch { lines = []; }
    lines = (Array.isArray(lines) ? lines : []).map((l) => ({ description: l.description, category: l.category || null, role: l.role || null,
      qty: Number(l.qty) || 1, rate: Number(l.rate) || 0, amount: r2((Number(l.qty) || 1) * (Number(l.rate) || 0)) }));
    const total = r2(lines.reduce((t, l) => t + l.amount, 0));
    const billed = !!o.billed_at;
    return {
      id: o.id, booking_no: o.booking_no, theatre: o.theatre || null, procedure: o.procedure, status: o.status, anaesthesia: o.anaesthesia || null,
      scheduled_at: o.scheduled_at, started_at: o.started_at || null, ended_at: o.ended_at || null,
      surgeon_name: o.surgeon_name || null, anaesthetist_name: o.anaesthetist_name || null,
      lines, total, billed, billed_at: o.billed_at || null, bill_id: o.bill_id || null, bill_no: o.bill_no || null,
      // charges of a case still running go on the bill when the case is completed
      pending: running && !billed && !['cancelled', 'completed'].includes(o.status) && total > 0,
    };
  });
}

/**
 * The account of one stay. `scope` is the login's bill scope (see billScope): bills outside it are left out.
 * Returns null when the admission does not exist.
 */
export function stayAccount(admissionId, { scope = '' } = {}) {
  const a = get(`SELECT a.id, a.ip_no, a.patient_id, a.encounter_id, a.emergency_id, a.status, a.admitted_at, a.discharged_at, a.financial_category,
        b.bed_no, b.class bed_class, w.name ward_name, w.kind ward_kind, u.name consultant_name
      FROM admissions a LEFT JOIN beds b ON b.id=a.bed_id LEFT JOIN wards w ON w.id=b.ward_id LEFT JOIN users u ON u.id=a.consultant_id
     WHERE a.id=?`, admissionId);
  if (!a) return null;
  const running = !['discharged', 'requested', 'cancelled'].includes(a.status);
  if (running) accrueAdmission(a.id);

  const erEnc = a.emergency_id ? get('SELECT encounter_id FROM emergency_cases WHERE id=?', a.emergency_id)?.encounter_id : null;
  const bills = all(`SELECT b.* FROM bills b WHERE b.encounter_id IN (?, ?) AND b.status<>'cancelled' AND (${scope || '1=1'}) ORDER BY b.bill_type='IP' DESC, b.id`,
    a.encounter_id, erEnc || -1);
  const claim = get(`SELECT c.claim_no, c.tpa, c.status FROM insurance_claims c WHERE c.admission_id=? AND c.status<>'rejected' ORDER BY c.id DESC LIMIT 1`, a.id) || null;

  const lines = [], receipts = [];
  const totals = { line_total: 0, line_discount: 0, discount: 0, charges: 0, advance: 0, payment: 0, refund: 0, paid: 0, cover: 0,
    balance: 0, patient_due: 0, payer_due: 0, advance_in_hand: 0, ot_pending: 0 };
  const billRows = [];
  for (const b of bills) {
    const items = all(`SELECT i.*, u.name by_name, c.kind charge_kind, c.unit charge_unit, c.started_at charge_started,
          o.category order_category, o.order_no, o.ordered_at order_time, ou.name ordered_by_name, cu.name charge_by_name, mb.batch_no, mb.expiry
        FROM bill_items i LEFT JOIN users u ON u.id=i.created_by LEFT JOIN admission_charges c ON c.id=i.admission_charge_id
        LEFT JOIN users cu ON cu.id=c.added_by
        LEFT JOIN orders o ON o.id=i.order_id LEFT JOIN users ou ON ou.id=o.ordered_by LEFT JOIN medicine_batches mb ON mb.id=i.batch_id
       WHERE i.bill_id=? ORDER BY i.id`, b.id);
    const waived = new Set(items.filter((i) => i.waiver_of).map((i) => i.waiver_of));
    const pays = all(`SELECT p.id, p.receipt_no, p.bill_id, p.pay_date, p.created_at, p.mode, p.reference, p.amount, p.purpose, p.cancelled, p.charge_group, p.collection_group, u.name received_by_name
        FROM payments p LEFT JOIN users u ON u.id=p.received_by WHERE p.bill_id=? AND p.cancelled=0 ORDER BY p.id`, b.id);
    // money taken for particular charges (receipt-charges.js): such a line names its receipt, such a receipt what it was for
    const paidFor = new Map();
    for (const p of pays) {
      if (!p.charge_group || paidFor.has(p.charge_group)) continue;
      const f = receiptCharges(p, { id: b.id, items, payments: pays });
      if (f) paidFor.set(p.charge_group, { ...f, receipts: pays.filter((x) => x.charge_group === p.charge_group).map((x) => x.receipt_no) });
    }
    let lineTotal = 0, lineDiscount = 0;
    for (const i of items) {
      const total = itemMoney(i).total;
      lineTotal += total;
      if (!i.waiver_of) lineDiscount += Number(i.discount) || 0;
      // a daily / hourly line belongs to the day it is for, not to the minute the bill was read
      // (a line saved before the time of each charge was kept has none: a test or scan takes its order's time, anything else stays undated)
      const at = i.admission_charge_id && i.charge_cycle && i.charge_started ? stamp(ms(i.charge_started) + (i.charge_cycle - 1) * DAY) : i.created_at || i.order_time || null;
      lines.push({
        id: i.id, bill_id: b.id, bill_no: b.bill_no, bill_type: b.bill_type, at, added_at: i.created_at, by_name: i.by_name || null,
        ordered_by_name: i.ordered_by_name || null, charge_by_name: i.charge_by_name || null,
        description: i.description, category: i.category, source: lineSource(i), qty: i.qty, rate: i.rate, discount: Number(i.discount) || 0,
        discount_reason: i.discount_reason || null, amount: total, waiver: !!i.waiver_of, waived: waived.has(i.id),
        returned_qty: Number(i.returned_qty) || 0, batch_no: i.batch_no || null, order_no: i.order_no || null,
        ot_booking_id: i.ot_booking_id || null, admission_charge_id: i.admission_charge_id || null,
        paid_on: paidFor.has(i.charge_group) ? { receipts: paidFor.get(i.charge_group).receipts, left: paidFor.get(i.charge_group).left } : null,
      });
    }
    const paidAs = tagPayments(pays, b);
    for (const { charge_group: group, collection_group: _c, ...p } of pays) {
      const f = paidFor.get(group);
      receipts.push({ ...p, bill_no: b.bill_no, paid_for: f ? items.filter((i) => f.item_ids.includes(i.id) && !i.waiver_of).map((i) => i.description) : null });
    }
    const policy = collectionPolicy(b);
    const payer = PAYERS.includes(b.payer_type);
    const patientDue = r2(payer ? policy.patient_due : Math.max(0, Number(b.balance) || 0));
    // what is waiting with the payer and not to be collected at the desk (the same figure the printed bill calls "Due from payer")
    const payerDue = payer ? r2(policy.payer_pending) : 0;
    billRows.push({
      id: b.id, bill_no: b.bill_no, bill_type: b.bill_type, status: b.status, payer_type: b.payer_type, claim_status: b.claim_status || null,
      created_at: b.created_at, bill_date: b.bill_date, lines: items.length, line_total: r2(lineTotal), line_discount: r2(lineDiscount),
      discount: r2(b.discount), discount_reason: b.discount_reason || null, total: r2(b.total), paid: r2(b.paid), balance: r2(b.balance),
      covered_amount: r2(b.covered_amount), waived_amount: r2(b.waived_amount), advance: paidAs.advance, payment: paidAs.payment, refund: paidAs.refund,
      patient_due: patientDue, payer_due: payerDue, payer_pending: r2(policy.payer_pending), payer_receivable: r2(policy.payer_receivable),
      financial_status: policy.financial_status,
    });
    totals.line_total += lineTotal; totals.line_discount += lineDiscount; totals.discount += Number(b.discount) || 0; totals.charges += Number(b.total) || 0;
    totals.advance += paidAs.advance; totals.payment += paidAs.payment; totals.refund += paidAs.refund; totals.paid += Number(b.paid) || 0;
    totals.cover += (Number(b.covered_amount) || 0) + (Number(b.waived_amount) || 0); totals.balance += Number(b.balance) || 0;
    totals.patient_due += patientDue; totals.payer_due += payerDue;
    if (Number(b.balance) < -0.005) totals.advance_in_hand += -Number(b.balance);
  }
  lines.sort((x, y) => String(x.at || '').localeCompare(String(y.at || '')) || x.id - y.id);
  receipts.sort((x, y) => String(x.created_at).localeCompare(String(y.created_at)) || x.id - y.id);

  const ot = otCases(a, running);
  totals.ot_pending = ot.filter((o) => o.pending).reduce((t, o) => t + o.total, 0);
  for (const k of Object.keys(totals)) totals[k] = r2(totals[k]);

  const charges = all(`SELECT c.id, c.description, c.category, c.unit, c.rate, c.started_at, c.ended_at, c.status, c.stop_reason, c.created_at,
        u.name added_by_name, s.name stopped_by_name,
        (SELECT count(*) FROM bill_items bi WHERE bi.admission_charge_id=c.id AND bi.charge_cycle IS NOT NULL) days_billed,
        (SELECT coalesce(sum(bi.qty),0) FROM bill_items bi WHERE bi.admission_charge_id=c.id AND bi.charge_cycle IS NOT NULL) qty_billed,
        (SELECT coalesce(sum(bi.amount),0) FROM bill_items bi WHERE bi.admission_charge_id=c.id) amount
      FROM admission_charges c LEFT JOIN users u ON u.id=c.added_by LEFT JOIN users s ON s.id=c.stopped_by
     WHERE c.admission_id=? AND c.kind<>'bed' AND c.status<>'cancelled' ORDER BY c.id`, a.id).map((c) => ({ ...c, amount: r2(c.amount) }));

  const ipBill = billRows.find((b) => b.bill_type === 'IP') || null;
  return {
    admission: { id: a.id, ip_no: a.ip_no, patient_id: a.patient_id, encounter_id: a.encounter_id, status: a.status, admitted_at: a.admitted_at,
      discharged_at: a.discharged_at || null, financial_category: a.financial_category || 'self', bed_no: a.bed_no || null, bed_class: a.bed_class || null,
      ward_name: a.ward_name || null, ward_kind: a.ward_kind || null, consultant_id: a.consultant_id || null, consultant_name: a.consultant_name || null,
      claim: claim ? { claim_no: claim.claim_no, tpa: claim.tpa, status: claim.status } : null },
    running, ip_bill_id: ipBill?.id || null,
    moves: bedMoves(a), charges, ot_cases: ot, bills: billRows, lines, receipts, totals,
  };
}
