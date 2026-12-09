/**
 * Visiting (outside) doctors and their share of what their work earns.
 *
 *   visiting doctor (master: share % or fixed per case, per-procedure rates, TDS %)
 *     → attributed charges (OT surgeon / anaesthetist fee lines, or any bill line assigned at the desk)
 *     → share earned on money actually collected for that bill: patient receipts + payer money received,
 *       less refunds (a refund claws the share back); payer-billed but unpaid amounts earn nothing yet
 *     → statement: accrues the earned share not yet accrued (Dr Visiting doctor fees, Cr Visiting doctors payable)
 *     → payout: Dr payable, Cr cash / bank (net) and TDS payable; the payable ledger reconciles to the books.
 */
import { Router } from 'express';
import { requireAuth, can } from '../auth.js';
import { mergeEdit } from '../edit-merge.js';
import { h, fail, all, get, one, insert, update, run, num, money, nowIso, today, tx, emit, settingInt } from '../lib.js';
import { postVoucher, MONEY_MODES, accountBalance } from '../accounting.js';
import { feeSnapshot, PROFESSIONAL_CATEGORIES } from '../doctor-fees.js';
import { eligibleDiscount } from '../discount-policy.js';

export const visiting = Router();
const r2 = (v) => Math.round((+v + Number.EPSILON) * 100) / 100;
const canView = (u) => can(u, 'finance.view') || can(u, 'admin.view') || can(u, 'billing.view') || can(u, 'ot.schedule');
const canEdit = (u) => can(u, 'admin.write') || can(u, 'finance.write');
const canPay = (u) => can(u, 'finance.write') || can(u, 'admin.write');
const FIELDS = ['name', 'speciality', 'qualification', 'reg_no', 'mobile', 'email', 'pan', 'bank_details', 'share_type', 'share_value', 'tds_pct', 'active', 'notes', 'hospital', 'doctor_type', 'schedule', 'consultation_fee', 'procedure_fee', 'session_fee', 'day_fee', 'settlement_terms', 'agreement_reference'];

/** Share of one line under the doctor's rules (before collection). */
function lineShare(doc, line) {
  const rate = line.service_id ? get('SELECT * FROM visiting_doctor_rates WHERE doctor_id=? AND service_id=?', doc.id, line.service_id) : null;
  const type = line.visiting_fee_type || rate?.share_type || doc.share_type, value = Number(line.visiting_fee_value ?? rate?.share_value ?? doc.share_value) || 0;
  return { type, value, full: r2(type === 'fixed' ? value * Math.max(1, line.qty || 1) : (line.base * value) / 100) };
}

/** Collected part of a bill: receipts (refunds included) plus payer money received, as a fraction of the bill. */
function collectedFraction(bill) {
  // a refund's credit note lowers the total; add it back so the refund lowers the collected share instead
  const credited = -(one("SELECT coalesce(sum(amount),0) FROM bill_items WHERE bill_id=? AND category='refund'", bill.id) || 0);
  const billed = bill.total + credited;
  if (!(billed > 0)) return 0;
  const payer = one(`SELECT coalesce(sum(settled_amount),0) FROM bill_settlements WHERE bill_id=? AND status<>'cancelled' AND mode NOT IN ('free','due')`, bill.id) || 0;
  return Math.max(0, Math.min(1, (bill.paid + payer) / billed));
}

