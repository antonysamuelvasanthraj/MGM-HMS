/**
 * Approval requests. The desk records the request and carries on (the visit is
 * registered, the bill exists); someone with approval rights decides later.
 * Two kinds wait here: free visits / free treatment, and a bill discount sent for
 * approval. (A desk gives any discount itself now, so no screen sends one; a request
 * made earlier is still decided here.) The approver's decision and reason go to the
 * audit trail, and a request never blocks registration.
 */
import { Router } from 'express';
import { h, fail, all, get, update, emit, nowIso, tx, money, recalcBill, syncEncounterPayment } from '../lib.js';
import { requireAuth, requirePerm, can } from '../auth.js';
import { addSettlement } from '../payments.js';
import { approveDiscount, eligibleDiscount } from '../discount-policy.js';
import { isClosed } from '../accounting.js';

export const approvals = Router();
const TOPICS = ['billing', 'queue', 'dashboard', 'approvals'];
const FREE = 'payment.approve_free', OVER = 'billing.discount_over';
const mayDecide = (user, kind) => can(user, kind === 'discount' ? OVER : FREE);

export function requestFree(req, billId, reason) {
  const bill = get('SELECT * FROM bills WHERE id=?', billId);
  if (!bill || bill.status === 'cancelled') fail(409, 'bill_unavailable');
  if (bill.balance <= 0.005) fail(409, 'nothing_outstanding');
  if (!String(reason || '').trim()) fail(400, 'reason_required');
  update('bills', bill.id, { approval_request: 'free', authorization_reason: String(reason).trim(), approval_amount: null, approval_reason: null,
    approval_requested_by: req.user.id, approval_requested_at: nowIso() });
  if (bill.encounter_id) update('encounters', bill.encounter_id, { free_reason: String(reason).trim() });
  return get('SELECT * FROM bills WHERE id=?', bill.id);
}

/** What a bill discount of `amount` must fit: the charges that can be discounted, and what is still unpaid. */
function discountRoom(bill) {
  return { charges: eligibleDiscount(all('SELECT * FROM bill_items WHERE bill_id=?', bill.id), bill), unpaid: money(Number(bill.balance || 0) + Number(bill.discount || 0)) };
}

/** A bill discount asked for approval. `amount` is the whole bill discount wanted. */
export function requestDiscount(req, billId, amount, reason) {
  const bill = get('SELECT * FROM bills WHERE id=?', billId);
  if (!bill || bill.status === 'cancelled') fail(409, 'bill_unavailable');
  if (bill.approval_request && bill.approval_request !== 'discount') fail(409, 'request_already_waiting', { kind: bill.approval_request });
  const why = String(reason || '').trim().slice(0, 300);
  const room = discountRoom(bill);
  const wanted = approveDiscount(req, amount, why, room.charges, bill.bill_type === 'PHARM');
  if (!(wanted > Number(bill.discount || 0) + 0.005)) fail(400, 'discount_invalid');          // lowering a discount needs no approval
  if (wanted > room.unpaid + 0.005) fail(400, 'discount_exceeds_balance', { max: room.unpaid });
  update('bills', bill.id, { approval_request: 'discount', approval_amount: wanted, approval_reason: why,
    approval_requested_by: req.user.id, approval_requested_at: nowIso() });
  return get('SELECT * FROM bills WHERE id=?', bill.id);
}

const pending = () => all(`SELECT b.id, b.bill_no, b.bill_type, b.total, b.paid, b.balance, b.discount,
    CASE WHEN b.approval_request='discount' THEN b.approval_reason ELSE b.authorization_reason END reason,
    b.approval_request kind, b.approval_amount, b.approval_requested_at requested_at, b.approval_requested_by requested_by, u.name requested_by_name,
    p.id patient_id, p.name patient_name, p.uhid, p.mobile, p.payer_type,
    e.id encounter_id, e.encounter_no, e.token_no, e.stage, d.name doctor_name, dept.name department_name,
    (SELECT group_concat(description, ', ') FROM bill_items bi WHERE bi.bill_id=b.id) items
  FROM bills b JOIN patients p ON p.id=b.patient_id LEFT JOIN users u ON u.id=b.approval_requested_by
  LEFT JOIN encounters e ON e.id=b.encounter_id LEFT JOIN users d ON d.id=e.doctor_id LEFT JOIN departments dept ON dept.id=e.department_id
  WHERE b.approval_request IS NOT NULL AND b.status<>'cancelled' ORDER BY b.approval_requested_at`)
  .map((r) => (r.kind === 'discount' ? { ...r, charges: discountRoom(r).charges } : r));

approvals.get('/approvals', requireAuth, h((req) => {
  if (![FREE, OVER, 'payment.authorize', 'billing.discount'].some((p) => can(req.user, p))) fail(403, 'forbidden');
  return { rows: pending(), can_approve: can(req.user, FREE), can_approve_discount: can(req.user, OVER) };
}));

/** Ask for a bill (or its remaining balance) to be approved as free, or for a bill discount to be approved. */
approvals.post('/approvals/request', requireAuth, h((req) => {
  const b = req.body || {};
  if (b.kind === 'discount') {
    const bill = requestDiscount(req, +b.bill_id, b.amount, b.reason);
    emit(req, { topics: TOPICS, event: 'approval.requested', data: { bill_id: bill.id, kind: 'discount' },
      action: 'approval.request', entity: 'bills', entityId: bill.id,
      detail: { before: { discount: bill.discount }, after: { request: 'discount', discount: bill.approval_amount }, reason: bill.approval_reason } });
    return bill;
  }
  if (b.kind && b.kind !== 'free') fail(400, 'request_kind_invalid');
  if (!can(req.user, 'payment.collect')) fail(403, 'forbidden', { need: 'payment.collect' });
  const bill = requestFree(req, +b.bill_id, b.reason);
  emit(req, { topics: TOPICS, event: 'approval.requested', data: { bill_id: bill.id },
    action: 'approval.request', entity: 'bills', entityId: bill.id,
    detail: { after: { request: 'free', amount: bill.balance }, reason: b.reason } });
  return bill;
}));

