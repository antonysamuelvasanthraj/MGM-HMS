import { Router } from 'express';
import {restoreCancelledBillStock} from '../cancel-bill-stock.js';
import {
  h, fail, all, get, one, insert, update, run, nextNo, today, where, emit, num, money,
  recalcBill, syncEncounterPayment, tx, patientCard, nowIso, priceFor, oneOf,
} from '../lib.js';
import { requireAuth, requirePerm, requireAnyPerm, can } from '../auth.js';
import { mergeEdit } from '../edit-merge.js';
import {
  takePayment, settleBill, cancelPayment, cancelSettlement, receiveSettlement, refund,
  billSettlements, collectionReceipt, CATEGORIES, PAYERS, MODE_LABEL, tagPayments, tagReceiptRows,
} from '../payments.js';

import { accrueAdmission, ipBill, endChargeAfterDays } from '../ipd-charges.js';
import { isClosed, itemMoney } from '../accounting.js';
import { billNewToPayer } from '../payer-billing.js';
import { activeAssignment, applyPackage, assignPackage, packageUsage } from '../packages.js';
import { collectionPolicy } from '../collection-policy.js';
import { approveDiscount, eligibleDiscount, checkRateFloor, pharmacyLine } from '../discount-policy.js';
import { routeBillDiagnostics } from '../bill-diagnostics.js';
import {visitBillingCategory} from '../payer-context.js';
import { billVisitLink } from '../bill-visit.js';
import { chargeGroupKey, receiptCharges } from '../receipt-charges.js';
import { billDoctorOf, chargeDoctor } from '../line-doctor.js';

/**
 * Once a day is closed its bills and receipts are locked. Only an
 * administrator may change them, always with a reason; the audit row is
 * flagged so post-close edits can be listed separately.
 */
function closedDayGuard(req, date, reason) {
  const d = String(date || '').slice(0, 10);
  if (!d || !isClosed(d)) return {};
  if (!can(req.user, 'admin.write')) fail(409, 'day_closed', { date: d, need: 'admin.write' });
  if (!String(reason || '').trim()) fail(400, 'reason_required');
  return { post_close_edit: true, closed_date: d };
}
/** The day a bill belongs to. A running IP bill spans many days and is locked only once the patient's discharge day is closed. */
function billDay(bill) {
  if (bill.bill_type !== 'IP') return bill.bill_date;
  return get("SELECT date(discharged_at) d FROM admissions WHERE encounter_id=? AND status='discharged'", bill.encounter_id)?.d || null;
}

export const billing = Router();

const BILL_TYPES = ['OP', 'IP', 'PHARM', 'LAB', 'IMAGING', 'PKG', 'ER'];
const short = (v, max = 300) => (v === undefined || v === null ? v : String(v).trim().slice(0, max));

/**
 * The rate of a bill line. A service with a tariff is billed at the tariff (or the payer's agreed rate). A desk may
 * type a higher rate, never a lower one: charging less is a discount, with its reason and its ceiling. Only a login
 * that may correct bills (billing.edit) sets a lower rate. Free-text lines and services with no rate take what is typed.
 */
function lineRate(req, svc, it, patientId) {
  const typed = it.rate !== undefined && it.rate !== null && it.rate !== '' ? money(num(it.rate, NaN)) : null;
  if (typed !== null && (!Number.isFinite(typed) || typed < 0)) fail(400, 'item_price_invalid');
  if (!svc) return typed ?? 0;
  if (typed === null) return money(priceFor(svc, patientId));
  checkRateFloor(req, svc, typed, patientId);
  return typed;
}

/**
 * Which bills a login may see. Management, accounts and the insurance desk see every bill. A pharmacy desk
 * sees pharmacy bills only; reception and cashiers see every bill except pharmacy bills (those are settled at
 * the pharmacy). Ward staff with IP rights see inpatient and ER bills. Anyone else (doctors, lab, imaging,
 * HR, housekeeping …) sees no bill lists. Returns null for no access, '' for all, or an SQL condition on `b`.
 */
export function billScope(user) {
  if (can(user, 'admin.view') || can(user, 'finance.view') || can(user, 'insurance.view') || can(user, 'dash.owner')) return '';
  const pharmacyDesk = ['pharmacy', 'pharmacy_all', 'store', 'pharmacy_admin'].includes(user.role) || (can(user, 'pharmacy.dispense') && !can(user, 'op.collect'));
  if (pharmacyDesk) return "b.bill_type='PHARM'";
  if (can(user, 'op.collect') || can(user, 'payment.collect') || can(user, 'billing.create')) return "b.bill_type<>'PHARM'";
  if (can(user, 'ipd.manage')) return "b.bill_type IN ('IP','ER')";
  return null;
}


/** An IP bill is always current: accrue the admission's daily charges before showing or settling it. */
function accrueFor(billId) {
  const b = get('SELECT bill_type, encounter_id FROM bills WHERE id=?', billId);
  if (b?.bill_type !== 'IP') return;
  const a = get('SELECT id FROM admissions WHERE encounter_id=?', b.encounter_id);
  if (a) accrueAdmission(a.id);
}

/**
 * Who settles what: pharmacy bills are collected at the pharmacy counter,
 * every other bill (OP, lab, imaging, IP, ER) at reception.
 */
function counterFor(req, bill) {
  if (!bill || can(req.user, 'admin.view')) return;
  const pharmacyDesk = ['pharmacy', 'pharmacy_all', 'store', 'pharmacy_admin'].includes(req.user.role);
  if (bill.bill_type === 'PHARM' && !pharmacyDesk) fail(403, 'pharmacy_bill_settled_at_pharmacy');
  if (bill.bill_type !== 'PHARM' && pharmacyDesk) fail(403, 'bill_settled_at_reception');
}
const TOPICS = ['billing', 'dashboard', 'queue', 'lab', 'imaging', 'accounts'];

// Read-only visibility never grants a front-office desk authority over pharmacy money.
billing.use('/bills/:id',requireAuth,(req,res,next)=>{
  if(['GET','HEAD','OPTIONS'].includes(req.method))return next();
  try{counterFor(req,get('SELECT * FROM bills WHERE id=?',+req.params.id));next();}
  catch(error){if(error.http)return res.status(error.http).json({error:error.message,...error.extra});next(error);}
});

/**
 * Settle a bill with split lines of any mode - the single payment endpoint
 * every desk uses. See server/payments.js for the rules.
 */
billing.post('/bills/:id/settle', requirePerm('payment.collect'), h((req) => {
  const b = req.body || {};
  accrueFor(+req.params.id);
  const before = get('SELECT * FROM bills WHERE id=?', +req.params.id);
  counterFor(req, before);
  // purpose: the desk may say "this is the admission advance" or "this is the final payment at discharge"
  const r = settleBill(req, { bill_id: +req.params.id, lines: b.lines, category: b.category, notes: b.notes,
    request_key: b.request_key, allow_advance: before?.bill_type === 'IP', purpose: ['advance', 'settlement'].includes(b.purpose) ? b.purpose : null,
    charge_group: b.charge_group });   // money for particular charges (the ones just raised): the receipt lists those
  const view = billView(r.bill.id);
  emit(req, {
    topics: [...TOPICS, 'display', `patient:${view.patient_id}`, view.encounter_id ? `encounter:${view.encounter_id}` : 'billing'],
    event: 'payment.received', data: { ...r, bill: view },
    action: 'payment.settle', entity: 'bills', entityId: view.id,
    detail: { before: pickBill(before), after: pickBill(view), lines: r.summary, category: b.category, reason: b.notes,
      ...(r.admission_category ? { admission_category: r.admission_category } : {}) },
  });
  return { ...r, bill: view };
}));

/** Kept for older screens: money-only split, mapped onto the same engine. */
billing.post('/payments/split', requirePerm('payment.collect'), h((req) => {
  const b = req.body || {};
  counterFor(req,get('SELECT * FROM bills WHERE id=?',+b.bill_id));
  const r = settleBill(req, { bill_id: +b.bill_id, category: b.category, notes: b.notes,
    request_key: b.request_key || `split-${b.bill_id}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    lines: (b.components || []).map((c) => ({ mode: c.mode, amount: c.amount, reference: c.reference, transaction_id: c.transaction_id })) });
  const view = billView(r.bill.id);
  emit(req, { topics: TOPICS, event: 'payment.received', data: { ...r, bill: view },
    action: 'payment.split', entity: 'bills', entityId: view.id, detail: { lines: r.summary } });
  return { ...r, payments: r.receipts, bill: view };
}));

/**
 * Approve services without money: a payer takes over the balance, the balance
 * is approved as due, or it is approved free. No receipt is created.
 */
billing.post('/bills/:id/authorize', requirePerm('payment.authorize'), h((req) => {
  const id = +req.params.id, b = req.body || {};
  const before = get('SELECT * FROM bills WHERE id=?', id);
  if (!before || before.status === 'cancelled') fail(409, 'bill_unavailable');
  if (!CATEGORIES.includes(b.category) || !String(b.reason || '').trim()) fail(400, 'category_and_reason_required');
  if (before.balance <= 0.005) fail(409, 'nothing_outstanding');
  const mode = PAYERS.includes(b.category) ? b.category : b.category === 'free' ? 'free' : 'due';
  settleBill(req, { bill_id: id, category: b.category, notes: b.reason,
    request_key: b.request_key || `auth-${id}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    lines: [{ mode, amount: before.balance, payer_name: b.payer_name, reference: b.reference, reason: b.reason }] });
  const view = billView(id);
  emit(req, { topics: TOPICS, event: 'bill.authorized', data: view,
    action: 'bill.authorize', entity: 'bills', entityId: id,
    detail: { before: pickBill(before), after: pickBill(view), reason: b.reason, mode } });
  return view;
}));

const pickBill = (b) => b && ({ bill_no: b.bill_no, status: b.status, payer_type: b.payer_type, total: b.total,
  discount: b.discount, paid: b.paid, covered: b.covered_amount, waived: b.waived_amount, balance: b.balance,
  authorization: b.authorization_status });

function billView(id) {
  const b = get(
    `SELECT b.*, p.uhid, p.name patient_name, p.gender, p.age_years, p.mobile, p.payer_name,
            e.encounter_no, e.token_no, e.visit_date, e.kind AS encounter_kind, e.stage AS encounter_stage, e.direct_to_doctor,
            u.name created_by_name, c.name counter_name,
            d.name doctor_name, rf.name referral_name
       FROM bills b JOIN patients p ON p.id=b.patient_id
       LEFT JOIN encounters e ON e.id=b.encounter_id
       LEFT JOIN users d ON d.id=coalesce(b.doctor_id,e.doctor_id)
       LEFT JOIN users u ON u.id=b.created_by
       LEFT JOIN counters c ON c.id=b.counter_id
       LEFT JOIN referral_sources rf ON rf.id=p.referral_doctor_id
      WHERE b.id=?`, id);
  if (!b) return null;
  b.items = all('SELECT i.*, ld.name line_doctor_name, vd.name visiting_doctor_name, mb.batch_no, mb.expiry, mb.mrp, m.generic, m.hsn FROM bill_items i LEFT JOIN users ld ON ld.id=i.doctor_id LEFT JOIN visiting_doctors vd ON vd.id=i.visiting_doctor_id LEFT JOIN medicine_batches mb ON mb.id=i.batch_id LEFT JOIN medicines m ON m.id=mb.medicine_id WHERE i.bill_id=? ORDER BY i.id', id);
  for(const item of b.items){const amounts=itemMoney(item);const cgst=money(amounts.tax/2);item.print_money={...amounts,cgst,sgst:money(amounts.tax-cgst),igst:0};if(item.admission_charge_id)item.charge_unit=get('SELECT unit FROM admission_charges WHERE id=?',item.admission_charge_id)?.unit;}
  b.referred_by = get(`SELECT o.referred_by FROM bill_items bi JOIN orders o ON o.id=bi.order_id WHERE bi.bill_id=? AND o.referred_by IS NOT NULL ORDER BY bi.id LIMIT 1`, id)?.referred_by || null;
  b.payments = all(`SELECT pm.*, u.name received_by_name FROM payments pm
                      LEFT JOIN users u ON u.id=pm.received_by
                     WHERE pm.bill_id=? ORDER BY pm.id`, id);
  b.settlements = billSettlements(id);
  // every receipt says what it was: an advance (in-patient deposit), a payment or a refund — the same word on every screen and print
  const paidAs = tagPayments(b.payments, b);
  b.advance_paid = paidAs.advance; b.payments_paid = paidAs.payment; b.refunded = paidAs.refund;
  if(b.bill_type==='IP'){
    b.admission=get(`SELECT a.id,a.ip_no,a.status,a.admitted_at,a.discharged_at,bd.bed_no,w.name ward_name FROM admissions a
      LEFT JOIN beds bd ON bd.id=a.bed_id LEFT JOIN wards w ON w.id=bd.ward_id WHERE a.encounter_id=? ORDER BY a.id DESC LIMIT 1`,b.encounter_id);
    const assignment=b.admission?activeAssignment({admissionId:b.admission.id}):null;
    if(assignment)b.package_usage=packageUsage(assignment);
  }
  Object.assign(b, collectionPolicy(b));
  return b;
}
export { billView };