/** Every attributed line with what it has earned so far. */
export function doctorLedger(docId) {
  const doc = get('SELECT * FROM visiting_doctors WHERE id=?', docId);
  if (!doc) return null;
  const lines = all(`SELECT i.id, i.bill_id, i.service_id, i.description, i.qty, i.amount, i.visiting_role, i.visiting_fee_type, i.visiting_fee_value, i.visiting_agreement, i.created_at service_date,
      b.bill_no, b.bill_date, b.bill_type, b.status bill_status, p.id patient_id, p.name patient, p.uhid,
      (SELECT ip_no FROM admissions WHERE encounter_id=b.encounter_id ORDER BY id DESC LIMIT 1) ip_no,
      (SELECT coalesce(sum(-w.amount),0) FROM bill_items w WHERE w.waiver_of=i.id) waived
    FROM bill_items i JOIN bills b ON b.id=i.bill_id JOIN patients p ON p.id=b.patient_id
    WHERE i.visiting_doctor_id=? AND i.waiver_of IS NULL AND i.amount>0 ORDER BY b.bill_date DESC, i.id DESC`, doc.id).map((l) => {
    const bill = get('SELECT * FROM bills WHERE id=?', l.bill_id);
    const eligible = eligibleDiscount(all('SELECT * FROM bill_items WHERE bill_id=?', l.bill_id), bill);
    const billDiscount = eligible > 0 ? r2(bill.discount * Math.max(0,l.amount-l.waived)/eligible) : 0;
    const base = l.bill_status === 'cancelled' ? 0 : r2(Math.max(0,l.amount - l.waived - billDiscount));
    const s = lineShare(doc, { ...l, base });
    const fraction = l.bill_status === 'cancelled' ? 0 : collectedFraction(bill);
    return { ...l, base, rule: s.type === 'fixed' ? `₹${s.value} per case` : `${s.value}%`, share_full: base > 0 ? s.full : 0, collected_pct: Math.round(fraction * 100), earned: base > 0 ? r2(s.full * fraction) : 0 };
  });
  const adjustments = all('SELECT a.*,u.name approved_by_name FROM visiting_fee_adjustments a JOIN users u ON u.id=a.approved_by WHERE a.doctor_id=? ORDER BY a.id DESC',doc.id);
  const adjustment_total = r2(adjustments.reduce((s,a)=>s+a.amount,0));
  const earned = r2(lines.reduce((s, l) => s + l.earned, 0)+adjustment_total);
  const accrued = r2(one('SELECT coalesce(sum(accrual),0) FROM visiting_statements WHERE doctor_id=?', doc.id) || 0);
  const paid = r2(one("SELECT coalesce(sum(gross),0) FROM visiting_payouts WHERE doctor_id=? AND status='paid'", doc.id) || 0);
  return { doctor: doc, lines, earned, accrued, adjustments, adjustment_total, not_yet_accrued: r2(earned - accrued), paid, payable: r2(accrued - paid),
    statements: all('SELECT s.*, u.name by_name FROM visiting_statements s LEFT JOIN users u ON u.id=s.created_by WHERE s.doctor_id=? ORDER BY s.id DESC', doc.id),
    payouts: all('SELECT p.*, u.name by_name FROM visiting_payouts p LEFT JOIN users u ON u.id=p.paid_by WHERE p.doctor_id=? ORDER BY p.id DESC', doc.id) };
}

function clean(b, partial) {
  const row = {};
  for (const k of FIELDS) if (k in b) row[k] = typeof b[k] === 'string' ? b[k].trim() || null : b[k];
  if (!partial || 'name' in row) if (!row.name) fail(400, 'name_required');
  if ('share_type' in row && !['percent', 'fixed'].includes(row.share_type)) fail(400, 'share_type_invalid');
  if ('share_value' in row) { row.share_value = Number(row.share_value); if (!(row.share_value >= 0) || (row.share_type === 'percent' && row.share_value > 100)) fail(400, 'share_value_invalid'); }
  if ('tds_pct' in row) { row.tds_pct = Number(row.tds_pct || 0); if (!(row.tds_pct >= 0 && row.tds_pct <= 30)) fail(400, 'tds_invalid'); }
  if ('active' in row) row.active = row.active ? 1 : 0;
  if ('doctor_type' in row && !['inhouse','visiting','external'].includes(row.doctor_type)) fail(400, 'doctor_type_invalid');
  for (const k of ['consultation_fee','procedure_fee','session_fee','day_fee']) if (k in row) { row[k] = Number(row[k] || 0); if (!Number.isFinite(row[k]) || row[k] < 0) fail(400, 'fee_invalid'); }
  return row;
}
function saveRates(id, rates) {
  if (!Array.isArray(rates)) return;
  run('DELETE FROM visiting_doctor_rates WHERE doctor_id=?', id);
  for (const r of rates) {
    if (!get('SELECT 1 FROM services WHERE id=?', num(r.service_id))) fail(400, 'service_not_found');
    if (!['percent', 'fixed'].includes(r.share_type)) fail(400, 'share_type_invalid');
    if (!Number.isFinite(Number(r.share_value)) || Number(r.share_value) < 0 || (r.share_type === 'percent' && Number(r.share_value) > 100)) fail(400, 'share_value_invalid');
    if (!PROFESSIONAL_CATEGORIES.includes(get('SELECT category FROM services WHERE id=?', num(r.service_id)).category)) fail(400, 'professional_service_required');
    insert('visiting_doctor_rates', { doctor_id: id, service_id: num(r.service_id), share_type: r.share_type, share_value: Number(r.share_value) || 0 });
  }
}

