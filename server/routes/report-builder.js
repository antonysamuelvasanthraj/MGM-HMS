/**
 * Report builder: the screen for reports made without code (the engine is server/report-builder.js).
 * Looking at the builder needs admin.view or the right to build. Building, changing, switching off and removing a report
 * need the right to build — report_builder.write, which the administrator gives to a role in Users & Roles (a login with
 * admin.write builds too) — and the data set of the report must be one the login may itself read (mayBuildFrom), so the
 * right to build shows nobody anything new and a desk's builder cannot touch the reports of another desk.
 * A built report is opened through the report centre like any other (GET /reports/run/custom_<id>), with its own right.
 * Every change is audited with before / after.
 */
import { Router } from 'express';
import { h, fail, get, insert, update, run, tx, emit, nowIso } from '../lib.js';
import { requireAnyPerm, can } from '../auth.js';
import { builderMeta, builtList, cleanDefinition, draftReport, mayBuild, mayBuildFrom, datasetKnown } from '../report-builder.js';
import { catalog, runDefinition, systemList, systemDetail, fixedReport, mayTailor, columnsOf, dashRights, titleInUse } from '../reports.js';
import { cleanTailoring, keptTailoring, forget } from '../report-tailor.js';

export const reportBuilder = Router();

const looks = requireAnyPerm('admin.view', 'report_builder.write', 'admin.write');
const builds = requireAnyPerm('report_builder.write', 'admin.write');
const kept = (id) => get('SELECT * FROM custom_reports WHERE id=?', Math.floor(+id) || 0) || fail(404, 'report_not_found');
/** The data set must be one this login may read. A report whose data set is no longer offered is an administrator's to remove. */
const own = (user, dataset, known = true) => { if (!(mayBuildFrom(user, dataset) || (!known && can(user, 'admin.write')))) fail(403, 'report_dataset_forbidden'); };
/** A name is one report's: no other built report and no report of the system (as it is now named) goes by it. */
const titleFree = (title, except = 0) => { if (titleInUse(title, { customId: except })) fail(409, 'report_title_taken'); };
const view = (row) => { let spec = {}; try { spec = JSON.parse(row.spec); } catch { spec = {}; } return { id: row.id, report_id: `custom_${row.id}`, title: row.title, group_name: row.group_name, dataset: row.dataset, perm: row.perm, active: row.active, spec }; };
/** What is written in the audit trail, queued and told to every open builder screen when a built report changes. */
const change = (id, action, before, after, reason) => ({ topics: ['admin'], event: 'report_builder.changed', data: { id }, action, entity: 'custom_reports', entityId: id, detail: { before, after, reason } });

reportBuilder.get('/report-builder/meta', looks, h((req) => ({
  ...builderMeta(req.user), groups: [...new Set(catalog(req.user).map((r) => r.group))].sort(), can_edit: mayBuild(req.user),
})));

reportBuilder.get('/report-builder/reports', looks, h((req) => ({ reports: builtList(req.user) })));

/* The report as it would come out, before it is kept: the same run, the same sheet. Nothing is written. */
reportBuilder.post('/report-builder/preview', builds, h((req) => {
  const d = req.body?.definition || {};
  const clean = cleanDefinition({ ...d, title: String(d.title || '').trim().length >= 3 ? d.title : 'Preview of the report' });
  own(req.user, clean.dataset);
  const def = draftReport(clean, req.user);
  const out = runDefinition(req.user, def, req.body?.query || {});
  if (out.error) fail(out.status, out.error);
  return out;
}));

reportBuilder.post('/report-builder/reports', builds, h((req) => tx(() => {
  const d = cleanDefinition(req.body);
  own(req.user, d.dataset);
  titleFree(d.title);
  const id = insert('custom_reports', { title: d.title, group_name: d.group_name, dataset: d.dataset, spec: JSON.stringify(d.spec), perm: d.perm, active: 1, created_by: req.user.id });
  const after = view(kept(id));
  emit(req, change(id, 'report_builder.create', null, after, 'Report built'));
  return after;
})));

reportBuilder.put('/report-builder/reports/:id', builds, h((req) => tx(() => {
  const row = kept(req.params.id), before = view(row);
  own(req.user, row.dataset, datasetKnown(row.dataset));           // the report as it is, and the report as it would become
  const d = cleanDefinition(req.body);
  own(req.user, d.dataset);
  titleFree(d.title, row.id);
  update('custom_reports', row.id, { title: d.title, group_name: d.group_name, dataset: d.dataset, spec: JSON.stringify(d.spec), perm: d.perm, updated_by: req.user.id, updated_at: nowIso() });
  const after = view(kept(row.id));
  emit(req, change(row.id, 'report_builder.update', before, after, 'Report changed'));
  return after;
})));

