/**
 * Page kit.
 *
 * Every screen is assembled from the same blocks so the 55 converted designs
 * stay visually consistent once they are driven by live data: page header →
 * one main action → summary → filters → working table → detail drawer
 * (section 5 of the operating brief).
 */
import { $, $$, esc, el, bind, debounce, toast, spinner, emptyState, renderRows, kpi, ageText, confirmDialog, modal } from '../ui.js';
import { api, qs } from '../api.js';
import { subscribe, on } from '../ws.js';
import { state, can, setting, doctors, departments, counters, services, doctorById, deptById, staffById, loadMeta } from '../store.js';
import { navigate } from '../router.js';

export * from '../ui.js';
export { api, qs, subscribe, on, state, can, navigate, setting, doctors, departments, counters, services, doctorById, deptById, staffById };

/* --------------------------------------------------------------- layout */

export function page({ eyebrow, title, subtitle, actions = '', meta = '', body = '', wide = false }) {
  return `
  <div class="p-6 space-y-5 ${wide ? '' : 'max-w-content'} mx-auto w-full">
    <div class="page-head flex flex-col xl:flex-row xl:items-center justify-between gap-4">
      <div class="min-w-0 xl:min-w-[340px] xl:flex-1">
        ${eyebrow ? `<div class="flex items-center gap-2 flex-wrap">${eyebrow}</div>` : ''}
        <h1 class="font-headline-lg text-headline-lg text-on-surface mt-1">${esc(title)}<span class="head-count" data-head-count></span></h1>
        ${subtitle ? `<p class="text-body-lg text-on-surface-variant mt-1 max-w-3xl">${subtitle}</p>` : ''}
      </div>
      ${actions ? `<div class="flex flex-wrap items-center xl:justify-end gap-2 xl:max-w-[62%]">${actions}</div>` : ''}
    </div>
    ${meta ? `<div class="flex flex-wrap items-center gap-2">${meta}</div>` : ''}
    ${body}
  </div>`;
}

/** Put the screen's key figure beside its title: headCount(root, '4 free of 5'). */
export function headCount(root, text) {
  const el = root?.querySelector?.('[data-head-count]');
  if (el) el.textContent = text ? `· ${text}` : '';
}

/**
 * Send an order request; if the server reports the same test is already open on this visit
 * (Hybrid: doctor's screen and paper slip), show what is open and resend only when confirmed.
 *   const r = await withDuplicateCheck((extra) => api.post('/orders', { ...body, ...extra }));
 * Resolves null when the person keeps the existing order.
 */
export async function withDuplicateCheck(send) {
  try { return await send({}); }
  catch (err) {
    if (err?.payload?.error !== 'duplicate_order') throw err;
    const list = (err.payload.duplicates || []).map((d) => `<li><b>${esc(d.label)}</b> — ${esc(d.order_no)} · ${esc(d.source_label || '')} · ${esc(String(d.status).replace(/_/g, ' '))}</li>`).join('');
    const ok = await confirmDialog({ title: 'Already ordered on this visit',
      message: `These tests are already open for this patient:<ul class="list-disc pl-5 mt-2 text-body-md text-on-surface">${list}</ul><p class="mt-2">Order them again anyway? Choose Cancel to keep the existing order.</p>`,
      confirmLabel: 'Order again' });
    if (!ok) return null;
    return send({ confirm_duplicate: true });
  }
}

/**
 * Some saves are asked about first: the server answers with a code, the person reads what it found and says yes or
 * no, and on yes the same request goes again carrying the flag for that question.
 *   const r = await withConfirm((flags) => api.post('/outsource/payments', { ...body, ...flags }));
 * Resolves null when the person says no (nothing was saved). Any other refusal is thrown as usual.
 */
const rupees = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const CONFIRMS = {
  cash_short: { flag: 'confirm_cash_short', when: (p) => !!p.may_confirm, title: 'More than the cash in hand', confirmLabel: 'Pay anyway', tone: 'danger',
    message: (p) => `The books show <b>${rupees(p.cash_in_hand)}</b> cash in hand and this pays out <b>${rupees(p.amount)}</b>. Paying it puts the cash book in minus until the missing cash is entered. Pay it anyway?` },
  cost_above_agreed_rate: { flag: 'confirm_cost_above_rate', title: 'Billed above the agreed rate', confirmLabel: 'Save the bill as typed',
    message: (p) => `${(p.orders || []).length} test(s) on this bill cost more than the rate agreed with the centre:<ul class="list-disc pl-5 mt-2 text-body-md text-on-surface">${(p.orders || []).slice(0, 8).map((o) => `<li><b>${esc(o.test || '')}</b> — agreed ${rupees(o.agreed)}, billed ${rupees(o.billed)}</li>`).join('')}</ul><p class="mt-2">Save the bill as typed? Choose Cancel to correct the amounts.</p>` },
  approved_exceeds_estimate: { flag: 'confirm_over_estimate', title: 'Approved amount is above the estimate', confirmLabel: 'Save as typed',
    message: (p) => `The approved amount <b>${rupees(p.approved)}</b> is more than the estimate <b>${rupees(p.estimate)}</b>. Save it as typed? Choose Cancel to correct it.` },
  visit_already_open_today: { flag: 'confirm_repeat', title: 'Already has a visit today', confirmLabel: 'Open another visit',
    message: (p) => `This patient already has an open visit today with <b>${esc(p.doctor || 'this doctor')}</b> — visit ${esc(p.encounter_no || '')}${p.token_no ? `, token ${esc(String(p.token_no))}` : ''}. A second visit raises a second consultation fee. Open another visit anyway?` },
};
export async function withConfirm(send, extra = {}) {
  const asks = { ...CONFIRMS, ...extra };
  let flags = {};
  for (;;) {
    try { return await send(flags); }
    catch (err) {
      const p = err?.payload || {}, ask = asks[p.error];
      if (!ask || flags[ask.flag] || (ask.when && !ask.when(p))) throw err;
      const ok = await confirmDialog({ title: ask.title, message: ask.message(p), confirmLabel: ask.confirmLabel || 'Continue', tone: ask.tone || 'primary' });
      if (!ok) return null;
      flags = { ...flags, [ask.flag]: true };
    }
  }
}

export const eyebrow = (text, icon = 'apartment') =>
  `<span class="inline-flex items-center gap-1 font-label-sm text-label-sm uppercase tracking-widest
     text-primary bg-primary-fixed px-2 py-0.5 rounded">
     <span class="material-symbols-outlined text-[13px]">${icon}</span>${esc(text)}</span>`;

export const liveChip = () =>
  `<span class="inline-flex items-center gap-1.5 font-label-sm text-label-sm uppercase tracking-wider
     text-on-surface-variant"><span class="live-dot"></span>Live</span>`;

