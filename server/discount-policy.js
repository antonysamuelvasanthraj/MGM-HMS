import { can } from './auth.js';
import { fail, money, priceFor } from './lib.js';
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

/**
 * A discount as it may be saved. There is no ceiling on its size: a login that may give discounts gives any discount,
 * up to the charges that can be discounted, with a reason. Pharmacy lines never take one.
 */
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
