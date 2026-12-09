/**
 * Report builder: the administrator's screen for reports made without code (the engine is server/report-builder.js).
 * Looking at the builder needs admin.view; building, changing, switching off and removing a report need admin.write.
 * A built report is opened through the report centre like any other (GET /reports/run/custom_<id>), with its own right.
 * Every change is audited with before / after.
 */
import { Router } from 'express';
import { h, fail, get, insert, update, run, tx, emit, nowIso } from '../lib.js';
import { requirePerm, can } from '../auth.js';
import { builderMeta, builtList, cleanDefinition, draftReport } from '../report-builder.js';
import { catalog, runDefinition } from '../reports.js';

export const reportBuilder = Router();

const kept = (id) => get('SELECT * FROM custom_reports WHERE id=?', Math.floor(+id) || 0) || fail(404, 'report_not_found');
const titleFree = (title, except = 0) => { if (get('SELECT id FROM custom_reports WHERE lower(title)=lower(?) AND id<>?', title, except)) fail(409, 'report_title_taken'); };
const view = (row) => { let spec = {}; try { spec = JSON.parse(row.spec); } catch { spec = {}; } return { id: row.id, report_id: `custom_${row.id}`, title: row.title, group_name: row.group_name, dataset: row.dataset, perm: row.perm, active: row.active, spec }; };
/** What is written in the audit trail, queued and told to every open builder screen when a built report changes. */
const change = (id, action, before, after, reason) => ({ topics: ['admin'], event: 'report_builder.changed', data: { id }, action, entity: 'custom_reports', entityId: id, detail: { before, after, reason } });

reportBuilder.get('/report-builder/meta', requirePerm('admin.view'), h((req) => ({
  ...builderMeta(), groups: [...new Set(catalog(req.user).map((r) => r.group))].sort(), can_edit: can(req.user, 'admin.write'),
})));

reportBuilder.get('/report-builder/reports', requirePerm('admin.view'), h((req) => ({ reports: builtList(req.user) })));

/* The report as it would come out, before it is kept: the same run, the same sheet. Nothing is written. */
reportBuilder.post('/report-builder/preview', requirePerm('admin.write'), h((req) => {
  const d = req.body?.definition || {};
  const def = draftReport(cleanDefinition({ ...d, title: String(d.title || '').trim().length >= 3 ? d.title : 'Preview of the report' }));
  const out = runDefinition(req.user, def, req.body?.query || {});
  if (out.error) fail(out.status, out.error);
  return out;
}));

reportBuilder.post('/report-builder/reports', requirePerm('admin.write'), h((req) => tx(() => {
  const d = cleanDefinition(req.body);
  titleFree(d.title);
  const id = insert('custom_reports', { title: d.title, group_name: d.group_name, dataset: d.dataset, spec: JSON.stringify(d.spec), perm: d.perm, active: 1, created_by: req.user.id });
  const after = view(kept(id));
  emit(req, change(id, 'report_builder.create', null, after, 'Report built'));
  return after;
})));

reportBuilder.put('/report-builder/reports/:id', requirePerm('admin.write'), h((req) => tx(() => {
  const row = kept(req.params.id), before = view(row);
  const d = cleanDefinition(req.body);
  titleFree(d.title, row.id);
  update('custom_reports', row.id, { title: d.title, group_name: d.group_name, dataset: d.dataset, spec: JSON.stringify(d.spec), perm: d.perm, updated_by: req.user.id, updated_at: nowIso() });
  const after = view(kept(row.id));
  emit(req, change(row.id, 'report_builder.update', before, after, 'Report changed'));
  return after;
})));

/* Switched off: it leaves every menu and cannot be run; its definition is kept and it can be switched on again. */
reportBuilder.post('/report-builder/reports/:id/active', requirePerm('admin.write'), h((req) => tx(() => {
  const row = kept(req.params.id), active = req.body?.active ? 1 : 0;
  if (row.active === active) return view(row);
  update('custom_reports', row.id, { active, updated_by: req.user.id, updated_at: nowIso() });
  const after = view(kept(row.id));
  emit(req, change(row.id, active ? 'report_builder.switch_on' : 'report_builder.switch_off', { active: row.active }, { active }, active ? 'Report switched on' : 'Report switched off'));
  return after;
})));

/* Removed: only the definition goes (the audit trail keeps what it was). No record of the hospital is touched. */
reportBuilder.delete('/report-builder/reports/:id', requirePerm('admin.write'), h((req) => tx(() => {
  const row = kept(req.params.id), before = view(row);
  run('DELETE FROM custom_reports WHERE id=?', row.id);
  emit(req, change(row.id, 'report_builder.remove', before, null, 'Report removed'));
  return { ok: true };
})));
