/**
 * Report Builder (Administration). An administrator — or a login the administrator has given the right to build — puts a new report together on this screen, without code: what it is
 * about, its columns, the conditions it always applies, a grouping with totals, the filters its reader gets, its order and
 * length. Every choice is offered by the server (GET /report-builder/meta) and checked by it again; nothing typed here is
 * ever run. The preview is the report itself, drawn by the one report sheet. A built report then lives in the report centre
 * like every other — same table, print, Excel and CSV, lines that open what they name.
 *
 * Looking needs admin.view or the right to build; building, changing, switching off and removing need the right to build
 * (report_builder.write — an administrator has it). The server offers a login only the subjects it may itself read, desk by
 * desk (reception, laboratory, scans and X-ray, pharmacy, accounts), and says for every kept report whether this login may change it (may_edit).
 *
 * Below the built reports are the reports of the system — those written in code. A login that builds may tailor one it may
 * itself read: name, place in the menu, a narrower circle of readers, the columns shown (order and headings), the filters
 * offered, or switch it off; Restore puts it back as written (GET/PUT/DELETE /report-builder/system/:id, server/report-tailor.js).
 */
import { page, eyebrow, card, live, mountPage, api, can, esc, bind, toast, busy, apiError, confirmDialog, emptyState, navigate, fmtDateTime, debounce, modal } from './_kit.js';
import { tableHtml, kpisHtml, periodText } from '../report-sheet.js';

const PRESETS = [['today', 'Today'], ['7d', 'Last 7 days'], ['month', 'This month'], ['last_month', 'Last month'], ['year', 'This financial year']];
const PREVIEW_LINES = 25;
const NO_VALUE = ['empty', 'not_empty'];
/** Why a report cannot be drawn or kept, in words. */
const WHY = {
  report_dataset_unknown: 'Choose what the report is about', report_field_unknown: 'A column of this report is no longer offered — take it out and choose again',
  report_columns_required: 'Choose at least one column', report_group_invalid: 'That column cannot be used to group by', report_measure_invalid: 'Only amounts and numbers can be added up',
  report_condition_invalid: 'A condition does not fit its column — choose it again', report_condition_value_required: 'A condition has no value yet — give it one or take the condition out',
  report_filter_invalid: 'A filter chosen for the reader is not offered for this report', report_right_invalid: 'Choose who may open the report', report_sort_invalid: 'Choose the order again — its column is no longer in the report',
  report_limit_invalid: 'The number of lines must be between 1 and 5000', report_title_invalid: 'Give the report a name of 3 to 80 letters', report_title_taken: 'Another report in the report centre already has this name',
  report_too_many_choices: 'Too many choices — a report takes up to 30 columns, 2 groups, 10 totals and 10 conditions', report_not_found: 'This report is no longer there',
  forbidden: 'Your login is not among those who may open this report, so its preview cannot be shown — choose another circle under “Who may open it”',
  report_dataset_forbidden: 'Your login may not read what this report is about, so it cannot build or change it',
  report_needed_by_dashboard: 'A figure on a dashboard opens this report as its list, so it keeps its readers and stays switched on',
  report_field_twice: 'A column is listed twice — choose the columns again', report_heading_invalid: 'A column heading may have up to 40 letters',
  report_group_invalid: 'The place in the menu may have up to 40 letters', report_filter_invalid: 'A filter chosen is not offered by this report',
};
/** Where a new report of a desk usually goes in the menu of the report centre. */
const MENU_OF = { Reception: 'Reception', Laboratory: 'Laboratory', 'Scans & X-ray': 'Scans & X-ray', Pharmacy: 'Pharmacy', Accounts: 'Finance' };
const menuOf = (d) => MENU_OF[d?.desk] || 'Custom reports';
const why = (err) => { const p = err?.payload || {}; return `${WHY[p.error] || 'The report could not be drawn'}${p.field && WHY[p.error] ? ` (${p.field})` : ''}`; };

