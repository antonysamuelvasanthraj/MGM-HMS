/**
 * What a receipt was taken for.
 *
 * Money is often taken for particular charges and not for the whole bill: the billing page on a running stay
 * (tests raised and paid while the bed charges go on), "Add charges" on a bill, medicines issued to an in-patient.
 * The lines saved together carry one key — `bill_items.charge_group` — and the money taken for them carries the
 * same key — `payments.charge_group`. A receipt with a key lists those lines and nothing else; a receipt without
 * one is money against the whole bill (an advance, an on-account payment, the payment of an out-patient bill).
 *
 * This is the one place that reads the link; the print (client/src/bill-print.js) draws what it returns.
 */
import { all, get, run, money } from './lib.js';
import { itemMoney } from './accounting.js';

/** A key as the desks send it (the request key of the save), or null. */
export const chargeGroupKey = (v) => (typeof v === 'string' && /^[a-zA-Z0-9_-]{8,120}$/.test(v) ? v : null);

/** A key made here, for charges a server route adds by itself (an in-patient medicine issue). */
export const newChargeGroup = (prefix, billId) => `${prefix}-${billId}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

/** The key, when lines of this bill carry it; null for anything else — money is never refused over a print detail. */
export function chargeGroupOnBill(billId, key) {
  const k = chargeGroupKey(key);
  return k && get('SELECT 1 FROM bill_items WHERE bill_id=? AND charge_group=? LIMIT 1', billId, k) ? k : null;
}

/** The discount given on the bill by the same save of the billing page (the lines carry their own line discounts). */
function saveDiscount(billId, key) {
  const row = get("SELECT detail FROM audit_log WHERE action='bill.ip_charges' AND entity_id=? AND json_extract(detail,'$.ip_request_key')=? ORDER BY id LIMIT 1", billId, key);
  if (!row) return 0;
  try { const d = JSON.parse(row.detail || '{}'); return money(Math.max(0, (Number(d.after?.discount) || 0) - (Number(d.before?.discount) || 0))); } catch { return 0; }
}

/**
 * The charges a receipt was taken for, from a bill as billView() gives it (items and payments):
 *   { charge_group, item_ids, charges, discount, payable, received, received_here, left, above }
 * `received` is all money taken for these charges, `received_here` the part on this receipt (a split of cash and UPI
 * is one collection). null when the receipt is money against the whole bill.
 */
export function receiptCharges(payment, bill) {
  const key = payment?.charge_group;
  if (!key || !bill) return null;
  const own = (bill.items || []).filter((i) => i.charge_group === key);
  if (!own.length) return null;
  const ids = new Set(own.map((i) => i.id));
  // a line waived later stays on the receipt with the line that takes it off
  const lines = (bill.items || []).filter((i) => ids.has(i.id) || (i.waiver_of && ids.has(i.waiver_of)));
  const charges = money(lines.reduce((t, i) => t + itemMoney(i).total, 0));
  const discount = Math.min(charges, saveDiscount(bill.id, key));
  const payable = money(charges - discount);
  const live = (bill.payments || []).filter((p) => !p.cancelled && p.charge_group === key);
  const received = money(live.reduce((t, p) => t + Number(p.amount), 0));
  const here = live.filter((p) => p.id === payment.id || (payment.collection_group && p.collection_group === payment.collection_group));
  return {
    charge_group: key, item_ids: lines.map((i) => i.id), charges, discount, payable, received,
    received_here: money(here.reduce((t, p) => t + Number(p.amount), 0)),
    left: money(Math.max(0, payable - received)), above: money(Math.max(0, received - payable)),
  };
}

/**
 * One time, for money taken before charges carried their key. A save of the billing page on a running stay is in the
 * audit trail with its key, its bill and its second; the lines charged at that second, when they add up to exactly what
 * the save added to the bill, are its charges, and the money taken with the save (collection "<key>-pay") was for them.
 * A save that does not add up is left alone: its receipt prints as money against the bill. Amounts are never touched.
 */
export function linkEarlierChargeGroups() {
  const linked = [];
  for (const s of all("SELECT id, at, entity_id bill_id, detail FROM audit_log WHERE action='bill.ip_charges' ORDER BY id")) {
    let d;
    try { d = JSON.parse(s.detail || '{}'); } catch { continue; }
    const key = chargeGroupKey(d.ip_request_key);
    if (!key || get('SELECT 1 FROM bill_items WHERE charge_group=? LIMIT 1', key)) continue;
    const lines = all(`SELECT * FROM bill_items WHERE bill_id=? AND charge_group IS NULL AND admission_charge_id IS NULL AND waiver_of IS NULL
      AND created_at BETWEEN datetime(?, '-2 seconds') AND datetime(?, '+1 seconds')`, s.bill_id, s.at, s.at);
    if (!lines.length) continue;
    // total = charges − bill discount, so what the save added in charges is the change in total plus the change in discount
    const added = money((Number(d.after?.total) || 0) - (Number(d.before?.total) || 0) + (Number(d.after?.discount) || 0) - (Number(d.before?.discount) || 0));
    if (Math.abs(money(lines.reduce((t, i) => t + itemMoney(i).total, 0)) - added) > 0.01) continue;
    run(`UPDATE bill_items SET charge_group=? WHERE id IN (${lines.map(() => '?').join(',')})`, key, ...lines.map((i) => i.id));
    const receipts = Number(run('UPDATE payments SET charge_group=? WHERE bill_id=? AND collection_group=? AND charge_group IS NULL', key, s.bill_id, `${key}-pay`).changes) || 0;
    linked.push({ bill_id: s.bill_id, lines: lines.length, receipts });
  }
  return linked;
}
