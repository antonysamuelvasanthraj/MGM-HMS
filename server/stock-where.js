/**
 * Where a medicine's stock sits.
 *
 * A dispensing counter sells from one store only: OP, or IP while an admitted patient is served. When that store is short the
 * stock has to reach it by a stock transfer first, so the counter is told in which store the stock sits and what is already
 * coming — it is read here, in one place.
 *
 * "Usable" means what a transfer can issue and a sale can take: a batch with a quantity above zero that has not expired. That
 * is the reading of GET /pharmacy/medicines, GET /pharmacy/batches, the issue step of a transfer and dispense().
 * Units a transfer has issued and its destination has not yet received are in no store at all: they are on the way until
 * Receive, and are counted as that — never as stock of either store.
 */
import { all } from './lib.js';

/** Every store that holds medicines. A GRN lands in Central; every other store is reached only by a stock transfer. */
export const LOCATIONS = ['Central', 'OP', 'IP', 'ICU', 'ER', 'OT', 'Ward', 'LAB'];

const units = (v) => Math.round(Number(v || 0) * 1000) / 1000;
const place = (l) => { const i = LOCATIONS.indexOf(l); return i < 0 ? LOCATIONS.length : i; };
const ids = (list) => [...new Set((Array.isArray(list) ? list : [list]).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
const marks = (list) => list.map(() => '?').join(',');
/** A long list is asked in parts: one statement never carries more than 400 values. */
function inParts(list, read) {
  const rows = [];
  for (let i = 0; i < list.length; i += 400) rows.push(...read(list.slice(i, i + 400)));
  return rows;
}

/** Usable units of each medicine in each store that holds some: { 12: { Central: 240, IP: 60 } }. */
export function stockByStore(medicineIds) {
  const out = {};
  const rows = inParts(ids(medicineIds), (part) => all(
    `SELECT medicine_id, location, sum(qty) qty FROM medicine_batches
      WHERE medicine_id IN (${marks(part)}) AND qty > 0 AND expiry > date('now','localtime')
      GROUP BY medicine_id, location`, ...part));
  for (const r of rows) if (units(r.qty) > 0) (out[r.medicine_id] ||= {})[r.location] = units(r.qty);
  return out;
}

/**
 * The open transfers that are bringing each medicine to one store, oldest first:
 * { 12: [{ id, transfer_no, source, status, qty, on_the_way }] }.
 * A transfer that is asked or approved still has its units in the source store (qty is what was asked or approved, on_the_way 0).
 * One that is issued has taken them out: on_the_way is what the store has not yet received, and it sells none of it before Receive.
 */
export function movesToStore(medicineIds, destination) {
  const list = ids(medicineIds), out = {};
  if (!list.length || !LOCATIONS.includes(destination)) return out;
  const waiting = inParts(list, (part) => all(
    `SELECT l.medicine_id, t.id, t.transfer_no, t.source, t.status, coalesce(l.qty_approved, l.qty_requested) qty, 0 on_the_way
       FROM stock_transfer_lines l JOIN stock_transfers t ON t.id = l.transfer_id
      WHERE t.destination = ? AND t.status IN ('requested','approved') AND l.medicine_id IN (${marks(part)})`, destination, ...part));
  const issued = inParts(list, (part) => all(
    `SELECT l.medicine_id, t.id, t.transfer_no, t.source, t.status, sum(i.qty - i.qty_received) qty, sum(i.qty - i.qty_received) on_the_way
       FROM stock_transfer_issues i JOIN stock_transfer_lines l ON l.id = i.line_id JOIN stock_transfers t ON t.id = l.transfer_id
       JOIN medicine_batches b ON b.id = i.source_batch_id
      WHERE t.destination = ? AND t.status IN ('issued','partially_received') AND i.qty > i.qty_received
        AND b.expiry > date('now','localtime') AND l.medicine_id IN (${marks(part)})
      GROUP BY l.medicine_id, t.id`, destination, ...part));
  for (const r of [...waiting, ...issued].sort((a, b) => a.id - b.id)) {
    if (!(units(r.qty) > 0)) continue;   // a line approved for nothing brings nothing
    (out[r.medicine_id] ||= []).push({ id: r.id, transfer_no: r.transfer_no, source: r.source, status: r.status, qty: units(r.qty), on_the_way: units(r.on_the_way) });
  }
  return out;
}

/**
 * For the counter of one store, per medicine: what this store holds (here), every other store that holds it (elsewhere,
 * Central first), what is issued to this store and not yet received (on_the_way), and what is asked for and not yet issued
 * (asked — those units are still counted in their own store). The transfers themselves are stock papers: they are named only
 * for a login that may read transfers (withTransfers).
 * A counter passes `held` — the units on the open bills of the other counters, by medicine and store (server/counter-holds.js):
 * they are taken off every store's figure and named as on_other_bills for this store, so what is offered can be sold.
 */
export function stockWhere(medicineIds, location, { withTransfers = false, held = null } = {}) {
  const list = ids(medicineIds), by = stockByStore(list), moves = movesToStore(list, location), out = {};
  const free = (id, l, qty) => Math.max(0, units(qty - (held?.[id]?.[l] || 0)));
  for (const id of list) {
    const stores = by[id] || {}, coming = moves[id] || [];
    out[id] = {
      location,
      here: free(id, location, stores[location] || 0),
      ...(held ? { on_other_bills: Math.min(units(stores[location] || 0), units(held[id]?.[location] || 0)) } : {}),
      elsewhere: Object.entries(stores).filter(([l]) => l !== location).map(([l, qty]) => ({ location: l, qty: free(id, l, qty) })).filter((s) => s.qty > 0)
        .sort((a, b) => place(a.location) - place(b.location)),
      on_the_way: units(coming.reduce((t, m) => t + m.on_the_way, 0)),
      asked: units(coming.filter((m) => !m.on_the_way).reduce((t, m) => t + m.qty, 0)),
      ...(withTransfers ? { transfers: coming } : {}),
    };
  }
  return out;
}