export async function mount(ctx) {
  const [meta, first, sysFirst] = await Promise.all([api.get('/report-builder/meta'), api.get('/report-builder/reports'), api.get('/report-builder/system')]);
  // the server says whether this login builds; with nothing it may read there is nothing to build from
  const edit = !!meta.can_edit && meta.datasets.length > 0;
  const sets = new Map(meta.datasets.map((d) => [d.id, d]));
  const desks = [...new Set(meta.datasets.map((d) => d.desk))];
  const every = can('admin.view');
  const root = mountPage(ctx, page({
    wide: true, eyebrow: eyebrow('Administration', 'dashboard_customize'), title: 'Report Builder',
    subtitle: 'Add a report of your own, without code — choose what it is about, its columns, conditions and totals — or change the reports that come with the application. Every report appears in the report centre with print, Excel and CSV.',
    meta: meta.can_edit && !meta.datasets.length ? '<p class="text-body-md"><span class="pill-warning pill-dot">Nothing to build from</span> Your login may build reports, but it has no reports of its own to build from yet. Ask the administrator to give your role the reception, laboratory, pharmacy or accounts reports.</p>'
      : edit && !every ? `<p class="text-body-md text-on-surface-variant">You build reports from what your login may read: ${esc(desks.map((d) => d.toLowerCase().replace('scans & x-ray', 'scans and X-ray')).join(', '))}.</p>` : '',
    actions: edit ? '<button class="btn-primary" data-new><span class="material-symbols-outlined text-[18px]">add</span>Build a report</button>' : '',
    body: '<div data-body></div>',
  }));
  let list = first.reports, system = sysFirst.reports, ed = null, opened = '', disposed = false, generation = 0;
  const sys = { q: '', group: '', changed: false };
  const tailors = !!meta.can_edit;
  const pv = { preset: 'month', result: null, why: '', busy: false };
  const body = root.querySelector('[data-body]');

  /* ------------------------------------------------------------- the reports already built */

  const stateOf = (r) => (r.active ? '<span class="pill-success pill-dot">In the report centre</span>' : '<span class="pill-neutral pill-dot">Switched off</span>');
  function listHtml() {
    if (!list.length) {
      return card({ body: emptyState('dashboard_customize', 'No report has been built yet',
        `A built report is a list or a summary ${every ? 'of what the hospital records — visits, patients, stays, bills, charges and receipts at reception; lab tests and result values; pharmacy sales, purchases, stock and transfers; ledger postings, expenses, refunds and supplier payments in accounts' : `from ${desks.join(', ').toLowerCase() || 'what your login may read'}`} — with the columns, conditions and totals you choose.`,
        edit ? '<button class="btn-primary mt-4" data-new>Build the first report</button>' : '') + handOver() });
    }
    // every button of a line stays in sight at any width: two short rows of buttons, never a row the table hides behind a sideways scroll
    const act = (r) => `<div class="flex flex-col items-end gap-1 py-1.5">
      <div class="flex items-center gap-1 whitespace-nowrap">${r.may_open ? `<button class="btn-secondary btn-xs" data-act="open" data-id="${r.id}">Open</button>` : ''}${edit && r.may_edit ? `<button class="btn-ghost btn-xs" data-act="edit" data-id="${r.id}">Edit</button><button class="btn-ghost btn-xs" data-act="copy" data-id="${r.id}" title="Build a new report starting from this one">Copy</button>` : ''}</div>
      ${edit && r.may_edit ? `<div class="flex items-center gap-1 whitespace-nowrap"><button class="btn-ghost btn-xs" data-act="toggle" data-id="${r.id}">${r.active ? 'Switch off' : 'Switch on'}</button><button class="btn-ghost btn-xs text-danger" data-act="remove" data-id="${r.id}">Remove</button></div>` : ''}</div>`;
    return card({ title: 'Built reports', subtitle: `${list.filter((r) => r.active).length} in the report centre${list.some((r) => !r.active) ? ` · ${list.filter((r) => !r.active).length} switched off` : ''}`, pad: false,
      body: `<div class="overflow-auto"><table class="tbl"><thead><tr><th style="min-width:220px">Report</th><th style="white-space:normal;min-width:150px">In the menu under · who may open it</th><th>Last changed</th><th>State</th><th></th></tr></thead><tbody>
        ${list.map((r) => `<tr><td class="py-2"><div class="font-medium">${esc(r.title)}</div><div class="text-body-sm text-on-surface-variant">${r.desk ? `${esc(r.desk)} · ` : ''}${esc(r.dataset_label)} · ${esc(r.shape)}${r.only ? ` · only where ${esc(r.only)}` : ''}</div></td>
          <td class="py-2">${esc(r.group_name)}<div class="text-body-sm text-on-surface-variant">${esc(r.right_label)}</div></td>
          <td class="py-2">${esc(r.updated_by_name || r.created_by_name || '')}<div class="text-body-sm text-on-surface-variant whitespace-nowrap">${esc(fmtDateTime(r.updated_at || r.created_at))}</div></td>
          <td>${stateOf(r)}</td><td>${act(r)}</td></tr>`).join('')}</tbody></table></div>` }) + handOver();
  }
  /** For the administrator: how to let somebody else build. */
  function handOver() {
    return can('admin.write') ? `<p class="text-body-sm text-on-surface-variant mt-3">To let someone else build reports, give their login the role <b>Reports Officer</b>, or tick <b>Build reports</b> on their role — both in <a class="text-primary underline underline-offset-2" href="/users">Users &amp; Roles</a>. A login builds only from what it may itself read, so a laboratory or pharmacy in-charge builds for their own desk.</p>` : '';
  }

  /* ------------------------------------------------------------- the reports that come with the application, tailored */

  const sysShown = () => {
    const q = sys.q.trim().toLowerCase();
    return system.filter((r) => (!sys.group || r.group === sys.group) && (!sys.changed || r.tailored)
      && (!q || `${r.title} ${r.written_title} ${r.group}`.toLowerCase().includes(q)));
  };
  function sysRows() {
    const rows = sysShown();
    if (!rows.length) return '<tr><td colspan="4" class="py-6 text-center text-on-surface-variant">No report of the system matches</td></tr>';
    return rows.map((r) => {
      const state = [r.active ? '' : '<span class="pill-neutral pill-dot">Switched off</span>', r.changes.length ? `<span class="pill-info">Changed: ${esc(r.changes.join(', '))}</span>` : '',
        r.dash ? '<span class="pill-brand" title="A figure on a dashboard opens this report as its list">Dashboard list</span>' : ''].filter(Boolean).join(' ');
      const may = tailors && r.may_edit;
      return `<tr><td class="py-2"><div class="font-medium">${esc(r.title)}</div>${r.title !== r.written_title ? `<div class="text-body-sm text-on-surface-variant">Written as “${esc(r.written_title)}”</div>` : ''}</td>
        <td class="py-2">${esc(r.group)}${r.group !== r.written_group ? `<div class="text-body-sm text-on-surface-variant">Written under ${esc(r.written_group)}</div>` : ''}<div class="text-body-sm text-on-surface-variant">${esc(r.right_label)}</div></td>
        <td class="py-2"><div class="flex flex-wrap gap-1">${state || '<span class="text-on-surface-variant text-body-sm">As written</span>'}</div>${r.updated_at ? `<div class="text-body-sm text-on-surface-variant mt-1">${esc(r.updated_by_name)} · ${esc(fmtDateTime(r.updated_at))}</div>` : ''}</td>
        <td><div class="flex flex-col items-end gap-1 py-1.5"><div class="flex items-center gap-1 whitespace-nowrap">${r.may_open ? `<button class="btn-secondary btn-xs" data-sys="open" data-id="${esc(r.id)}">Open</button>` : ''}${may ? `<button class="btn-ghost btn-xs" data-sys="edit" data-id="${esc(r.id)}">Edit</button>` : ''}</div>
          ${may ? `<div class="flex items-center gap-1 whitespace-nowrap">${r.dash ? '' : `<button class="btn-ghost btn-xs" data-sys="toggle" data-id="${esc(r.id)}">${r.active ? 'Switch off' : 'Switch on'}</button>`}${r.tailored ? `<button class="btn-ghost btn-xs" data-sys="restore" data-id="${esc(r.id)}" title="Put the report back as it was written">Restore</button>` : ''}</div>` : ''}</div></td></tr>`;
    }).join('');
  }
  function systemHtml() {
    if (!system.length) return '';
    const groups = [...new Set(system.map((r) => r.group))].sort();
    const changed = system.filter((r) => r.tailored).length;
    return `<div class="mt-4">${card({ title: 'Reports of the system', pad: false,
      subtitle: `${system.length} reports come with the application${changed ? ` · ${changed} changed here` : ''}`,
      body: `<p class="text-body-md text-on-surface-variant px-3 pt-3">${tailors ? 'Rename one, move it to another menu, choose who opens it, which columns it shows and under what heading, and which filters its reader gets — or switch it off. Its figures never change. <b>Restore</b> puts it back as written.' : 'They can be changed by a login that builds reports.'}</p>
        <div class="flex flex-wrap items-end gap-3 p-3 border-b border-outline-variant">
          <div class="min-w-[220px] flex-1"><label class="field-label" for="rb-sys-q">Find</label><input class="field field-sm" id="rb-sys-q" data-sys-q value="${esc(sys.q)}" placeholder="Name of a report"></div>
          <div><label class="field-label" for="rb-sys-g">In the menu under</label><select class="field field-sm" id="rb-sys-g" data-sys-g><option value="">Every group</option>${groups.map((g) => `<option ${g === sys.group ? 'selected' : ''}>${esc(g)}</option>`).join('')}</select></div>
          <label class="inline-flex items-center gap-2 text-body-md pb-1.5"><input type="checkbox" data-sys-changed ${sys.changed ? 'checked' : ''}>Only those changed</label></div>
        <div class="overflow-auto max-h-[70vh]"><table class="tbl"><thead><tr><th style="min-width:220px">Report</th><th style="white-space:normal;min-width:150px">In the menu under · who may open it</th><th>State</th><th></th></tr></thead>
        <tbody data-sys-body>${sysRows()}</tbody></table></div>` })}</div>`;
  }
  const drawSys = () => { const t = body.querySelector('[data-sys-body]'); if (t) t.innerHTML = sysRows(); };
  const reloadSys = async () => { system = (await api.get('/report-builder/system')).reports; };

  /** The window that tailors one report of the system: name, place, readers, columns (shown, order, heading), filters. */
  async function editSystem(id) {
    let d;
    try { d = await api.get(`/report-builder/system/${encodeURIComponent(id)}`); } catch (err) { apiError(err, 'This report could not be read'); return; }
    if (!d.may_edit) { toast('Your login may not change this report', 'warning'); return; }
    const t = d.tailoring || {};
    const label = new Map(d.columns.map((c) => [c.key, c.label]));
    // the columns as kept (in their order), then any the report draws that were not there when it was kept
    const kept = (t.columns || []).filter((c) => label.has(c.key));
    let cols = [...kept.map((c) => ({ key: c.key, label: c.label || '', hide: !!c.hide })), ...d.columns.filter((c) => !kept.some((k) => k.key === c.key)).map((c) => ({ key: c.key, label: '', hide: false }))];
    const off = new Set(t.filters_off || []);
    const colHtml = () => cols.map((c, i) => `<li class="grid grid-cols-[24px_minmax(0,1fr)_minmax(0,1fr)_64px] gap-2 items-center py-1 ${c.hide ? 'opacity-60' : ''}">
        <input type="checkbox" data-c-show="${i}" ${c.hide ? '' : 'checked'} aria-label="Show ${esc(label.get(c.key))}">
        <span class="text-body-md truncate" title="${esc(label.get(c.key))}">${esc(label.get(c.key))}</span>
        <input class="field field-sm" data-c-label="${i}" maxlength="40" value="${esc(c.label)}" placeholder="Same heading" aria-label="Heading of ${esc(label.get(c.key))}">
        <span class="flex gap-1"><button type="button" class="btn-ghost btn-xs" data-c-up="${i}" ${i ? '' : 'disabled'} aria-label="Move up"><span class="material-symbols-outlined text-[16px]">arrow_upward</span></button><button type="button" class="btn-ghost btn-xs" data-c-down="${i}" ${i < cols.length - 1 ? '' : 'disabled'} aria-label="Move down"><span class="material-symbols-outlined text-[16px]">arrow_downward</span></button></span></li>`).join('');
    const spare = d.filters.filter((f) => f.spare);
    const opt = (v, l, on) => `<option value="${esc(v)}" ${String(on) === String(v) ? 'selected' : ''}>${esc(l)}</option>`;
    // the subject of the builder nearest to this report, where a column it lacks can be had (only one this login may build from)
    const about = `${d.group} ${d.title}`;
    const nearId = /pharm|brand|medicine|drug|stock|purchase|grn|supplier/i.test(about) ? 'pharmacy_lines' : /scan|x-ray|imaging|radiolog/i.test(about) ? 'scans'
      : /\blab|test/i.test(about) ? 'lab_tests' : /ledger|expense|journal|account/i.test(about) ? 'journal' : /financ|revenue|collection|receipt|payment/i.test(about) ? 'all_receipts' : 'charges';
    const near = sets.get(nearId) || sets.get('charges') || meta.datasets[0];
    modal({
      title: `Change “${d.title}”`, size: 'lg',
      subtitle: 'A report that comes with the application. What it reads and adds up stays as written — here you choose how it is named, where it is, who opens it and how it is laid out.',
      body: `<div class="space-y-4">
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div><label class="field-label" for="ts-title">Name of the report</label><input class="field" id="ts-title" data-t="title" maxlength="80" value="${esc(t.title || d.title)}"></div>
          <div><label class="field-label" for="ts-group">In the menu under</label><input class="field" id="ts-group" data-t="group" maxlength="40" list="ts-groups" value="${esc(t.group || d.group)}">
            <datalist id="ts-groups">${[...new Set([d.group, ...meta.groups])].map((g) => `<option value="${esc(g)}"></option>`).join('')}</datalist></div>
          <div class="md:col-span-2"><label class="field-label" for="ts-perm">Who may open it</label><select class="field" id="ts-perm" data-t="perm" ${d.dash ? 'disabled' : ''}>${d.rights.map(([k, l]) => opt(k, l, t.perm || '')).join('')}</select>
            ${d.dash ? '<p class="text-body-sm text-on-surface-variant mt-1">A figure on a dashboard opens this report as its list, so its readers stay as written and it cannot be switched off.</p>' : ''}</div></div>
        <section><h3 class="panel-title">Columns</h3><p class="text-body-sm text-on-surface-variant mb-1">Untick a column to leave it out, give it another heading, or move it. ${d.columns.length ? '' : 'This report drew no columns for today, so its columns cannot be chosen here.'}</p>
          <ul class="divide-y divide-outline-variant" data-cols-list>${colHtml()}</ul>
          ${near ? `<div class="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-surface-container-low px-3 py-2"><span class="material-symbols-outlined text-[18px] text-on-surface-variant">add_circle</span>
            <span class="text-body-sm text-on-surface-variant flex-1 min-w-[220px]">This report shows only the columns it was written with. To add another column, build a report from <b>${esc(near.label)}</b> — there you choose any of its columns, groups and totals.</span>
            <button type="button" class="btn-secondary btn-sm" data-t-build>Build a report with more columns</button></div>` : ''}</section>
        ${spare.length ? `<section><h3 class="panel-title">Filters its reader gets</h3><p class="text-body-sm text-on-surface-variant mb-1">The period always stays.</p>${spare.map((f) => `<label class="inline-flex items-center gap-2 text-body-md mr-4 mb-1.5"><input type="checkbox" data-t-filter="${esc(f.key)}" ${off.has(f.key) ? '' : 'checked'}>${esc(f.label)}</label>`).join('')}</section>` : ''}
        <div><label class="field-label" for="ts-reason">Reason for the change (audit trail)</label><input class="field" id="ts-reason" data-t="reason" maxlength="200" placeholder="e.g. the accounts team asked for a shorter report"></div></div>`,
      footer: `<button class="btn-secondary" data-t-cancel>Cancel</button><button class="btn-primary" data-t-save>Save</button>`,
      // the window asks before what was typed in it is thrown away (Cancel, the cross, the backdrop or Escape)
      dismissable: false,
      onMount: (m, close) => {
        const list = m.querySelector('[data-cols-list]');
        const state = () => JSON.stringify([...m.querySelectorAll('[data-t], [data-t-filter]')].map((x) => (x.type === 'checkbox' ? x.checked : x.value)).concat(JSON.stringify(cols)));
        const first = state();
        let saved = false;
        const leave = async () => {
          if (saved || state() === first || await confirmDialog({ title: 'Leave without saving?', message: 'The changes made to this report here are not saved yet.', confirmLabel: 'Leave', tone: 'danger' })) close();
        };
        m.querySelectorAll('[data-close], [data-t-cancel]').forEach((x) => { x.onclick = leave; });
        // a new report from the nearest subject, named after this one; what was typed here is asked about first
        m.querySelector('[data-t-build]')?.addEventListener('click', async () => {
          if (!saved && state() !== first && !(await confirmDialog({ title: 'Leave without saving?', message: 'The changes made to this report here are not saved yet.', confirmLabel: 'Leave', tone: 'danger' }))) return;
          close();
          open({ ...blank(near.id), title: `${d.title} (more columns)`.slice(0, 80) }, `?new=1&dataset=${encodeURIComponent(near.id)}`);
        });
        m.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); leave(); } });
        const redraw = () => { list.innerHTML = colHtml(); };
        m.addEventListener('input', (e) => { const i = e.target.dataset.cLabel; if (i !== undefined) cols[+i].label = e.target.value; });
        m.addEventListener('change', (e) => { const i = e.target.dataset.cShow; if (i === undefined) return; if (!e.target.checked && cols.filter((c) => !c.hide).length <= 1) { e.target.checked = true; toast('A report keeps at least one column', 'warning'); return; } cols[+i].hide = !e.target.checked; redraw(); });
        m.addEventListener('click', (e) => {
          const b = e.target.closest('[data-c-up], [data-c-down]'); if (!b) return;
          const i = +(b.dataset.cUp ?? b.dataset.cDown), j = b.dataset.cUp !== undefined ? i - 1 : i + 1;
          if (j < 0 || j >= cols.length) return; [cols[i], cols[j]] = [cols[j], cols[i]]; redraw();
        });
        m.querySelector('[data-t-save]').addEventListener('click', async (e) => {
          const v = (k) => m.querySelector(`[data-t="${k}"]`)?.value ?? '';
          const send = { title: v('title'), group_name: v('group'), perm: d.dash ? '' : v('perm'), reason: v('reason'),
            columns: cols.map((c) => ({ key: c.key, label: c.label.trim(), hide: c.hide })),
            filters_off: spare.filter((f) => !m.querySelector(`[data-t-filter="${f.key}"]`)?.checked).map((f) => f.key) };
          if (send.title.trim().length < 3) { toast('Give the report a name of 3 to 80 letters', 'warning'); return; }
          busy(e.currentTarget, true);
          try {
            await api.put(`/report-builder/system/${encodeURIComponent(d.id)}`, send);
            saved = true; await reloadSys(); close(); if (!ed) draw();
            toast(`“${send.title.trim()}” is saved`, 'success', { timeout: 8000, action: { label: 'Open it', run: () => navigate(`/reports?report=${d.id}`) } });
          } catch (err) { busy(e.currentTarget, false); toast(why(err), 'warning', { title: 'The report is not saved' }); }
        });
      },
    });
  }

  /* ------------------------------------------------------------- the report being built */

  const ds = () => sets.get(ed.dataset);
  const field = (k) => ds().fields.find((f) => f.key === k);
  const summary = () => ed.shape === 'summary';
  /** A new report about a data set: its usual columns, nothing else chosen. */
  const blank = (dataset) => { const d = sets.get(dataset) || meta.datasets[0]; return { id: 0, title: '', group_name: menuOf(d), dataset: d.id, perm: d.rights[0][0], shape: 'list', columns: [...d.defaults], group: ['', ''], measures: [], where: [], filters: [], sort_field: '', sort_dir: 'asc', limit: '' }; };
  /** A kept report as the form holds it; what its data set no longer offers is left out. */
  function fromKept(r) {
    const d = sets.get(r.dataset); if (!d) return null;
    const has = (k) => d.fields.some((f) => f.key === k), s = r.spec || {};
    return { id: r.id, title: r.title, group_name: r.group_name, dataset: d.id, perm: d.rights.some(([k]) => k === r.perm) ? r.perm : d.rights[0][0], shape: (s.group || []).length ? 'summary' : 'list',
      columns: (s.columns || []).filter(has), group: [0, 1].map((i) => ((s.group || [])[i] && has(s.group[i]) ? s.group[i] : '')), measures: (s.measures || []).filter(has),
      where: (s.where || []).filter((c) => has(c.field)).map((c) => ({ field: c.field, op: c.op, value: c.value !== undefined ? String(c.value) : (c.values || []).join(', '), values: [...(c.values || [])] })),
      filters: (s.filters || []).filter((k) => d.filters.some(([f]) => f === k)), sort_field: s.sort?.field || '', sort_dir: s.sort?.dir === 'desc' ? 'desc' : 'asc', limit: s.limit ? String(s.limit) : '' };
  }
  const choices = (c) => { const f = field(c.field); return f && Array.isArray(f.values) && f.values.length && ['is', 'is_not'].includes(c.op) ? f.values : null; };
  const complete = (c) => !!c.field && !!c.op && (NO_VALUE.includes(c.op) || (choices(c) ? c.values.length > 0 : String(c.value).trim() !== ''));
  function sendCondition(c) {
    const f = field(c.field);
    if (NO_VALUE.includes(c.op)) return { field: c.field, op: c.op };
    if (f.type !== 'text') return { field: c.field, op: c.op, value: String(c.value).trim() };
    if (c.op === 'contains') return { field: c.field, op: c.op, value: String(c.value).trim() };
    return { field: c.field, op: c.op, values: choices(c) ? c.values : String(c.value).split(',').map((v) => v.trim()).filter(Boolean) };
  }
  /** What may be sorted by: the columns of a list; the groups, the count and the totals of a summary. */
  const sortable = () => (summary() ? [...ed.group.filter(Boolean).map((k) => [k, field(k).label]), ['n', `${ds().unit} (how many)`], ...ed.measures.map((k) => [k, field(k).label])] : ed.columns.map((k) => [k, field(k).label]));
  /** The definition as the server takes it. For the preview a condition still without a value is left out; on saving it is sent, and refused. */
  function definition(forPreview) {
    const group = summary() ? [...new Set(ed.group.filter(Boolean))] : [];
    const sort = sortable().some(([k]) => k === ed.sort_field) ? { field: ed.sort_field, dir: ed.sort_dir } : null;
    return { title: ed.title.trim(), group_name: ed.group_name.trim(), dataset: ed.dataset, perm: ed.perm,
      spec: { columns: ed.columns, group, measures: group.length ? ed.measures : [], where: ed.where.filter((c) => (forPreview ? complete(c) : c.field)).map(sendCondition), filters: ed.filters, sort,
        limit: String(ed.limit).trim() === '' ? null : Number(ed.limit) } };
  }

  const opt = (v, l, on) => `<option value="${esc(v)}" ${String(on) === String(v) ? 'selected' : ''}>${esc(l)}</option>`;
  const step = (n, title, hint, inner) => `<section class="card p-4 space-y-3"><div><h2 class="panel-title"><span class="text-on-surface-variant">${n}.</span> ${esc(title)}</h2>${hint ? `<p class="text-body-sm text-on-surface-variant mt-0.5">${hint}</p>` : ''}</div>${inner}</section>`;
  const tick = (attr, label, on, more = '') => `<label class="inline-flex items-center gap-2 text-body-md mr-4 mb-1.5"><input type="checkbox" ${attr} ${on ? 'checked' : ''} ${more}>${esc(label)}</label>`;

  function conditionHtml(c, i) {
    const f = field(c.field), list = choices(c);
    const value = !f || NO_VALUE.includes(c.op) ? ''
      : list ? `<div class="md:col-span-3 max-h-36 overflow-auto rounded border border-outline-variant p-2" role="group" aria-label="Values">${list.map((v) => tick(`data-wv="${esc(v)}" data-i="${i}" data-fk="wv${i}-${esc(v)}"`, v, c.values.includes(v))).join('')}</div>`
        : `<input class="field field-sm md:col-span-3" ${f.type === 'text' ? '' : 'type="number" step="any"'} data-w="value" data-i="${i}" data-fk="wval${i}" value="${esc(c.value)}" aria-label="Value"
            placeholder="${f.type !== 'text' ? 'A number' : c.op === 'contains' ? 'Some letters of it' : 'The value — several with a comma between'}">`;
    return `<div class="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_110px_120px_32px] gap-2 items-start" data-cond="${i}">
      <select class="field field-sm" data-w="field" data-i="${i}" data-fk="wf${i}" aria-label="Column of the condition"><option value="">Choose a column…</option>${ds().fields.map((x) => opt(x.key, x.label, c.field)).join('')}</select>
      <select class="field field-sm md:col-span-2" data-w="op" data-i="${i}" data-fk="wo${i}" aria-label="Condition" ${f ? '' : 'disabled'}>${(f?.ops || []).map(([o, l]) => opt(o, l, c.op)).join('')}</select>
      <button type="button" class="btn-ghost btn-xs" data-w-del="${i}" title="Take this condition out" aria-label="Take this condition out"><span class="material-symbols-outlined text-[16px]">close</span></button>
      ${value}</div>`;
  }

  function formHtml() {
    const d = ds(), sum = summary(), groupable = d.fields.filter((f) => f.group), addable = d.fields.filter((f) => f.sum), rest = d.fields.filter((f) => !ed.columns.includes(f.key));
    const sorts = sortable();
    return `${step(1, 'What is the report about?', '', `<select class="field" data-f="dataset" data-fk="dataset" aria-label="What the report is about">${desks.map((k) => `<optgroup label="${esc(k)}">${meta.datasets.filter((x) => x.desk === k).map((x) => opt(x.id, x.label, ed.dataset)).join('')}</optgroup>`).join('')}</select>
        <p class="text-body-md">${esc(d.hint)}</p><p class="text-body-sm text-on-surface-variant">${d.period ? `Its reader chooses the period; it is read ${esc(d.period)}.` : 'It has no period — it shows what is there at the moment it is opened.'}</p>`)}
      ${step(2, 'Name and place', '', `<div><label class="field-label" for="rb-title">Name of the report</label><input class="field" id="rb-title" data-f="title" data-fk="title" maxlength="80" value="${esc(ed.title)}" placeholder="e.g. Lab bills not paid in full"></div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3"><div><label class="field-label" for="rb-group">In the menu under</label><input class="field" id="rb-group" data-f="group_name" data-fk="group_name" maxlength="40" list="rb-groups" value="${esc(ed.group_name)}">
          <datalist id="rb-groups">${[...new Set([menuOf(d), 'Custom reports', ...meta.groups])].map((g) => `<option value="${esc(g)}"></option>`).join('')}</datalist></div>
          <div><label class="field-label" for="rb-perm">Who may open it</label><select class="field" id="rb-perm" data-f="perm" data-fk="perm">${d.rights.map(([k, l]) => opt(k, l, ed.perm)).join('')}</select></div></div>`)}
      ${step(3, 'A list or a summary', '', `<div class="space-y-1.5" role="radiogroup" aria-label="Shape of the report">
          <label class="flex items-start gap-2 text-body-md"><input type="radio" name="rb-shape" class="mt-1" data-f="shape" data-fk="shape-list" value="list" ${sum ? '' : 'checked'}><span><b>A list</b> — one line for every record (${esc(d.unit.toLowerCase())})</span></label>
          <label class="flex items-start gap-2 text-body-md"><input type="radio" name="rb-shape" class="mt-1" data-f="shape" data-fk="shape-summary" value="summary" ${sum ? 'checked' : ''}><span><b>A summary</b> — one line for each group, with how many and the totals. A line opens the list behind it.</span></label></div>
        ${sum ? `<div class="grid grid-cols-1 md:grid-cols-2 gap-3"><div><label class="field-label" for="rb-g0">One line for each</label><select class="field" id="rb-g0" data-f="group0" data-fk="group0"><option value="">Choose…</option>${groupable.map((f) => opt(f.key, f.label, ed.group[0])).join('')}</select></div>
          <div><label class="field-label" for="rb-g1">and within it, each</label><select class="field" id="rb-g1" data-f="group1" data-fk="group1" ${ed.group[0] ? '' : 'disabled'}><option value="">— nothing more —</option>${groupable.filter((f) => f.key !== ed.group[0]).map((f) => opt(f.key, f.label, ed.group[1])).join('')}</select></div></div>
          <div><span class="field-label">Add up</span>${addable.length ? addable.map((f) => tick(`data-measure="${f.key}" data-fk="m-${f.key}"`, f.label, ed.measures.includes(f.key))).join('') : '<p class="text-body-sm text-on-surface-variant">Nothing here can be added up — the summary counts the lines.</p>'}</div>` : ''}`)}
      ${step(4, sum ? 'Columns of the list behind a line' : 'Columns', sum ? 'A line of the summary opens the records behind it, with these columns.' : 'In the order they are printed. Amounts and numbers get a total at the foot.', `
        <ol class="space-y-1" data-cols>${ed.columns.map((k, i) => `<li class="flex items-center gap-1 rounded border border-outline-variant px-2 py-0.5"><span class="text-body-sm text-on-surface-variant w-5 text-right">${i + 1}</span><span class="flex-1 text-body-md">${esc(field(k).label)}</span>
          <button type="button" class="btn-ghost btn-xs" data-col-up="${k}" data-fk="up-${k}" ${i ? '' : 'disabled'} title="Move up" aria-label="Move ${esc(field(k).label)} up"><span class="material-symbols-outlined text-[16px]">arrow_upward</span></button>
          <button type="button" class="btn-ghost btn-xs" data-col-down="${k}" data-fk="down-${k}" ${i < ed.columns.length - 1 ? '' : 'disabled'} title="Move down" aria-label="Move ${esc(field(k).label)} down"><span class="material-symbols-outlined text-[16px]">arrow_downward</span></button>
          <button type="button" class="btn-ghost btn-xs" data-col-del="${k}" title="Take out" aria-label="Take ${esc(field(k).label)} out"><span class="material-symbols-outlined text-[16px]">close</span></button></li>`).join('')
          || '<li class="text-body-sm text-on-surface-variant">No column chosen yet.</li>'}</ol>
        <div class="flex flex-wrap items-center gap-2"><select class="field field-sm flex-1 min-w-[150px]" data-col-add data-fk="col-add" aria-label="Add a column" ${rest.length ? '' : 'disabled'}><option value="">${rest.length ? 'Add a column…' : 'Every column is in'}</option>${rest.map((f) => opt(f.key, f.label, '')).join('')}</select>
          <button type="button" class="btn-ghost btn-xs" data-cols-set="usual" title="Back to the columns this kind of report usually has">Usual columns</button><button type="button" class="btn-ghost btn-xs" data-cols-set="all" title="Put every column in">All columns</button></div>`)}
      ${step(5, 'Only where…', 'Conditions the report always applies, whatever its reader chooses. Leave empty to take every record.', `
        <div class="space-y-3">${ed.where.map(conditionHtml).join('')}</div>
        <button type="button" class="btn-secondary btn-xs" data-w-add data-fk="w-add" ${ed.where.length >= meta.limits.conditions ? 'disabled' : ''}><span class="material-symbols-outlined text-[16px]">add</span>Add a condition</button>`)}
      ${step(6, 'What its reader may choose', 'The boxes shown above the report in the report centre.', `<div>${d.period ? tick('disabled', 'Period (always)', true) : ''}${d.filters.map(([k, l]) => tick(`data-filter="${k}" data-fk="f-${k}"`, l, ed.filters.includes(k))).join('')
        || (d.period ? '' : '<p class="text-body-sm text-on-surface-variant">This report has nothing to choose.</p>')}</div>`)}
      ${step(7, 'Order and length', '', `<div class="grid grid-cols-1 md:grid-cols-3 gap-3"><div><label class="field-label" for="rb-sort">In the order of</label><select class="field" id="rb-sort" data-f="sort_field" data-fk="sort_field"><option value="">${sum ? 'The groups, A to Z' : 'As recorded'}</option>${sorts.map(([k, l]) => opt(k, l, ed.sort_field)).join('')}</select></div>
        <div><label class="field-label" for="rb-dir">Direction</label><select class="field" id="rb-dir" data-f="sort_dir" data-fk="sort_dir" ${sorts.some(([k]) => k === ed.sort_field) ? '' : 'disabled'}>${opt('asc', 'Smallest first / A to Z', ed.sort_dir)}${opt('desc', 'Largest first / Z to A', ed.sort_dir)}</select></div>
        <div><label class="field-label" for="rb-limit">Only the first</label><input class="field" id="rb-limit" type="number" min="1" max="${meta.limits.lines}" step="1" data-f="limit" data-fk="limit" value="${esc(ed.limit)}" placeholder="all lines"></div></div>`)}
      <div class="flex flex-wrap items-center gap-2 sticky bottom-0 bg-surface py-3"><button type="button" class="btn-primary" data-save><span class="material-symbols-outlined text-[18px]">save</span>${ed.id ? 'Save the changes' : 'Save the report'}</button>
        <button type="button" class="btn-secondary" data-cancel>Cancel</button></div>`;
  }

  function previewHtml() {
    const tools = `<div class="flex flex-wrap items-center gap-2 px-4 h-12 border-b border-outline-variant"><h2 class="panel-title">Preview</h2><div class="flex-1"></div>${ds().period
      ? `<label class="text-body-sm text-on-surface-variant" for="rb-pv">for</label><select class="field field-sm !w-auto" id="rb-pv" data-pv>${PRESETS.map(([v, l]) => opt(v, l, pv.preset)).join('')}</select>` : ''}</div>`;
    if (pv.why) return `${tools}<p class="p-4 text-body-md"><span class="pill-warning pill-dot">Not ready</span> ${esc(pv.why)}</p>`;
    const r = pv.result;
    if (!r) return `${tools}<p class="p-4 text-body-md text-on-surface-variant">Preparing the preview…</p>`;
    const rows = r.rows.slice(0, PREVIEW_LINES).map(({ _open, ...row }) => row);   // a preview opens nothing: the report is not kept yet
    return `${tools}<div class="p-4 space-y-3${pv.busy ? ' opacity-60' : ''}">${kpisHtml(r, 'grid grid-cols-2 md:grid-cols-4 gap-3')}
      <p class="text-body-sm text-on-surface-variant">${esc(r.subtitle || '')}</p>
      <p class="text-body-sm text-on-surface-variant">${r.no_period ? '' : `${esc(periodText(r))} · `}${r.rows.length > rows.length ? `the first ${rows.length} of ${r.rows.length} lines; the total is of all ${r.rows.length}` : `${r.rows.length} ${r.rows.length === 1 ? 'line' : 'lines'}`}</p></div>
      <div data-ol-off${pv.busy ? ' class="opacity-60"' : ''}>${tableHtml(r, rows, {}, { sortable: false, maxHeight: '50vh', empty: r.no_period ? 'Nothing matches' : 'Nothing matches in this period — try a longer one' })}</div>`;
  }

  /** The form is drawn again after a choice; the box that was in use keeps the cursor. */
  function drawForm() {
    const host = body.querySelector('[data-form]'); if (!host) return;
    const at = document.activeElement?.dataset?.fk, top = host.scrollTop;
    host.innerHTML = formHtml();
    host.scrollTop = top;
    if (at) host.querySelector(`[data-fk="${CSS.escape(at)}"]`)?.focus({ preventScroll: true });
  }
  function drawPreview() { const host = body.querySelector('[data-preview]'); if (host) host.innerHTML = previewHtml(); }

  async function runPreview() {
    if (!ed) return;
    const version = ++generation, d = definition(true);
    const wait = summary() && !d.spec.group.length ? 'Choose what the summary has one line for.' : !summary() && !d.spec.columns.length ? 'Choose at least one column.' : '';
    if (wait) { Object.assign(pv, { why: wait, result: null, busy: false }); drawPreview(); return; }
    pv.busy = true; if (pv.result) drawPreview();
    try {
      const out = await api.post('/report-builder/preview', { definition: d, query: { preset: pv.preset } });
      if (disposed || version !== generation) return;
      Object.assign(pv, { result: out, why: '', busy: false });
    } catch (err) {
      if (disposed || version !== generation) return;
      Object.assign(pv, { result: null, why: why(err), busy: false });
    }
    drawPreview();
  }
  const later = debounce(runPreview, 350);
  /** A choice was made: draw the form again (unless only words were typed) and bring the preview up to date. */
  const changed = (redraw = true) => { if (redraw) drawForm(); later(); };

  function draw() {
    root.querySelector('[data-new]')?.classList.toggle('hidden', !!ed);
    if (!ed) { body.innerHTML = listHtml() + systemHtml(); return; }
    body.innerHTML = `<div class="grid grid-cols-1 xl:grid-cols-[430px_minmax(0,1fr)] gap-4 items-start">
      <div class="space-y-3 min-w-0" data-form></div>
      <section class="card xl:sticky xl:top-[116px] min-w-0 overflow-hidden" data-preview aria-live="polite"></section></div>`;
    drawForm(); drawPreview();
  }
  const address = (q = '') => history.replaceState({}, '', `/report-builder${q}`);
  function open(next, q) {
    ed = next; opened = JSON.stringify(definition(false));
    Object.assign(pv, { result: null, why: '', busy: false });
    address(q); draw(); runPreview();
    if (!ed.id) body.querySelector('[data-f="title"]')?.focus({ preventScroll: true });
  }
  async function close(ask = true) {
    if (ask && ed && JSON.stringify(definition(false)) !== opened
      && !(await confirmDialog({ title: 'Leave without saving?', message: 'The report as you have set it here is not saved yet.', confirmLabel: 'Leave', tone: 'danger' }))) return;
    later.cancel(); generation++; ed = null; address(); draw();
  }
  const reload = async () => { list = (await api.get('/report-builder/reports')).reports; };
  const kept = (id) => list.find((r) => r.id === +id);

  /* ------------------------------------------------------------- what is pressed, chosen and typed */

  bind(root, 'click', '[data-new]', () => open(blank(meta.datasets[0].id), '?new=1'));
  bind(root, 'click', '[data-act]', async (e, b) => {
    const r = kept(b.dataset.id); if (!r) return;
    const act = b.dataset.act;
    if (act === 'open') { navigate(`/reports?report=${r.report_id}`); return; }
    if (!edit || !r.may_edit) return;
    if (act === 'edit' || act === 'copy') {
      const f = fromKept(r);
      if (!f) { toast('What this report is about is no longer offered — it cannot be changed, only removed', 'warning'); return; }
      if (act === 'copy') Object.assign(f, { id: 0, title: `Copy of ${r.title}`.slice(0, 80) });
      open(f, act === 'edit' ? `?edit=${r.id}` : '?new=1');
      return;
    }
    try {
      if (act === 'toggle') {
        await api.post(`/report-builder/reports/${r.id}/active`, { active: !r.active });
        toast(r.active ? `“${r.title}” is switched off — it is out of every menu, and can be switched on again` : `“${r.title}” is back in the report centre`, 'success');
      }
      if (act === 'remove') {
        if (!(await confirmDialog({ title: `Remove “${r.title}”?`, message: 'Only this report goes — no record of the hospital is touched. To put it away for a while, switch it off instead.', confirmLabel: 'Remove', tone: 'danger' }))) return;
        await api.del(`/report-builder/reports/${r.id}`);
        toast(`“${r.title}” is removed`, 'success');
      }
      await reload(); draw();
    } catch (err) { apiError(err, 'That could not be done'); }
  });

  // the reports of the system: find, open, change, switch off or on, restore
  bind(root, 'click', '[data-sys]', async (e, b) => {
    const r = system.find((x) => x.id === b.dataset.id); if (!r) return;
    const act = b.dataset.sys;
    if (act === 'open') { navigate(`/reports?report=${r.id}`); return; }
    if (!tailors || !r.may_edit) return;
    if (act === 'edit') { editSystem(r.id); return; }
    try {
      if (act === 'toggle') {
        if (r.active && !(await confirmDialog({ title: `Switch off “${r.title}”?`, message: 'It leaves every menu of the report centre and cannot be opened until it is switched on again. Nothing it reads is touched.', confirmLabel: 'Switch off', tone: 'danger' }))) return;
        await api.post(`/report-builder/system/${encodeURIComponent(r.id)}/active`, { active: !r.active });
        toast(r.active ? `“${r.title}” is switched off` : `“${r.title}” is back in the report centre`, 'success');
      }
      if (act === 'restore') {
        if (!(await confirmDialog({ title: `Restore “${r.written_title}”?`, message: 'Its name, place, readers, columns and filters go back to how the report was written, and it is switched on.', confirmLabel: 'Restore' }))) return;
        await api.del(`/report-builder/system/${encodeURIComponent(r.id)}`);
        toast(`“${r.written_title}” is as it was written`, 'success');
      }
      await reloadSys(); draw();
    } catch (err) { toast(why(err), 'warning', { title: 'That could not be done' }); }
  });
  root.addEventListener('input', (e) => { if (e.target.matches('[data-sys-q]')) { sys.q = e.target.value; drawSys(); } });
  root.addEventListener('change', (e) => {
    if (e.target.matches('[data-sys-g]')) { sys.group = e.target.value; drawSys(); }
    if (e.target.matches('[data-sys-changed]')) { sys.changed = e.target.checked; drawSys(); }
  });

  // words and numbers typed: kept as they are typed, the form is not drawn again (the cursor stays where it is)
  root.addEventListener('input', (e) => {
    if (!ed) return;
    const t = e.target;
    if (t.matches('input[data-f="title"], input[data-f="group_name"]')) { ed[t.dataset.f] = t.value; return; }
    if (t.matches('input[data-f="limit"]')) { ed.limit = t.value; changed(false); return; }
    if (t.matches('input[data-w="value"]')) { const c = ed.where[+t.dataset.i]; if (c) { c.value = t.value; changed(false); } }
  });
  // a choice made in a list, a tick or a round button
  root.addEventListener('change', (e) => {
    const t = e.target;
    if (t.matches('[data-pv]')) { pv.preset = t.value; runPreview(); return; }
    if (!ed || t.matches('input[type=text], input[type=number], input:not([type])')) return;
    const f = t.dataset.f, d = ds();
    if (f === 'dataset') {
      // another subject: its usual columns, and nothing that belonged to the one before; a place in the menu that was typed stays, the usual place of a desk follows the desk
      const keep = { id: ed.id, title: ed.title, ...(ed.group_name.trim() && ed.group_name !== menuOf(d) ? { group_name: ed.group_name } : {}) };
      ed = { ...blank(t.value), ...keep };
      Object.assign(pv, { result: null, why: '' });
      drawPreview(); changed(); return;
    }
    if (f === 'perm') { ed.perm = t.value; changed(false); return; }
    if (f === 'shape') { ed.shape = t.value; if (t.value === 'summary' && !ed.group[0]) ed.group = [d.fields.find((x) => x.group)?.key || '', '']; ed.sort_field = ''; changed(); return; }
    if (f === 'group0') { ed.group[0] = t.value; if (!t.value || ed.group[1] === t.value) ed.group[1] = ''; changed(); return; }
    if (f === 'group1') { ed.group[1] = t.value; changed(); return; }
    if (f === 'sort_field' || f === 'sort_dir') { ed[f] = t.value; changed(); return; }
    if (t.dataset.measure) { ed.measures = d.fields.filter((x) => x.sum && (x.key === t.dataset.measure ? t.checked : ed.measures.includes(x.key))).map((x) => x.key); changed(); return; }
    if (t.dataset.filter) { ed.filters = d.filters.map(([k]) => k).filter((k) => (k === t.dataset.filter ? t.checked : ed.filters.includes(k))); changed(false); return; }
    if (t.matches('[data-col-add]') && t.value) { ed.columns.push(t.value); changed(); return; }
    const c = ed.where[+t.dataset.i];
    if (c && t.dataset.w === 'field') { const x = field(t.value); Object.assign(c, { field: t.value, op: x ? x.ops[0][0] : '', value: '', values: [] }); changed(); return; }
    if (c && t.dataset.w === 'op') { c.op = t.value; changed(); return; }
    if (c && t.dataset.wv !== undefined) { c.values = t.checked ? [...new Set([...c.values, t.dataset.wv])] : c.values.filter((v) => v !== t.dataset.wv); changed(false); }
  });
  bind(root, 'click', '[data-col-up], [data-col-down], [data-col-del], [data-cols-set], [data-w-add], [data-w-del]', (e, b) => {
    if (!ed) return;
    const d = b.dataset, move = (k, by) => { const i = ed.columns.indexOf(k), j = i + by; if (i < 0 || j < 0 || j >= ed.columns.length) return; [ed.columns[i], ed.columns[j]] = [ed.columns[j], ed.columns[i]]; };
    if (d.colUp) move(d.colUp, -1);
    if (d.colDown) move(d.colDown, 1);
    if (d.colDel) ed.columns = ed.columns.filter((k) => k !== d.colDel);
    if (d.colsSet) ed.columns = d.colsSet === 'all' ? ds().fields.map((f) => f.key).slice(0, meta.limits.columns) : [...ds().defaults];
    if (d.wAdd !== undefined) ed.where.push({ field: '', op: '', value: '', values: [] });
    if (d.wDel !== undefined) ed.where.splice(+d.wDel, 1);
    changed();
  });
  bind(root, 'click', '[data-cancel]', () => close());
  bind(root, 'click', '[data-save]', async (e, b) => {
    if (!ed || !edit) return;
    const d = definition(false);
    if (d.title.length < 3) { toast('Give the report a name first', 'warning'); body.querySelector('[data-f="title"]')?.focus(); return; }
    if (summary() && !d.spec.group.length) { toast('Choose what the summary has one line for', 'warning'); return; }
    busy(b, true);
    try {
      const saved = ed.id ? await api.put(`/report-builder/reports/${ed.id}`, d) : await api.post('/report-builder/reports', d);
      await reload();
      const mine = kept(saved.id);
      toast(`“${saved.title}” is saved — it is in the report centre under ${saved.group_name}`, 'success', mine?.may_open ? { timeout: 9000, action: { label: 'Open it', run: () => navigate(`/reports?report=${saved.report_id}`) } } : {});
      close(false);
    } catch (err) { busy(b, false); toast(why(err), 'warning', { title: 'The report is not saved' }); }
  });

  // an address may ask for a report to change, or for a new one (the report centre links here)
  const asked = ctx.query.edit ? kept(ctx.query.edit) : null;
  const want = asked?.may_edit ? fromKept(asked) : null;
  if (edit && want) open(want, `?edit=${want.id}`);
  else if (edit && ctx.query.new) open(blank(ctx.query.dataset), '?new=1');
  else { address(); draw(); }
  // the report centre's "Edit this report" for a report of the system
  if (ctx.query.system && !ed) { const r = system.find((x) => x.id === ctx.query.system); if (r?.may_edit && tailors) editSystem(r.id); }
  // another administrator builds, changes or removes a report: the list follows at once. A report being built is never drawn again under the hand.
  const stop = live({ topics: ['admin'], events: ['report_builder.changed'], load: async (context) => {
    if (context?.first) return;                                  // the screen was just drawn from what was read
    const [next, nextSys] = await Promise.all([api.get('/report-builder/reports'), api.get('/report-builder/system')]).then(([a, b]) => [a.reports, b.reports]);
    if (disposed) return;
    const differs = JSON.stringify(next) !== JSON.stringify(list) || JSON.stringify(nextSys) !== JSON.stringify(system);
    list = next; system = nextSys;
    if (differs && !ed) { if (document.activeElement?.matches?.('[data-sys-q]')) drawSys(); else draw(); }   // a search being typed keeps its cursor
  } });
  return () => { disposed = true; generation++; later.cancel(); stop(); };
}