approvals.post('/approvals/:billId/approve', requireAuth, h((req) => tx(() => {
  const bill = get('SELECT * FROM bills WHERE id=?', +req.params.billId);
  if (!bill || !bill.approval_request || bill.status === 'cancelled') fail(404, 'no_pending_request');
  if (!mayDecide(req.user, bill.approval_request)) fail(403, 'forbidden', { need: bill.approval_request === 'discount' ? OVER : FREE });
  const note = String(req.body?.note || '').trim().slice(0, 300);

  if (bill.approval_request === 'discount') {
    const wanted = money(bill.approval_amount), room = discountRoom(bill), fits = Math.min(room.charges, room.unpaid);
    // charges or payments changed since the desk asked: the approver sees today's figure and the desk asks again
    if (!(wanted > 0) || wanted > fits + 0.005) fail(409, 'discount_no_longer_fits', { max: money(fits),
      detail: `The bill has changed since this was asked: the largest discount it can take now is ${money(fits).toFixed(2)}. Decline it and let the desk ask again.` });
    const day = bill.bill_type === 'IP'
      ? get("SELECT date(discharged_at) d FROM admissions WHERE encounter_id=? AND status='discharged'", bill.encounter_id)?.d : bill.bill_date;
    if (day && isClosed(String(day).slice(0, 10)) && !can(req.user, 'admin.write')) fail(409, 'day_closed', { date: String(day).slice(0, 10), need: 'admin.write' });
    const reason = [bill.approval_reason, note].filter(Boolean).join(' — ');
    update('bills', bill.id, { discount: wanted, discount_reason: `${reason} — approved by ${req.user.name}`.slice(0, 300),
      approval_request: null, approval_amount: null, approval_reason: null });
    const after = recalcBill(bill.id);
    emit(req, { topics: [...TOPICS, `encounter:${bill.encounter_id}`], event: 'approval.decided', data: { bill_id: bill.id, approved: true, kind: 'discount' },
      action: 'approval.approve', entity: 'bills', entityId: bill.id,
      detail: { before: { discount: bill.discount, total: bill.total, balance: bill.balance, request: 'discount' },
        after: { discount: after.discount, total: after.total, balance: after.balance, status: after.status }, reason, asked_by: bill.approval_requested_by } });
    return { bill: after, rows: pending() };
  }

  const reason = [bill.authorization_reason, note && `approved: ${note}`].filter(Boolean).join(' — ');
  if (bill.balance > 0.005) addSettlement(req, { bill_id: bill.id, mode: 'free', amount: money(bill.balance), reason });
  update('bills', bill.id, { approval_request: null, authorized_by: req.user.id, authorized_at: nowIso() });
  if (bill.encounter_id) {
    const e = get('SELECT * FROM encounters WHERE id=?', bill.encounter_id);
    if (e.kind !== 'IP' && get("SELECT 1 FROM bills WHERE id=? AND bill_type='OP'", bill.id)) {
      update('encounters', e.id, { payment_status: 'free', free_approved_by: req.user.id, free_reason: bill.authorization_reason,
        stage: e.stage === 'vitals_done' ? 'ready' : e.stage });
    } else syncEncounterPayment(e.id);
  }
  const after = recalcBill(bill.id);
  emit(req, { topics: [...TOPICS, `encounter:${bill.encounter_id}`], event: 'approval.decided', data: { bill_id: bill.id, approved: true },
    action: 'approval.approve', entity: 'bills', entityId: bill.id,
    detail: { before: { balance: bill.balance, request: 'free' }, after: { balance: after.balance, status: after.status }, reason } });
  return { bill: after, rows: pending() };
})));

approvals.post('/approvals/:billId/reject', requireAuth, h((req) => {
  const bill = get('SELECT * FROM bills WHERE id=?', +req.params.billId);
  if (!bill || !bill.approval_request) fail(404, 'no_pending_request');
  const kind = bill.approval_request;
  // the person who asked may take their own discount request back; anyone else needs the right to decide it
  const own = kind === 'discount' && bill.approval_requested_by === req.user.id;
  if (!own && !mayDecide(req.user, kind)) fail(403, 'forbidden', { need: kind === 'discount' ? OVER : FREE });
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  if (!reason) fail(400, 'reason_required');
  update('bills', bill.id, kind === 'discount'
    ? { approval_request: null, approval_amount: null, approval_reason: null }
    : { approval_request: null, authorization_reason: `Free request declined: ${reason}` });
  emit(req, { topics: [...TOPICS, `encounter:${bill.encounter_id}`], event: 'approval.decided', data: { bill_id: bill.id, approved: false, kind },
    action: 'approval.reject', entity: 'bills', entityId: bill.id,
    detail: { before: kind === 'discount' ? { request: 'discount', discount: bill.approval_amount, reason: bill.approval_reason } : { request: 'free', reason: bill.authorization_reason },
      after: { request: null }, reason } });
  return { rows: pending() };
}));
