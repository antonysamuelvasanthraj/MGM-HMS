/**
 * Hospital settings.
 *
 * Includes the two policy switches the brief singles out: whether ordinary OP
 * calling waits for payment and for vitals. Emergency care ignores both.
 */
import {
  page, eyebrow, card, live, mountPage, apiError, busy,
  api, state, can,
  $, $$, esc, bind, toast, kpi, emptyState, modal,
} from './_kit.js';
import { loadMeta } from '../store.js';
import { saveEdit, changedFields } from '../edit-merge.js';

export async function mount(ctx) {
  const root = mountPage(ctx, `<div class="p-6"></div>`);
  let s = {}, schema = null, tab = new URLSearchParams(location.search).get('tab') || 'hospital';
  let dirty = false;
  let renderedSettings = '';
  root.addEventListener('input', (e) => { if (e.target.closest('[data-sf]')) dirty = true; });
  root.addEventListener('change', (e) => { if (e.target.closest('[data-sf]')) dirty = true; });
  async function load(context = {}) {
    if (context.live && dirty) return;
    [s, schema] = await Promise.all([api.get('/settings'), schema || api.get('/settings/schema')]);
    const signature = JSON.stringify(s);
    if (context.live && signature === renderedSettings) return;
    renderedSettings = signature;
    dirty = false;
    tab = root.querySelector('[data-tab-btn][aria-selected="true"]')?.dataset.tabBtn || tab;
    root.innerHTML = view(s, schema, tab);
    wire(root, load, schema, s);
  }
  return live({ topics: ['system', 'admin'], events: ['settings.changed', 'user.saved'], load });
}