/** A clean installation has no clinician accounts until the administrator adds them. */
export function doctorSetupNotice() {
  if (doctors().length) return '';
  return `<div class="rounded-lg border border-outline-variant bg-surface-container-low p-4" role="status">
    <p class="font-label-lg text-label-lg">Add a doctor to begin</p>
    <p class="text-body-md text-on-surface-variant mt-1">Visits and appointments need an active doctor account with a department and consultation tariff.</p>
    ${can('admin.write') ? '<a href="/users" class="btn-secondary btn-sm mt-3">Open staff setup</a><p class="text-body-sm text-on-surface-variant mt-2">Choose Add staff, then select the Doctor role.</p>'
      : '<p class="text-body-sm text-on-surface-variant mt-2">Ask your administrator to add a doctor in Users &amp; Roles.</p>'}
  </div>`;
}

export function kpiRow(cards, cols = 4) {
  return `<div class="grid grid-cols-2 xl:grid-cols-${cols} gap-3 sm:gap-4" data-kpis>
    ${cards.map(kpi).join('')}</div>`;
}

export function card({ title, subtitle, actions = '', body, pad = true, className = '' }) {
  return `<section class="card ${className}">
    ${title ? `<header class="flex items-center justify-between gap-3 px-4 h-12 border-b border-outline-variant">
      <div class="min-w-0">
        <h2 class="panel-title truncate">${esc(title)}</h2>
        ${subtitle ? `<p class="text-body-sm text-on-surface-variant truncate">${subtitle}</p>` : ''}
      </div>
      ${actions ? `<div class="flex items-center gap-2 shrink-0">${actions}</div>` : ''}
    </header>` : ''}
    <div class="${pad ? 'p-4' : ''}">${body}</div>
  </section>`;
}

export function tableCard({ title, subtitle, actions = '', columns, id = 'tbl', footer = '', maxHeight = '62vh' }) {
  return card({
    title, subtitle, actions, pad: false,
    body: `<div class="overflow-auto" style="max-height:${maxHeight}">
      <table class="tbl" id="${id}">
        <thead><tr>${columns.map((c) => `<th class="${c.cls || ''}" ${c.width ? `style="width:${c.width}"` : ''}>${esc(c.label)}</th>`).join('')}</tr></thead>
        <tbody data-rows>${`<tr><td colspan="${columns.length}">${spinner('Loading')}</td></tr>`}</tbody>
      </table></div>${footer}`,
  });
}

/* --------------------------------------------------------------- filters */

/**
 * Filter bar. Each control declares `{type,key,label,options|placeholder}` and
 * the returned `read()` collects them into a plain object.
 */
export function filterBar(controls, { right = '' } = {}) {
  return `<div class="card p-3 flex flex-wrap items-end gap-2.5" data-filters>
    ${controls.map((c) => control(c)).join('')}
    <div class="flex-1"></div>
    ${right}
  </div>`;
}

function control(c) {
  const w = c.width || (c.type === 'search' ? 'min-w-[260px] flex-1 max-w-md' : 'min-w-[150px]');
  if (c.type === 'search') {
    return `<div class="${w}">
      ${c.label ? `<label class="field-label">${esc(c.label)}</label>` : ''}
      <div class="relative">
        <span class="material-symbols-outlined absolute left-2.5 top-1/2 -translate-y-1/2 text-[17px] text-on-surface-variant pointer-events-none">search</span>
        <input class="field !pl-9" data-f="${c.key}" placeholder="${esc(c.placeholder || 'Search…')}" value="${esc(c.value || '')}" autocomplete="off">
      </div></div>`;
  }
  if (c.type === 'date') {
    return `<div class="${w}">
      ${c.label ? `<label class="field-label">${esc(c.label)}</label>` : ''}
      <input type="date" class="field" data-f="${c.key}" value="${esc(c.value || '')}"></div>`;
  }
  if (c.type === 'segment') {
    return `<div class="${c.width || ''}">
      ${c.label ? `<label class="field-label">${esc(c.label)}</label>` : ''}
      <div class="inline-flex p-0.5 rounded bg-surface-container" data-seg="${c.key}">
        ${c.options.map((o) => `<button type="button" data-v="${esc(o.value)}"
          class="px-2.5 h-8 rounded font-label-md text-label-md transition-colors
            ${o.value === c.value ? 'bg-white text-on-surface shadow-sm' : 'text-on-surface-variant hover:text-on-surface'}">
          ${esc(o.label)}${o.count !== undefined ? ` <span class="font-data-mono opacity-70">${o.count}</span>` : ''}</button>`).join('')}
      </div></div>`;
  }
  // select
  return `<div class="${w}">
    ${c.label ? `<label class="field-label">${esc(c.label)}</label>` : ''}
    <select class="field" data-f="${c.key}">
      ${(c.options || []).map((o) => `<option value="${esc(o.value)}" ${String(o.value) === String(c.value) ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}
    </select></div>`;
}

/** Wire a filter bar: returns `{read, onChange}`. */
export function wireFilters(root, onChange) {
  const bar = root.querySelector('[data-filters]');
  if (!bar) return { read: () => ({}) };
  const read = () => {
    const out = {};
    $$('[data-f]', bar).forEach((i) => { out[i.dataset.f] = i.value; });
    $$('[data-seg]', bar).forEach((s) => {
      const active = s.querySelector('.bg-white');
      out[s.dataset.seg] = active?.dataset.v ?? '';
    });
    return out;
  };
  const fire = () => onChange(read());
  $$('[data-f]', bar).forEach((i) => {
    if (i.tagName === 'INPUT' && i.type === 'text') i.addEventListener('input', debounce(fire, 280));
    else i.addEventListener('change', fire);
  });
  bar.addEventListener('click', (e) => {
    const b = e.target.closest('[data-seg] button');
    if (!b) return;
    const seg = b.closest('[data-seg]');
    $$('button', seg).forEach((x) => x.className = x.className
      .replace('bg-white text-on-surface shadow-sm', 'text-on-surface-variant hover:text-on-surface'));
    b.className = b.className.replace('text-on-surface-variant hover:text-on-surface', 'bg-white text-on-surface shadow-sm');
    fire();
  });
  return { read, fire };
}

/* -------------------------------------------------------- patient banner */

/** High-context clinical header: identity, allergies, payer, dues. */
export function patientBanner(p, { extra = '', actions = '', clinicalRestricted = false } = {}) {
  if (!p) return '';
  const allergies = p.allergies || [];
  return `<div class="card p-4">
    <div class="flex flex-wrap items-start gap-4">
      <div class="w-12 h-12 rounded-full bg-primary text-white grid place-items-center font-headline-md shrink-0">
        ${esc((p.name || '?').slice(0, 1).toUpperCase())}</div>
      <div class="min-w-0 flex-1">
        <div class="flex flex-wrap items-center gap-2">
          <span class="font-headline-md text-headline-md">${esc(p.title ? p.title + ' ' : '')}${esc(p.name)}</span>
          ${p.vip ? `<span class="pill-brand">VIP</span>` : ''}
          ${p.temporary === 1 ? `<span class="pill-warning" title="Created at the Emergency desk before the patient was identified">Temporary ER record — identify from the Emergency desk</span>` : ''}
          ${p.blood_group ? `<span class="pill-danger">${esc(p.blood_group)}</span>` : ''}
          ${p.payer_type && p.payer_type !== 'self' ? `<span class="pill-info">${esc(p.payer_name || p.payer_type)}</span>` : ''}
        </div>
        <div class="flex flex-wrap items-center gap-x-4 gap-y-1 mt-1 text-body-md text-on-surface-variant">
          <span class="font-data-mono text-on-surface">${esc(p.uhid)}</span>
          <span>${ageText(p)} · ${esc(p.gender || '')}</span>
          ${p.mobile ? `<span class="flex items-center gap-1"><span class="material-symbols-outlined text-[14px]">call</span>${esc(p.mobile)}</span>` : ''}
          ${p.visits !== undefined ? `<span>${p.visits} visit(s)</span>` : ''}
          ${p.outstanding > 0 ? `<span class="text-danger font-medium">Outstanding ₹${Number(p.outstanding).toLocaleString('en-IN')}</span>` : ''}
        </div>
      </div>
      ${actions ? `<div class="flex flex-wrap items-center gap-2">${actions}</div>` : ''}
    </div>
    ${clinicalRestricted ? `<p class="mt-3 text-body-md text-on-surface-variant">Clinical details are restricted for your role.</p>` : allergies.length ? `<div class="mt-3 flex items-start gap-2 p-2.5 rounded-lg bg-danger-bg border border-danger/25">
      <span class="material-symbols-outlined text-[18px] text-danger">warning</span>
      <div class="text-body-md text-danger"><strong class="uppercase tracking-wide">Allergies</strong> —
        ${allergies.map((a) => `${esc(a.substance)}${a.reaction ? ` (${esc(a.reaction)})` : ''} · ${esc(a.severity)}`).join(' · ')}</div>
    </div>` : `<div class="mt-3 flex items-center gap-2 text-body-md text-on-surface-variant">
      <span class="material-symbols-outlined text-[16px] text-success">check_circle</span>No known allergies recorded</div>`}
    ${extra}
  </div>`;
}

/* ------------------------------------------------------------- selectors */

/* ------------------------------------------------------------ due reminders */

/** Queue a due reminder for a bill; without a gateway, offer WhatsApp with the text ready. */
export async function remindBill(billId) {
  try {
    const m = await api.post(`/bills/${billId}/remind`, {});
    if (m.gateway) { toast('Reminder queued — the SMS gateway sends it within a minute', 'success'); return; }
    const url = `https://wa.me/${encodeURIComponent(m.wa_number || '')}?text=${encodeURIComponent(m.body)}`;
    toast('Reminder ready. No SMS gateway is set, so send it through WhatsApp.', 'info', { title: 'Due reminder', timeout: 12000,
      action: { label: 'Open WhatsApp', run: () => { window.open(url, '_blank', 'noopener'); api.post(`/messages/${m.id}/sent`, { via: 'whatsapp' }).catch(() => {}); } } });
  } catch (e) {
    const code = e?.payload?.error;
    toast(code === 'patient_has_no_mobile' ? 'Add a mobile number to the patient first' : code === 'nothing_outstanding' ? 'Nothing is due on this bill' : 'Reminder not sent', 'warning');
  }
}

