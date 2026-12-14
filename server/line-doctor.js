/**
 * Whose name a charge counts under.
 *
 * A bill has one doctor: the one chosen on it, else the doctor of its visit. A charge on the running bill of a stay may carry a
 * doctor of its own — a duty or emergency doctor who ordered it while the consultant was away (`bill_items.doctor_id`, from the
 * billing page or the ward's charge window; a running charge keeps it in `admission_charges.doctor_id`). Its revenue posting
 * carries the same doctor (`journal_lines.doctor_id`, written by syncBillAccounting()). A line or a posting without one counts
 * under the doctor of its bill, as every line did before, so nothing written earlier changes.
 *
 * Every doctor-wise reading of charge lines or of the books takes the doctor from here; a reading of whole bills (registers,
 * collections, discounts) keeps the doctor of the bill.
 */
import { get } from './db.js';

/** The doctor of a bill: its own, else its visit's. */
export const BILL_DOCTOR = (b = 'b', e = 'e') => `coalesce(${b}.doctor_id, ${e}.doctor_id)`;
/** The doctor of a bill line: its own, else its bill's. */
export const LINE_DOCTOR = (i = 'i', b = 'b', e = 'e') => `coalesce(${i}.doctor_id, ${b}.doctor_id, ${e}.doctor_id)`;
/** The doctor of a posting of the books: that of the line it came from, else that of its bill (null for a posting of no bill). */
export const POSTING_DOCTOR = (l = 'l', v = 'v') => `coalesce(${l}.doctor_id, (SELECT coalesce(b0.doctor_id, e0.doctor_id) FROM bills b0
  LEFT JOIN encounters e0 ON e0.id=b0.encounter_id WHERE ${v}.source='bill' AND b0.id=${v}.source_id))`;

/** The doctor a bill counts under now (the default of a charge added to it). */
export function billDoctorOf(billId) {
  return get('SELECT coalesce(b.doctor_id, e.doctor_id) d FROM bills b LEFT JOIN encounters e ON e.id=b.encounter_id WHERE b.id=?', billId)?.d ?? null;
}

/**
 * The doctor to keep on a charge added to a stay: none when it is the doctor the stay's bill already counts under (so the line
 * follows the stay, as before), else the doctor chosen. `chosen` is an active doctor's id or nothing; `stayDoctor` is the doctor
 * the running bill counts under (or the consultant, when the bill is yet to be made).
 */
export const chargeDoctor = (chosen, stayDoctor) => (chosen && Number(chosen) !== Number(stayDoctor) ? Number(chosen) : null);
