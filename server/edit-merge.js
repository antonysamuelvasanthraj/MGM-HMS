/**
 * Two logins with the same record open.
 *
 * An edit window says what each detail held when it was opened (`_was` in the body, taken from the record the
 * window was drawn from). With that the server can tell a change made meanwhile by another login:
 *
 *   - a detail the other login changed and this one left alone keeps the other's value (it is taken out of the body);
 *   - a detail both changed to different values refuses the save — 409 `changed_meanwhile` with both values — and
 *     the reader chooses on the screen whose value stays (`client/src/edit-merge.js`);
 *   - everything else is saved as before, and a body without `_was` is saved as before.
 *
 * Only the details named in `fields` are compared or answered: a body can never ask for another column of the row.
 * The route must leave alone a detail that is not in the body (`if (k in body)`), which every edit route here does.
 */
import { get, fail } from './lib.js';

const blank = (v) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
const YES = [true, 'true', 'on', 'yes'], NO = [false, 'false', 'off', 'no'];
const isFlag = (v) => typeof v === 'number' || typeof v === 'boolean';

/** Do two values of one detail say the same thing? 250 and "250.00" do, 1 and a ticked box do, "" and nothing do; "007" and "7" do not. */
export function sameValue(a, b) {
  if (blank(a) || blank(b)) return blank(a) && blank(b);
  if (typeof a === 'object' || typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  // a tick box arrives as true / "on" / "1" and is kept as 1
  const flag = (v, other) => (isFlag(v) || isFlag(other)) && YES.includes(v) ? 1 : (isFlag(v) || isFlag(other)) && NO.includes(v) ? 0 : v;
  [a, b] = [flag(a, b), flag(b, a)];
  if (typeof a === 'number' || typeof b === 'number') return Number(a) === Number(b);
  return String(a).trim() === String(b).trim();
}

/**
 * Bring `req.body` in line with what another login saved meanwhile, or refuse the save when both changed one detail.
 * `old` is the row as it stands now; `words(field, value)` may turn a stored code or id into the words a reader knows.
 * Returns the details that kept the other login's value.
 */
export function mergeEdit(req, old, { fields, entity = null, entityId = null, action = null, labels = {}, words = null, who = null } = {}) {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  const was = body._was && typeof body._was === 'object' && !Array.isArray(body._was) ? body._was : null;
  delete body._was;
  if (!was || !old) return [];
  const kept = [], clashes = [];
  for (const k of fields) {
    if (!(k in was) || !(k in body)) continue;
    if (sameValue(old[k], was[k])) continue;                              // nobody changed it meanwhile
    if (sameValue(body[k], was[k])) { delete body[k]; kept.push(k); continue; }   // they changed it, this window did not
    if (sameValue(old[k], body[k])) continue;                              // both chose the same value
    const say = (v, other) => { const w = words ? words(k, v, other) : null; return blank(w) ? (blank(v) ? '' : String(v)) : String(w); };
    const plain = k.replace(/_id$/, '').replace(/_/g, ' ');
    clashes.push({ field: k, label: labels[k] || plain.charAt(0).toUpperCase() + plain.slice(1), theirs: old[k] ?? '', yours: body[k] ?? '', theirs_text: say(old[k], body[k]), yours_text: say(body[k], old[k]) });
  }
  if (clashes.length) {
    // who saved it meanwhile: the latest edit of this record by another login in the audit trail (by this login
    // itself only when nobody else touched the record — the same person with two windows open)
    const acts = [].concat(action || []);
    const edit = (others) => get(`SELECT user_name, at FROM audit_log WHERE entity=? AND entity_id=?${acts.length ? ` AND action IN (${acts.map(() => '?').join(',')})` : ''}${others ? ' AND user_id IS NOT ?' : ''} ORDER BY id DESC LIMIT 1`,
      entity, entityId, ...acts, ...(others ? [req.user?.id ?? null] : []));
    const last = who ? who(clashes, req.user?.id ?? null) : entity ? (edit(true) || edit(false)) : null;
    fail(409, 'changed_meanwhile', { clashes, by: last?.user_name || null, at: last?.at || null });
  }
  return kept;
}