/* Switched off: it leaves every menu and cannot be run; its definition is kept and it can be switched on again. */
reportBuilder.post('/report-builder/reports/:id/active', builds, h((req) => tx(() => {
  const row = kept(req.params.id), active = req.body?.active ? 1 : 0;
  own(req.user, row.dataset, datasetKnown(row.dataset));
  if (row.active === active) return view(row);
  update('custom_reports', row.id, { active, updated_by: req.user.id, updated_at: nowIso() });
  const after = view(kept(row.id));
  emit(req, change(row.id, active ? 'report_builder.switch_on' : 'report_builder.switch_off', { active: row.active }, { active }, active ? 'Report switched on' : 'Report switched off'));
  return after;
})));

/* ------------------------------------------------------------------ reports of the system (written in code), tailored
 * Another name, another place in the menu, a narrower circle, the columns shown and the filters offered, or switched off.
 * The reading of the report never changes. A login tailors only a report it may itself read; Restore puts it back as written. */
const tailored = (row) => { let spec = {}; try { spec = JSON.parse(row.spec || '{}'); } catch { spec = {}; } return { report_id: row.report_id, spec, active: row.active }; };
const tailoringChange = (id, action, before, after, reason) => ({ topics: ['admin'], event: 'report_builder.changed', data: { id, system: true }, action, entity: 'report_tailoring', entityId: id, detail: { before, after, reason } });
const mine = (user, id) => { const b = fixedReport(id) || fail(404, 'report_not_found'); if (!mayTailor(user, b)) fail(403, 'report_dataset_forbidden'); return b; };
const upsert = (id, spec, active, user) => run(`INSERT INTO report_tailoring (report_id, spec, active, updated_by, updated_at) VALUES (?,?,?,?,?)
  ON CONFLICT(report_id) DO UPDATE SET spec=excluded.spec, active=excluded.active, updated_by=excluded.updated_by, updated_at=excluded.updated_at`, id, JSON.stringify(spec), active, user.id, nowIso());

reportBuilder.get('/report-builder/system', looks, h((req) => ({ reports: systemList(req.user) })));
reportBuilder.get('/report-builder/system/:id', looks, h((req) => systemDetail(req.user, req.params.id)));

reportBuilder.put('/report-builder/system/:id', builds, h((req) => tx(() => {
  const b = mine(req.user, req.params.id), row = keptTailoring(b.id), before = row ? tailored(row) : null;
  const spec = cleanTailoring(b, req.body, columnsOf(req.user, b), { dash: dashRights(b.id).length > 0, dashRights: dashRights(b.id) });
  if (spec.title && titleInUse(spec.title, { fixedId: b.id })) fail(409, 'report_title_taken');
  const reason = String(req.body?.reason || '').trim().slice(0, 200) || 'Report of the system changed';
  // nothing left that differs from the report as written, and it is switched on: there is nothing to keep
  if (!Object.keys(spec).length && (!row || row.active)) { if (row) run('DELETE FROM report_tailoring WHERE report_id=?', b.id); }
  else upsert(b.id, spec, row ? row.active : 1, req.user);
  forget();
  const now = keptTailoring(b.id), after = now ? tailored(now) : null;
  emit(req, tailoringChange(b.id, 'report_builder.tailor', before, after, reason));
  return systemDetail(req.user, b.id);
})));

reportBuilder.post('/report-builder/system/:id/active', builds, h((req) => tx(() => {
  const b = mine(req.user, req.params.id), row = keptTailoring(b.id), active = req.body?.active ? 1 : 0;
  if (!active && dashRights(b.id).length) fail(400, 'report_needed_by_dashboard');
  if ((row ? row.active : 1) === active) return systemDetail(req.user, b.id);
  const before = row ? tailored(row) : null, spec = before?.spec || {};
  if (active && !Object.keys(spec).length) run('DELETE FROM report_tailoring WHERE report_id=?', b.id);
  else upsert(b.id, spec, active, req.user);
  forget();
  const now = keptTailoring(b.id);
  emit(req, tailoringChange(b.id, active ? 'report_builder.tailor_switch_on' : 'report_builder.tailor_switch_off', before, now ? tailored(now) : null, active ? 'Report switched on' : 'Report switched off'));
  return systemDetail(req.user, b.id);
})));

/* Restore: the kept choice goes and the report is as it was written. */
reportBuilder.delete('/report-builder/system/:id', builds, h((req) => tx(() => {
  const b = mine(req.user, req.params.id), row = keptTailoring(b.id);
  if (row) {
    run('DELETE FROM report_tailoring WHERE report_id=?', b.id);
    forget();
    emit(req, tailoringChange(b.id, 'report_builder.tailor_restore', tailored(row), null, 'Report restored as written'));
  }
  return systemDetail(req.user, b.id);
})));

/* Removed: only the definition goes (the audit trail keeps what it was). No record of the hospital is touched. */
reportBuilder.delete('/report-builder/reports/:id', builds, h((req) => tx(() => {
  const row = kept(req.params.id), before = view(row);
  own(req.user, row.dataset, datasetKnown(row.dataset));
  run('DELETE FROM custom_reports WHERE id=?', row.id);
  emit(req, change(row.id, 'report_builder.remove', before, null, 'Report removed'));
  return { ok: true };
})));
