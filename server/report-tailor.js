/**
 * Reports of the system, tailored — a report written in code (server/reports.js, report-defs.js, report-mgm.js) changed on the
 * Report Builder screen without code: another name, another place in the menu, a narrower circle of readers, the columns it
 * shows (which, in what order, under what heading), the filters its reader is offered, or switched off altogether.
 *
 * What is kept is a choice in `report_tailoring`, checked here (cleanTailoring); the reading of the report is never changed,
 * so its figures, its totals and the lists behind its figures stay what they are, and its print still names every filter it
 * was run with. "Restore" removes the choice and the report is as it was written.
 *
 * Who may tailor a report: a login that may build (report_builder.write or admin.write) and may itself read that report — the
 * same rule as building. A list behind a figure (a hidden report) is never tailored, and a report whose list a dashboard
 * figure opens (DASH_LISTS) keeps its readers and stays switched on, so every figure still opens the list that adds up to it.
 */
import { all, get } from './db.js';
import { fail } from './lib.js';
import { RIGHTS } from './report-builder.js';

/** The filters a reader may be spared, and the keys of the query each one fills. The period and the report type always stay. */
export const SPARED = ['segment', 'category', 'mode', 'doctor', 'cashier', 'biller', 'referral', 'patient', 'medicine', 'manufacturer', 'account', 'store', 'company',
  'encounter_type', 'svc_category', 'dueexcess', 'visit_kind'];
export const FILTER_WORDS = { range: 'Period', asof: 'As on a day', segment: 'Department', category: 'Patient category', mode: 'Payment mode', doctor: 'Doctor', cashier: 'Cashier',
  biller: 'Billed by', referral: 'Referral doctor', patient: 'Patient', medicine: 'Medicine', manufacturer: 'Manufacturer', account: 'Account', store: 'Store', company: 'Company',
  encounter_type: 'OP or IP', svc_category: 'Service category', dueexcess: 'Due or excess', visit_kind: 'Kind of visit', report_type: 'Report type' };
const NARROWER = ['reports.view', 'finance.view', 'admin.view'];

let cache = null;
/** Every kept choice by report id. Read once and kept until a choice changes (forget()). */
export function tailorings() {
  if (!cache) {
    cache = new Map();
    for (const row of all(`SELECT t.*, u.name updated_by_name FROM report_tailoring t LEFT JOIN users u ON u.id=t.updated_by`)) {
      let spec = {}; try { spec = JSON.parse(row.spec || '{}') || {}; } catch { spec = {}; }
      cache.set(row.report_id, { spec, active: row.active ? 1 : 0, updated_by_name: row.updated_by_name || '', updated_at: row.updated_at || '' });
    }
  }
  return cache;
}
export const forget = () => { cache = null; };
export const keptTailoring = (id) => get('SELECT * FROM report_tailoring WHERE report_id=?', String(id));

/** A report as its kept choice makes it. The report written in code is never changed; a copy is. */
export function tailor(r) {
  const t = r && !r.hidden && tailorings().get(r.id);
  if (!t) return r;
  const s = t.spec, off = new Set(s.filters_off || []);
  return { ...r, title: s.title || r.title, group: s.group || r.group, perm: s.perm || r.perm, filters: r.filters.filter((f) => !off.has(f)), _filters: r.filters,
    _columns: Array.isArray(s.columns) && s.columns.length ? s.columns : null, _off: !t.active, tailored: true };
}

/** The columns of a result as chosen: in the order kept, under the headings kept, without the hidden ones. A table never loses its last column. */
export function shapeColumns(out, chosen) {
  if (!chosen) return out;
  const at = new Map(chosen.map((c, i) => [c.key, i]));
  const shape = (cols) => {
    if (!Array.isArray(cols)) return cols;
    const next = cols.map((c, i) => ({ c, i })).sort((a, b) => (at.get(a.c.key) ?? 1000 + a.i) - (at.get(b.c.key) ?? 1000 + b.i))
      .filter(({ c }) => !chosen[at.get(c.key)]?.hide)
      .map(({ c }) => { const k = chosen[at.get(c.key)]; return k?.label ? { ...c, label: k.label } : c; });
    return next.length ? next : cols;
  };
  const res = { ...out, columns: shape(out.columns) };
  if (Array.isArray(out.blocks)) res.blocks = out.blocks.map((b) => ({ ...b, columns: shape(b.columns) }));
  return res;
}

const listOf = (perm) => [].concat(perm || []);
/** Who a report may be given to: as it was written, or a narrower circle. A report of the books stays with accounts or administrators. */
export function tailorRights(r, dashRights = []) {
  const own = listOf(r.perm).filter((p) => !dashRights.includes(p));
  const books = own.length && own.every((p) => p === 'finance.view');
  const more = (books ? ['admin.view'] : NARROWER).filter((p) => !(own.length === 1 && own[0] === p));
  return [['', `As written — ${own.map((p) => RIGHTS[p] || p).join(' or ') || 'its own readers'}`], ...more.map((p) => [p, RIGHTS[p] || p])];
}

/**
 * The choice for one report as sent by the screen, checked: a name of 3 to 80 letters, a place of up to 40, a circle from
 * tailorRights(), columns only of those the report has (each at most once, headings of up to 40 letters, at least one shown),
 * filters only of those it offers and may be spared. What equals the report as written is not kept.
 */
export function cleanTailoring(r, b = {}, columns = [], { dash = false, dashRights = [] } = {}) {
  const clean = {};
  const title = String(b.title ?? '').replace(/\s+/g, ' ').trim();
  if (title && (title.length < 3 || title.length > 80)) fail(400, 'report_title_invalid', { min: 3, max: 80 });
  if (title && title !== r.title) clean.title = title;
  const group = String(b.group_name ?? '').replace(/\s+/g, ' ').trim();
  if (group.length > 40) fail(400, 'report_group_invalid');
  if (group && group !== r.group) clean.group = group;
  const perm = String(b.perm ?? '');
  if (perm) {
    if (dash) fail(400, 'report_needed_by_dashboard');
    if (!tailorRights(r, dashRights).some(([k]) => k === perm)) fail(400, 'report_right_invalid');
    clean.perm = perm;
  }
  if (Array.isArray(b.columns) && b.columns.length) {
    const known = new Map(columns.map((c) => [c.key, c])), seen = new Set(), list = [];
    if (b.columns.length > 80) fail(400, 'report_too_many_choices');
    for (const c of b.columns) {
      const key = String(c?.key ?? '');
      const col = known.get(key) || fail(400, 'report_field_unknown', { field: key.slice(0, 40) });
      if (seen.has(key)) fail(400, 'report_field_twice', { field: key });
      seen.add(key);
      const label = String(c.label ?? '').replace(/\s+/g, ' ').trim();
      if (label.length > 40) fail(400, 'report_heading_invalid', { field: key });
      list.push({ key, ...(label && label !== col.label ? { label } : {}), ...(c.hide ? { hide: true } : {}) });
    }
    // the columns not sent keep their place after those sent
    for (const c of columns) if (!seen.has(c.key)) list.push({ key: c.key });
    if (!list.some((c) => !c.hide)) fail(400, 'report_columns_required');
    const same = list.every((c, i) => c.key === columns[i]?.key && !c.label && !c.hide);
    if (!same) clean.columns = list;
  }
  if (Array.isArray(b.filters_off)) {
    const off = [...new Set(b.filters_off.map(String))];
    for (const f of off) if (!SPARED.includes(f) || !r.filters.includes(f)) fail(400, 'report_filter_invalid', { field: f.slice(0, 40) });
    if (off.length) clean.filters_off = off;
  }
  return clean;
}