visiting.get('/visiting-doctors', requireAuth, h((req) => {
  if (!canView(req.user)) fail(403, 'forbidden');
  const rows = all(`SELECT * FROM visiting_doctors ${req.query.active ? 'WHERE active=1' : ''} ORDER BY active DESC, name`);
  // the OT desk and billing only need to pick a doctor; shares, PAN and bank details stay with finance / admin
  if (!can(req.user, 'finance.view') && !can(req.user, 'admin.view')) return rows.map(({ id, name, speciality, active }) => ({ id, name, speciality, active }));
  return rows.map((d) => { const l = can(req.user, 'finance.view') || can(req.user, 'admin.view') ? doctorLedger(d.id) : null;
    return Object.assign(d, l ? { earned: l.earned, accrued: l.accrued, paid: l.paid, payable: l.payable, not_yet_accrued: l.not_yet_accrued, cases: l.lines.length } : {},
      { rates: all('SELECT r.*, s.name service_name FROM visiting_doctor_rates r JOIN services s ON s.id=r.service_id WHERE r.doctor_id=?', d.id) }); });
}));

visiting.post('/visiting-doctors', requireAuth, h((req) => tx(() => {
  if (!canEdit(req.user)) fail(403, 'forbidden', { need: 'finance.write' });
  const row = clean(req.body || {}, false);
  const id = insert('visiting_doctors', { share_type: 'percent', share_value: 0, tds_pct: 10, active: 1, ...row, created_by: req.user.id, created_at: nowIso() });
  saveRates(id, req.body?.rates);
  emit(req, { topics: ['admin', 'finance'], event: 'master.created', data: { id }, action: 'visiting_doctor.create', entity: 'visiting_doctors', entityId: id, detail: { before: null, after: row } });
  return get('SELECT * FROM visiting_doctors WHERE id=?', id);
})));

visiting.patch('/visiting-doctors/:id', requireAuth, h((req) => tx(() => {
  if (!canEdit(req.user)) fail(403, 'forbidden', { need: 'finance.write' });
  const before = get('SELECT * FROM visiting_doctors WHERE id=?', +req.params.id) || fail(404, 'visiting_doctor_not_found');
  // two logins with this doctor open: what the other saved meanwhile is kept (edit-merge.js)
  mergeEdit(req, before, { entity: 'visiting_doctors', entityId: before.id, action: 'visiting_doctor.update', fields: FIELDS, labels: { reg_no: 'Registration no.', pan: 'PAN', tds_pct: 'TDS %', share_type: 'Kind of share', share_value: 'Share' } });
  const row = clean(req.body || {}, true);
  if ((row.share_type || before.share_type) === 'percent' && Number(row.share_value ?? before.share_value) > 100) fail(400, 'share_value_invalid');
  if (Object.keys(row).length) update('visiting_doctors', before.id, row);
  saveRates(before.id, req.body?.rates);
  emit(req, { topics: ['admin', 'finance'], event: 'master.created', data: { id: before.id }, action: 'visiting_doctor.update', entity: 'visiting_doctors', entityId: before.id,
    detail: { before: Object.fromEntries(Object.keys(row).map((k) => [k, before[k]])), after: row, reason: req.body?.reason } });
  return get('SELECT * FROM visiting_doctors WHERE id=?', before.id);
})));

visiting.get('/visiting-doctors/:id/ledger', requireAuth, h((req) => {
  if (!can(req.user, 'finance.view') && !can(req.user, 'admin.view')) fail(403, 'forbidden', { need: 'finance.view' });
  const l = doctorLedger(+req.params.id) || fail(404, 'visiting_doctor_not_found');
  // the payable in the books must equal accrued − paid for all visiting doctors together
  const books = r2(one(`SELECT coalesce(sum(jl.credit-jl.debit),0) FROM journal_lines jl JOIN accounts a ON a.id=jl.account_id WHERE a.system_key='visiting_payable'`) || 0);
  const owed = r2(one('SELECT coalesce(sum(accrual),0) FROM visiting_statements') || 0) - r2(one("SELECT coalesce(sum(gross),0) FROM visiting_payouts WHERE status='paid'") || 0);
  return Object.assign(l, { books_payable_all: books, ledger_payable_all: r2(owed), reconciled: Math.abs(books - owed) < 0.01 });
}));

