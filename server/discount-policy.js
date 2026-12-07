import { can } from './auth.js';
import { fail, money, all, get, settingInt, priceFor } from './lib.js';
import { itemMoney } from './accounting.js';

// Batch-linked drugs and consumables remain protected even on consolidated IP bills.
export function pharmacyLine(item, bill = {}) {
  return bill.bill_type === 'PHARM' || !!item.batch_id || item.revenue_head === 'PHARMACY' ||
    ['pharmacy', 'medicine', 'drug'].includes(String(item.category || '').toLowerCase());
}

export function eligibleDiscount(items, bill = {}) {
  return money(Math.max(0,items.reduce((sum, item) => sum + (pharmacyLine(item, bill) ? 0 : itemMoney(item).total), 0)));
}

/**
 * The desk's own ceiling (Settings → Billing → "Largest discount a desk may give"). Line discounts, waived lines and
 * the bill discount together may not pass that share of the charges that can be discounted. Past it the desk sends
 * the discount to Approvals, where a login with "Give / approve discounts above the desk limit" decides it.
 * Call it inside the transaction, after the change — a refusal rolls the change back.
 */
/**
 * A typed rate below the tariff (the lower of the list price and the patient's agreed rate) is a discount in
 * disguise: only a login that may correct bills (billing.edit) sets it. A service with no rate yet takes what is typed.
 */
export function checkRateFloor(req, svc, typed, patientId) {
  if (!svc || typed === null || typed === undefined) return;
  const agreed = money(priceFor(svc, patientId)), base = money(svc.price || 0);
  const floor = Math.min(...[agreed, base].filter((v) => v > 0));     // Infinity when the service has no rate yet
  if (Number.isFinite(floor) && typed < floor - 0.005 && !can(req.user, 'billing.edit'))
    fail(403, 'rate_below_tariff', { tariff: floor, need: 'billing.edit', detail: `${svc.name}: tariff ${floor.toFixed(2)}. Keep the tariff and give a discount with a reason.` });
}

export function enforceDiscountLimit(req, billId) {
  const limit = settingInt('discount_limit_pct', 25, 0, 100);
  if (limit >= 100 || can(req.user, 'billing.discount_over')) return;
  const bill = get('SELECT * FROM bills WHERE id=?', billId);
  if (!bill) return;
  let charges = 0, given = Number(bill.discount || 0);
  for (const it of all('SELECT * FROM bill_items WHERE bill_id=?', billId)) {
    if (it.category === 'refund' || pharmacyLine(it, bill)) continue;
    if (it.waiver_of) { given += Math.max(0, -Number(it.amount || 0)); continue; }
    if (Number(it.amount) < 0) continue;                       // package adjustments and credits are not discounts
    charges += Number(it.qty || 0) * Number(it.rate || 0);
    given += Number(it.discount || 0);
  }
  const max = money(charges * limit / 100);
  if (given > max + 0.005) fail(403, 'discount_above_limit', { limit_pct: limit, max, need: 'billing.discount_over', may_request: true,
    detail: `This desk may give up to ${limit}% (${max.toFixed(2)} on this bill). A larger discount is sent for approval.` });
}

export function approveDiscount(req, amount, reason, maximum, pharmacy = false) {
  if (!Number.isFinite(Number(amount)) || Number(amount) < 0) fail(400, 'discount_invalid');
  amount = money(amount);
  if (!amount) return amount;
  if (pharmacy) fail(400, 'pharmacy_discounts_disabled');
  if (!can(req.user, 'billing.discount') && !can(req.user, 'payment.authorize')) fail(403, 'forbidden', { need: 'billing.discount' });
  if (!String(reason || '').trim()) fail(400, 'discount_reason_required');
  if (amount > maximum + 0.005) fail(400, 'discount_exceeds_eligible_charges', { max: money(maximum) });
  return amount;
}