/* ------------------------------------------------------------------- bills */

/**
 * Doctor orders waiting at reception: lab, imaging and procedures that cannot
 * start until paid, covered by a payer, or approved as due / free.
 */
billing.get('/service-queue', requirePerm('payment.collect'), h((req) => {
  const rows = all(`SELECT o.id order_id, o.order_no, o.category, o.label, o.priority, o.status, o.ordered_at,
      p.id patient_id, p.name patient_name, p.uhid, p.mobile, p.payer_type, p.payer_name, u.name doctor_name, e.kind encounter_kind,
      b.id bill_id, b.bill_no, b.total, b.paid, b.balance, b.status bill_status, b.authorization_status, b.payer_type bill_payer, b.claim_status
    FROM orders o JOIN patients p ON p.id=o.patient_id JOIN encounters e ON e.id=o.encounter_id
    LEFT JOIN users u ON u.id=o.ordered_by
    LEFT JOIN bill_items bi ON bi.order_id=o.id LEFT JOIN bills b ON b.id=bi.bill_id AND b.status<>'cancelled'
    WHERE o.category IN ('lab','imaging','procedure') AND o.status NOT IN ('cancelled','verified')
      ${req.query.today==='1'?"AND date(o.ordered_at)=date('now','localtime')":''}
      AND ${req.query.show === 'cleared' ? "date(o.ordered_at)=date('now','localtime') AND o.status<>'awaiting_payment'" : "o.status='awaiting_payment'"}
    ORDER BY o.priority='stat' DESC, o.id LIMIT 300`);
  // one row per bill, listing its services
  const byBill = new Map();
  for (const r of rows) {
    const k = r.bill_id || `o${r.order_id}`;
    if (!byBill.has(k)) byBill.set(k, { ...r, services: [] });
    byBill.get(k).services.push({ order_no: r.order_no, label: r.label, category: r.category, priority: r.priority, status: r.status });
  }
  return [...byBill.values()];
}));

billing.get('/bills', requirePerm('billing.view'), h((req) => {
  const extra = [], args = [];
  if(req.query.active_ip==='1'){
    extra.push("b.bill_type='IP' AND b.status<>'cancelled' AND EXISTS(SELECT 1 FROM admissions a WHERE a.encounter_id=b.encounter_id AND a.status<>'discharged')");
    for(const admission of all("SELECT id FROM admissions WHERE status<>'discharged'"))accrueAdmission(admission.id);
  }
  if (req.query.date) { extra.push('b.bill_date = ?'); args.push(req.query.date); }
  if (req.query.from) { extra.push('b.bill_date >= ?'); args.push(req.query.from); }
  if (req.query.to) { extra.push('b.bill_date <= ?'); args.push(req.query.to); }
  if (req.query.type && req.query.type !== 'all') { extra.push('b.bill_type = ?'); args.push(req.query.type); }
  if (req.query.status && req.query.status !== 'all') {
    if (req.query.status === 'outstanding') extra.push("b.status IN ('unpaid','partial')");
    else { extra.push('b.status = ?'); args.push(req.query.status); }
  }
  if (req.query.patient_id) { extra.push('b.patient_id = ?'); args.push(+req.query.patient_id); }
  // missed conversions: the patient record names a payer but the open bill is still self-pay
  if (req.query.payer_mismatch) extra.push("coalesce(b.payer_type,'self')='self' AND coalesce(p.payer_type,'self') NOT IN ('self','credit') AND b.status IN ('unpaid','partial')");
  if (req.query.counter_id) { extra.push('b.counter_id = ?'); args.push(+req.query.counter_id); }
  if (req.query.q) {
    extra.push('(b.bill_no LIKE ? OR p.name LIKE ? OR p.uhid LIKE ? OR p.mobile LIKE ?)');
    const l = `%${req.query.q}%`; args.push(l, l, l, l);
  }
  const scope = billScope(req.user);
  if (scope === null) fail(403, 'forbidden', { need: 'billing desk' });
  if (scope) extra.push(scope);
  const w = extra.length ? `WHERE ${extra.join(' AND ')}` : '';
  const rows = all(
    `SELECT b.*, p.uhid, p.name patient_name, p.mobile,
            e.token_no, e.encounter_no, d.name doctor_name, c.name counter_name,
            (SELECT group_concat(DISTINCT i.category) FROM bill_items i WHERE i.bill_id=b.id) categories,
            (SELECT coalesce(sum(i.discount),0) FROM bill_items i WHERE i.bill_id=b.id AND i.waiver_of IS NULL) line_discount,
            (b.bill_type='IP' AND EXISTS(SELECT 1 FROM admissions a WHERE a.encounter_id=b.encounter_id AND a.status<>'discharged')) running_stay,
            CASE WHEN b.bill_type='IP' THEN (SELECT a.id FROM admissions a WHERE a.encounter_id=b.encounter_id AND a.status<>'discharged' ORDER BY a.id DESC LIMIT 1) END running_admission_id,
            CASE WHEN b.bill_type='IP' THEN (SELECT a.ip_no FROM admissions a WHERE a.encounter_id=b.encounter_id ORDER BY a.id DESC LIMIT 1) END ip_no,
            CASE WHEN b.bill_type='IP' THEN (SELECT bd.bed_no FROM admissions a JOIN beds bd ON bd.id=a.bed_id WHERE a.encounter_id=b.encounter_id AND a.status<>'discharged' ORDER BY a.id DESC LIMIT 1) END bed_no
       FROM bills b JOIN patients p ON p.id=b.patient_id
       LEFT JOIN encounters e ON e.id=b.encounter_id
       LEFT JOIN users d ON d.id=coalesce(b.doctor_id,e.doctor_id)
       LEFT JOIN counters c ON c.id=b.counter_id
       ${w} ORDER BY b.id DESC LIMIT ?`, ...args, Math.min(num(req.query.limit, 200), 500));
  const agg = get(`SELECT count(*) n, coalesce(sum(total),0) total, coalesce(sum(paid),0) paid,
                          coalesce(sum(balance),0) balance FROM bills b JOIN patients p ON p.id=b.patient_id ${w}`, ...args);
  return { rows: rows.map(b => ({ ...b, ...collectionPolicy(b) })), summary: agg };
}));

billing.get('/pharmacy-bills-overview',requirePerm('billing.view'),h(req=>{
  if(billScope(req.user)===null)fail(403,'forbidden');
  const extra=["b.bill_type='PHARM'"],args=[];
  if(req.query.date){extra.push('b.bill_date=?');args.push(req.query.date);}
  if(req.query.q){extra.push('(p.name LIKE ? OR p.uhid LIKE ? OR b.bill_no LIKE ?)');const q=`%${req.query.q}%`;args.push(q,q,q);}
  const from=`FROM bills b JOIN patients p ON p.id=b.patient_id WHERE ${extra.join(' AND ')}`;
  return {rows:all(`SELECT b.id,b.bill_no,b.bill_date,b.bill_type,b.gross,b.discount,b.total,b.paid,b.balance,b.status,p.name patient_name,p.uhid ${from} ORDER BY b.id DESC LIMIT 300`,...args).map(row=>({...row,view_only:true})),summary:get(`SELECT count(*) n,coalesce(sum(b.total),0) total,coalesce(sum(b.paid),0) paid,coalesce(sum(b.balance),0) balance ${from}`,...args)};
}));

billing.get('/bills/:id', requireAuth, h((req) => {
  // a bill is visible only to logins whose desk covers it (see billScope)
  const scope = billScope(req.user);
  if (scope === null) fail(403, 'forbidden', { need: 'billing desk' });
  if (scope && !get(`SELECT 1 FROM bills b WHERE b.id=? AND ${scope}`, +req.params.id)) {
    // the bill is there but belongs to another desk: the login is told whose it is, not that it was removed
    const other = get('SELECT bill_type FROM bills WHERE id=?', +req.params.id);
    if (!other) fail(404, 'bill_not_found');
    const pharm = other.bill_type === 'PHARM';
    fail(403, 'bill_of_another_desk', { desk: pharm ? 'pharmacy' : 'reception',
      detail: pharm ? 'This is a pharmacy bill. It is opened at the pharmacy counter, by accounts or by an administrator.'
        : 'This is a reception bill. It is opened at the reception or billing desk, by accounts or by an administrator.' });
  }
  accrueFor(+req.params.id);
  return billView(+req.params.id) || fail(404, 'bill_not_found');
}));

/**
 * Waive a charge line at final billing (e.g. a monitor day not used, a doctor
 * visit not made). A negative line cancels it, with the reason and approver
 * in the audit trail; the original line stays on record.
 */
billing.post('/bills/:id/items/:itemId/waive', requireAuth, h((req) => {
  if (!can(req.user, 'payment.authorize') && !can(req.user, 'billing.discount')) fail(403, 'forbidden', { need: 'payment.authorize' });
  const bid = +req.params.id;
  const reason = String(req.body?.reason || '').trim();
  if (!reason) fail(400, 'reason_required');
  const item = get('SELECT * FROM bill_items WHERE id=? AND bill_id=?', +req.params.itemId, bid);
  if (!item || item.amount <= 0 || item.waiver_of) fail(404, 'item_not_waivable');
  if (get('SELECT 1 FROM bill_items WHERE waiver_of=?', item.id)) fail(409, 'already_waived');
  const before = get('SELECT * FROM bills WHERE id=?', bid);
  if (!before || before.status === 'cancelled') fail(409, 'bill_unavailable');
  const lock = closedDayGuard(req, billDay(before), reason);
  if (pharmacyLine(item, before)) fail(400, 'pharmacy_discounts_disabled_use_sales_return');
  if (before.discount > eligibleDiscount(all('SELECT * FROM bill_items WHERE bill_id=? AND id<>?', bid, item.id), before) + 0.005) fail(409, 'reduce_discount_before_waiving_charge');
  tx(() => {
    insert('bill_items', { bill_id: bid, service_id: item.service_id, description: `Waived — ${item.description}`, category: item.category,
      revenue_head: item.revenue_head, qty: -item.qty, rate: item.rate, gst_pct: item.gst_pct, tax_inclusive: item.tax_inclusive,
      amount: -item.amount, waiver_of: item.id, admission_charge_id: item.admission_charge_id, created_by: req.user.id, created_at: nowIso() });
    recalcBill(bid);
  });
  const view = billView(bid);
  emit(req, { topics: TOPICS, event: 'bill.updated', data: view, action: 'bill.item.waive', entity: 'bills', entityId: bid,
    detail: { before: { ...pickBill(before), item: item.description, amount: item.amount }, after: pickBill(view), reason, ...lock } });
  return view;
}));