/** Attribute (or clear) a bill line to a visiting doctor. */
visiting.patch('/bills/:id/items/:itemId/visiting', requireAuth, h((req) => {
  if (!can(req.user, 'billing.create') && !canEdit(req.user)) fail(403, 'forbidden', { need: 'billing.create' });
  const it = get('SELECT * FROM bill_items WHERE id=? AND bill_id=?', +req.params.itemId, +req.params.id) || fail(404, 'item_not_found');
  if (it.amount <= 0 || it.waiver_of) fail(409, 'line_not_attributable');
  if (it.batch_id || !PROFESSIONAL_CATEGORIES.includes(it.category)) fail(400, 'professional_service_required');
  const docId = req.body?.visiting_doctor_id ? num(req.body.visiting_doctor_id) : null;
  if (docId && !get('SELECT 1 FROM visiting_doctors WHERE id=? AND active=1', docId)) fail(400, 'visiting_doctor_not_found');
  const role = req.body?.role || it.visiting_role || 'consultant';
  if (!['consultant','surgeon','assistant','anaesthetist','procedure','session','day'].includes(role)) fail(400, 'clinical_role_required');
  if (it.visiting_doctor_id && one('SELECT count(*) FROM visiting_statements WHERE doctor_id=?', it.visiting_doctor_id) && !canPay(req.user)) fail(409, 'finance_approval_required_for_accrued_attribution');
  update('bill_items', it.id, { visiting_doctor_id: docId, visiting_role: docId ? role : null, ...feeSnapshot(docId, it.service_id, req.user.id, role) });
  emit(req, { topics: ['billing', 'finance'], event: 'bill.updated', data: { id: it.bill_id }, action: 'bill.item.visiting', entity: 'bill_items', entityId: it.id,
    detail: { before: { visiting_doctor_id: it.visiting_doctor_id }, after: { visiting_doctor_id: docId }, reason: req.body?.reason || 'Visiting doctor attribution' } });
  return get('SELECT * FROM bill_items WHERE id=?', it.id);
}));

/** Statement: accrue the share earned on collections that is not yet in the books (negative when refunds clawed it back). */
visiting.post('/visiting-doctors/:id/adjustments',requireAuth,h(req=>{
  if(!canPay(req.user))fail(403,'forbidden',{need:'finance.write'});
  if(!get('SELECT id FROM visiting_doctors WHERE id=?',+req.params.id))fail(404,'visiting_doctor_not_found');
  const amount=Number(req.body?.amount),reason=String(req.body?.reason||'').trim().slice(0,300);
  if(!Number.isFinite(amount)||Math.abs(amount)<0.01||!reason)fail(400,'adjustment_amount_and_reason_required');
  if(reason.length<5)fail(400,'reason_required',{detail:'Write why the fee is being adjusted (at least a few words).'});
  if(Math.abs(amount)>100000000)fail(400,'amount_invalid');
  // Settings → Billing → "Second person above": a large adjustment creates a payable out of nothing, so it is
  // entered by a login that may correct the books (administrator / owner), never by the desk that pays it out
  const senior=settingInt('second_person_above',25000,0,1000000000);
  if(senior>0&&Math.abs(amount)>senior&&!can(req.user,'books.reopen')){
    fail(403,'adjustment_above_limit',{limit:senior,need:'books.reopen',
      detail:`A fee adjustment above ${senior} is entered by an administrator or a login with the right to correct the books.`});
  }
  const reference=req.body?.reference===undefined||req.body?.reference===null||typeof req.body.reference==='object'?null:String(req.body.reference).trim().slice(0,80)||null;
  const id=insert('visiting_fee_adjustments',{doctor_id:+req.params.id,amount:money(amount),reason,reference,approved_by:req.user.id});
  emit(req,{topics:['finance','accounts'],event:'visiting.adjusted',action:'visiting.adjustment.approve',entity:'visiting_fee_adjustments',entityId:id,
    detail:{before:null,after:{amount:money(amount),doctor_id:+req.params.id,reference},reason}});
  return get('SELECT * FROM visiting_fee_adjustments WHERE id=?',id);
}));