/** One field drawn from the settings registry. */
function field(f, s) {
  const v = s[f.key] ?? f.def ?? '';
  const hint = `${f.hint ? `<p class="text-body-sm text-on-surface-variant mt-1">${esc(f.hint)}</p>` : ''}${f.placeholders ? `<p class="text-body-sm mt-1">Placeholders: ${f.placeholders.map((p) => `<code class="font-data-mono">${esc(p)}</code>`).join(' ')}</p>` : ''}<p class="text-body-sm text-danger mt-1 hidden" data-err="${f.key}" role="alert"></p>`;
  const wide = f.wide || f.type === 'textarea' ? 'md:col-span-2' : '';
  const ro = can('admin.write') ? '' : 'disabled';
  if (f.type === 'bool') return `<label class="flex items-start gap-3 p-3 rounded-lg border border-outline-variant cursor-pointer hover:bg-surface-container-low ${wide}" data-field="${f.key}">
      <input type="checkbox" name="${f.key}" ${v === '1' ? 'checked' : ''} class="mt-0.5" ${ro}>
      <span><span class="block font-label-lg text-label-lg">${esc(f.label)}</span><span class="block text-body-md text-on-surface-variant mt-0.5">${esc(f.hint || '')}</span>
      <span class="block text-body-sm text-danger mt-1 hidden" data-err="${f.key}" role="alert"></span></span></label>`;
  const label = `<label class="field-label" for="set-${f.key}">${esc(f.label)}${f.required ? ' *' : ''}</label>`;
  if (f.type === 'enum') return `<div class="${wide}" data-field="${f.key}">${label}<select class="field" id="set-${f.key}" name="${f.key}" ${ro}>${f.options.map(([o, l]) => `<option value="${esc(o)}" ${String(v) === o ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>${hint}</div>`;
  if (f.type === 'textarea') return `<div class="${wide}" data-field="${f.key}">${label}<textarea class="field" rows="3" id="set-${f.key}" name="${f.key}" maxlength="${f.max || 2000}" placeholder="${esc(f.sample || '')}" ${ro}>${esc(v)}</textarea>${hint}</div>`;
  if (f.type === 'int') return `<div class="${wide}" data-field="${f.key}">${label}<input class="field" type="number" id="set-${f.key}" name="${f.key}" value="${esc(v)}" min="${f.min}" max="${f.max}" step="1" ${ro}>${hint}</div>`;
  const type = f.type === 'secret' ? 'password' : f.type === 'url' ? 'url' : 'text';
  return `<div class="${wide}" data-field="${f.key}">${label}<input class="field" type="${type}" id="set-${f.key}" name="${f.key}" value="${esc(v)}" ${f.max ? `maxlength="${f.max}"` : ''} ${f.required ? 'required' : ''} ${f.type === 'secret' ? 'autocomplete="new-password"' : ''} ${ro}>${hint}</div>`;
}

function view(s, schema, tab) {
  const fields = (g) => schema.settings.filter((f) => f.group === g && (!f.admin || can('admin.view')));
  const grid = (g, title, subtitle = '') => card({ title, subtitle, body: `<div class="grid grid-cols-1 md:grid-cols-2 gap-3">${fields(g).map((f) => field(f, s)).join('')}</div>` });
  const extra = {
    hospital: `${card({ title: 'Logo & letterhead', subtitle: 'Upload your own images — no code change. PNG, JPEG or WEBP, up to 2 MB.', body: '<div data-branding class="grid grid-cols-1 md:grid-cols-2 gap-4"></div>' })}
      ${can('admin.write') ? card({ title: 'Masters', subtitle: 'Everything else the hospital configures lives in these screens.', body: `<div class="flex flex-wrap gap-2">${[['users', 'Users & roles'], ['tariff', 'Services, prices & lab templates'], ['wards', 'Wards & beds'], ['medicines', 'Medicines & units'], ['suppliers', 'Suppliers'], ['packages', 'Packages'], ['payers', 'Payers & TPAs'], ['visiting-doctors', 'Visiting doctors'], ['accounts', 'Accounts'], ['templates', 'Clinical templates']].map(([route, label]) => `<a class="btn-secondary" href="/${route}">${label}</a>`).join('')}</div>` }) : ''}
      ${card({ title: 'Fixed for this installation', body: `<div class="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div><label class="field-label">Financial year</label><p class="field">${esc(s.server_financial_year || '')} (April–March)</p></div>
        <div><label class="field-label">Currency</label><p class="field">Indian rupee (₹)</p></div>
        <div><label class="field-label">Server timezone</label><p class="field">${esc(s.server_timezone || '')}</p><p class="text-body-sm mt-1">Set the server computer to Asia/Kolkata.</p></div></div>` })}`,
    op: `${card({ title: 'Hospital operating mode', subtitle: 'Paper, paperless or both — one choice for the whole hospital. Only the Hospital Admin can change it.', body: '<div data-opmode class="text-body-md text-on-surface-variant">Loading…</div>' })}
      ${card({ title: 'Doctor clinic hours', subtitle: 'Recurring sessions shown on the appointment board', actions: can('admin.write') ? '<button type="button" class="btn-secondary" data-new-clinic disabled aria-busy="true">Add clinic session</button>' : '', body: '<div data-clinics class="overflow-auto">Loading clinic sessions…</div>' })}`,
    messages: card({ title: 'Integrations status', subtitle: 'Live check of every connection the HMS uses.', actions: '<button type="button" class="btn-ghost btn-sm" data-int-refresh><span class="material-symbols-outlined text-[16px]">refresh</span> Check again</button>', body: '<div data-integrations class="text-body-md text-on-surface-variant">Checking…</div>' }),
    reports: card({ title: 'Reports of your own', subtitle: 'Built on a screen, without code — they appear in the report centre.',
      actions: can('admin.write') ? '<a class="btn-primary btn-sm" href="/report-builder?new=1"><span class="material-symbols-outlined text-[16px]">add</span>Build a report</a>' : '',
      body: '<div data-built-reports class="text-body-md text-on-surface-variant">Loading…</div>' }),
    security: card({ title: 'Demo logins', subtitle: 'One demo account for every department — for demonstrations and staff training', body: '<div data-demo class="text-body-md text-on-surface-variant">Loading…</div>' }),
    system: `${card({ title: 'Backups', subtitle: 'A full copy (database, uploads, counselling audio) is made automatically once a day', body: '<div data-backups class="text-body-md text-on-surface-variant">Loading…</div>' })}
      ${card({ title: 'Document numbering', subtitle: 'Prefix, digits and reset period of every number series. {P} becomes the date (daily series) or the financial year (yearly series). A number already issued is never issued again.', pad: false, body: '<div data-sequences class="overflow-auto text-body-md text-on-surface-variant p-4">Loading…</div>' })}`,
  };
  const titles = Object.fromEntries(schema.groups);
  return page({
    eyebrow: eyebrow('Administration', 'settings'),
    title: 'Hospital Settings',
    subtitle: 'Every setting of the HMS in one place. Changes apply on every desk at once — no code change, every change audited.',
    actions: can('admin.write') ? `<button class="btn-primary" data-save><span class="material-symbols-outlined text-[18px]">save</span> Save settings</button>` : '',
    body: `${can('admin.view') ? '<div data-golive></div>' : ''}
      <div class="flex flex-wrap gap-1 border-b border-outline-variant mb-4" role="tablist">${schema.groups.map(([g, l]) => `<button type="button" role="tab" class="px-3 py-2 text-body-md font-medium border-b-2 ${g === tab ? 'border-primary text-primary' : 'border-transparent text-on-surface-variant hover:text-on-surface'}" data-tab-btn="${g}" aria-selected="${g === tab}">${esc(l)}<span class="hidden ml-1 inline-block w-2 h-2 rounded-full bg-danger" data-tab-err="${g}"></span></button>`).join('')}</div>
      <form data-sf class="space-y-5" novalidate>${schema.groups.map(([g]) => `<section data-tab="${g}" class="space-y-5 ${g === tab ? '' : 'hidden'}" role="tabpanel">${fields(g).length ? grid(g, titles[g]) : ''}${extra[g] || ''}</section>`).join('')}</form>`,
  });
}

async function paintBranding(root) {
  const host = root.querySelector('[data-branding]');
  if (!host) return;
  const s = state.meta?.settings || {};
  const item = (kind, title, hint) => `<div class="rounded-lg border border-outline-variant p-3">
      <div class="font-label-lg">${title}</div><p class="text-body-sm text-on-surface-variant">${hint}</p>
      <div class="my-2 h-24 flex items-center justify-center bg-surface-container-low rounded"><img src="/branding/${kind}?v=${Date.now()}" alt="${title}" class="max-h-24 max-w-full object-contain" data-brand-img="${kind}"></div>
      ${can('admin.write') ? `<div class="flex flex-wrap gap-2"><label class="btn-secondary btn-sm cursor-pointer"><span class="material-symbols-outlined text-[16px]">upload</span> Upload<input type="file" accept="image/png,image/jpeg,image/webp" class="hidden" data-brand-file="${kind}"></label>
        <button type="button" class="btn-ghost btn-sm" data-brand-reset="${kind}">Use the built-in image</button></div>` : ''}</div>`;
  host.innerHTML = item('logo', 'Hospital logo', 'Sign-in page, side menu, patient portal, token display and the letterhead.') + item('banner', 'Letterhead banner', 'Across the top of printed documents when “Uploaded banner image” is chosen above, and on admission forms.');
  host.querySelectorAll('[data-brand-file]').forEach((input) => input.addEventListener('change', async () => {
    const file = input.files[0]; if (!file) return;
    if (file.size > 2 * 1024 * 1024) { toast('The image must be 2 MB or smaller', 'warning'); return; }
    const data = await new Promise((ok, bad) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = bad; r.readAsDataURL(file); });
    try { await api.post(`/admin/branding/${input.dataset.brandFile}`, { data }); await loadMeta(true); toast('Image uploaded — every screen and print uses it now', 'success'); paintBranding(root); }
    catch (e) { apiError(e, 'Image not uploaded'); }
  }));
  host.querySelectorAll('[data-brand-reset]').forEach((b) => b.addEventListener('click', async () => {
    try { await api.del(`/admin/branding/${b.dataset.brandReset}`); await loadMeta(true); toast('Back to the built-in image', 'success'); paintBranding(root); } catch (e) { apiError(e); }
  }));
}

async function paintIntegrations(root) {
  const host = root.querySelector('[data-integrations]');
  if (!host) return;
  let d;
  try { d = await api.get('/admin/integrations'); } catch { host.textContent = 'Integration status is visible to administrators.'; return; }
  if (!root.isConnected) return;
  const ok = (good, text) => `<span class="${good ? 'pill-success' : 'pill-warning'} pill-dot">${esc(text)}</span>`;
  const row = (title, state, detail, action = '') => `<tr><td class="font-label-lg whitespace-nowrap">${title}</td><td>${state}</td><td class="text-body-sm">${detail}</td><td class="text-right">${action}</td></tr>`;
  host.innerHTML = `<table class="tbl"><tbody>
    ${row('SMS / WhatsApp', ok(d.sms.configured, d.sms.configured ? 'Gateway set' : 'Manual sending'), `${d.sms.queued} waiting · ${d.sms.failed} failed${d.sms.last_sent ? ` · last sent ${esc(d.sms.last_sent)}` : ''}${d.sms.last_error ? `<br><span class="text-danger">Last error: ${esc(d.sms.last_error)}</span>` : ''} · daily reminders ${d.sms.reminders ? 'on' : 'off'}`,
      d.sms.configured && can('admin.write') ? '<div class="flex gap-1 justify-end"><input class="field field-sm !w-36" placeholder="Mobile no." data-sms-test-no inputmode="numeric"><button type="button" class="btn-secondary btn-sm" data-sms-test>Send test</button></div>' : '<a class="btn-ghost btn-sm" href="/messages">Patient messages</a>')}
    ${row('Counselling transcription', ok(d.transcription.ready, d.transcription.ready ? 'Ready' : 'Not found'), `Program ${d.transcription.program_found ? 'found' : '<b>missing</b>'}: <span class="font-data-mono">${esc(d.transcription.program)}</span><br>Model ${d.transcription.model_found ? 'found' : '<b>missing</b>'}: <span class="font-data-mono">${esc(d.transcription.model)}</span>`)}
    ${row('Backups', ok(d.backups.writable && d.backups.count > 0, d.backups.writable ? `${d.backups.count} kept` : 'Folder not writable'), `<span class="font-data-mono">${esc(d.backups.folder)}</span>${d.backups.latest ? ` · latest ${esc(d.backups.latest.at)}` : ' · none yet'} · keeps ${d.backups.keep}`)}
    ${row('Report QR / cloud', ok(d.cloud.ok, d.cloud.enabled ? 'Cloud on' : 'This server'), d.cloud.enabled ? esc(d.cloud.url || 'No cloud address — set one below') : 'QR links open on the hospital network')}
    ${row('Cloud sync queue', ok(true, d.sync.enabled ? 'On' : 'Off'), `${d.sync.queued} change(s) waiting`)}
    ${row('Logo & banner', ok(true, `Logo ${d.branding.logo}`), `Banner ${esc(d.branding.banner)}`)}
  </tbody></table><p class="text-body-sm mt-2">Checked ${esc(d.checked_at)}.</p>`;
  host.querySelector('[data-sms-test]')?.addEventListener('click', async (e) => {
    const b = e.currentTarget; busy(b, true, 'Sending');
    try { const r = await api.post('/admin/integrations/sms-test', { mobile: host.querySelector('[data-sms-test-no]').value }); toast(r.ok ? `Gateway accepted the test message (${r.status})` : `Not sent: ${r.error}`, r.ok ? 'success' : 'warning'); paintIntegrations(root); }
    catch (err) { apiError(err); } finally { busy(b, false); }
  });
}

async function paintSequences(root) {
  const host = root.querySelector('[data-sequences]');
  if (!host) return;
  let rows;
  try { rows = await api.get('/admin/sequences'); } catch { host.textContent = 'Visible to administrators.'; return; }
  if (!root.isConnected) return;
  const per = { day: 'Every day', year: 'Every financial year', '': 'Never' };
  host.classList.remove('p-4');
  host.innerHTML = `<table class="tbl"><thead><tr><th>Series</th><th>Prefix</th><th>Digits</th><th>Date part {P}</th><th>Next number</th><th>Next issued</th><th></th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td class="font-label-lg">${esc(r.label)}</td><td class="font-data-mono">${esc(r.prefix)}</td><td>${r.width}</td><td>${per[r.period || '']}</td><td>${r.next_val}</td><td class="font-data-mono">${esc(r.example)}</td>
      <td class="text-right">${can('admin.write') ? `<button type="button" class="btn-ghost btn-xs" data-seq="${esc(r.name)}">Edit</button>` : ''}</td></tr>`).join('')}</tbody></table>`;
  host.querySelectorAll('[data-seq]').forEach((b) => b.addEventListener('click', () => {
    const r = rows.find((x) => x.name === b.dataset.seq);
    modal({ title: `Numbering — ${r.label}`, size: 'md', stack: true,
      body: `<div class="grid grid-cols-2 gap-3">
        <div class="col-span-2"><label class="field-label">Prefix</label><input class="field font-data-mono" data-q-prefix value="${esc(r.prefix)}" maxlength="24"><p class="text-body-sm text-on-surface-variant mt-1">{P} is replaced by the date (daily) or financial year (yearly), e.g. BL-{P}-.</p></div>
        <div><label class="field-label">Digits</label><input class="field" type="number" min="3" max="8" data-q-width value="${r.width}"></div>
        <div><label class="field-label">Date part</label><select class="field" data-q-period>${Object.entries(per).map(([k, l]) => `<option value="${k}" ${(r.period || '') === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        <div><label class="field-label">Next number</label><input class="field" type="number" min="${r.next_val}" data-q-next value="${r.next_val}"><p class="text-body-sm text-on-surface-variant mt-1">Can only go up.</p></div>
        <div><label class="field-label">Next issued</label><p class="field font-data-mono" data-q-example>${esc(r.example)}</p></div>
        <div class="col-span-2"><label class="field-label">Reason *</label><input class="field" data-q-reason placeholder="e.g. new financial year format"></div></div>`,
      footer: '<button class="btn-secondary" data-close>Cancel</button><button class="btn-primary" data-q-save>Save numbering</button>',
      onMount(m, close) {
        const q = (x) => m.querySelector(x);
        q('[data-q-save]').onclick = async (ev) => {
          busy(ev.currentTarget, true);
          try { await api.patch(`/admin/sequences/${encodeURIComponent(r.name)}`, { prefix: q('[data-q-prefix]').value, width: q('[data-q-width]').value, period: q('[data-q-period]').value, next_val: q('[data-q-next]').value, reason: q('[data-q-reason]').value });
            close(); toast('Numbering saved — the next document uses it', 'success'); paintSequences(root); }
          catch (e) { apiError(e, 'Numbering not saved'); busy(ev.currentTarget, false); }
        };
      } });
  }));
}

/** The Reports tab: what has been built on the Report Builder screen, and the way there. */
async function paintBuiltReports(root) {
  const host = root.querySelector('[data-built-reports]');
  if (!host) return;
  try {
    const { reports } = await api.get('/report-builder/reports');
    host.innerHTML = `<p>A built report is a list or a summary of what the hospital records — visits, patients, stays, bills, charges and receipts at reception; lab tests and result values; pharmacy sales, purchases, stock and transfers; ledger postings, expenses, refunds and supplier payments in accounts — with the columns, conditions and totals you choose. It appears in the report centre with print, Excel and CSV like every other report, and only for the logins you choose.</p>
      <p class="mt-2">To let someone else build reports, give their login the role <b>Reports Officer</b>, or tick <b>Build reports</b> on their role — both in <a class="text-primary underline underline-offset-2" href="/users">Users &amp; Roles</a>. A login builds only from what it may itself read.</p>
      <p class="mt-2">The reports that come with the application are changed on the same screen, under <b>Reports of the system</b>: another name or menu, fewer readers, which columns show and under what heading, which filters the reader gets — or switched off. Their figures never change, and <b>Restore</b> puts a report back as it was written.</p>
      ${reports.length ? `<ul class="mt-3 space-y-1.5">${reports.map((r) => `<li class="flex flex-wrap items-center gap-2"><span class="font-medium text-on-surface">${esc(r.title)}</span><span>${esc(r.dataset_label)} · in the menu under ${esc(r.group_name)}</span>${r.active ? '<span class="pill-success pill-dot">In the report centre</span>' : '<span class="pill-neutral pill-dot">Switched off</span>'}</li>`).join('')}</ul>` : '<p class="mt-3">No report has been built yet.</p>'}
      <div class="mt-4"><a class="btn-secondary" href="/report-builder">Open the Report Builder</a></div>`;
  } catch { host.textContent = 'The built reports could not be loaded.'; }
}

async function paintBackups(root) {
  const host = root.querySelector('[data-backups]');
  if (!host) return;
  try {
    const b = await api.get('/system/backups');
    host.innerHTML = `<div class="flex flex-wrap items-center gap-3"><span>${b.count} backup(s) in <span class="font-data-mono">${esc(b.folder)}</span>${b.latest ? ` · latest ${esc(b.latest.name)} (${esc(b.latest.at)})` : ''}</span>
      ${can('admin.write') ? '<button type="button" class="btn-secondary btn-sm" data-backup-now>Back up now</button>' : ''}</div>
      <p class="mt-2">${b.offsite ? `Last copy taken off this computer: <strong>${esc(b.offsite.name || 'a backup')}</strong> on ${esc(b.offsite.at)}${b.offsite.to ? ` to ${esc(b.offsite.to)}` : ''}. ` : 'No copy has left this computer yet. '}A backup on the same computer does not survive a disk failure: on the owner's computer run <span class="font-data-mono">npm run backup:pull</span> in the project folder at least weekly, or copy this folder to another drive.</p>`;
    host.querySelector('[data-backup-now]')?.addEventListener('click', async (e) => {
      const button=e.currentTarget;busy(button, true);
      try { const r = await api.post('/system/backups/now', {}); toast(r.made ? 'Backup written' : "Today's backup already exists", 'success'); paintBackups(root); }
      catch (err) { apiError(err); } finally { busy(button, false); }
    });
  } catch { host.textContent = 'Backup status is visible to administrators.'; }
}

const MODE_TEXT = {
  paper: ['Paper', 'Doctors write prescriptions and test requests on paper. Reception enters the tests and bills them; pharmacy dispenses from the paper prescription. Doctor queue and consultation screens are hidden.'],
  paperless: ['Paperless', 'Doctors consult, prescribe and order tests in the HMS. Orders route to reception, the lab, imaging and the pharmacy queue by themselves.'],
  hybrid: ['Hybrid (both)', 'Both ways at once: the doctor portal stays on, and reception, the lab and radiology can also enter paper requests. A test already open on the visit asks before it is ordered twice.'],
};
const AREA = [['doctor', 'Doctor consultation & prescriptions'], ['lab', 'Lab & imaging requests'], ['pharmacy', 'Pharmacy dispensing']];
async function paintOpMode(root) {
  const host = root.querySelector('[data-opmode]');
  if (!host) return;
  let d;
  try { d = await api.get('/admin/operating-mode'); } catch (e) { host.textContent = 'Could not load the operating mode.'; return; }
  if (!root.isConnected) return;
  const ways = (x) => [x.digital && 'screens', x.paper && 'paper'].filter(Boolean).join(' + ') || '—';
  host.innerHTML = `<div class="flex flex-wrap items-start justify-between gap-3">
      <div><div class="text-label-sm uppercase tracking-wide">Current mode</div>
        <div class="text-headline-sm font-semibold text-on-surface">${esc(MODE_TEXT[d.mode][0])}</div>
        <p class="max-w-2xl mt-1">${esc(MODE_TEXT[d.mode][1])}</p>
        ${d.since ? `<p class="text-body-sm mt-1">Since ${esc(d.since)}</p>` : ''}</div>
      ${d.can_change ? '<button type="button" class="btn-secondary" data-change-mode>Change mode</button>' : '<span class="text-body-sm">Only the Hospital Admin can change this.</span>'}
    </div>
    <div class="grid grid-cols-1 md:grid-cols-3 gap-3 mt-3">${AREA.map(([k, l]) => `<div class="rounded-lg border border-outline-variant p-3">
      <div class="text-label-sm uppercase tracking-wide">${l}</div><div class="font-semibold text-on-surface mt-0.5">${ways(d.effective[k])}</div></div>`).join('')}</div>
    <p class="mt-3 text-body-sm">Registration, billing, collections, admissions, stock and accounts work the same in every mode. A change applies to new work; nothing already recorded is changed.
      ${d.mode !== 'paperless' ? ` Lab and radiology may record paper requests themselves: <b>${d.dept_entry ? 'on' : 'off'}</b>. Warning before ordering the same test twice: <b>${d.duplicate_guard ? 'on' : 'off'}</b>.` : ''}</p>
    ${d.history.length ? `<details class="mt-3"><summary class="cursor-pointer font-label-lg text-on-surface">Change history (${d.history.length})</summary>
      <table class="tbl mt-2"><thead><tr><th>When</th><th>From</th><th>To</th><th>By</th><th>Reason</th></tr></thead><tbody>${d.history.map((h) => `<tr>
        <td class="font-data-mono">${esc(h.changed_at)}</td><td>${esc(MODE_TEXT[h.from_mode]?.[0] || h.from_mode || '—')}</td><td>${esc(MODE_TEXT[h.to_mode]?.[0] || h.to_mode)}</td>
        <td>${esc(h.changed_by_name || '')}</td><td>${esc(h.reason)}</td></tr>`).join('')}</tbody></table></details>` : ''}`;
  host.querySelector('[data-change-mode]')?.addEventListener('click', () => changeMode(d, () => paintOpMode(root)));
}
function changeMode(d, after) {
  modal({ title: 'Change the hospital operating mode', size: 'md', stack: true,
    body: `<div class="space-y-2">${Object.entries(MODE_TEXT).map(([k, [l, t]]) => `<label class="flex items-start gap-2 rounded-lg border border-outline-variant p-3 cursor-pointer ${k === d.mode ? 'opacity-60' : ''}">
        <input type="radio" name="mode" value="${k}" class="mt-1" ${k === d.mode ? 'disabled' : ''}><span><b>${l}</b>${k === d.mode ? ' (current)' : ''}<span class="block text-body-sm text-on-surface-variant">${t}</span></span></label>`).join('')}
      <label class="field-label mt-2">Reason for the change (at least 5 characters) *</label><textarea class="field" rows="2" data-reason minlength="5" required placeholder="e.g. Doctors move to the portal from 1 November"></textarea><p class="text-danger text-body-sm mt-1" data-mode-error role="alert"></p>
      <label class="flex items-start gap-2 mt-2 text-body-md"><input type="checkbox" data-confirm class="mt-1"><span>I understand this changes how every department works from now on. Work already started can be finished.</span></label></div>`,
    footer: '<button class="btn-secondary" data-close>Cancel</button><button class="btn-primary" data-apply>Change mode</button>',
    onMount(root, close) {
      root.querySelector('[data-apply]').onclick = async (ev) => {
        const button=ev.currentTarget,error=root.querySelector('[data-mode-error]');
        error.textContent='';
        const mode = root.querySelector('input[name=mode]:checked')?.value;
        if (!mode) { toast('Choose the new mode', 'warning'); return; }
        const reason=root.querySelector('[data-reason]').value.trim();
        if (reason.length<5) { error.textContent='Enter a reason with at least 5 characters.';root.querySelector('[data-reason]').focus();return; }
        if (!root.querySelector('[data-confirm]').checked) { toast('Confirm the department workflow change before applying', 'warning'); return; }
        busy(button, true, 'Changing');
        try {
          await api.post('/admin/operating-mode', { mode, reason, confirm: root.querySelector('[data-confirm]').checked });
          await loadMeta(true); close(); toast(`Hospital is now in ${MODE_TEXT[mode][0]} mode — every desk picks it up immediately`, 'success'); after();
        } catch (err) {
          apiError(err, 'Mode not changed');
          error.textContent=err.message==='reason_required'?'Enter a reason with at least 5 characters.':'Mode was not changed. Review the error and try again.';
        }
        finally { busy(button, false); }
      };
    },
  });
}

async function paintDemo(root) {
  const host = root.querySelector('[data-demo]');
  if (!host) return;
  let d;
  try { d = await api.get('/admin/demo-mode'); } catch { host.textContent = 'Visible to administrators.'; return; }
  const active = d.accounts.filter((a) => a.active);
  host.innerHTML = `<div class="flex flex-wrap items-center gap-3">
      ${d.enabled ? '<span class="pill-warning pill-dot">Demo mode is ON</span>' : '<span class="pill-neutral pill-dot">Demo mode is off</span>'}
      <span>${d.enabled ? `${active.length} demo login(s) active and listed on the sign-in page` : 'No demo login can sign in; the sign-in page shows no demo accounts'}</span>
      ${can('admin.write') ? `<button type="button" class="${d.enabled ? 'btn-secondary' : 'btn-primary'} btn-sm" data-demo-toggle>${d.enabled ? 'Switch demo mode off' : 'Switch demo mode on'}</button>` : ''}</div>
    ${d.enabled && active.length ? `<div class="flex flex-wrap gap-1.5 mt-3">${active.map((a) => `<span class="pill-neutral" title="${esc(a.name)}">${esc(a.role_label)} · <span class="font-data-mono">${esc(a.username)}</span></span>`).join('')}</div>` : ''}
    <p class="mt-2">Switching on creates (or re-enables) the demo accounts and shows them, with their shared password, on the sign-in page. Switching off disables them and signs them out. Real staff accounts are never changed. Turn it off before the hospital uses the system for real patients.</p>`;
  host.querySelector('[data-demo-toggle]')?.addEventListener('click', async (e) => {
    const on = !d.enabled;
    if (on && !confirm('Demo logins will be listed on the sign-in page with their password, for anyone at a sign-in screen to use. Continue?')) return;
    const button=e.currentTarget;busy(button, true);
    try { await api.post('/admin/demo-mode', { enabled: on }); toast(on ? 'Demo mode on — demo logins are on the sign-in page' : 'Demo mode off — demo logins disabled', 'success'); paintDemo(root); }
    catch (err) { apiError(err); } finally { busy(button, false); }
  });
}

function wire(root, reload, schema, loaded = {}) {
  // what the page was drawn with: only a setting changed here is sent, with what it held (client/src/edit-merge.js),
  // so two administrators with Settings open do not undo one another
  const registry = new Set(schema.settings.map((f) => f.key));
  const readForm = () => { const o = {}; for (const el of root.querySelectorAll('[data-sf] [name]')) if (registry.has(el.name) && !el.disabled) o[el.name] = el.type === 'checkbox' ? (el.checked ? '1' : '0') : el.value; return o; };
  const opened = readForm();
  root.querySelectorAll('[data-tab-btn]').forEach((b) => b.addEventListener('click', () => {
    for (const x of root.querySelectorAll('[data-tab-btn]')) { const on = x === b; x.setAttribute('aria-selected', on); x.classList.toggle('border-primary', on); x.classList.toggle('text-primary', on); x.classList.toggle('border-transparent', !on); x.classList.toggle('text-on-surface-variant', !on); }
    for (const p of root.querySelectorAll('[data-tab]')) p.classList.toggle('hidden', p.dataset.tab !== b.dataset.tabBtn);
    history.replaceState(history.state, '', `${location.pathname}?tab=${b.dataset.tabBtn}`);
  }));
  paintOpMode(root);
  paintGoLive(root);
  paintBackups(root);
  paintDemo(root);
  paintClinics(root);
  paintBranding(root);
  paintIntegrations(root);
  paintSequences(root);
  paintBuiltReports(root);
  root.querySelector('[data-int-refresh]')?.addEventListener('click', () => paintIntegrations(root));
  root.querySelector('[data-save]')?.addEventListener('click', async (ev) => {
    const actionButton = ev.currentTarget;
    const form = root.querySelector('[data-sf]');
    root.querySelectorAll('[data-err]').forEach((x) => { x.textContent = ''; x.classList.add('hidden'); });
    root.querySelectorAll('[data-tab-err]').forEach((x) => x.classList.add('hidden'));
    // only registry settings are sent — the panels (clinic hours, numbering, branding) save on their own
    if (!form) return;
    const body = changedFields(opened, readForm());
    if (!Object.keys(body).length) { toast('Nothing was changed', 'info'); return; }
    busy(actionButton, true, 'Saving');
    try {
      const saved = await saveEdit('patch', '/settings', body, Object.fromEntries([...registry].map((k) => [k, loaded[k] ?? ''])));
      await loadMeta(true);
      toast(saved?._kept_theirs ? 'Nothing of yours was left to save — the settings saved meanwhile were kept' : 'Settings saved — every desk picks these up immediately', saved?._kept_theirs ? 'info' : 'success');
      await reload();
    } catch (e) {
      const problems = e.payload?.problems || [];
      if (problems.length) {
        for (const p of problems) {
          const err = root.querySelector(`[data-err="${p.key}"]`), f = schema.settings.find((x) => x.key === p.key);
          if (err) { err.textContent = String(p.reason).replace(/_/g, ' '); err.classList.remove('hidden'); }
          if (f) root.querySelector(`[data-tab-err="${f.group}"]`)?.classList.remove('hidden');
        }
        const first = schema.settings.find((x) => x.key === problems[0].key);
        if (first) root.querySelector(`[data-tab-btn="${first.group}"]`)?.click();
        toast(`${problems.length} setting${problems.length > 1 ? 's need' : ' needs'} correcting — marked in red`, 'warning');
      } else apiError(e, 'Could not save the settings');
      busy(actionButton, false);
    }
  });
}

const WEEKDAYS=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
async function paintClinics(root) {
  const host=root.querySelector('[data-clinics]');
  if(!host||!can('admin.view')) { if(host)host.textContent='Clinic hours are maintained by the administrator.';return; }
  try {
    const data=await api.get('/admin/clinic-sessions');if(!root.isConnected)return;
    host.innerHTML=data.rows.length ? `<table class="tbl"><thead><tr><th>Doctor</th><th>Day</th><th>Hours / room</th><th>Slot</th><th></th></tr></thead><tbody>${data.rows.map(s=>`<tr><td>${esc(s.doctor_name)}</td><td>${WEEKDAYS[s.weekday]}</td><td>${esc(s.start_time)}–${esc(s.end_time)} · ${esc(s.room||'—')}</td><td>${s.slot_minutes} min</td><td><button type="button" class="btn-secondary btn-xs" data-edit-clinic="${s.id}">Edit</button></td></tr>`).join('')}</tbody></table>` : 'No clinic sessions configured. Add a session to show hours on Appointments.';
    if(can('admin.write')){const add=root.querySelector('[data-new-clinic]');add.onclick=()=>clinicForm(data,null,()=>paintClinics(root));add.disabled=false;add.removeAttribute('aria-busy');}
    host.querySelectorAll('[data-edit-clinic]').forEach(button=>button.hidden=!can('admin.write'));
    host.querySelectorAll('[data-edit-clinic]').forEach(btn=>btn.onclick=()=>clinicForm(data,data.rows.find(s=>s.id===+btn.dataset.editClinic),()=>paintClinics(root)));
  } catch(e) { host.innerHTML='Could not load clinic hours. <button type="button" class="btn-secondary btn-sm" data-retry-clinics>Retry</button>';host.querySelector('[data-retry-clinics]').onclick=()=>paintClinics(root);apiError(e); }
}
function clinicForm(data,session,after) {
  const s=session||{weekday:1,start_time:'09:00',end_time:'13:00',slot_minutes:15,max_tokens:40,room:''};
  modal({title:session?'Edit clinic session':'Add clinic session',size:'md',body:`<form data-clinic-form class="space-y-3">
    <div><label class="field-label">Doctor</label><select class="field" name="doctor_id" required>${data.doctors.map(d=>`<option value="${d.id}" ${s.doctor_id===d.id?'selected':''}>${esc(d.name)}</option>`).join('')}</select></div>
    <div><label class="field-label">Weekday</label><select class="field" name="weekday">${WEEKDAYS.map((d,i)=>`<option value="${i}" ${s.weekday===i?'selected':''}>${d}</option>`).join('')}</select></div>
    <div class="grid grid-cols-2 gap-3"><div><label class="field-label">Starts</label><input class="field" type="time" name="start_time" value="${esc(s.start_time)}" required></div><div><label class="field-label">Ends</label><input class="field" type="time" name="end_time" value="${esc(s.end_time)}" required></div></div>
    <div><label class="field-label">Room</label><input class="field" name="room" value="${esc(s.room)}" maxlength="100"></div>
    <div class="grid grid-cols-2 gap-3"><div><label class="field-label">Slot minutes</label><input class="field" type="number" name="slot_minutes" value="${s.slot_minutes}" min="5" max="120" required></div><div><label class="field-label">Maximum tokens</label><input class="field" type="number" name="max_tokens" value="${s.max_tokens}" min="1" max="1000" required></div></div>
    </form>`,footer:'<button class="btn-secondary" data-close>Cancel</button><button class="btn-primary" data-save-clinic>Save clinic session</button>',onMount(root,close){root.querySelector('[data-save-clinic]').onclick=async ev=>{
      const form=root.querySelector('[data-clinic-form]');if(!form.reportValidity())return;const button=ev.currentTarget;busy(button,true);
      try {const body=Object.fromEntries(new FormData(form));await (session?api.patch(`/admin/clinic-sessions/${session.id}`,body):api.post('/admin/clinic-sessions',body));close();toast('Clinic hours saved — shown on Appointments','success');after();}catch(e){apiError(e);}finally{busy(button,false);}
    };}});
}

/** Before going live: what is still to be done, each with a link to fix it. Collapses once everything is green. */
async function paintGoLive(root) {
  const host = root.querySelector('[data-golive]');
  if (!host) return;
  let d;
  try { d = await api.get('/admin/go-live'); } catch { return; }
  if (!root.isConnected) return;
  const icon = (i) => i.ok ? '<span class="material-symbols-outlined text-[18px] text-success">check_circle</span>'
    : i.level === 'info' ? '<span class="material-symbols-outlined text-[18px] text-info">info</span>' : '<span class="material-symbols-outlined text-[18px] text-warning">error</span>';
  const open = d.items.filter((i) => !i.ok);
  host.innerHTML = `<details class="card mb-5" ${d.ready ? '' : 'open'}>
    <summary class="cursor-pointer px-4 py-3 flex items-center justify-between gap-3">
      <span class="font-title-md">Before going live <span class="text-body-md text-on-surface-variant font-normal">· ${d.done} of ${d.total} done</span></span>
      ${d.ready ? '<span class="pill-success pill-dot">Ready</span>' : `<span class="pill-warning pill-dot">${open.filter((i) => i.level !== 'info').length} to do</span>`}</summary>
    <ul class="divide-y divide-outline-variant border-t border-outline-variant">${[...open, ...d.items.filter((i) => i.ok)].map((i) => `<li class="flex items-start gap-3 px-4 py-2.5">${icon(i)}
      <div class="flex-1 min-w-0"><div class="font-label-lg">${esc(i.title)}</div><div class="text-body-sm text-on-surface-variant">${esc(i.detail)}</div></div>
      ${!i.ok && i.href ? `<a class="btn-ghost btn-sm shrink-0" href="${esc(i.href)}">Fix</a>` : ''}</li>`).join('')}</ul></details>`;
}