/**
 * Discount on one bill line (set, raise or lower it). Needs discount rights and a reason; the
 * approver is named in the reason and the audit entry. Pharmacy lines stay protected (use a
 * sales return). A discount that would push the bill below what is already paid is refused —
 * that money goes back through a refund instead.
 */
billing.patch('/bills/:id/items/:itemId/discount', requireAuth, h((req) => {
  const bid = +req.params.id;
  const before = get('SELECT * FROM bills WHERE id=?', bid);
  if (!before || before.status === 'cancelled') fail(409, 'bill_unavailable');
  const item = get('SELECT * FROM bill_items WHERE id=? AND bill_id=?', +req.params.itemId, bid);
  if (!item || item.amount < 0 || item.waiver_of) fail(404, 'item_not_discountable');
  const gross = money(item.qty * item.rate);
  const pct = req.body?.discount_pct;
  const wanted = pct !== undefined && pct !== '' && pct !== null ? money(gross * Math.min(100, Math.max(0, num(pct))) / 100) : money(num(req.body?.discount, 0));
  const approver = String(req.body?.approved_by || '').trim();
  const reason = [String(req.body?.reason || '').trim(), approver && `approved by ${approver}`].filter(Boolean).join(' — ');
  const discount = wanted > 0 ? approveDiscount(req, wanted, reason, gross, pharmacyLine(item, before)) : 0;
  if (!(wanted > 0) && !can(req.user, 'billing.discount') && !can(req.user, 'payment.authorize')) fail(403, 'forbidden', { need: 'billing.discount' });
  const increase = money(discount - (item.discount || 0));
  if (increase > money(before.balance) + 0.005) fail(409, 'discount_exceeds_balance', { max: money((item.discount || 0) + Math.max(0, before.balance)) });
  const lock = closedDayGuard(req, billDay(before), reason || 'Line discount changed');
  tx(() => {
    update('bill_items', item.id, { discount, amount: money(gross - discount), discount_reason: discount > 0 ? reason : null, discount_by: discount > 0 ? req.user.id : null });
    recalcBill(bid);
  });
  const view = billView(bid);
  emit(req, { topics: TOPICS, event: 'bill.updated', data: view, action: 'bill.item.discount', entity: 'bills', entityId: bid,
    detail: { before: { ...pickBill(before), item: item.description, line_discount: item.discount || 0 }, after: { ...pickBill(view), line_discount: discount }, reason: reason || 'Line discount removed', ...lock } });
  return view;
}));

/**
 * Apply a self-pay package to an OP / day-care bill from the payment window: the package price is
 * added and the services it covers are adjusted off (package adjustment), exactly as for an admission.
 */
billing.post('/bills/:id/package', requireAuth, h((req) => tx(() => {
  if (!can(req.user, 'payment.authorize') && !can(req.user, 'billing.discount') && !can(req.user, 'ipd.manage')) fail(403, 'forbidden', { need: 'payment.authorize' });
  const bill = get('SELECT * FROM bills WHERE id=?', +req.params.id);
  if (!bill || bill.status === 'cancelled') fail(409, 'bill_unavailable');
  if (bill.bill_type === 'IP') fail(400, 'use_admission_package');
  if (!['self', 'credit', ''].includes(bill.payer_type || 'self')) fail(409, 'payer_package_requires_case');
  const pkg = get('SELECT * FROM packages WHERE id=? AND active=1 AND payer_id IS NULL', num(req.body?.package_id)) || fail(400, 'package_unavailable');
  if (!(pkg.price > 0)) fail(400, 'package_price_not_set');
  const pa = assignPackage(req, { packageId: pkg.id, patientId: bill.patient_id, encounterId: bill.encounter_id || null, billId: bill.id, notes: req.body?.notes || null });
  insert('bill_items', { bill_id: bill.id, description: `Package — ${pkg.name}`, category: 'package', revenue_head: 'PACKAGE', qty: 1, rate: pkg.price, amount: pkg.price,
    created_by: req.user.id, created_at: nowIso() });
  update('bills', bill.id, { package_id: pkg.id });
  recalcBill(bill.id);
  const usage = applyPackage(req, activeAssignment({ encounterId: bill.encounter_id }) || pa);
  const view = billView(bill.id);
  emit(req, { topics: TOPICS, event: 'bill.updated', data: view, action: 'package.assign', entity: 'package_assignments', entityId: pa.id,
    detail: { before: pickBill(bill), after: { ...pickBill(view), package: pkg.name, price: pkg.price }, reason: req.body?.notes || 'Package chosen at payment' } });
  return { bill: view, usage };
})));

