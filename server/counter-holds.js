/**
 * Stock on an open bill is kept for that bill.
 *
 * A dispensing counter tells the server what its open bill holds — batch and quantity — every time the bill changes. Until that
 * bill is completed, held, cancelled, or its counter goes away, those units are offered to no other counter: the medicine
 * list, the batches of a medicine, "where the stock sits" and the sale itself all take them off. First come, first kept: a
 * counter that asks for units another open bill holds is given what is left, and is told who holds the rest.
 *
 * It is working state of the counters, not a record, so it lives in memory: a counter repeats its bill every minute, a bill not
 * repeated for SILENT_SECONDS is dropped (the browser was closed), and a bill nobody has touched for `counter_hold_minutes`
 * gives its stock back — it is checked again when it is completed, as a held bill is. After a restart of the server the
 * counters send their bills again. Stock transfers, counts and returns act on the stock itself and do not read this.
 */
import { all, settingInt } from './lib.js';

const SILENT_SECONDS = Math.max(5, Number(process.env.COUNTER_HOLD_SILENT_SECONDS) || 150);
const KEY = /^[A-Za-z0-9_-]{8,64}$/;
/** key → { user_id, by, location, lines: Map(batch_id → { qty, medicine_id, location }), seen, touched } */
const holds = new Map();

const idleMs = () => settingInt('counter_hold_minutes', 30, 1, 240) * 60000;
function prune(now = Date.now()) {
  const idle = idleMs();
  for (const [key, h] of holds) if (now - h.seen > SILENT_SECONDS * 1000 || now - h.touched > idle) holds.delete(key);
}
/** The hold of this key when it is this login's own; a key of someone else counts as no key at all. */
const own = (key, userId) => { const h = key && holds.get(String(key)); return h && h.user_id === userId ? String(key) : null; };

/** Units of each batch on the open bills of other counters: Map(batch_id → qty). `key`: the asking counter's own bill. */
export function heldOnBatches(key = null) {
  prune();
  const out = new Map();
  for (const [k, h] of holds) if (k !== key) for (const [batch, l] of h.lines) out.set(batch, (out.get(batch) || 0) + l.qty);
  return out;
}
/** The same by medicine and store: { 12: { OP: 5 } }. */
export function heldByStore(key = null) {
  prune();
  const out = {};
  for (const [k, h] of holds) if (k !== key) for (const l of h.lines.values()) ((out[l.medicine_id] ||= {})[l.location] = (out[l.medicine_id][l.location] || 0) + l.qty);
  return out;
}
/** Who else has a batch on an open bill: [{ by, qty }]. */
export function holdersOf(batchId, key = null) {
  prune();
  const out = [];
  for (const [k, h] of holds) { const l = k !== key && h.lines.get(batchId); if (l) out.push({ by: h.by, qty: l.qty }); }
  return out;
}
/** The key to read with: this login's own counter, or none. */
export const holdKeyOf = (req, key) => own(key, req.user?.id);

/**
 * A counter's open bill, as it is now. Each line is granted what its batch can still give after the open bills of the other
 * counters; the answer says, per batch, what was asked, what is kept, and who holds the rest. Returns `changed` when the kept
 * units differ from before — the other counters are then told to read their stock again.
 */
export function setHold(req, { key, location, lines, idle_seconds = 0 }) {
  key = String(key || '');
  if (!KEY.test(key)) return { error: 'hold_key_invalid' };
  prune();
  const was = holds.get(key);
  if (was && was.user_id !== req.user.id) return { error: 'hold_key_taken' };
  // the counter says how long its bill has been untouched (it repeats the bill every minute): past the time allowed nothing is
  // kept for it — the bill stays on its screen and is checked when it is completed, or held again when it is next touched
  const idle = Math.max(0, Number(idle_seconds) || 0) * 1000;
  if (idle > idleMs()) { const had = holds.delete(key); return { lines: [], idle: true, changed: had, minutes: settingInt('counter_hold_minutes', 30, 1, 240) }; }
  const asked = new Map();
  for (const l of Array.isArray(lines) ? lines.slice(0, 300) : []) {
    const batch = Number(l?.batch_id), qty = Math.floor(Number(l?.qty));
    if (Number.isInteger(batch) && batch > 0 && qty > 0) asked.set(batch, (asked.get(batch) || 0) + qty);
  }
  const ids = [...asked.keys()];
  const rows = ids.length ? all(`SELECT id, medicine_id, location, qty FROM medicine_batches WHERE id IN (${ids.map(() => '?').join(',')}) AND expiry > date('now','localtime')`, ...ids) : [];
  const others = heldOnBatches(key), kept = new Map(), answer = [];
  for (const [batch, want] of asked) {
    const row = rows.find((r) => r.id === batch && r.location === location);
    const free = row ? Math.max(0, Math.floor(Number(row.qty) || 0) - (others.get(batch) || 0)) : 0;
    const held = Math.min(want, free);
    if (held > 0) kept.set(batch, { qty: held, medicine_id: row.medicine_id, location: row.location });
    answer.push({ batch_id: batch, asked: want, held, free, others: held < want ? holdersOf(batch, key) : [] });
  }
  const same = !!was && was.lines.size === kept.size && [...kept].every(([b, l]) => was.lines.get(b)?.qty === l.qty);
  const now = Date.now();
  if (!kept.size) holds.delete(key);
  else holds.set(key, { user_id: req.user.id, by: req.user.name || req.user.username || 'another login', location, lines: kept, seen: now, touched: now - idle });
  return { lines: answer, changed: !same && (kept.size > 0 || !!was), minutes: settingInt('counter_hold_minutes', 30, 1, 240) };
}

/** The bill is done, held or cancelled, or its counter was left: its stock is offered again. True when something was kept. */
export function releaseHold(req, key) {
  const k = own(key, req.user?.id);
  return k ? holds.delete(k) : false;
}
