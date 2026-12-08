/**
 * Which visit a bill raised on its own may be tied to.
 *
 * A bill raised at the desk (OP charges, lab, scan, procedure) belongs to the patient's present visit, or to no
 * visit at all. It is never tied to a cancelled visit and never to an in-patient stay that has ended: the charges
 * of a stay go on its running bill while the patient is admitted, and whatever is billed after the discharge is a
 * new out-patient bill. Tying it to the old stay would list it, its dues and its tests under that stay.
 */
import { all, get, insert, update, nextNo, fail, tx, syncEncounterPayment } from './lib.js';
import { revenueHead, syncBillAccounting } from './accounting.js';
import { audit } from './auth.js';

/** A stay is still running while its admission is neither discharged nor cancelled. */
const OPEN_STAY = "status NOT IN ('discharged','cancelled')";

/**
 * { id, dropped, asked } for a visit a desk asked to tie a new bill to. `id` is the visit to use (null = no visit);
 * `dropped` says why the visit asked for is not used ('stay_ended' | 'visit_cancelled').
 */
export function billVisitLink(patientId, encounterId) {
  if (!encounterId) return { id: null, dropped: null, asked: null };
  const e = get('SELECT id, patient_id, kind, stage FROM encounters WHERE id=?', encounterId);
  if (!e || e.patient_id !== patientId) fail(400, 'encounter_patient_mismatch');
  if (e.stage === 'cancelled') return { id: null, dropped: 'visit_cancelled', asked: e.id };
  if (e.kind === 'IP' && !get(`SELECT 1 FROM admissions WHERE encounter_id=? AND ${OPEN_STAY}`, e.id)) return { id: null, dropped: 'stay_ended', asked: e.id };
  return { id: e.id, dropped: null, asked: e.id };
}

/** Bills raised after a discharge that were tied to that ended stay (plain desk bills only: no payer case, package or source). */
export function billsOnEndedStays() {
  return all(`SELECT b.*, a.ip_no, a.discharged_at
      FROM bills b JOIN encounters e ON e.id=b.encounter_id
      JOIN admissions a ON a.id=(SELECT max(x.id) FROM admissions x WHERE x.encounter_id=e.id)
     WHERE e.kind='IP' AND b.bill_type<>'IP' AND b.source IS NULL AND b.claim_id IS NULL AND b.package_id IS NULL
       AND a.status='discharged' AND a.discharged_at IS NOT NULL AND b.created_at > a.discharged_at
       AND NOT EXISTS (SELECT 1 FROM admissions o WHERE o.encounter_id=e.id AND o.${OPEN_STAY})
     ORDER BY b.id`);
}

/**
 * One-time correction. Until December 2026 the billing page tied a new bill to the patient's latest visit even when
 * that visit was a finished in-patient stay. Each such bill is moved to where it belongs: the out-patient visit of
 * that patient on the day of the bill; else, when the bill carries tests, a tests-only visit of its own (as a bill
 * without a visit gets); else no visit. Its test orders move with it, and a consultation booked as in-patient income
 * because of the old stay is booked as out-patient income. No amount, receipt or due is changed.
 */
export function relinkBillsOnEndedStays() {
  const done = [];
  for (const b of billsOnEndedStays()) {
    try {
      done.push(tx(() => {
        let visit = get(`SELECT id, encounter_no FROM encounters WHERE patient_id=? AND kind='OP' AND visit_date=? AND stage<>'cancelled' ORDER BY id DESC LIMIT 1`, b.patient_id, b.bill_date) || null;
        const orders = all(`SELECT o.id FROM orders o WHERE o.encounter_id=? AND o.id IN (SELECT order_id FROM bill_items WHERE bill_id=? AND order_id IS NOT NULL)`, b.encounter_id, b.id);
        let created = false;
        if (!visit && orders.length) {
          const doctor = b.doctor_id ? get('SELECT id, department_id FROM users WHERE id=?', b.doctor_id) : null;
          const id = insert('encounters', { encounter_no: nextNo('encounter'), patient_id: b.patient_id, kind: 'OP', visit_type: 'new',
            department_id: doctor?.department_id || get("SELECT id FROM departments WHERE code='LAB'")?.id || null, doctor_id: doctor?.id || null,
            stage: 'services_pending', payment_status: ['paid', 'covered'].includes(b.status) ? 'paid' : 'pending', created_by: b.created_by || null,
            counter_id: b.counter_id || null, opened_at: b.created_at, visit_date: b.bill_date,
            remarks: 'Diagnostics only — billed at reception (no consultation)' });
          visit = get('SELECT id, encounter_no FROM encounters WHERE id=?', id); created = true;
        }
        update('bills', b.id, { encounter_id: visit?.id || null });
        for (const o of orders) update('orders', o.id, { encounter_id: visit.id });
        // income booked under in-patient only because of the old stay
        const moved = [];
        for (const it of all("SELECT * FROM bill_items WHERE bill_id=? AND category IN ('consultation','professional') AND revenue_head='IP'", b.id)) {
          const head = revenueHead({ ...it, revenue_head: null }, { ...b, encounter_id: visit?.id || null }, visit ? { kind: 'OP' } : null);
          if (head !== it.revenue_head) { update('bill_items', it.id, { revenue_head: head }); moved.push({ line: it.description, amount: it.amount, before: it.revenue_head, after: head }); }
        }
        if (moved.length) syncBillAccounting(b.id);
        if (visit) syncEncounterPayment(visit.id);
        const row = { bill_no: b.bill_no, stay: b.ip_no, discharged_at: b.discharged_at, billed_at: b.created_at,
          visit: visit ? `${visit.encounter_no}${created ? ' (tests-only visit made for this bill)' : ''}` : 'no visit', orders_moved: orders.length, income_moved: moved };
        audit(null, 'bill.visit_relink', 'bills', b.id, { before: { encounter_id: b.encounter_id, stay: b.ip_no }, after: { encounter_id: visit?.id || null, ...row },
          reason: 'One-time correction: a bill raised after the discharge had been tied to the finished in-patient stay' });
        return row;
      }));
    } catch (err) { console.error(`  bill ${b.bill_no} could not be moved off its ended stay: ${err.message}`); }
  }
  return done;
}