billing.post('/bills', requirePerm('billing.create'), h((req) => {
  const b = req.body || {};
  // a desk raises only its own kind of bill: pharmacy raises pharmacy bills (through dispensing), reception the rest
  const scope = billScope(req.user);
  if (scope === "b.bill_type='PHARM'" && (b.bill_type || 'OP') !== 'PHARM') fail(403, 'bill_raised_at_reception');
  if (scope === "b.bill_type<>'PHARM'" && b.bill_type === 'PHARM') fail(403, 'bill_raised_at_pharmacy');
  const patient = get('SELECT * FROM patients WHERE id=?', num(b.patient_id));
  if (!patient) fail(400, 'patient_required');
  if (b.bill_type !== undefined && b.bill_type !== null && !BILL_TYPES.includes(b.bill_type)) fail(400, 'bill_type_invalid');
  // a bill raised on its own is never tied to a cancelled visit or to a stay that has ended — it is saved without a visit
  // instead (server/bill-visit.js); and an in-patient bill belongs to a stay that is still running
  const visitLink = b.admission_id ? null : billVisitLink(patient.id, num(b.encounter_id, null) || null);
  if (visitLink) b.encounter_id = visitLink.id;
  if (b.bill_type === 'IP' && !b.admission_id && !(b.encounter_id && get("SELECT 1 FROM admissions WHERE encounter_id=? AND status NOT IN ('discharged','cancelled')", b.encounter_id))) fail(400, 'active_ip_admission_required');
  // who pays is decided by the visit or stay (and changed only through Change payer); a desk may name it only as self-pay
  if (b.payer_type !== undefined && b.payer_type !== null && b.payer_type !== '') {
    if (!CATEGORIES.includes(b.payer_type)) fail(400, 'category_invalid');
    if (b.payer_type !== 'self' && b.payer_type !== visitBillingCategory(patient.id, num(b.encounter_id, null) || null)) fail(400, 'payer_set_by_visit');
  }
  const admission=b.admission_id?get("SELECT * FROM admissions WHERE id=? AND patient_id=? AND status<>'discharged'",num(b.admission_id),patient.id):null;
  if(b.admission_id){
    if(!admission||b.bill_type!=='IP')fail(400,'active_ip_admission_required');
    if(!can(req.user,'ipd.view'))fail(403,'forbidden');
    if(!String(b.request_key || '').trim())fail(400,'request_key_required');
    const previous=get("SELECT entity_id FROM audit_log WHERE action='bill.ip_charges' AND json_extract(detail,'$.ip_request_key')=?",String(b.request_key));
    if(previous){const view=billView(previous.entity_id);if(view?.patient_id!==patient.id)fail(409,'request_key_conflict');return view;}
    b.encounter_id=admission.encounter_id;
    if(b.collect)fail(400,'collect_ip_deposit_against_running_bill');
  }
  const billingDoctor = b.doctor_id ? get("SELECT id FROM users WHERE id=? AND role='doctor' AND active=1", num(b.doctor_id)) : null;
  if(b.patient_payable&&(!admission||!['insurance','aarogyasri','corporate','trust'].includes(admission.financial_category)))fail(400,'patient_payable_requires_ip_payer');
  if (b.doctor_id && !billingDoctor) fail(400, 'active_doctor_required');
  let items = Array.isArray(b.items) ? b.items : [];
  if (b.package_id) {
    const pkg = get('SELECT * FROM packages WHERE id=? AND active=1', num(b.package_id));
    if (!pkg) fail(400, 'package_unavailable');
    if (b.bill_type !== 'PKG') fail(400, 'package_bill_type_required');
    if (pkg.payer_id) fail(400, 'payer_package_requires_case');
    items = [{ description: `${pkg.name} (package)`, category: 'package', qty: 1, rate: pkg.price }];
  }
  if (!items.length) fail(400, 'items_required');
  if (b.encounter_id) {
    const encounter = get('SELECT patient_id FROM encounters WHERE id=?', num(b.encounter_id));
    if (!encounter || encounter.patient_id !== patient.id) fail(400, 'encounter_patient_mismatch');
    // an admitted patient's package goes on the running IP bill (Admission → Package), so deposits and usage stay on one bill
    if (b.package_id && get("SELECT 1 FROM admissions WHERE encounter_id=? AND status<>'discharged'", num(b.encounter_id))) fail(409, 'use_admission_package');
  }
  return tx(() => {
    if (b.package_id && b.encounter_id && get("SELECT id FROM bills WHERE encounter_id=? AND package_id IS NOT NULL AND status<>'cancelled'",num(b.encounter_id))) fail(409,'visit_already_has_package');
    const existing=admission?ipBill(admission):null;
    if(existing&&existing.status==='cancelled')fail(409,'bill_unavailable');
    const bid = existing?.id || insert('bills', {
      bill_no: nextNo('bill'), patient_id: patient.id, encounter_id: b.encounter_id || null,
      bill_type: b.bill_type || 'OP', status: 'unpaid',
      payer_type: b.payer_type || visitBillingCategory(patient.id,b.encounter_id || null),
      discount: money(num(b.discount, 0)), discount_reason: short(b.discount_reason),
      counter_id: req.user.counter_id || b.counter_id || null,
      created_by: req.user.id, notes: short(b.notes, 1000),
      doctor_id: billingDoctor?.id || null,
      package_id: b.package_id ? num(b.package_id) : null,
    });
    // on a stay, the doctor chosen is kept on these charges when it is not the doctor the stay's bill counts under
    // (a duty or emergency doctor who ordered them); otherwise they follow the stay (server/line-doctor.js)
    const lineDoctor = admission ? chargeDoctor(billingDoctor?.id, billDoctorOf(bid) ?? admission.consultant_id) : null;
    for (const it of items) {
      const svc = it.service_id ? get('SELECT * FROM services WHERE id=?', num(it.service_id)) : null;
      if (it.service_id && !svc) fail(400, 'service_unavailable');
      if (svc && ((b.bill_type==='LAB' && svc.category!=='lab') || (b.bill_type==='IMAGING' && svc.category!=='imaging'))) fail(400,'service_bill_type_mismatch');
      const qty = num(it.qty, 1);
      if (!Number.isFinite(qty) || qty <= 0 || qty > 100000) fail(400, 'item_price_invalid');
      const rate = lineRate(req, svc, it, patient.id);
      if (!Number.isFinite(rate) || rate < 0 || rate > 1e8) fail(400, 'item_price_invalid');
      if (!svc && !String(it.description || '').trim()) fail(400, 'item_description_required');
      const category = svc?.category || it.category || 'other';
      const disc = approveDiscount(req, it.discount ?? 0, it.discount_reason || b.discount_reason, qty * rate, pharmacyLine({ ...it, category }, b));
      insert('bill_items', {
        bill_id: bid, service_id: svc?.id || null, order_id: it.order_id || null,
        description: short(it.description) || svc?.name || 'Service',
        category,
        qty, rate, discount: disc, gst_pct: num(it.gst_pct, svc?.gst_pct || 0),
        amount: money(qty * rate - disc),
        discount_reason: disc > 0 ? String(it.discount_reason || b.discount_reason || '').trim() || null : null, discount_by: disc > 0 ? req.user.id : null,
        patient_pays:b.patient_payable?1:0,
        charge_group: admission ? chargeGroupKey(String(b.request_key)) : null,   // charges raised together on a running stay: money taken with them prints only these
        doctor_id: lineDoctor,
      });
      if (it.order_id) update('orders', num(it.order_id), { billed: 1 });
    }
    approveDiscount(req, b.discount ?? 0, b.discount_reason, eligibleDiscount(all('SELECT * FROM bill_items WHERE bill_id=?', bid), b), b.bill_type === 'PHARM');
    if(existing&&Number(b.discount)>0){
      const discount=money(existing.discount+Number(b.discount));
      approveDiscount(req,discount,b.discount_reason,eligibleDiscount(all('SELECT * FROM bill_items WHERE bill_id=?',bid),existing));
      update('bills',bid,{discount,discount_reason:short(b.discount_reason)});
    }
    const bill = recalcBill(bid);
    routeBillDiagnostics(req,bid);
    if (b.package_id) assignPackage(req, { packageId: num(b.package_id), patientId: patient.id, encounterId: b.encounter_id ? num(b.encounter_id) : null, billId: bid });
    if (b.collect && Array.isArray(b.lines) && b.lines.length > 0) {
      const reqKey = b.request_key || `bill-${bid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      settleBill(req, {
        bill_id: bid,
        lines: b.lines,
        category: b.category || b.payer_type || 'self',
        notes: b.notes || b.reference,
        request_key: reqKey,
      });
    } else if (b.collect && b.mode) {
      const payAmt = b.collect_amount !== undefined ? num(b.collect_amount) : bill.total;
      if (payAmt > 0) {
        takePayment(req, { bill_id: bid, amount: payAmt, mode: b.mode, reference: b.reference });
      }
    } else if(!admission) {
      billNewToPayer(req, [bid]);
    }
    // charges on a visit that has a package: what the package covers is adjusted off straight away
    if (b.encounter_id) applyPackage(req, activeAssignment({ encounterId: num(b.encounter_id) }));
    const view = billView(bid);
    emit(req, {
      topics: [...TOPICS, `patient:${patient.id}`], event: admission?'bill.updated':'bill.created', data: view,
      action: admission?'bill.ip_charges':'bill.create', entity: 'bills', entityId: bid,
      detail: { bill_no: view.bill_no, total: view.total, ...(admission?{ip_request_key:String(b.request_key),admission_id:admission.id,before:pickBill(existing),after:pickBill(view)}:{}), ...(b.package_id ? {package_id:num(b.package_id)} : {}),
        ...(visitLink?.dropped ? { visit_not_used: { encounter_id: visitLink.asked, why: visitLink.dropped } } : {}) },
    });
    return view;
  });
}));

billing.post('/bills/:id/route-diagnostics',requirePerm('billing.create'),h(req=>tx(()=>routeBillDiagnostics(req,+req.params.id))));

/**
 * The doctor one charge on a stay counts under, changed afterwards with a reason: an active doctor, or none (the charge then
 * counts under the doctor of the stay). The revenue posting moves with it (recalcBill). A line of a daily or hourly charge
 * changes that charge too, so the days still to come count under the same doctor.
 */
billing.patch('/bills/:id/items/:itemId/doctor', requirePerm('billing.edit'), h(req => {
  const bill = get('SELECT * FROM bills WHERE id=?', +req.params.id);
  if (!bill || bill.status === 'cancelled') fail(409, 'bill_unavailable');
  if (bill.bill_type !== 'IP') fail(400, 'line_doctor_on_stay_only');
  counterFor(req, bill);
  const line = get('SELECT * FROM bill_items WHERE id=? AND bill_id=?', +req.params.itemId, bill.id) || fail(404, 'bill_item_not_found');
  if (line.batch_id || line.revenue_head === 'PHARMACY') fail(400, 'line_doctor_not_for_medicines');
  const reason = String(req.body?.reason || '').trim();
  if (!reason) fail(400, 'reason_required');
  const lock = closedDayGuard(req, billDay(bill), reason);
  const wanted = req.body?.doctor_id ? get("SELECT id FROM users WHERE id=? AND role='doctor' AND active=1", num(req.body.doctor_id)) : null;
  if (req.body?.doctor_id && !wanted) fail(400, 'active_doctor_required');
  const doctorId = chargeDoctor(wanted?.id, billDoctorOf(bill.id));
  if ((line.doctor_id || null) === doctorId) return billView(bill.id);
  const view = tx(() => {
    update('bill_items', line.id, { doctor_id: doctorId });
    if (line.admission_charge_id) update('admission_charges', line.admission_charge_id, { doctor_id: doctorId });
    recalcBill(bill.id);
    return billView(bill.id);
  });
  emit(req, { topics: TOPICS, event: 'bill.updated', data: view, action: 'bill.line_doctor', entity: 'bills', entityId: bill.id,
    detail: { line_id: line.id, description: line.description, before: { doctor_id: line.doctor_id || null }, after: { doctor_id: doctorId }, reason, ...lock } });
  return view;
}));

billing.patch('/bills/:id/doctor', requirePerm('billing.edit'), h(req => {
  const before = get('SELECT * FROM bills WHERE id=?', +req.params.id);
  if (!before || before.status === 'cancelled') fail(409, 'bill_unavailable');
  counterFor(req, before);
  const reason = String(req.body?.reason || '').trim();
  if (!reason) fail(400, 'reason_required');
  const lock = closedDayGuard(req, billDay(before), reason);
  const doctor = get("SELECT id FROM users WHERE id=? AND role='doctor' AND active=1", num(req.body.doctor_id));
  if (!doctor) fail(400, 'active_doctor_required');
  update('bills', before.id, {doctor_id:doctor.id});
  const view = billView(before.id);
  emit(req,{topics:TOPICS,event:'bill.updated',action:'bill.doctor',entity:'bills',entityId:before.id,detail:{before:{doctor_id:before.doctor_id},after:{doctor_id:doctor.id},reason,...lock}});
  return view;
}));

billing.post('/bills/:id/items', requirePerm('billing.create'), h((req) => tx(() => {
  const bid = +req.params.id;
  const before = get('SELECT * FROM bills WHERE id=?', bid);
  if (!before || before.status === 'cancelled') fail(409, 'bill_unavailable');
  const it = req.body || {};
  const svc = it.service_id ? get('SELECT * FROM services WHERE id=?', num(it.service_id)) : null;
  const qty = num(it.qty, 1);
  if (it.service_id && !svc) fail(400, 'service_unavailable');
  if (!Number.isFinite(qty) || qty <= 0 || qty > 100000) fail(400, 'item_price_invalid');
  const rate = lineRate(req, svc, it, before.patient_id);
  if (!Number.isFinite(rate) || rate < 0 || rate > 1e8) fail(400, 'item_price_invalid');
  if (!svc && !String(it.description || '').trim()) fail(400, 'item_description_required');
  const category = svc?.category || it.category || 'other';
  const discount = approveDiscount(req, it.discount ?? 0, it.discount_reason, qty * rate, pharmacyLine({ ...it, category }, before));
  insert('bill_items', {
    bill_id: bid, service_id: svc?.id || null, order_id: it.order_id || null,
    description: short(it.description) || svc?.name, category,
    qty, rate, discount, gst_pct: num(it.gst_pct, svc?.gst_pct || 0),
    amount: money(qty * rate - discount), created_by: req.user.id, created_at: nowIso(),
    discount_reason: discount > 0 ? String(it.discount_reason || '').trim() || null : null, discount_by: discount > 0 ? req.user.id : null,
    charge_group: chargeGroupKey(it.charge_group),   // lines added together in one Add charges window
  });
  recalcBill(bid);
  routeBillDiagnostics(req,bid);
  const view = billView(bid);
  emit(req, { topics: TOPICS, event: 'bill.updated', data: view,
    action: 'bill.item.add', entity: 'bills', entityId: bid,
    detail: { before: pickBill(before), after: pickBill(view), item: it } });
  return view;
})));

/** The stay a running in-patient bill belongs to, while the patient is still in (not discharged). */
function openStayOf(bill) {
  if (bill?.bill_type !== 'IP') return null;
  return get("SELECT * FROM admissions WHERE encounter_id=? AND status NOT IN ('discharged','requested','cancelled') ORDER BY id DESC LIMIT 1", bill.encounter_id) || null;
}
/** Money on the bill keeps a line as it is — except an advance or payment on account of a running stay: only a line paid for by itself
 *  (its charge_group taken at the counter) or a payer / due / free entry keeps it. */
function moneyLocksLine(bill, item) {
  if (Number(bill.covered_amount) > 0.005) return true;
  if (!(Number(bill.paid) > 0.005)) return false;
  if (!openStayOf(bill)) return true;
  return !!(item?.charge_group && get('SELECT 1 FROM payments WHERE bill_id=? AND charge_group=? AND cancelled=0 AND amount>0', bill.id, item.charge_group));
}

/** Correct a mistaken line (quantity or rate). Same guards as removing it: no money received yet, service not yet done. */
billing.patch('/bills/:id/items/:itemId', requirePerm('billing.edit'), h((req) => tx(() => {
  const bid = +req.params.id;
  const before = get('SELECT * FROM bills WHERE id=?', bid);
  if (!before || before.status === 'cancelled') fail(409, 'bill_unavailable');
  const item = get('SELECT * FROM bill_items WHERE id=? AND bill_id=?', +req.params.itemId, bid);
  if (!item) fail(404, 'item_not_found');
  if (item.admission_charge_id) fail(409, 'recurring_charge_use_stop_or_waiver');
  if (item.batch_id || pharmacyLine(item, before)) fail(409, 'pharmacy_line_use_return');
  if (item.waiver_of) fail(409, 'waiver_line_locked');
  if (moneyLocksLine(before, item)) fail(409, 'bill_has_collections_use_credit_note');
  const reason = String(req.body?.reason || '').trim();
  if (!reason) fail(400, 'reason_required');
  const lock = closedDayGuard(req, billDay(before), reason);
  if (item.order_id && get("SELECT 1 FROM orders WHERE id=? AND status IN ('collected','in_progress','reported','verified')", item.order_id)) fail(409, 'service_already_performed');
  const qty = num(req.body?.qty, item.qty), rate = money(num(req.body?.rate, item.rate));
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(rate) || rate < 0) fail(400, 'item_price_invalid');
  // the line discount may be changed in the same edit (rupees); otherwise the old one is kept, never above the new value
  const asked = req.body?.discount !== undefined && req.body?.discount !== null && req.body?.discount !== '' ? money(num(req.body.discount, 0)) : null;
  const discount = asked === null ? money(Math.min(Number(item.discount || 0), qty * rate))
    : asked > 0 && asked !== money(item.discount || 0) ? approveDiscount(req, asked, reason, qty * rate, false) : money(Math.min(asked, qty * rate));
  update('bill_items', item.id, { qty, rate, discount, amount: money(qty * rate - discount),
    ...(Math.abs(discount - Number(item.discount || 0)) > 0.005 ? { discount_reason: discount > 0 ? reason : null, discount_by: discount > 0 ? req.user.id : null } : {}) });
  recalcBill(bid);
  const after = billView(bid);
  if (after.discount > eligibleDiscount(all('SELECT * FROM bill_items WHERE bill_id=?', bid), after) + 0.005) fail(409, 'reduce_discount_before_removing_charge');
  emit(req, { topics: TOPICS, event: 'bill.updated', data: after, action: 'bill.item.edit', entity: 'bills', entityId: bid,
    detail: { before: { ...pickBill(before), item: { id: item.id, description: item.description, qty: item.qty, rate: item.rate, discount: item.discount, amount: item.amount } },
      after: { ...pickBill(after), item: { id: item.id, qty, rate, discount, amount: money(qty * rate - discount) } }, reason, ...lock } });
  return after;
})));

/**
 * Correct a daily charge of a stay on its bill: the days it was really used (the days after them are waived, never deleted, and a
 * running charge ends there), one rate for every day kept and for the days to come, and a discount spread over the days kept.
 * Nothing about the stay's other charges changes. One reason; audited with before and after.
 */
billing.patch('/bills/:id/charges/:chargeId', requirePerm('billing.edit'), h((req) => tx(() => {
  const bid = +req.params.id;
  const before = get('SELECT * FROM bills WHERE id=?', bid);
  if (!before || before.status === 'cancelled') fail(409, 'bill_unavailable');
  if (before.bill_type !== 'IP') fail(409, 'daily_charge_on_stay_only');
  const c = get('SELECT ac.* FROM admission_charges ac JOIN admissions a ON a.id=ac.admission_id WHERE ac.id=? AND a.encounter_id=?', +req.params.chargeId, before.encounter_id);
  if (!c) fail(404, 'charge_not_found');
  const reason = String(req.body?.reason || '').trim();
  if (!reason) fail(400, 'reason_required');
  const lock = closedDayGuard(req, billDay(before), reason);
  if (moneyLocksLine(before, null)) fail(409, 'bill_has_collections_use_credit_note');
  const lines = all(`SELECT * FROM bill_items i WHERE i.bill_id=? AND i.admission_charge_id=? AND i.amount>0 AND i.waiver_of IS NULL
    AND NOT EXISTS (SELECT 1 FROM bill_items w WHERE w.waiver_of=i.id) ORDER BY coalesce(i.charge_cycle,0), i.id`, bid, c.id);
  if (!lines.length) fail(409, 'charge_has_no_days');
  const body = req.body || {}, given = (k) => body[k] !== undefined && body[k] !== null && body[k] !== '';
  const days = given('days') ? Number(body.days) : lines.length;
  if (!Number.isInteger(days) || days < 1 || days > lines.length) fail(400, 'charge_days_invalid', { max: lines.length });
  const rate = given('rate') ? money(num(body.rate, NaN)) : null;
  if (rate !== null && (!Number.isFinite(rate) || rate < 0)) fail(400, 'item_price_invalid');
  const kept = lines.slice(0, days), dropped = lines.slice(days);
  const rateOf = (l) => rate ?? Number(l.rate);
  const gross = money(kept.reduce((t, l) => t + Number(l.qty) * rateOf(l), 0));
  const had = money(lines.reduce((t, l) => t + Number(l.discount || 0), 0));
  const asked = given('discount') ? money(num(body.discount, NaN)) : null;
  if (asked !== null && (!Number.isFinite(asked) || asked < 0)) fail(400, 'discount_invalid');
  const discount = asked === null || Math.abs(asked - had) < 0.005 ? money(Math.min(asked ?? had, gross)) : approveDiscount(req, asked, reason, gross, false);
  const was = { days: lines.length, rate: [...new Set(lines.map((l) => Number(l.rate)))], discount: had, amount: money(lines.reduce((t, l) => t + Number(l.amount), 0)), status: c.status };
  for (const l of dropped) insert('bill_items', { bill_id: bid, service_id: l.service_id, description: `Waived — ${l.description}`, category: l.category,
    revenue_head: l.revenue_head, qty: -l.qty, rate: l.rate, gst_pct: l.gst_pct, tax_inclusive: l.tax_inclusive, amount: -l.amount, waiver_of: l.id,
    admission_charge_id: l.admission_charge_id, created_by: req.user.id, created_at: nowIso() });
  // the discount is shared over the days kept by their value; the last day takes what rounding leaves
  let left = discount;
  kept.forEach((l, n) => {
    const g = Number(l.qty) * rateOf(l), share = n === kept.length - 1 ? money(left) : gross > 0 ? money(discount * g / gross) : 0;
    left = money(left - share);
    const d = money(Math.min(Math.max(0, share), g));
    update('bill_items', l.id, { rate: rateOf(l), discount: d, amount: money(g - d),
      ...(Math.abs(d - Number(l.discount || 0)) > 0.005 ? { discount_reason: d > 0 ? reason : null, discount_by: d > 0 ? req.user.id : null } : {}) });
  });
  const ended = dropped.length ? endChargeAfterDays(c, days, reason, req.user.id) : false;
  if (rate !== null && rate !== Number(c.rate)) update('admission_charges', c.id, { rate });
  recalcBill(bid);
  const after = billView(bid);
  if (after.discount > eligibleDiscount(all('SELECT * FROM bill_items WHERE bill_id=?', bid), after) + 0.005) fail(409, 'reduce_discount_before_removing_charge');
  emit(req, { topics: [...TOPICS, 'ipd'], event: 'bill.updated', data: after, action: 'bill.charge.edit', entity: 'bills', entityId: bid,
    detail: { before: { ...pickBill(before), charge: { id: c.id, description: c.description, ...was } },
      after: { ...pickBill(after), charge: { id: c.id, days, rate: rate ?? was.rate, discount, amount: money(gross - discount), waived_days: dropped.length, ended } }, reason, ...lock } });
  return after;
})));

billing.delete('/bills/:id/items/:itemId', requirePerm('billing.edit'), h((req) => tx(() => {
  const bid = +req.params.id;
  const before = get('SELECT * FROM bills WHERE id=?', bid);
  const item = get('SELECT * FROM bill_items WHERE id=? AND bill_id=?', +req.params.itemId, bid);
  if (!item) fail(404, 'item_not_found');
  if(item.admission_charge_id)fail(409,'recurring_charge_use_stop_or_waiver');
  if(get('SELECT id FROM ward_replacement_supply WHERE bill_item_id=?',item.id))fail(409,'replacement_requires_ward_review');
  if (moneyLocksLine(before, item)) fail(409, 'bill_has_collections_use_credit_note');
  const lock = closedDayGuard(req, billDay(before), req.query.reason || req.body?.reason);
  if (item.order_id && get("SELECT 1 FROM orders WHERE id=? AND status IN ('collected','in_progress','reported','verified')", item.order_id)) {
    fail(409, 'service_already_performed');
  }
  const reason = String(req.query.reason || req.body?.reason || '').trim();
  if (!reason) fail(400, 'reason_required');
  if (before.discount > eligibleDiscount(all('SELECT * FROM bill_items WHERE bill_id=? AND id<>?', bid, item.id), before) + 0.005) fail(409, 'reduce_discount_before_removing_charge');
  run('DELETE FROM bill_items WHERE id=? AND bill_id=?', item.id, bid);
  if(item.order_id) {
    const linked=get("SELECT bi.id FROM bill_items bi JOIN bills b ON b.id=bi.bill_id WHERE bi.order_id=? AND b.status<>'cancelled' LIMIT 1",item.order_id);
    update('orders',item.order_id,{billed:linked?1:0,bill_item_id:linked?.id || null});
  }
  recalcBill(bid);
  const view = billView(bid);
  emit(req, { topics: [...TOPICS,'lab','imaging','clinical'], event: 'bill.updated', data: view,
    action: 'bill.item.remove', entity: 'bills', entityId: bid,
    detail: { before: { ...pickBill(before), item }, after: pickBill(view), reason, ...lock } });
  return view;
})));

billing.patch('/bills/:id', requirePerm('billing.create'), h((req) => {
  const id = +req.params.id;
  const patch = {};
  // who pays is never changed here: that is Change payer on the visit, with its checks and its approval queue
  if ('payer_type' in (req.body || {})) fail(400, 'payer_change_use_change_payer');
  for (const k of ['discount', 'discount_reason', 'notes']) if (k in req.body) patch[k] = k === 'discount' ? req.body[k] : short(req.body[k], k === 'notes' ? 1000 : 300);
  const before = get('SELECT * FROM bills WHERE id=?', id);
  if (!before || before.status === 'cancelled') fail(409, 'bill_unavailable');
  const lock = 'discount' in patch ? closedDayGuard(req, billDay(before), patch.discount_reason || req.body.reason) : {};
  if ('discount' in patch) {
    patch.discount = approveDiscount(req, patch.discount, patch.discount_reason || before.discount_reason,
      eligibleDiscount(all('SELECT * FROM bill_items WHERE bill_id=?', id), before), before.bill_type === 'PHARM');
    if (patch.discount < 0) fail(400, 'discount_invalid');
    if (patch.discount > 0 && !String(patch.discount_reason || before.discount_reason || '').trim()) fail(400, 'discount_reason_required');
    if (!can(req.user, 'billing.discount') && !can(req.user, 'payment.authorize')) fail(403, 'forbidden', { need: 'billing.discount' });
    const room = money(before.balance + before.discount);
    if (patch.discount > room + 0.005) fail(400, 'discount_exceeds_balance', { max: room });
  }
  // a discount saved here replaces one that was waiting for approval
  if ('discount' in patch && before.approval_request === 'discount') Object.assign(patch, { approval_request: null, approval_amount: null, approval_reason: null });
  tx(() => {
    update('bills', id, patch);
    recalcBill(id);
  });
  const view = billView(id);
  emit(req, { topics: TOPICS, event: 'bill.updated', data: view,
    action: 'discount' in patch ? 'bill.discount' : 'bill.update', entity: 'bills', entityId: id,
    detail: { before: pickBill(before), after: pickBill(view), reason: patch.discount_reason, ...lock } });
  return view;
}));

billing.post('/bills/:id/cancel', requirePerm('billing.cancel'), h((req) => {
  const id = +req.params.id;
  if (!req.body.reason) fail(400, 'reason_required');
  const before = get('SELECT * FROM bills WHERE id=?', id);
  if (!before || before.status === 'cancelled') fail(409, 'bill_unavailable');
  if (before.paid > 0.005) fail(409, 'refund_before_cancel', { paid: before.paid });
  if(get('SELECT s.id FROM ward_replacement_supply s JOIN bill_items i ON i.id=s.bill_item_id WHERE i.bill_id=?',id))fail(409,'replacement_requires_ward_review');
  const lock = closedDayGuard(req, billDay(before), req.body.reason);
  let restoredStock=[];
  tx(() => {
    for (const s2 of all("SELECT id FROM bill_settlements WHERE bill_id=? AND status<>'cancelled'", id)) {
      cancelSettlement(req, s2.id, `Bill cancelled: ${req.body.reason}`);
    }
    update('bills', id, { status: 'cancelled', cancelled_at: nowIso(), cancel_reason: req.body.reason, cancelled_by: req.user.id });
    restoredStock=restoreCancelledBillStock(id,req.user.id,req.body.reason);
    recalcBill(id);
    run("UPDATE orders SET status='cancelled' WHERE status IN ('awaiting_payment','ordered') AND id IN (SELECT order_id FROM bill_items WHERE bill_id=?)", id);
  });
  const view = billView(id);
  if (view.encounter_id) syncEncounterPayment(view.encounter_id);
  emit(req, { topics: [...TOPICS,'stock','pharmacy','inventory'], event: 'bill.updated', data: view,
    action: 'bill.cancel', entity: 'bills', entityId: id,
    detail: { before: pickBill(before), after: pickBill(view), restored_stock:restoredStock, reason: req.body.reason, ...lock } });
  if(restoredStock.length)emit(req,{topics:['inventory','pharmacy'],event:'stock.changed',data:{bill_id:id,restored:restoredStock}});
  return view;
}));

/* ---------------------------------------------------------------- payments */

/** Collection desk: receive money against an existing bill. */
billing.post('/payments', requirePerm('payment.collect'), h((req) => {
  const b = req.body || {};
  counterFor(req, get('SELECT * FROM bills WHERE id=?', num(b.bill_id)));
  const r = takePayment(req, {
    bill_id: num(b.bill_id), amount: num(b.amount), mode: b.mode || 'cash',
    reference: b.reference, transaction_id: b.transaction_id, remarks: b.remarks,
  });
  const view = billView(r.bill.id);
  emit(req, {
    topics: [...TOPICS, 'display', `patient:${r.bill.patient_id}`,
             r.bill.encounter_id ? `encounter:${r.bill.encounter_id}` : 'billing'],
    event: 'payment.received', data: { payment: r.payment, bill: view },
    action: 'payment.collect', entity: 'payments', entityId: r.payment.id,
    detail: { receipt: r.payment.receipt_no, amount: r.payment.amount, mode: r.payment.mode },
  });
  return { payment: r.payment, bill: view, receipt: receiptView(r.payment.id) };
}));

billing.get('/payments', requirePerm('billing.view'), h((req) => {
  const extra = [], args = [];
  if (req.query.date) { extra.push('pm.pay_date = ?'); args.push(req.query.date); }
  if (req.query.from) { extra.push('pm.pay_date >= ?'); args.push(req.query.from); }
  if (req.query.to) { extra.push('pm.pay_date <= ?'); args.push(req.query.to); }
  if (req.query.mode === 'card') extra.push("pm.mode IN ('card','debit_card','credit_card')"); // the filter's Card covers both
  else if (req.query.mode && req.query.mode !== 'all') { extra.push('pm.mode = ?'); args.push(req.query.mode); }
  if (req.query.counter_id && req.query.counter_id !== 'all') { extra.push('pm.counter_id = ?'); args.push(+req.query.counter_id); }
  if (req.query.user_id) { extra.push('pm.received_by = ?'); args.push(+req.query.user_id); }
  if (req.query.q) { extra.push('(pm.receipt_no LIKE ? OR p.name LIKE ? OR p.uhid LIKE ? OR p.mobile LIKE ? OR pm.bill_id IN (SELECT id FROM bills WHERE bill_no LIKE ?))'); const l = `%${req.query.q}%`; args.push(l, l, l, l, l); }
  // cancelled receipts stay on the ledger when asked for (struck through); totals never count them
  const wAll = extra.length ? `WHERE ${extra.join(' AND ')}` : '';
  extra.push('pm.cancelled = 0');
  const w = `WHERE ${extra.join(' AND ')}`;
  const rows = all(
    `SELECT pm.*, p.uhid, p.name patient_name, b.bill_no, b.bill_type, u.name received_by_name, c.name counter_name,
            cu.name cancelled_by_name
       FROM payments pm JOIN patients p ON p.id=pm.patient_id
       LEFT JOIN bills b ON b.id=pm.bill_id
       LEFT JOIN users u ON u.id=pm.received_by
       LEFT JOIN users cu ON cu.id=pm.cancelled_by
       LEFT JOIN counters c ON c.id=pm.counter_id
       ${req.query.include_cancelled === '1' ? wAll : w} ORDER BY pm.id DESC LIMIT ?`, ...args, Math.min(num(req.query.limit, 300), 1000));
  tagReceiptRows(rows);                     // Advance / Payment / Refund — the word the bill and the prints use
  const byMode = all(
    `SELECT pm.mode, count(*) n, coalesce(sum(pm.amount),0) total FROM payments pm
       JOIN patients p ON p.id=pm.patient_id ${w} GROUP BY pm.mode`, ...args);
  const byCounter = all(
    `SELECT coalesce(c.name,'—') counter, count(*) n, coalesce(sum(pm.amount),0) total
       FROM payments pm JOIN patients p ON p.id=pm.patient_id
       LEFT JOIN counters c ON c.id=pm.counter_id ${w} GROUP BY c.name`, ...args);
  const total = rows.filter((r) => !r.cancelled).reduce((s, r) => s + r.amount, 0);
  return { rows, byMode, byCounter, summary: { count: rows.length, total: money(total) } };
}));

billing.get('/payments/:id/receipt', requireAuth, h((req) => {
  if(!['billing.view','payment.view','payment.collect','finance.view'].some(p=>can(req.user,p)))fail(403,'forbidden');
  return receiptView(+req.params.id);
}));

function receiptView(id) {
  const p = get(
    `SELECT pm.*, pt.uhid, pt.name patient_name, pt.gender, pt.age_years, pt.mobile, pt.address,
            b.bill_no, b.total bill_total, b.balance bill_balance, b.bill_type, b.discount bill_discount, b.discount_reason,
            u.name received_by_name, c.name counter_name, e.encounter_no, e.token_no,
            d.name doctor_name, rf.name referral_name
       FROM payments pm JOIN patients pt ON pt.id=pm.patient_id
       LEFT JOIN referral_sources rf ON rf.id=pt.referral_doctor_id
       LEFT JOIN bills b ON b.id=pm.bill_id
       LEFT JOIN users u ON u.id=pm.received_by
       LEFT JOIN counters c ON c.id=pm.counter_id
       LEFT JOIN encounters e ON e.id=pm.encounter_id
       LEFT JOIN users d ON d.id=coalesce(b.doctor_id,e.doctor_id)
      WHERE pm.id=?`, id);
  if (!p) fail(404, 'receipt_not_found');
  p.items = p.bill_id ? all('SELECT * FROM bill_items WHERE bill_id=?', p.bill_id) : [];
  // a receipt prints on the sheet of the bill it belongs to, with this receipt marked; what it lists is decided below (paid_for)
  p.bill_view = p.bill_id ? billView(p.bill_id) : null;
  p.kind = p.bill_view?.payments.find((x) => x.id === p.id)?.kind || (p.amount < 0 ? 'refund' : 'payment');
  // money taken for particular charges lists those charges and nothing else (null = money against the whole bill)
  p.paid_for = receiptCharges(p, p.bill_view);
  // what else settled the bill: package / free adjustments and payer amounts, and money taken before this receipt
  p.adjustments = p.bill_id ? all("SELECT mode, amount, payer_name, reason FROM bill_settlements WHERE bill_id=? AND status<>'cancelled' AND mode NOT IN ('due','credit')", p.bill_id) : [];
  p.paid_before = p.bill_id ? get('SELECT coalesce(sum(amount),0) v FROM payments WHERE bill_id=? AND cancelled=0 AND id<?', p.bill_id, p.id).v : 0;
  // receipt header only — never gateway secrets
  p.settings = Object.fromEntries(all("SELECT key,value FROM settings WHERE key IN ('hospital_name','address','phone','gstin','hospital_short','campus')").map((r) => [r.key, r.value]));
  return p;
}

billing.post('/payments/:id/cancel', requirePerm('payment.cancel'), h((req) => {
  const payment=get('SELECT bill_id FROM payments WHERE id=?',+req.params.id);
  if(payment?.bill_id)counterFor(req,get('SELECT * FROM bills WHERE id=?',payment.bill_id));
  const lock = closedDayGuard(req, get('SELECT pay_date FROM payments WHERE id=?', +req.params.id)?.pay_date, req.body?.reason);
  const r = cancelPayment(req, +req.params.id, req.body?.reason);
  emit(req, { topics: TOPICS, event: 'payment.cancelled', data: { id: r.payment.id, bill_id: r.payment.bill_id },
    action: 'payment.cancel', entity: 'payments', entityId: r.payment.id,
    detail: { before: r.before, after: r.payment, reason: req.body?.reason, ...lock } });
  return { ok: true, bill: r.bill ? billView(r.bill.id) : null };
}));

/**
 * Roll back a bill's payment status in one step: every receipt and every due / free / payer entry on it is cancelled
 * with one reason, so the bill is pending again and its lines can be corrected. All or nothing.
 */
billing.post('/bills/:id/rollback-payments', requirePerm('payment.cancel'), h((req) => {
  const reason = String(req.body?.reason || '').trim();
  if (!reason) fail(400, 'reason_required');
  const bill = get('SELECT * FROM bills WHERE id=?', +req.params.id) || fail(404, 'bill_not_found');
  if (bill.status === 'cancelled') fail(409, 'bill_cancelled');
  counterFor(req, bill);
  const pays = all('SELECT * FROM payments WHERE bill_id=? AND cancelled=0 ORDER BY id', bill.id);
  const sets = all("SELECT * FROM bill_settlements WHERE bill_id=? AND status<>'cancelled' ORDER BY id", bill.id);
  if (!pays.length && !sets.length) fail(409, 'nothing_to_roll_back');
  if (pays.some((p) => Number(p.amount) < 0)) fail(409, 'refund_before_cancel', { hint: 'This bill has a refund; cancel the refund or handle it as a credit note.' });
  if (sets.length && !can(req.user, 'payment.authorize')) fail(403, 'forbidden', { need: 'payment.authorize' });
  const received = sets.find((x) => Number(x.settled_amount) > 0);
  if (received) fail(409, 'settlement_has_receipts', { settlement_no: received.settlement_no });
  const before = pickBill(billView(bill.id));
  const locks = pays.map((p) => closedDayGuard(req, p.pay_date, reason)).filter((x) => x.post_close_edit);
  tx(() => {
    for (const p of pays) cancelPayment(req, p.id, `Payment rolled back: ${reason}`);
    for (const x of sets) cancelSettlement(req, x.id, `Payment rolled back: ${reason}`);
  });
  const view = billView(bill.id);
  emit(req, { topics: TOPICS, event: 'bill.payments_rolled_back', data: view,
    action: 'bill.payment_rollback', entity: 'bills', entityId: bill.id,
    detail: { before, after: pickBill(view), reason, receipts: pays.map((p) => ({ receipt_no: p.receipt_no, mode: p.mode, amount: p.amount })),
      settlements: sets.map((x) => ({ settlement_no: x.settlement_no, mode: x.mode, amount: x.amount })), ...(locks[0] || {}) } });
  return { ok: true, receipts: pays.length, settlements: sets.length, bill: view };
}));

/* ----------------------------------------------------------------- refunds */

billing.post('/refunds', requirePerm('payment.collect'), h((req) => {
  const b = req.body || {};
  const bill = get('SELECT * FROM bills WHERE id=?', num(b.bill_id));
  if (!bill) fail(404, 'bill_not_found');
  // Returning an unused deposit is a desk task; refunding a charge (credit note) needs refund rights.
  const excess = !!b.excess;
  if (excess && !(bill.balance < -0.005 && num(b.amount) <= -bill.balance + 0.005)) fail(400, 'no_excess_to_refund', { excess: Math.max(0, -bill.balance) });
  if (!excess && !can(req.user, 'payment.refund')) fail(403, 'forbidden', { need: 'payment.refund' });
  counterFor(req, bill);
  const r = refund(req, { bill_id: bill.id, amount: num(b.amount), mode: b.mode || 'cash',
    reason: b.reason || (excess ? 'Unused advance returned' : ''), bill_item_id: b.bill_item_id, noCreditNote: excess });
  const view = billView(r.bill.id);
  emit(req, { topics: TOPICS, event: 'refund.created', data: view,
    action: 'refund.create', entity: 'refunds', entityId: r.refund.id,
    detail: { before: pickBill(r.before), after: pickBill(view), amount: r.refund.amount, reason: b.reason } });
  return view;
}));

billing.get('/refunds', requireAnyPerm('payment.view', 'payment.refund', 'finance.view'), h((req) => all(
  `SELECT r.*, p.name patient_name, p.uhid, b.bill_no, u.name created_by_name
     FROM refunds r JOIN patients p ON p.id=r.patient_id
     LEFT JOIN bills b ON b.id=r.bill_id LEFT JOIN users u ON u.id=r.created_by
    ORDER BY r.id DESC LIMIT 200`)));

/* -------------------------------------------------- OP fee collection desk */

/**
 * The OP collection view. This is the SAME engine as /payments — a reception-facing
 * projection of outstanding consultation bills, not a separate payments store.
 */
billing.get('/collection/op', requireAnyPerm('op.collect', 'payment.collect', 'payment.view', 'finance.view'), h((req) => {
  const date = req.query.date || today();
  const q = req.query.q ? `%${req.query.q}%` : null;
  const extra = ["b.status IN ('unpaid','partial')", "b.bill_type IN ('OP','LAB','IMAGING','PKG')"];
  const args = [];
  if (!req.query.all_dates) { extra.push('b.bill_date = ?'); args.push(date); }
  if (q) { extra.push('(b.bill_no LIKE ? OR p.name LIKE ? OR p.uhid LIKE ? OR p.mobile LIKE ? OR cast(e.token_no as text)=?)');
    args.push(q, q, q, q, String(req.query.q)); }
  if (req.query.counter_id && req.query.counter_id !== 'all') { extra.push('b.counter_id = ?'); args.push(+req.query.counter_id); }
  const rows = all(
    `SELECT b.*, p.uhid, p.name patient_name, p.mobile, p.gender, p.age_years, p.vip,
            e.token_no, e.encounter_no, e.stage, e.payment_status, e.visit_type,
            d.name doctor_name, dep.name dept_name, c.name counter_name,
            (SELECT group_concat(description, ' · ') FROM bill_items i WHERE i.bill_id=b.id) AS item_summary
       FROM bills b JOIN patients p ON p.id=b.patient_id
       LEFT JOIN encounters e ON e.id=b.encounter_id
       LEFT JOIN users d ON d.id=coalesce(b.doctor_id,e.doctor_id)
       LEFT JOIN departments dep ON dep.id=e.department_id
       LEFT JOIN counters c ON c.id=b.counter_id
      WHERE ${extra.join(' AND ')}
      ORDER BY e.token_no IS NULL, e.token_no, b.id DESC LIMIT 300`, ...args);

  const paid = get(
    `SELECT coalesce(sum(amount),0) total, count(*) n FROM payments WHERE pay_date=? AND cancelled=0`, date);
  const byMode = all(
    `SELECT mode, coalesce(sum(amount),0) total, count(*) n FROM payments
      WHERE pay_date=? AND cancelled=0 GROUP BY mode`, date);
  const byCounter = all(
    `SELECT coalesce(c.name,'Unassigned') counter, c.id counter_id, coalesce(sum(pm.amount),0) total, count(*) n
       FROM payments pm LEFT JOIN counters c ON c.id=pm.counter_id
      WHERE pm.pay_date=? AND pm.cancelled=0 GROUP BY c.id`, date);
  return {
    date, rows,
    summary: {
      collected_today: money(paid.total), receipts_today: paid.n,
      pending_count: rows.length,
      pending_amount: money(rows.reduce((s, r) => s + r.balance, 0)),
      cash: money(byMode.find((m) => m.mode === 'cash')?.total || 0),
      digital: money(byMode.filter((m) => m.mode !== 'cash').reduce((s, m) => s + m.total, 0)),
      free_visits: one("SELECT count(*) FROM encounters WHERE visit_date=? AND payment_status='free'", date) || 0,
    },
    byMode, byCounter,
  };
}));

/* -------------------------------------------------- counter reconciliation */

billing.get('/counters/sessions', requireAnyPerm('finance.counter', 'finance.view', 'payment.collect'), h((req) => {
  const date = req.query.date || today();
  const rows = all(
    `SELECT s.*, c.name counter_name, c.code counter_code, u.name user_name,
            (SELECT coalesce(sum(amount),0) FROM payments p WHERE p.session_id=s.id AND p.cancelled=0) system_total,
            (SELECT coalesce(sum(amount),0) FROM payments p WHERE p.session_id=s.id AND p.cancelled=0 AND p.mode='cash') system_cash,
            (SELECT count(*) FROM payments p WHERE p.session_id=s.id AND p.cancelled=0) receipts
       FROM counter_sessions s JOIN counters c ON c.id=s.counter_id JOIN users u ON u.id=s.user_id
      WHERE date(s.opened_at)=? ORDER BY s.id DESC`, date);
  // sessions that predate payments still show desk totals for the date
  const deskTotals = all(
    `SELECT c.id counter_id, c.name counter_name,
            coalesce(sum(CASE WHEN p.mode='cash' THEN p.amount END),0) cash,
            coalesce(sum(CASE WHEN p.mode<>'cash' THEN p.amount END),0) digital,
            coalesce(sum(p.amount),0) total, count(p.id) receipts
       FROM counters c LEFT JOIN payments p ON p.counter_id=c.id AND p.pay_date=? AND p.cancelled=0
      GROUP BY c.id ORDER BY c.id`, date);
  return { date, rows, deskTotals };
}));

billing.post('/counters/sessions', requirePerm('finance.counter'), h((req) => {
  const counter = get('SELECT id FROM counters WHERE id=?', num(req.body?.counter_id));
  if (!counter) fail(400, 'counter_required');
  const opening = money(num(req.body?.opening_cash, 0));
  if (!Number.isFinite(opening) || opening < 0 || opening > 1e8) fail(400, 'amount_invalid');
  const id = insert('counter_sessions', {
    counter_id: counter.id, user_id: req.user.id,
    opening_cash: opening, status: 'open',
  });
  emit(req, { topics: ['finance'], event: 'counter.opened', data: { id },
    action: 'counter.open', entity: 'counter_sessions', entityId: id, detail: req.body });
  return get('SELECT * FROM counter_sessions WHERE id=?', id);
}));

billing.post('/counters/sessions/:id/close', requirePerm('finance.counter'), h((req) => {
  const id = +req.params.id;
  const s = get('SELECT * FROM counter_sessions WHERE id=?', id);
  if (!s) fail(404, 'session_not_found');
  const systemCash = one(
    `SELECT coalesce(sum(amount),0) FROM payments WHERE session_id=? AND cancelled=0 AND mode='cash'`, id) || 0;
  const counted = money(num(req.body?.counted_cash, 0));
  if (!Number.isFinite(counted) || counted < 0 || counted > 1e9) fail(400, 'amount_invalid');
  const expected = money(systemCash + s.opening_cash);
  update('counter_sessions', id, {
    closed_at: nowIso(), counted_cash: counted,
    declared_cash: expected, variance: money(counted - expected),
    status: Math.abs(counted - expected) > 1 ? 'disputed' : 'closed',
    remarks: req.body.remarks,
  });
  const row = get('SELECT * FROM counter_sessions WHERE id=?', id);
  emit(req, { topics: ['finance', 'dashboard'], event: 'counter.closed', data: row,
    action: 'counter.close', entity: 'counter_sessions', entityId: id, detail: row });
  return row;
}));

/* ------------------------------------------------------- package utilisation */

/** Live package position for a visit, admission or patient: covered / excess / excluded, allowances, what is owed. */
billing.get('/package-usage', requireAuth, h((req) => {
  if (!can(req.user, 'billing.view') && !can(req.user, 'ipd.view') && !can(req.user, 'pharmacy.view') && !can(req.user, 'insurance.view')) fail(403, 'forbidden');
  const a = activeAssignment({ admissionId: num(req.query.admission_id, null), encounterId: num(req.query.encounter_id, null), patientId: num(req.query.patient_id, null) })
    || (req.query.assignment_id ? get('SELECT * FROM package_assignments WHERE id=?', num(req.query.assignment_id)) : null);
  return a ? packageUsage(a) : null;
}));

/** Packages bought for visits and stays, with their live position. */
billing.get('/package-assignments', requireAuth, h((req) => {
  if (!can(req.user, 'billing.view') && !can(req.user, 'ipd.view') && !can(req.user, 'insurance.view')) fail(403, 'forbidden');
  const status = ['active', 'closed', 'cancelled'].includes(req.query.status) ? req.query.status : 'active';
  return all(`SELECT pa.*, p.uhid, p.name patient_name, k.name package_name, a.ip_no, e.encounter_no
      FROM package_assignments pa JOIN patients p ON p.id=pa.patient_id JOIN packages k ON k.id=pa.package_id
      LEFT JOIN admissions a ON a.id=pa.admission_id LEFT JOIN encounters e ON e.id=pa.encounter_id
     WHERE pa.status=? ORDER BY pa.id DESC LIMIT 200`, status)
    .map((r) => { const u = packageUsage(r); return Object.assign(r, { covered: u.covered, excess: u.excess, excluded: u.excluded, patient_owes: u.patient_owes, margin: u.margin, adjustment_posted: u.adjustment_posted }); });
}));

/** Post the package adjustments now (also adjusts a running IP bill; it is reconciled again at discharge). */
billing.post('/package-assignments/:id/reconcile', requireAuth, h((req) => tx(() => {
  if (!can(req.user, 'payment.authorize') && !can(req.user, 'ipd.manage')) fail(403, 'forbidden', { need: 'payment.authorize' });
  const a = get('SELECT * FROM package_assignments WHERE id=?', +req.params.id) || fail(404, 'package_assignment_not_found');
  if (a.status !== 'active') fail(409, 'package_not_active');
  const u = applyPackage(req, a, { final: true });
  emit(req, { topics: [...TOPICS, 'ipd'], event: 'bill.updated', data: { id: a.bill_id }, action: 'package.reconcile', entity: 'package_assignments', entityId: a.id,
    detail: { before: null, after: { covered: u.covered, excess: u.excess, excluded: u.excluded, adjustment: u.adjustment_posted }, reason: 'Package reconciled' } });
  return u;
})));

/** Take a package off a visit / admission: adjustments are reversed and the package charge is waived (nothing paid on it). */
billing.post('/package-assignments/:id/cancel', requireAuth, h((req) => tx(() => {
  if (!can(req.user, 'payment.authorize')) fail(403, 'forbidden', { need: 'payment.authorize' });
  const reason = String(req.body?.reason || '').trim();
  if (!reason) fail(400, 'reason_required');
  const a = get('SELECT * FROM package_assignments WHERE id=?', +req.params.id) || fail(404, 'package_assignment_not_found');
  if (a.status !== 'active') fail(409, 'package_not_active');
  for (const s of all(`SELECT id FROM bill_settlements WHERE status<>'cancelled' AND payer_name='Package adjustment' AND reference=?`, `PKGA-${a.id}`)) cancelSettlement(req, s.id, `Package removed: ${reason}`);
  const line = a.bill_id ? get("SELECT * FROM bill_items WHERE bill_id=? AND category='package' AND amount>0 AND waiver_of IS NULL AND NOT EXISTS (SELECT 1 FROM bill_items w WHERE w.waiver_of=bill_items.id) ORDER BY id DESC LIMIT 1", a.bill_id) : null;
  if (line) {
    const bill = get('SELECT * FROM bills WHERE id=?', a.bill_id);
    if (bill.bill_type === 'PKG' && bill.paid > 0.005) fail(409, 'package_paid_refund_first');
    insert('bill_items', { bill_id: a.bill_id, service_id: null, description: `Waived — ${line.description}`, category: 'package', revenue_head: line.revenue_head,
      qty: -line.qty, rate: line.rate, amount: -line.amount, waiver_of: line.id, created_by: req.user.id, created_at: nowIso() });
    recalcBill(a.bill_id);
  }
  update('package_assignments', a.id, { status: 'cancelled', closed_at: nowIso(), cancel_reason: reason });
  if (a.bill_id) update('bills', a.bill_id, { package_id: null });
  emit(req, { topics: [...TOPICS, 'ipd'], event: 'bill.updated', data: { id: a.bill_id }, action: 'package.cancel', entity: 'package_assignments', entityId: a.id,
    detail: { before: { status: 'active' }, after: { status: 'cancelled' }, reason } });
  return { ok: true };
})));

/* ---------------------------------------------------------------- packages */

const PACKAGE_READERS = ['billing.view', 'billing.create', 'payment.collect', 'op.register', 'ipd.view', 'insurance.view', 'pharmacy.view', 'finance.view', 'admin.view', 'tariff.write'];
billing.get('/packages', requireAnyPerm(...PACKAGE_READERS), h(() => all(
  `SELECT pk.*, (SELECT name FROM packages WHERE id=pk.hospital_package_id) hospital_package_name, py.name payer_name, py.payer_type, (SELECT count(*) FROM package_items i WHERE i.package_id=pk.id) item_count,
          (SELECT coalesce(sum(s.price*i.qty),0) FROM package_items i JOIN services s ON s.id=i.service_id
            WHERE i.package_id=pk.id) list_value
     FROM packages pk LEFT JOIN payers py ON py.id=pk.payer_id ORDER BY pk.payer_id IS NOT NULL, py.name, pk.category, pk.name`)));

billing.get('/packages/:id', requireAnyPerm(...PACKAGE_READERS), h((req) => {
  const p = get('SELECT * FROM packages WHERE id=?', +req.params.id);
  if (!p) fail(404, 'package_not_found');
  p.items = all(`SELECT i.*, s.name, s.code, s.price, s.category FROM package_items i
                   JOIN services s ON s.id=i.service_id WHERE i.package_id=?`, p.id);
  return p;
}));

billing.post('/packages', requirePerm('tariff.write'), h((req) => {
  const b = req.body || {};
  if (!String(b.name || '').trim() || !String(b.code || '').trim()) fail(400, 'name_and_code_required');
  if (get('SELECT id FROM packages WHERE code=?', String(b.code).trim())) fail(409, 'package_code_exists');
  for (const k of ['price', 'mrp']) if (b[k] !== undefined && b[k] !== null && b[k] !== '' && (!Number.isFinite(Number(b[k])) || Number(b[k]) < 0 || Number(b[k]) > 1e8)) fail(400, 'price_invalid');
  for (const it of b.items || []) if (!get('SELECT id FROM services WHERE id=?', num(it?.service_id)) || !(num(it?.qty, 1) > 0)) fail(400, 'package_item_invalid');
  const id = insert('packages', {
    code: b.code, name: b.name, category: b.category, price: money(num(b.price)),
    mrp: money(num(b.mrp)), validity_days: num(b.validity_days, 30), description: b.description,
  });
  for (const it of b.items || []) insert('package_items', { package_id: id, service_id: num(it.service_id), qty: num(it.qty, 1) });
  emit(req, { topics: ['admin'], event: 'package.created', data: { id },
    action: 'package.create', entity: 'packages', entityId: id, detail: b });
  return get('SELECT * FROM packages WHERE id=?', id);
}));

/* ------------------------------------------------------------------ tariff */

billing.get('/services', requireAuth, h((req) => {
  const w = where({ 'category = ?': req.query.category, 'department_id = ?': req.query.department_id });
  const q = req.query.q ? `%${req.query.q}%` : null;
  const extra = q ? [(w.sql ? 'AND' : 'WHERE') + ' (name LIKE ? OR code LIKE ?)'] : [];
  return all(
    `SELECT s.*, d.name dept_name FROM services s LEFT JOIN departments d ON d.id=s.department_id
      ${w.sql} ${extra.join('')} ORDER BY s.category, s.name`,
    ...w.args, ...(q ? [q, q] : []));
}));

function validateTariff(b) {
  for (const k of ['description', 'lab_section']) if (k in b) {
    if (typeof b[k] !== 'string' || b[k].length > (k === 'description' ? 5000 : 100)) fail(400, k + '_invalid');
    b[k] = b[k].trim();
  }
  for (const k of ['price', 'gst_pct', 'tat_minutes']) if (k in b && b[k] !== null && b[k] !== undefined) {
    const v = Number(b[k]);
    if (b[k] === '' || !Number.isFinite(v) || v < 0 || (k === 'gst_pct' && v > 100) || (k === 'tat_minutes' && !Number.isInteger(v))) fail(400, k + '_invalid');
    b[k] = k === 'price' ? money(v) : v;
  }
  if ('category' in b && !['consultation','lab','imaging','procedure','emergency','ipd','bed','package','other'].includes(b.category)) fail(400, 'category_invalid');
  if ('billing_unit' in b && !['day','hour','once'].includes(b.billing_unit)) fail(400, 'billing_unit_invalid');
  if ('ward_kinds' in b && String(b.ward_kinds || '').split(',').filter(Boolean).some((k) => !['general','semi_private','private','special','deluxe','icu','nicu','picu','hdu','labour','postop','er_obs','ot'].includes(k))) fail(400, 'ward_kinds_invalid');
  for (const k of ['name','code']) if (k in b && !String(b[k] ?? '').trim()) fail(400, k + '_required');
  // MRI is not offered by this hospital; old MRI services stay inactive for the record
  if (/\bMRI\b/i.test(`${b.name || ''} ${b.code || ''}`) && (b.category === 'imaging' || b.active === true || b.active === 1 || b.active === '1')) fail(400, 'mri_not_offered');
  if (b.department_id && !get('SELECT id FROM departments WHERE id=?', b.department_id)) fail(400, 'department_invalid');
}

billing.post('/services', requireAuth, h((req) => {
  const b = req.body || {};
  if (!can(req.user, 'tariff.write')) {
    if (req.user.role !== 'lab_admin' || !can(req.user, 'staff.manage') || !can(req.user, 'lab.verify')) fail(403, 'forbidden');
    if (b.category !== 'lab' || (b.billing_unit && b.billing_unit !== 'once') || b.ipd_default || b.ward_kinds) fail(403, 'lab_services_only');
    if (b.department_id && !get("SELECT id FROM departments WHERE id=? AND code='LAB' AND active=1", b.department_id)) fail(403, 'lab_department_required');
  }
  if (!String(b.name ?? '').trim() || !String(b.code ?? '').trim()) fail(400, 'name_and_code_required');
  if (!b.category) fail(400, 'category_invalid');
  validateTariff(b);
  if (get('SELECT id FROM services WHERE code=?', b.code)) fail(409, 'service_code_exists');
  // Result fields created with the test: `parameters` (a whole profile) or the older single `initial_parameter`.
  const rawParams = Array.isArray(b.parameters) ? b.parameters : b.initial_parameter ? [b.initial_parameter] : [];
  const params = [];
  if (rawParams.length) {
    if (!can(req.user, 'admin.write') && !(can(req.user, 'staff.manage') && can(req.user, 'lab.verify'))) fail(403, 'lab_incharge_required');
    if (b.category !== 'lab') fail(400, 'lab_service_required');
    if (rawParams.length > 80) fail(400, 'too_many_parameters');
    const names = new Set();
    for (const p of rawParams) {
      if (!p || typeof p !== 'object' || !String(p.name || '').trim() || !['numeric', 'text', 'heading'].includes(p.result_type || 'numeric')) fail(400, 'parameter_invalid');
      const name = String(p.name).trim().slice(0, 120);
      if (names.has(name.toLowerCase())) fail(400, 'parameter_duplicate');
      names.add(name.toLowerCase());
      const row = { name, result_type: p.result_type || 'numeric', unit: String(p.unit || '').trim().slice(0, 40), ref_text: String(p.ref_text || '').trim().slice(0, 300),
        method: String(p.method || '').trim().slice(0, 120), seq: params.length + 1 };
      for (const k of ['ref_low', 'ref_high', 'crit_low', 'crit_high']) if (p[k] !== undefined && p[k] !== null && p[k] !== '') {
        if (!Number.isFinite(Number(p[k]))) fail(400, 'range_invalid');
        row[k] = Number(p[k]);
      }
      if (row.ref_low != null && row.ref_high != null && row.ref_low > row.ref_high) fail(400, 'range_invalid');
      params.push(row);
    }
  }
  for (const k of ['report_comment', 'report_comment_title']) if (k in b && (typeof b[k] !== 'string' || b[k].length > (k === 'report_comment' ? 10000 : 80))) fail(400, k + '_invalid');
  return tx(() => {
  const id = insert('services', {
    code: b.code, name: b.name, category: b.category, department_id: b.department_id || null,
    price: money(num(b.price)), gst_pct: num(b.gst_pct, 0), tat_minutes: num(b.tat_minutes, null),
    sample_type: b.sample_type, billing_unit: b.billing_unit || 'once', ipd_default: b.ipd_default ? 1 : 0, ward_kinds: b.ward_kinds || null,
    description: b.description ?? '', lab_section: b.lab_section ?? '',
    report_comment: String(b.report_comment ?? '').trim(), report_comment_title: String(b.report_comment_title ?? '').trim() || 'Interpretation',
  });
  for (const p of params) insert('lab_params', { ...p, service_id: id });
  emit(req, { topics: ['admin', 'lab'], event: 'service.created', data: get('SELECT * FROM services WHERE id=?', id),
    action: 'service.create', entity: 'services', entityId: id, detail: { after: { ...b, parameters: params.length } } });
  return get('SELECT * FROM services WHERE id=?', id);
  });
}));

billing.patch('/services/:id', requirePerm('tariff.write'), h((req) => {
  const id = +req.params.id;
  const before = get('SELECT * FROM services WHERE id=?', id);
  if (!before) fail(404, 'service_not_found');
  // two logins with this tariff line open: what the other saved meanwhile is kept (edit-merge.js)
  mergeEdit(req, before, { entity: 'services', entityId: id, action: ['service.update', 'lab.test.info'], labels: { gst_pct: 'GST %', tat_minutes: 'Turnaround (minutes)', department_id: 'Department', ipd_default: 'Charged by default on a stay', ward_kinds: 'Wards' },
    words: (k, v) => (k === 'department_id' && v ? get('SELECT name FROM departments WHERE id=?', +v)?.name : ['active', 'ipd_default'].includes(k) ? ([1, '1', true, 'true'].includes(v) ? 'Yes' : 'No') : null),
    fields: ['name', 'price', 'gst_pct', 'active', 'tat_minutes', 'sample_type', 'category', 'department_id', 'billing_unit', 'ipd_default', 'ward_kinds', 'description', 'lab_section'] });
  validateTariff(req.body);
  if ('active' in req.body && [true, 1, '1'].includes(req.body.active) && before.category === 'imaging' && /\bMRI\b/i.test(`${before.name} ${before.code}`)) fail(400, 'mri_not_offered');
  const patch = {};
  for (const k of ['name', 'price', 'gst_pct', 'active', 'tat_minutes', 'sample_type', 'category', 'department_id', 'billing_unit', 'ipd_default', 'ward_kinds', 'description', 'lab_section']) if (k in req.body) patch[k] = req.body[k] === '' && k === 'ward_kinds' ? null : req.body[k];
  patch.updated_at = nowIso();
  update('services', id, patch);
  const row = get('SELECT * FROM services WHERE id=?', id);
  emit(req, { topics: ['admin', 'billing'], event: 'service.updated', data: row,
    action: 'service.update', entity: 'services', entityId: id, detail: { before, after: row } });
  return row;
}));
