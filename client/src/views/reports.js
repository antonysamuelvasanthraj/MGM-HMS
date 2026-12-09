/**
 * Report centre. One screen for every management, finance and patient report:
 * choose a report, set the period and filters, then read, chart, print (or
 * save as PDF) and export to Excel or CSV. Each report opens with its summary
 * figures, then a chart, then a searchable, sortable, paged detail table.
 */
import {
  page, eyebrow, card, live, mountPage, api, qs, esc, apiError, can,
} from './_kit.js';
import { chart } from '../charts.js';
import { tableHtml, blocksHtml, kpisHtml, periodText, exportCSV, exportExcel, printReport, rowsInView, openHeads, countText, foldButtons, foldClick, opensHint } from '../report-sheet.js';

const PAGE = 50;
const PRESETS = [['today', 'Today'], ['yesterday', 'Yesterday'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['week', 'This week'], ['month', 'This month'], ['last_month', 'Last month'], ['year', 'This FY'], ['custom', 'Custom']];
const SEGS = [['', 'All departments'], ['OP', 'Outpatient'], ['IP', 'Inpatient'], ['ER', 'Emergency'], ['LAB', 'Laboratory'], ['IMAGING', 'Imaging'], ['PHARMACY', 'Pharmacy'], ['PROCEDURE', 'Procedures'], ['OT', 'OT'], ['ICU', 'ICU'], ['ROOM', 'Room charges'], ['NURSING', 'Nursing'], ['PACKAGE', 'Packages'], ['OTHER', 'Other']];
const CATS = [['', 'All categories'], ['self', 'Normal / cash'], ['insurance', 'Insurance'], ['aarogyasri', 'Aarogyasri'], ['credit', 'Credit'], ['trust', 'Trust'], ['corporate', 'Corporate'], ['free', 'Free'], ['due', 'Due']];
const MODES = [['', 'All modes'], ['cash', 'Cash'], ['upi', 'UPI'], ['debit_card', 'Debit card'], ['credit_card', 'Credit card'], ['bank_transfer', 'Bank transfer'], ['cheque', 'Cheque']];
/** The boxes of the filter bar and what each one sends. A report is sent only the filters it shows. */
const FILTER_KEYS = { range: ['preset', 'from', 'to'], asof: ['to'], segment: ['segment'], category: ['category'], mode: ['mode'], doctor: ['doctor_id'], cashier: ['user_id'], biller: ['user_id'], referral: ['referral_id'],
  patient: ['patient'], medicine: ['medicine'], manufacturer: ['manufacturer'], encounter_type: ['encounter_type'], report_type: ['report_type'], store: ['store'], company: ['company'], svc_category: ['svc_category'],
  dueexcess: ['dueexcess'], account: ['account_id'] };
const shownKeys = (r) => new Set((r?.filters || []).flatMap((k) => FILTER_KEYS[k] || []));

export async function mount(ctx) {
  const cat = await api.get('/reports/catalog');
  if (!cat.reports.length) {
    mountPage(ctx, page({ title: 'Reports', body: card({ body: '<p class="text-body-lg text-on-surface-variant">Your role has no reports assigned.</p>' }) }));
    return;
  }
  const inGroup = ctx.query.group ? cat.reports.find((r) => r.group.toLowerCase() === String(ctx.query.group).toLowerCase()) : null;
  const f = { id: cat.reports.some((r) => r.id === ctx.query.report) ? ctx.query.report : (inGroup || cat.reports[0]).id, preset: 'month', from: '', to: '', segment: '', category: '', mode: '', doctor_id: '', user_id: '', referral_id: '', svc_category: '', report_type: 'summary', dueexcess: '', account_id: '', encounter_type: '', visit_kind: '', store: '', company: '' };
  // a link may open a report with its period and filters already set (a dashboard figure, a button on another screen)
  for (const k of Object.keys(f)) if (k !== 'id' && ctx.query[k] !== undefined && ctx.query[k] !== '') f[k] = String(ctx.query[k]);
  for (const k of ['patient', 'medicine', 'manufacturer']) if (ctx.query[k]) f[k] = String(ctx.query[k]);
  if (f.preset === 'custom' && !f.from) f.from = f.to;
  // what the link asked for beyond the filters this report shows (a line of another report, a figure on a dashboard): kept until another report is picked
  const openedKeys = shownKeys(cat.reports.find((r) => r.id === f.id));
  let extra = ctx.query.report === f.id ? Object.fromEntries(Object.entries(ctx.query).filter(([k, v]) => !['report', 'group'].includes(k) && !openedKeys.has(k) && v !== '' && String(v).length <= 160)) : {};
  /** What is sent for the report now chosen. */
  const sent = () => {
    const r = cat.reports.find((x) => x.id === f.id), keys = shownKeys(r);
    const preset = r.filters.includes('asof') ? 'custom' : f.preset;
    const q = { ...extra };
    for (const k of keys) if (!['preset', 'from', 'to'].includes(k)) q[k] = f[k];
    if (keys.has('preset') || keys.has('to')) Object.assign(q, { preset, from: preset === 'custom' ? (f.from || f.to) : undefined, to: preset === 'custom' ? f.to : undefined });
    return q;
  };
  const groups = [...new Set(cat.reports.map((r) => r.group))];
  // reports are added on the Report Builder screen by an administrator or a login given the right to build; a built report says so
  // in the catalogue (`custom`), and whether this login may change it (`may_edit`: it must be able to read what the report is about)
  const builds = can('report_builder.write') || can('admin.write');
  const root = mountPage(ctx, page({
    wide: true,
    eyebrow: eyebrow('Reports', 'summarize'),
    title: 'Report centre',
    subtitle: 'Reports for every department — view, print or export.',
    body: `<div class="grid grid-cols-1 lg:grid-cols-[250px_1fr] gap-4 items-start">
      <nav class="card p-2 lg:sticky lg:top-[116px] print:hidden lg:max-h-[calc(100vh-132px)] overflow-auto" aria-label="Reports">
        <input type="search" class="field field-sm !h-9 mb-1" placeholder="Find a report…" data-find aria-label="Find a report">
        ${groups.map((g) => `<details data-group="${esc(g)}" ${cat.reports.find((r) => r.id === f.id)?.group === g ? 'open' : ''}>
        <summary class="cursor-pointer px-2 pt-2 pb-1 font-label-sm text-label-sm uppercase tracking-widest text-on-surface-variant">${esc(g)}
          <span class="normal-case tracking-normal">(${cat.reports.filter((r) => r.group === g).length})</span></summary>
        ${cat.reports.filter((r) => r.group === g).map((r) => `<button data-report="${r.id}" data-title="${esc(r.title.toLowerCase())}" class="w-full text-left px-2.5 py-1.5 rounded text-body-md">${esc(r.title)}</button>`).join('')}</details>`).join('')}
        ${builds ? '<a class="btn-ghost btn-sm w-full mt-2 border-t border-outline-variant rounded-none pt-2" href="/report-builder?new=1" data-build><span class="material-symbols-outlined text-[16px]">add</span>Build a report</a>' : ''}
      </nav>
      <div class="space-y-4 min-w-0">
        <div class="card p-3 flex flex-wrap items-end gap-2 print:hidden" data-filters></div>
        <div data-out></div>
      </div></div>`,
  }));

  let result = null, disposeChart = () => {};
  const view = { search: '', sort: null, dir: 1, page: 0, open: new Set() };

  function filters() {
    const r = cat.reports.find((x) => x.id === f.id);
    const has = (k) => r.filters.includes(k);
    const sel = (key, label, opts) => `<div><label class="field-label">${label}</label><select class="field field-sm !h-9" data-k="${key}">${opts.map(([v, l]) => `<option value="${esc(v)}" ${String(f[key]) === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></div>`;
    root.querySelector('[data-filters]').innerHTML = `
      ${has('range') ? sel('preset', 'Period', PRESETS) : ''}
      ${has('asof') ? `<div><label class="field-label">As of</label><input type="date" class="field field-sm !h-9" data-k="to" value="${esc(f.to || result?.to || '')}"></div>` : ''}
      ${has('range') && f.preset === 'custom' ? `<div><label class="field-label">From</label><input type="date" class="field field-sm !h-9" data-k="from" value="${esc(f.from)}"></div>
        <div><label class="field-label">To</label><input type="date" class="field field-sm !h-9" data-k="to" value="${esc(f.to)}"></div>` : ''}
      ${has('segment') ? sel('segment', 'Department', SEGS) : ''}
      ${has('category') ? sel('category', 'Patient category', CATS) : ''}
      ${has('mode') ? sel('mode', 'Payment mode', MODES) : ''}
      ${has('doctor') ? sel('doctor_id', 'Doctor', [['', 'All doctors'], ...cat.doctors.map((d) => [d.id, d.name])]) : ''}
      ${has('cashier') ? sel('user_id', 'Received by', [['', 'All users'], ...(cat.cashiers || []).map((u) => [u.id, u.name])]) : ''}
      ${has('biller') ? sel('user_id', "User's name", [['', 'All users'], ...(cat.billers || []).map((u) => [u.id, u.name])]) : ''}
      ${has('referral') ? sel('referral_id', 'Referral doctor', [['', 'All referrals'], ...(cat.referrals || []).map((u) => [u.id, u.name])]) : ''}
      ${has('patient') ? `<div><label class="field-label">Patient / UHID</label><input class="field field-sm" data-k="patient" value="${esc(f.patient || '')}"></div>` : ''}
      ${has('medicine') ? `<div><label class="field-label">Medicine / generic</label><input class="field field-sm" data-k="medicine" value="${esc(f.medicine || '')}"></div>` : ''}
      ${has('manufacturer') ? `<div><label class="field-label">Manufacturer</label><input class="field field-sm" data-k="manufacturer" value="${esc(f.manufacturer || '')}"></div>` : ''}
      ${has('encounter_type') ? sel('encounter_type','Encounter type',[['','All'],['OP','OP'],['IP','IP']]) : ''}
      ${has('report_type') ? sel('report_type', 'Report type', r.options?.report_type || [['summary', 'Summary'], ['detailed', 'Detailed'], ['toggle', 'Toggle down'], ['doctor', 'Doctor wise']]) : ''}
      ${has('store') ? sel('store', 'Store', [['', 'All stores'], ...(cat.stores || []).map((x) => [x, x])]) : ''}
      ${has('company') ? sel('company', 'Company', [['', 'All companies'], ...(cat.companies || []).map((x) => [x, x])]) : ''}
      ${has('svc_category') ? sel('svc_category', 'Category master', [['', 'All categories'], ...(cat.service_categories || []).map((c) => [c, c])]) : ''}
      ${has('dueexcess') ? sel('dueexcess', 'Due / Excess', [['', 'Due and excess'], ['due', 'Due'], ['excess', 'Excess']]) : ''}
      ${has('account') ? sel('account_id', 'Account', [['', 'Choose account'], ...cat.accounts.map((a) => [a.id, `${a.code} · ${a.name}`])]) : ''}
      ${Object.keys(extra).length ? '<div class="flex items-center gap-2 self-end"><span class="pill-info">Opened from a line — shows only what was behind it</span><button class="btn-ghost btn-sm" data-all-lines>Show the whole report</button></div>' : ''}
      <div class="flex-1"></div>
      ${builds && r.custom && r.may_edit ? `<a class="btn-ghost btn-sm" href="/report-builder?edit=${esc(r.id.replace(/^custom_/, ''))}" data-edit-built><span class="material-symbols-outlined text-[16px]">edit</span>Edit this report</a>` : ''}
      ${builds && !r.custom && r.may_tailor ? `<a class="btn-ghost btn-sm" href="/report-builder?system=${encodeURIComponent(r.id)}" data-edit-system title="Rename it, choose its columns, filters and readers, or switch it off"><span class="material-symbols-outlined text-[16px]">edit</span>Edit this report</a>` : ''}
      <button class="btn-secondary btn-sm" data-xls><span class="material-symbols-outlined text-[16px]">table_view</span>Excel</button>
      <button class="btn-secondary btn-sm" data-csv>CSV</button>
      <button class="btn-secondary btn-sm" data-pdf><span class="material-symbols-outlined text-[16px]">print</span>Print / PDF</button>`;
  }

  let generation = 0, disposed = false;
  async function run(context = {}) {
    const version = ++generation;
    root.querySelectorAll('[data-report]').forEach((b) => {
      b.className = `w-full text-left px-2.5 py-1.5 rounded text-body-md ${b.dataset.report === f.id ? 'bg-primary-fixed text-primary font-semibold' : 'hover:bg-surface-container-low'}`;
      b.setAttribute('aria-current', b.dataset.report === f.id ? 'page' : 'false');
    });
    if (!context.live) filters();
    const out = root.querySelector('[data-out]');
    if (!context.live) out.innerHTML = '<div class="card p-10 text-center text-on-surface-variant">Running report…</div>';
    try {
      const nextResult = await api.get(`/reports/run/${f.id}${qs(sent())}`);
      if (disposed || version !== generation) return;
      result = nextResult;
    } catch (err) { if (disposed || version !== generation) return; apiError(err, 'Report failed'); if (!context.live) out.innerHTML = ''; return; }
    disposeChart();
    if (!context.live) Object.assign(view, { search: '', sort: null, dir: 1, page: 0, open: openHeads(result) });
    out.innerHTML = render(result);
    if (context.live && out.querySelector('[data-search]')) out.querySelector('[data-search]').value = view.search;
    drawTable();
    const top = result.chart?.top, key = result.chart?.series?.[0]?.key;
    const data = top ? [...result.rows].sort((a, b) => (+b[key] || 0) - (+a[key] || 0)).slice(0, top) : result.rows;
    disposeChart = result.chart && result.rows.length ? chart(out.querySelector('[data-chart]'), { ...result.chart, data, height: 230 }) : () => {};
    // the address keeps the report as it is read, so coming back from a patient or a bill opened from a line returns to it
    history.replaceState({}, '', `/reports${qs({ report: f.id, ...sent() })}`);
  }

  /** Search, sort, folding and paging work on the rows already fetched; totals stay those of the whole report. */
  const visibleRows = () => rowsInView(result, view);
  function drawTable() {
    const host = root.querySelector('[data-table]');
    if (!host || !result) return;
    const rows = visibleRows();
    const pages = result.collapsible ? 1 : Math.max(1, Math.ceil(rows.length / PAGE));   // a folded report is read whole: a page break would cut a group
    view.page = Math.min(view.page, pages - 1);
    host.innerHTML = tableHtml(result, result.collapsible ? rows : rows.slice(view.page * PAGE, (view.page + 1) * PAGE), view);
    root.querySelector('[data-count]').textContent = countText(result, rows.length);
    root.querySelector('[data-pager]').innerHTML = pages > 1 ? `<span class="text-body-sm text-on-surface-variant">Page ${view.page + 1} of ${pages}</span>
      <button class="btn-secondary btn-sm" data-pg="-1" ${view.page ? '' : 'disabled'}>Previous</button>
      <button class="btn-secondary btn-sm" data-pg="1" ${view.page < pages - 1 ? '' : 'disabled'}>Next</button>` : '';
  }
  root.addEventListener('input', (e) => {
    if (e.target.matches('[data-search]')) { view.search = e.target.value; view.page = 0; drawTable(); }
    if (e.target.matches('[data-find]')) {
      const s = e.target.value.trim().toLowerCase();
      root.querySelectorAll('[data-report]').forEach((b) => { b.hidden = !!s && !b.dataset.title.includes(s); });
      root.querySelectorAll('[data-group]').forEach((d) => {
        const any = [...d.querySelectorAll('[data-report]')].some((b) => !b.hidden);
        if (s) d.open = any;
        d.hidden = !!s && !any;
      });
    }
  });

  root.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('tr[data-toggle]')) { e.preventDefault(); e.target.click(); } });
  root.addEventListener('click', async (e) => {
    if (result && foldClick(result, view, e.target)) { drawTable(); return; }
    const th = e.target.closest('[data-sort]');
    if (th) { view.dir = view.sort === th.dataset.sort ? -view.dir : 1; view.sort = th.dataset.sort; drawTable(); return; }
    const pg = e.target.closest('[data-pg]');
    if (pg) { view.page += +pg.dataset.pg; drawTable(); return; }
    const b = e.target.closest('[data-report]');
    if (b) { if (b.dataset.report !== f.id) extra = {}; f.id = b.dataset.report; run(); return; }
    if (e.target.closest('[data-all-lines]')) { extra = {}; run(); return; }
    const format=e.target.closest('[data-csv]')?'csv':e.target.closest('[data-xls]')?'excel':e.target.closest('[data-pdf]')?'pdf':null;
    if(format && result){
      try{await api.post(`/reports/export/${result.id}`,{format,query:{...sent(),preset:'custom',from:result.from,to:result.to}});
        if(format==='csv')exportCSV(result,view);
        if(format==='excel')exportExcel(result,view);
        if(format==='pdf')printReport(result,view);
      }catch(error){apiError(error,'Could not authorise the report export');}
    }
  });
  root.addEventListener('change', (e) => {
    const k = e.target.dataset.k;
    if (!k) return;
    f[k] = e.target.value;
    if (k === 'preset' && f.preset === 'custom') { f.from = result?.from || ''; f.to = result?.to || ''; filters(); return; }
    if ((k === 'from' || k === 'to') && f.preset === 'custom' && !(f.from && f.to)) return;
    run();
  });
  const stop = live({ topics: ['audit', 'billing', 'accounts', 'inventory', 'pharmacy', 'clinical', 'ipd', 'lab', 'imaging', 'admin', 'stores'], load: run });
  return () => { disposed = true; generation++; stop(); disposeChart(); };
}

/* ------------------------------------------------------------------ render */

/** The table, the summary tables, Print, Excel and CSV are drawn by report-sheet.js — the same sheet a dashboard list uses. */
function render(r) {
  if (r.note) return card({ title: r.title, body: `<p class="text-body-lg text-on-surface-variant">${esc(r.note)}</p>` });
  const period = r.no_period ? '' : periodText(r);
  const kpis = kpisHtml(r);
  const tools = `<div class="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-outline-variant print:hidden">
      <input type="search" class="field field-sm !h-8 max-w-xs" placeholder="Search in this report…" data-search aria-label="Search rows">
      <span class="text-body-sm text-on-surface-variant" data-count></span>${foldButtons(r)}
      ${r.collapsible ? `<span class="text-body-sm text-on-surface-variant">Press a line in bold to open it. Print, Excel and CSV carry what is open.</span>` : opensHint(r)}<div class="flex-1"></div><div class="flex items-center gap-2" data-pager></div></div>`;
  return `<div class="space-y-4">${kpis}
    ${r.chart && r.rows.length ? card({ title: r.title, subtitle: period, body: '<div data-chart class="min-h-[230px]"></div>' }) : ''}
    ${card({ title: r.chart || kpis ? `${r.title} — detail` : r.title, subtitle: [period, r.filters_text && esc(r.filters_text)].filter(Boolean).join(' · '), pad: false,
      body: `${r.subtitle ? `<p class="px-4 pt-2.5 text-body-sm text-on-surface-variant">${esc(r.subtitle)}</p>` : ''}${tools}<div data-table></div>` })}
    ${blocksHtml(r)}</div>`;
}