visiting.post('/visiting-doctors/:id/statements', requireAuth, h((req) => tx(() => {
  if (!canPay(req.user)) fail(403, 'forbidden', { need: 'finance.write' });
  const l = doctorLedger(+req.params.id) || fail(404, 'visiting_doctor_not_found');
  const delta = l.not_yet_accrued;
  if (Math.abs(delta) < 0.01) fail(409, 'nothing_new_to_accrue');
  const sid = insert('visiting_statements', { statement_no: `VDS-${Date.now().toString(36).toUpperCase()}`, doctor_id: l.doctor.id, as_of: today(), earned_total: l.earned,
    accrual: delta, cases: l.lines.length, created_by: req.user.id, created_at: nowIso(), notes: req.body?.notes || null });
  postVoucher({ type: 'JV', source: 'visiting_statement', sourceId: sid, narration: `Visiting doctor share — ${l.doctor.name} (statement ${sid})`,
    lines: [{ account: 'exp_doctor_fees', debit: delta }, { account: 'visiting_payable', credit: delta, party_type: 'visiting_doctor', party_id: l.doctor.id }] });
  const row = get('SELECT * FROM visiting_statements WHERE id=?', sid);
  emit(req, { topics: ['finance', 'accounts'], event: 'journal.posted', data: { id: sid }, action: 'visiting.statement', entity: 'visiting_statements', entityId: sid,
    detail: { before: { accrued: l.accrued }, after: { accrued: r2(l.accrued + delta), earned: l.earned }, reason: delta < 0 ? 'Share clawed back after refunds' : 'Share earned on collections' } });
  return row;
})));

/** Payout: gross from the payable, TDS withheld, net paid by cash / bank / UPI / cheque. */
visiting.post('/visiting-doctors/:id/payouts', requireAuth, h((req) => tx(() => {
  if (!canPay(req.user)) fail(403, 'forbidden', { need: 'finance.write' });
  const l = doctorLedger(+req.params.id) || fail(404, 'visiting_doctor_not_found');
  const gross = money(num(req.body?.amount));
  if (!(gross > 0)) fail(400, 'amount_invalid');
  if (gross > l.payable + 0.005) fail(400, 'more_than_payable', { payable: l.payable });
  const mode = req.body?.mode === 'card' ? 'bank_transfer' : req.body?.mode;
  if (!['cash', 'bank_transfer', 'upi', 'cheque'].includes(mode) || !MONEY_MODES[mode]) fail(400, 'payment_mode_invalid');
  const tds = money((gross * (Number(l.doctor.tds_pct) || 0)) / 100);
  const net = money(gross - tds);
  if (mode === 'cash') {
    const inHand = accountBalance('cash');
    const mayConfirm = can(req.user, 'books.reopen');
    if (net > inHand + 0.005 && !(mayConfirm && req.body?.confirm_cash_short)) {
      fail(409, 'cash_short', { cash_in_hand: inHand, amount: net, may_confirm: mayConfirm,
        detail: `The books show ${inHand.toFixed(2)} cash in hand; this payout is ${net.toFixed(2)}. Pay by bank, or count the cash and record what is missing first.` });
    }
  }
  const short = (v, max) => (v === undefined || v === null || typeof v === 'object' ? null : String(v).trim().slice(0, max) || null);
  const pid = insert('visiting_payouts', { payout_no: `VDP-${Date.now().toString(36).toUpperCase()}`, doctor_id: l.doctor.id, gross, tds, net, mode, reference: short(req.body?.reference, 80),
    status: 'paid', paid_by: req.user.id, paid_at: nowIso(), notes: short(req.body?.notes, 500) });
  postVoucher({ type: 'PV', source: 'visiting_payout', sourceId: pid, narration: `Payout to ${l.doctor.name}${tds ? ` (TDS ${l.doctor.tds_pct}% withheld)` : ''}`,
    lines: [{ account: 'visiting_payable', debit: gross, party_type: 'visiting_doctor', party_id: l.doctor.id }, { account: MONEY_MODES[mode], credit: net },
      ...(tds > 0 ? [{ account: 'statutory_payable', credit: tds }] : [])] });
  const row = get('SELECT * FROM visiting_payouts WHERE id=?', pid);
  emit(req, { topics: ['finance', 'accounts'], event: 'journal.posted', data: { id: pid }, action: 'visiting.payout', entity: 'visiting_payouts', entityId: pid,
    detail: { before: { payable: l.payable }, after: { payable: r2(l.payable - gross), gross, tds, net, mode } } });
  return row;
})));