/* ------------------------------------------------------ patient payer fields */

const PAYER_CATS = [['self', 'Self pay'], ['credit', 'Credit — pays later'], ['insurance', 'Insurance / TPA'], ['aarogyasri', 'Aarogyasri / govt scheme'], ['corporate', 'Corporate'], ['trust', 'Trust']];
const CAT_OF = { insurance: 'insurance', tpa: 'insurance', aarogyasri: 'aarogyasri', corporate: 'corporate', trust: 'trust' };

/** Payer category, payer from the master, policy / card number. Call wirePayerFields(root) after mounting. */
export function payerFieldsHTML(p = {}) {
  const cat = p.payer_type === 'scheme' ? 'aarogyasri' : p.payer_type || 'self';
  return `<div><label class="field-label">Payer</label><select class="field" name="payer_type" data-payer-cat>
      ${PAYER_CATS.map(([v, l]) => `<option value="${v}" ${v === cat ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
    <div data-payer-extra class="${['self', 'credit'].includes(cat) ? 'hidden' : ''}"><label class="field-label">Payer / TPA</label><select class="field" name="payer_id" data-payer-id data-current="${p.payer_id || ''}">
      <option value="">${esc(p.payer_name || '— choose —')}</option></select></div>
    <div data-payer-extra class="${['self', 'credit'].includes(cat) ? 'hidden' : ''}"><label class="field-label" data-policy-label>${cat === 'aarogyasri' ? 'Aarogyasri card no. *' : 'Policy / card / employee no.'}</label><input class="field" name="policy_no" value="${esc(p.policy_no || '')}" ${cat === 'aarogyasri' ? 'required' : ''}></div>
    <p data-scheme-note class="${cat === 'aarogyasri' ? '' : 'hidden'} md:col-span-2 text-body-sm rounded-lg bg-info-bg text-info px-3 py-2">Aarogyasri: take the scheme card and Aadhaar (last 4 digits) now. The Insurance desk records eligibility proof, the package and the scheme pre-auth no. on the case — the patient pays ₹0 unless an exclusion is recorded with a reason.</p>
    <input type="hidden" name="payer_name" value="${esc(p.payer_name || '')}">`;
}

export async function wirePayerFields(root) {
  const cat = root.querySelector('[data-payer-cat]'), sel = root.querySelector('[data-payer-id]');
  if (!cat || !sel) return;
  let list = state.meta?.payers || [];
  try { list = await api.get('/payers'); } catch { /* role without payer access: use the list loaded at sign-in */ }
  const cur = sel.dataset.current;
  const fill = () => {
    const c = cat.value;
    sel.innerHTML = `<option value="">— choose —</option>${list.filter((x) => c === 'self' || CAT_OF[x.payer_type] === c)
      .map((x) => `<option value="${x.id}" ${String(x.id) === cur ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}`;
    root.querySelectorAll('[data-payer-extra]').forEach((el) => el.classList.toggle('hidden', c === 'self' || c === 'credit'));
    const scheme = c === 'aarogyasri', pol = root.querySelector('input[name="policy_no"]'), lab = root.querySelector('[data-policy-label]');
    if (pol) pol.required = scheme; if (lab) lab.textContent = scheme ? 'Aarogyasri card no. *' : 'Policy / card / employee no.';
    root.querySelector('[data-scheme-note]')?.classList.toggle('hidden', !scheme);
  };
  fill();
  cat.addEventListener('change', fill);
  sel.addEventListener('change', () => {
    const x = list.find((y) => String(y.id) === sel.value);
    const nameInput = root.querySelector('input[name="payer_name"]');
    if (nameInput) nameInput.value = x?.name || '';
  });
}

export function doctorOptions(includeAll = true, label = 'All doctors') {
  const list = (state.meta?.doctors || []).filter((d) => d.role === 'doctor');
  return (includeAll ? [{ value: '', label }] : []).concat(
    list.map((d) => ({ value: d.id, label: `${d.name} — ${d.dept_name || ''}` })));
}

export function deptOptions(includeAll = true, { clinical = false } = {}) {
  return (includeAll ? [{ value: '', label: 'All departments' }] : []).concat(
    (state.meta?.departments || []).filter((d) => !clinical || d.kind === 'clinical').map((d) => ({ value: d.id, label: d.name })));
}

export function counterOptions(includeAll = true) {
  return (includeAll ? [{ value: '', label: 'All counters' }] : []).concat(
    (state.meta?.counters || []).map((c) => ({ value: c.id, label: c.name })));
}

export const optionList = (arr) => arr.map((v) => (typeof v === 'string' ? { value: v, label: v } : v));

/** Type-ahead patient picker. Calls `onPick(patient)`. */
/** Open bills with money still due for this patient (earlier and current visits), shown when a patient is picked. */
export async function showPendingDues(patient) {
  let rows = [];
  let stay = [];
  try {
    const d = await api.get(`/bills?patient_id=${patient.id}`);
    const open = (d.rows || d).filter((b) => b.status !== 'cancelled' && (b.patient_due ?? b.balance) > 0.5);
    // the running bill of a patient who is admitted now is not an overdue bill: it is settled at discharge, so it never raises this prompt by itself
    stay = open.filter((b) => b.running_stay); rows = open.filter((b) => !b.running_stay);
  }
  catch { return; }
  if (!rows.length) return;
  // once the window is open it shows everything the patient owes — the running stay bill first — so its total is the patient's outstanding
  const due = (b) => b.patient_due ?? b.balance, inr = (v) => `₹${Math.round(v).toLocaleString('en-IN')}`;
  const list = [...stay, ...rows], total = list.reduce((t, b) => t + due(b), 0), stayDue = stay.reduce((t, b) => t + due(b), 0);
  const mayCollect = (b) => can('payment.collect') && (b.bill_type !== 'PHARM' || can('pharmacy.dispense'));
  modal({
    title: `Pending bills — ${patient.name}`, subtitle: `${list.length} open bill${list.length > 1 ? 's' : ''} · ${inr(total)} due${stay.length ? ` · ${inr(stayDue)} of it on the running in-patient bill` : ''}`, size: 'md', stack: true,
    body: `<table class="tbl"><thead><tr><th>Bill</th><th>Date</th><th>Type</th><th class="num">Due</th><th></th></tr></thead><tbody>${list.map((b) => `<tr><td class="font-data-mono">${esc(b.bill_no)}</td><td>${esc(b.bill_date || '')}</td>
        <td>${esc(b.bill_type)}${b.running_stay ? ' <span class="pill-info">Still admitted</span>' : ''}</td><td class="num font-semibold text-danger">${inr(due(b))}</td>
        <td class="text-right whitespace-nowrap">${mayCollect(b) ? `<button class="btn-primary btn-xs" data-pd-collect="${b.id}" ${b.running_stay ? 'title="Advance or payment on the running in-patient bill"' : ''}>Collect</button> ` : ''}<a class="btn-secondary btn-xs" href="/bill/${b.id}" data-close>Bill details</a></td></tr>`).join('')}
        ${list.length > 1 ? `<tr class="font-semibold"><td colspan="3" class="text-right">Total due</td><td class="num text-danger">${inr(total)}</td><td></td></tr>` : ''}</tbody></table>
      ${stay.length ? '<p class="text-body-sm mt-2"><b>Still admitted:</b> the in-patient bill is running — it grows with every day and charge, can be paid in part now, and is settled at discharge.</p>' : ''}
      <p class="text-body-sm text-on-surface-variant mt-2">Collect any of these here, one bill at a time — a patient can clear some now and the rest later.${can('pharmacy.dispense') ? '' : ' Pharmacy bills are collected at the pharmacy desk.'}</p>`,
    footer: '<button class="btn-secondary" data-close>Close</button>',
    onMount(el, close) {
      el.querySelectorAll('[data-pd-collect]').forEach((btn) => btn.addEventListener('click', async () => {
        const { collectBill } = await import('../collect.js');
        close();
        // on top of the form the patient was picked in: after the old due is paid the clerk carries on with that form
        await collectBill(+btn.dataset.pdCollect, () => showPendingDues(patient), { stack: true });   // reopen with what is still due
      }));
    },
  });
}
export function patientPicker(container, onPick, { placeholder = 'Search UHID, name or mobile…', autofocus = false, todayOnly = false } = {}) {
  const node = typeof container === 'string' ? $(container) : container;
  node.innerHTML = `
    <div class="relative">
      <span class="material-symbols-outlined absolute left-2.5 top-1/2 -translate-y-1/2 text-[17px] text-on-surface-variant pointer-events-none">person_search</span>
      <input class="field !pl-9" data-pp-input placeholder="${esc(placeholder)}" autocomplete="off">
      <div class="hidden absolute left-0 right-0 top-11 z-30 card shadow-md max-h-72 overflow-y-auto" data-pp-list></div>
    </div>`;
  const input = node.querySelector('[data-pp-input]');
  const list = node.querySelector('[data-pp-list]');
  // 'Today' narrows the list to people active today; when nothing matches, the same search is offered across all patients
  let widened = false, shownFor = null, active = -1, seq = 0, picked = '';
  const options = () => [...list.querySelectorAll('[data-id]')];
  // keyboard and barcode-scanner use: the highlighted row is the one Enter will choose
  const mark = (i) => {
    const rows = options(); active = rows.length ? Math.max(0, Math.min(i, rows.length - 1)) : -1;
    rows.forEach((b, n) => { const on = n === active; b.classList.toggle('pp-active', on); b.setAttribute('aria-selected', String(on)); b.querySelector('[data-pp-enter]')?.classList.toggle('hidden', !on); if (on) b.scrollIntoView({ block: 'nearest' }); });
  };
  const run = async () => {
    const q = input.value.trim(), my = ++seq;
    if (q.length < 2) { list.classList.add('hidden'); list.innerHTML = ''; widened = false; shownFor = null; active = -1; return; }
    const scope = todayOnly && !widened ? 'today' : undefined;
    const { rows } = await api.get(`/patients${qs({ q, limit: 10, activity: scope })}`);
    if (my !== seq) return;   // a newer search has already replaced this one
    shownFor = q;
    const offer = todayOnly && !widened && !rows.length ? `<button type="button" class="w-full text-left px-3 py-2.5 text-body-md text-primary hover:bg-surface-container-low" data-search-all>No patient active today matches “${esc(q)}”. Search all patients →</button>` : '';
    list.innerHTML = rows.length ? rows.map((p) => `
      <button type="button" class="w-full text-left px-3 py-2 hover:bg-surface-container-low border-b border-outline-variant/60 last:border-0" data-id="${p.id}">
        <div class="flex items-center justify-between gap-2">
          <span class="font-label-lg text-label-lg truncate">${esc(p.name)}</span>
          <span class="flex items-center gap-2 shrink-0"><span class="hidden pill-neutral !text-label-sm" data-pp-enter>Enter ↵</span><span class="font-data-mono text-label-sm text-on-surface-variant">${esc(p.uhid)}</span></span>
        </div>
        <div class="text-body-sm text-on-surface-variant">${p.age_years ?? '—'}y · ${esc(p.gender)} · ${esc(p.mobile || 'no mobile')}
          ${p.outstanding > 0 ? ` · <span class="text-danger">due ₹${p.outstanding}</span>` : ''}</div>
      </button>`).join('') + '<div class="px-3 py-1.5 text-label-sm text-on-surface-variant bg-surface-container-low">↑ ↓ to move · Enter to choose · or click a name</div>'
      : (offer || `<div class="px-3 py-3 text-body-md text-on-surface-variant">No patient matches “${esc(q)}”.</div>`);
    list.classList.remove('hidden');
    mark(0);
  };
  const search = debounce(run, 240);
  const pick = async (id) => {
    const p = await api.get(`/patients/${id}`);
    input.value = picked = `${p.name} — ${p.uhid}`;
    list.classList.add('hidden'); list.innerHTML = ''; shownFor = null; active = -1; seq++;
    onPick(p);
    setTimeout(() => showPendingDues(p), 140);   // after the form has moved its cursor on, so closing the prompt puts the cursor back there
  };
  input.addEventListener('input', () => { widened = false; search(); });
  input.addEventListener('keydown', async (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!options().length || list.classList.contains('hidden')) return;
      e.preventDefault(); mark(active + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Enter') {
      const q = input.value.trim();
      if (q.length < 2) return;
      e.preventDefault();   // never submit the surrounding form from the patient box
      if (input.value === picked) return;   // the patient is already chosen
      try {
        if (shownFor !== q) await run();   // a scanner types and presses Enter before the list has loaded
        const rows = options();
        if (rows.length) await pick((rows[active] || rows[0]).dataset.id);
        else if (list.querySelector('[data-search-all]')) { widened = true; await run(); if (options().length === 1) await pick(options()[0].dataset.id); }
      } catch (err) { apiError(err); }
    } else if (e.key === 'Escape' && !list.classList.contains('hidden')) { e.stopPropagation(); list.classList.add('hidden'); }
  });
  list.addEventListener('click', (e) => { if (e.target.closest('[data-search-all]')) { widened = true; search(); input.focus(); } });
  input.addEventListener('blur', () => setTimeout(() => list.classList.add('hidden'), 180));
  input.addEventListener('focus', () => { if (list.innerHTML) list.classList.remove('hidden'); });
  list.addEventListener('mousedown', (e) => {
    const b = e.target.closest('[data-id]');
    if (b) pick(b.dataset.id).catch(apiError);
  });
  if (autofocus) setTimeout(() => input.focus(), 40);
  return { input, clear: () => { input.value = ''; list.innerHTML = ''; } };
}

/* -------------------------------------------------------------- plumbing */

/**
 * Wire a view: subscribe to topics, load once, and reload (debounced) whenever
 * one of `events` arrives. Returns the dispose function the router expects.
 */
export function live({ topics = [], events = [], load, interval = 0 }) {
  const unsubs = [];
  let disposed = false;
  let loading = false;
  let pending = null;
  const refresh = async (context) => {
    if (disposed) return;
      const editing = document.activeElement;
      // a list's filter bar is drawn once and never redrawn by load(): a cursor resting in Find (or a date / status box) must not freeze the list
      const draft = editing?.closest?.('#view') && editing.matches?.('input,textarea,select,[contenteditable="true"]') && !editing.closest('[data-filters]');
      if (!context?.first && (document.querySelector?.('[role="dialog"][aria-modal="true"]') || draft)) {
        pending = context;
        return;
      }
    if (loading) { pending = context; return; }
    loading = true;
    // a background refresh rebuilds the screen: keep the reader exactly where they were
    const keep = context?.first || typeof window === 'undefined' || typeof document === 'undefined' || !document.querySelectorAll ? null : [window.scrollX, window.scrollY, ...[...document.querySelectorAll('#view, #view-area, main, [data-panel], .overflow-auto')].map((el) => [el, el.scrollTop, el.scrollLeft])];
    try { await loadMeta(); if (!disposed) await load(context); }
    catch (e) {
      if (disposed) { /* the screen was left while it loaded */ }
      // refused, or the record is not there: the screen says so and stops asking, instead of sitting half-drawn on its loader
      else if (context?.first && pageStop(e)) stop();
      else apiError(e, 'Could not refresh this screen');
    }
    finally {
      if (keep) { const [x, y, ...els] = keep, back = () => { window.scrollTo(x, y); for (const [el, top, left] of els) if (el.isConnected && (el.scrollTop !== top || el.scrollLeft !== left)) { el.scrollTop = top; el.scrollLeft = left; } }; back(); requestAnimationFrame(() => { back(); requestAnimationFrame(back); }); }
      loading = false;
      if (pending && !disposed) { const next = pending; pending = null; refresh(next); }
    }
  };
  // Every audited mutation can affect another section's totals or linked status.
  const watchedTopics = [...new Set([...topics, 'audit', 'admin', 'system'])];
  unsubs.push(subscribe(watchedTopics));
  const reload = debounce(() => { refresh({ live: true }); }, 350);
  unsubs.push(on('*', (_data, message) => {
    if (['tick', 'presence', 'notify'].includes(message?.event) && !events.includes(message?.event)) return;
    if (events.includes(message?.event) || message?.topics?.some(topic => watchedTopics.includes(topic))) reload();
  }));
  unsubs.push(on('realtime.connected', reload));
  // Catch missed events and suspended browser tabs without replacing clinical drafts.
  const resume = () => { if (document.visibilityState !== 'hidden') reload(); };
    const finishEditing = () => { if (pending && !loading) reload(); };
    document.addEventListener('focusout', finishEditing);
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('focus', resume);
    unsubs.push(() => document.removeEventListener('visibilitychange', resume), () => window.removeEventListener('focus', resume), () => document.removeEventListener('focusout', finishEditing));
  const t = setInterval(() => {
    if (document.visibilityState !== 'hidden') refresh({ live: true, tick: true });
  }, Math.min(interval || 30000, 30000));
  unsubs.push(() => clearInterval(t));
  const stop = () => { disposed = true; reload.cancel(); unsubs.forEach((u) => { try { u(); } catch {} }); };
  const ready = refresh({ first: true });
  const dispose = stop;
  dispose.ready = ready;
  return dispose;
}

/**
 * The first load of a screen was refused (403) or its record does not exist (404):
 * the whole screen is replaced by a plain message. Returns false for any other failure.
 */
function pageStop(e) {
  const host = typeof document !== 'undefined' ? document.querySelector('#view') : null;
  if (!host || (e?.status !== 403 && e?.status !== 404)) return false;
  const denied = e.status === 403, need = e?.payload?.need;
  // a bill of another desk (a pharmacy bill at reception, a reception bill at the pharmacy) says whose it is
  const otherDesk = denied && e?.payload?.error === 'bill_of_another_desk' ? e.payload.detail || 'This bill belongs to another desk.' : '';
  const what = otherDesk ? otherDesk : denied
    ? `Your login does not have the right to open this screen${need ? ` (it needs: ${need})` : ''}. Ask the administrator if you should have it.`
    : `${{ encounter_not_found: 'Visit not found', admission_not_found: 'Admission not found' }[e?.payload?.error] || plainError(e?.payload?.error) || 'This record was not found'}. It may have been removed, or the number in the address is wrong.`;
  host.removeAttribute('aria-busy');
  host.innerHTML = `<div class="p-4 sm:p-6"><div class="card p-6 max-w-xl" data-page-stop="${denied ? 'restricted' : 'not-found'}">
    <h2 class="text-headline-md">${otherDesk ? 'A bill of another desk' : denied ? 'Access restricted' : 'Not found'}</h2>
    <p class="mt-2 text-on-surface-variant">${esc(what)}</p>
    <div class="mt-4 flex flex-wrap gap-2"><button class="btn-secondary" data-page-back>Go back</button><a href="/dashboard" class="btn-primary">Go to my dashboard</a></div></div></div>`;
  host.querySelector('[data-page-back]').onclick = () => history.back();
  return true;
}

/** Read the current view's query string as an object. */
export const queryOf = (ctx) => ctx?.query || {};

/** Replace the view root with freshly rendered HTML. */
export function mountPage(ctx, html) {
  const root = ctx.host.querySelector('.view-root') || ctx.host;
  root.innerHTML = html;
  root.classList.add('view-enter');
  return root;
}

/** Numeric input value or fallback. */
export const val = (root, sel, d = '') => root.querySelector(sel)?.value ?? d;

/**
 * Buttons made busy and not yet released, newest last. A handler usually writes busy(ev.currentTarget, false) after
 * its request — but an event's currentTarget is gone once the handler has awaited, so the release arrives with no
 * button. It then frees the button most recently made busy, so a refused save never leaves Save spinning.
 */
const busyButtons = [];
export function busy(btn, on = true, label) {
  if (!btn && !on) {
    while (busyButtons.length) { const last = busyButtons.pop(); if (last.isConnected && last.disabled) { btn = last; break; } }
  }
  if (!btn) return;
  if (on) {
    if (!btn.querySelector('.animate-spin')) btn.dataset.label = btn.innerHTML;   // never remember the spinner as the label
    btn.disabled = true;
    btn.innerHTML = `<span class="material-symbols-outlined animate-spin text-[16px]">progress_activity</span>${label ? ` ${esc(label)}` : ''}`;
    busyButtons.push(btn);
    if (busyButtons.length > 20) busyButtons.shift();
  } else {
    btn.disabled = false;
    if (btn.dataset.label) btn.innerHTML = btn.dataset.label;
    const i = busyButtons.lastIndexOf(btn);
    if (i >= 0) busyButtons.splice(i, 1);
  }
}

/** Standard error → toast translation with the field hints the API returns. */
export function apiError(e, fallback = 'Could not complete that') {
  if (e?.cancelled) return;   // the reader closed a question (edit-merge.js): nothing was sent, nothing to report
  const map = {
    ot_checklist_incomplete: 'Complete every safety checklist item before proceeding',
    ot_checklist_reason_required: 'Explain why checklist items do not apply in Notes',
    ot_checklist_invalid: 'Choose a valid status for each safety checklist item',
    ot_status_invalid: 'Choose a valid theatre status',
    ot_case_closed: 'This theatre case is already closed',
    call_blocked: 'Cannot call this patient in yet',
    payment_pending: 'Payment has not been collected for this order',
    financial_clearance_pending: 'Financial clearance is pending',
    amendment_reason_required: 'A signed note needs an amendment reason',
    free_visit_needs_approval: 'A free visit needs administrator approval',
    insufficient_stock: 'Not enough stock for that quantity',
    bed_occupied: 'That bed is already occupied',
    forbidden: 'Your role does not allow that action',
    day_closed: 'That day is closed — only an administrator can change it, with a reason',
    consent_required: 'Informed consent is not signed — open the checklist and record it before the patient goes into theatre',
    mobile_invalid: 'Enter a 10-digit mobile number (e.g. 98765 43210)',
    invalid_estimate: 'Each estimate line needs a description, days / units above zero and a rate; the advance cannot be below zero',
    invalid_form: 'This form could not be read — close it and open it again',
    form_too_large: 'This form holds too much text — shorten the remarks',
    form_amount_invalid: 'Room rent and advance must be amounts of zero or more',
    forms_not_upgraded: 'This form cannot be saved until the server has been restarted once — tell the administrator',
    discharged_patient_and_rating_required: 'Feedback is taken after discharge — choose the rating first',
    charge_already_active: 'This charge is already running on this stay — it is billed for every day or hour until it is stopped',
    manual_stock_adjust_disabled: 'Single-batch stock adjustment is switched off by the administrator — use the Excel bulk stock count, or ask the administrator (Settings → Pharmacy & stock)',
    cannot_approve_own_request: 'You raised this request — another in-charge approves it (or switch on self-approval in Settings → Pharmacy & stock)',
    nothing_to_issue: 'Nothing can be moved — every line is approved for zero, or the sending store holds none of it',
    nothing_to_ratify: 'This emergency move is already approved',
    transfer_transition_invalid: 'This transfer has already moved on at another desk — close it and open it again',
    stock_count_refused: 'Some lines can no longer be posted — nothing was posted',
    stock_count_empty: 'No line of the file differs from the stock',
    count_lines_required: 'The counted lines did not arrive — upload the file again',
    location_invalid: 'That store does not exist',
    alt_mobile_invalid: 'The alternate mobile must be a 10-digit number',
    kin_mobile_invalid: "The attendant's mobile must be a 10-digit number",
    age_invalid: 'Age must be between 0 and 120 years',
    pincode_invalid: 'PIN code must be 6 digits',
    abha_invalid: 'ABHA number must be 14 digits',
    email_invalid: 'That email address does not look right',
    reference_required: 'Enter the UPI transaction ID, card approval code, UTR or cheque number',
    request_key_conflict: 'This request was already submitted with different details. Reopen the form and check the saved result.',
    allocation_changed_refresh: 'Another desk changed this patient share. Reopen the form to see the current amount.',
    refund_review_required: 'Money has already been collected. An authorized refund review is required before reducing this share.',
    payer_receipts_require_adjustment: 'The payer has already paid on this case. Ask Accounts to review the allocation before changing it.',
    scheme_case_closed: 'This scheme case is closed. New patient-share allocations are locked.',
    reason_and_authorization_required: 'Enter a reason and the authorization reference for this patient payment.',
    patient_amount_invalid: 'Enter a patient amount between zero and the item total.',
    amount_exceeds_permitted_share: 'This amount exceeds the permitted unpaid share. Reopen the item to check the remaining amount.',
    collection_counter_not_configured: 'The collection counter is inactive or missing. Ask the administrator to configure it.',
    item_waived: 'This charge was waived or reversed and cannot be collected.',
    review_note_required: 'Enter a review note before saving the decision.',
    already_reviewed: 'This decision has already been confirmed. Refresh the review queue.',
    books_closed: 'The accounting period is closed. Ask Accounts to review it before changing this allocation.',
    prescription_required_for_schedule: 'Schedule H / H1 / X medicine — choose the prescribing doctor or write the prescription reference',
    no_reply: 'No reply from the server — the link may have dropped. Check the Live chip at the top, then refresh to see whether it was saved before trying again',
    network_error: 'Cannot reach the server — check the network connection and try again',
    books_closed_today:"Today's books are already closed — ask Accounts to reopen the day before collecting or refunding",
    variance_needs_explanation: 'Explain the difference in the remark',
    closer_cannot_approve_own_variance: 'Another person must approve your own close',
    reason_required: 'A reason is required',
    hospital_mode_admin_only: 'Only the Hospital Admin can change the operating mode or department workflow',
    use_operating_mode_screen: 'Change the operating mode from Settings → Hospital operating mode',
    confirmation_required: 'Tick the confirmation box first',
    mode_unchanged: 'The hospital is already in that mode',
    paper_requests_disabled: 'Paper requests are off — the hospital is in Paperless mode',
    department_entry_disabled: 'Department entry of paper requests is switched off in Settings',
    encounter_required: 'This patient has no open visit or admission today — send them to reception to register first',
    stay_ended: 'This stay has ended. Anything new is a new out-patient bill or a new visit — it cannot go on the finished stay',
    active_ip_admission_required: 'In-patient charges can be added only while the patient is admitted',
    other_department_test: 'That test belongs to another department',
    referred_by_required: 'Choose or type the doctor who asked for the test',
    mri_not_offered: 'MRI is not offered by this hospital',
    unit_outside_department: "Choose a unit from this person's own department",
    past_or_today_only: 'Attendance can be marked for today or earlier days only',
    has_punches_cannot_clear: 'This day has punch times — change the status instead of clearing it',
    punch_own_attendance_only: 'You can punch only your own attendance',
    staff_outside_department: 'That staff member is not in your team',
    admit_through_admission: 'Use Admit to choose a ward or ICU bed',
    register_patient_first: 'Link the patient to a UHID first',
    bill_has_collections_use_credit_note: 'Money is already received on this bill — cancel the receipt first (admin), then correct or cancel the bill',
    pharmacy_line_use_return: 'Medicine lines are corrected with a pharmacy sales return, not edited',
    waiver_line_locked: 'A waiver line cannot be edited',
    refund_before_cancel: 'Money is received on this bill — cancel the receipt first, then cancel the bill',
    case_already_closed: 'This case is already closed',
    payer_allocation_requires_insurance: 'Only the Insurance desk can allocate an amount to a payer — use Change payer, or ask the Insurance desk',
    payer_change_needs_approval: 'A payer change needs Insurance desk approval — send it as a request',
    payer_request_already_pending: 'A payer-change request for this visit is already waiting for approval',
    money_received_choose_action: 'Money was already received — choose keep as patient share, or refund',
    payer_entries_to_reverse: 'Unpaid payer entries must be reversed first — tick Reverse',
    existing_settlements_need_review: 'Payer money or an approved waiver is on this visit — review it on Insurance & Payer Cases first',
    payer_unchanged: 'That is already the payer for this visit',
    payer_category_mismatch: 'Choose a payer of the selected type',
    scheme_checklist_incomplete: 'Aarogyasri checklist is incomplete — the case cannot be approved yet',
    request_already_decided: 'This request was already decided',
    visit_closed: 'This visit is closed',
    reception_lab_billing_disabled: 'Reception billing of tests is switched off — Settings → Department workflow → Laboratory',
    referred_by_required: 'Choose the prescribing doctor or type the outside doctor',
    lab_or_imaging_only: 'Only lab and imaging tests can be billed here',
    // money and bills
    rate_below_tariff: 'The rate is below the tariff — keep the tariff and give a discount with a reason',
    discount_no_longer_fits: 'The bill has changed since this discount was asked for',
    request_already_waiting: 'Another request for this bill is already waiting for approval',
    request_kind_invalid: 'That kind of request is not known',
    payer_set_by_visit: 'Who pays is set on the visit — use Change payer',
    payer_change_use_change_payer: 'Who pays is changed with Change payer on the visit, not here',
    discount_reason_required: 'A discount needs a reason',
    discount_exceeds_eligible_charges: 'The discount is more than the charges that can be discounted',
    discount_exceeds_balance: 'The discount is more than what is still unpaid',
    quantity_too_large: 'That quantity is too large — check the number',
    whole_units_only: 'Quantities are whole units (a tablet, a vial, a strip sold as one)',
    stock_gain_needs_incharge: 'Adding this much stock is for the store in-charge',
    batch_of_voided_grn: 'This batch belongs to a GRN that was corrected or deleted',
    request_key_required: 'This window could not be saved safely — close it and open it again',
    invoice_total_mismatch: 'The invoice total does not match the lines',
    invoice_date_invalid: 'The invoice date is not a real date, or is in the future',
    selling_price_above_mrp: 'The selling price cannot be above the MRP',
    gst_rate_invalid: 'Choose a GST rate of 0, 5, 12, 18 or 28 %',
    purchase_values_too_large: 'A quantity or rate on this receipt is too large — check the line',
    cash_short: 'That is more than the cash in hand',
    second_person_needed: 'Another person must approve this — not the one who entered it',
    adjustment_above_limit: 'An adjustment this large is posted by the owner or administrator',
    journal_above_limit: 'A journal this large is posted by the owner or administrator',
    period_closed: 'That day is closed in the books',
    cash_count_required: 'Count the cash in the drawer and type the amount before closing the day',
    cash_count_invalid: 'The counted cash must be zero or more',
    close_date_invalid: 'Choose a real date, today or earlier, for the day close',
    journal_date_invalid: 'The journal date is not a real date, or is in the future',
    expense_date_invalid: 'The expense date is not a real date, or is in the future',
    expense_not_paid: 'Only a paid expense can be reversed',
    payment_date_invalid: 'The payment date is not a real date, or is in the future',
    cost_above_agreed_rate: 'The centre has billed above the agreed rate',
    // reception and visits
    visit_already_open_today: 'This patient already has an open visit with this doctor today',
    report_not_released: 'This lab report has not been released yet',
    stage_move_not_allowed: 'The visit cannot move to that step from where it is',
    visit_cancelled: 'This visit was cancelled',
    op_visit_only: 'That applies to out-patient visits only',
    doctor_change_fee_differs: "The new doctor's fee is different — cancel this visit and open a new one",
    vitals_out_of_range: 'A vital sign is outside what is possible — check the numbers',
    vitals_required: 'Enter at least one vital sign',
    name_required: 'Enter the name',
    name_invalid: 'The name must have letters in it',
    name_too_long: 'The name is too long',
    gender_required: 'Choose the gender',
    gender_invalid: 'Choose Male, Female or Other',
    dob_invalid: 'The date of birth is not a real date, or is in the future',
    age_required: 'Enter the age or the date of birth',
    blood_group_invalid: 'Choose a blood group from the list',
    aadhaar_last4_invalid: 'Enter the last 4 digits of the Aadhaar number',
    payer_type_invalid: 'Choose who pays from the list',
    substance_required: 'Type what the patient is allergic to',
    severity_invalid: 'Choose the severity from the list',
    problem_required: 'Type the problem',
    slot_taken: 'That time is already booked for this doctor',
    // wards and emergency
    consultant_required: 'Choose the admitting consultant',
    consultant_invalid: 'Choose a doctor as the consultant',
    bed_unavailable: 'That bed is not free',
    admission_status_move_not_allowed: 'The stay cannot move to that status from where it is',
    triage_invalid: 'Choose a triage level from P1 to P5',
    close_case_through_close: 'Close the case with Close case, so the outcome is recorded',
    // doctors
    note_belongs_to_other_doctor: "This is another doctor's note",
    prescription_belongs_to_other_doctor: "This is another doctor's prescription",
    note_status_invalid: 'A note is saved as a draft or signed',
    follow_up_date_invalid: 'The follow-up date is not a real date',
    drug_required: 'Every prescription line needs a medicine name',
    duration_invalid: 'Days must be a whole number from 1 to 365',
    qty_invalid: 'The quantity must be zero or more',
    too_many_lines: 'Too many lines — split it into two',
    sheet_number_unreadable: 'The numbers of this file cannot be read safely',
    prescription_patient_mismatch: 'This prescription was written for another patient — load it for that patient, or bill these medicines without it',
    active_doctor_required: 'Choose an active doctor',
    line_doctor_on_stay_only: 'The doctor of a single charge is chosen only on the running bill of a stay',
    line_doctor_not_for_medicines: 'A medicine line counts under the doctor of its bill',
    charge_days_invalid: 'Days must be a whole number from 1 to the days already billed — to take the whole charge off, tick Remove',
    charge_has_no_days: 'This charge has no billed day left to correct',
    daily_charge_on_stay_only: 'Only a charge of a stay is corrected by days',
    charge_not_found: 'This charge is not on this stay',
    medicine_not_found: 'A medicine on this prescription is no longer in the list',
    template_not_yours: 'Only its owner (or the administrator) changes this template',
    template_name_required: 'Give the template a name',
    template_text_required: 'The template has no text',
    certificate_kind_invalid: 'Choose the certificate type from the list',
    certificate_date_invalid: 'A certificate date is not a real date',
    certificate_dates_reversed: 'The "from" date is after the "to" date',
    certificate_text_required: 'The certificate has no text',
    certificate_cancelled: 'This certificate was cancelled',
    issued_certificate_locked: 'An issued certificate cannot be edited — cancel it and issue a corrected one',
    issue_the_corrected_certificate: 'The corrected certificate must be issued, not saved as a draft',
    certificate_belongs_to_other_doctor: 'Only the doctor who wrote this certificate (or the administrator) changes it',
    // lab and scans
    result_not_a_number: 'A number is expected in these results',
    results_incomplete: 'Some values are still blank',
    report_text_required: 'Write the findings or the impression before signing',
    released_order_locked: 'The report is released — a released test is corrected by amending it, not changed here',
    order_cancelled: 'This test was cancelled',
    order_status_invalid: 'That step is not available for this test',
    order_not_schedulable: 'This test is already past scheduling',
    schedule_time_invalid: 'The date and time are not valid',
    use_report_workflow: 'Enter the result in the lab or scan screen — that is what releases the report',
    received_time_invalid: 'The time the centre signed is not valid (not before dispatch, not in the future)',
    expected_time_invalid: 'The expected date and time are not valid',
    appointment_time_invalid: 'The appointment date and time are not valid',
    // insurance
    claim_status_invalid: 'Choose the case status from the list',
    claim_type_invalid: 'Choose cashless or reimbursement',
    estimate_invalid: 'The estimate must be zero or more',
    approved_invalid: 'The approved amount must be zero or more',
    open_case_exists: 'A case is already open for this patient, visit and payer',
    approved_exceeds_estimate: 'The approved amount is above the estimate',
    // sign-in and users
    username_invalid: 'A user name has 3–40 letters, digits, dot, dash or underscore — no spaces',
    password_too_simple: 'Choose a password that is harder to guess — not the user name, a repeated character or a common word',
    password_too_short: 'The password is too short',
    password_too_long: 'The password is too long',
    password_required: 'Enter a password',
    password_unchanged: 'The new password is the same as the current one',
    current_password_wrong: 'The current password is not right',
    only_admin_changes_admin: 'Only the administrator changes an administrator login',
    // answers from the database, in words
    value_required: 'Something required is missing — check the form',
    linked_record_not_found: 'Something chosen on this form no longer exists — reopen the form',
    already_exists: 'That already exists',
    value_not_allowed: 'A value on this form is not allowed',
    date_invalid: 'A date on this form is not a real date',
    report_date_invalid: 'Choose real dates for the report',
    report_range_invalid: 'The "from" date is after the "to" date',
    text_expected: 'Text is expected there',
    counter_required: 'Choose the counter',
    bill_of_another_desk: 'This bill belongs to another desk',
    doctor_desk_on_paper: 'The hospital is working on paper now — write this on the paper record. Nothing was saved on the screen.',
    changed_meanwhile: 'Someone else changed this record while it was open here — close the window, open it again and repeat your change',
  };
  const key = e?.payload?.error || e?.message;
  const detail = Array.isArray(e?.payload?.missing) ? `Missing: ${e.payload.missing.join(', ')}` : e?.payload?.reasons?.join(' · ') || e?.payload?.balance !== undefined
    ? (e.payload.reasons ? e.payload.reasons.join(' · ') : `Balance ₹${e.payload.balance}`)
    : (e?.payload?.fields ? e.payload.fields.join(', ') : '');
  const need = e?.payload?.need ? `Needs permission: ${e.payload.need}` : '';
  toast(detail || (e?.payload?.detail ?? '') || need, 'warning', { title: map[key] || plainError(key) || fallback });
}

const ABBR = { ip: 'IP', op: 'OP', er: 'ER', icu: 'ICU', ot: 'OT', uhid: 'UHID', grn: 'GRN', upi: 'UPI', gst: 'GST', id: 'ID', tpa: 'TPA', usg: 'USG', mar: 'MAR' };
/** A server code the map does not cover, as a sentence ("amount_exceeds_balance" → "Amount exceeds balance"). */
function plainError(key) {
  if (!key || !/^[a-z][a-z0-9_]*$/.test(key)) return '';
  const words = key.split('_').map((w) => ABBR[w] || w);
  const text = words.join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}
