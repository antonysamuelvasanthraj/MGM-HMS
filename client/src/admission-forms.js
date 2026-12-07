/**
 * Reception forms of a stay: the admission form, the estimate of charges, the bilingual consent and the discharge
 * feedback. Each is filled on screen from what the admission already holds, saved, and printed for signature.
 * Every save is kept as its own copy, so an earlier form can be printed again exactly as it was given.
 * Signatures are taken on paper; printing a form does not record a signed consent.
 *
 * An estimate never adds a charge: it is a paper for the family. Charges are added from the billing page.
 */
import { api, esc, money, fmtDateTime, printDocument, state, modal, toast, apiError, busy, can } from './views/_kit.js';

const PAYER = { self: 'Self-pay', insurance: 'Insurance / TPA', aarogyasri: 'Aarogyasri', corporate: 'Corporate', trust: 'Trust', credit: 'Credit' };
const ADMISSION_TYPE = { emergency: 'Emergency', planned: 'Planned', daycare: 'Day care', transfer_in: 'Transfer from another hospital' };
const FORMS = {
  admission: { button: 'Admission form', window: 'Admission form', heading: 'ADMISSION FORM', paper: 'Admission form' },
  estimate: { button: 'Estimate', window: 'Estimate of charges', heading: 'IP ESTIMATION', paper: 'IP estimation' },
  consent: { button: 'Telugu / English consent', window: 'Bilingual consent', heading: 'HIGH RISK CONSENT / అధిక ప్రమాద సమ్మతి', paper: 'High risk consent — Telugu / English' },
  feedback: { button: 'Discharge feedback', window: 'Discharge feedback', heading: 'DISCHARGE FEEDBACK / అభిప్రాయం', paper: 'Discharge feedback' },
};
const FACES = ['😞', '🙁', '😐', '🙂', '😍'];
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
/** Rupees as a paper shows them: paise only when there are any. */
const rupees = (n) => money(n, r2(n) % 1 ? 2 : 0);
const payerText = (a) => `${PAYER[a.financial_category] || a.financial_category || ''}${a.payer_name ? ` — ${a.payer_name}` : ''}`;
const estimateTotal = (lines) => r2((lines || []).reduce((t, l) => t + (Number(l.days) || 0) * (Number(l.rate) || 0), 0));

/** Logins that fill and print the forms of a stay (the server asks the same). */
export const canUseAdmissionForms = () => can('ipd.view') && (can('ipd.admit') || can('ipd.discharge') || can('admin.manage'));

async function loadStay(id) {
  const [history, defaults] = await Promise.all([api.get(`/ipd/admissions/${id}/forms`), api.get(`/ipd/admissions/${id}/form-defaults`)]);
  return { a: { ...defaults.stay, form_defaults: defaults }, history };
}
/** The newest saved copy of one kind of form (the list comes newest first). */
const latest = (history, type) => history.find((r) => r.form_type === type) || null;

/* ------------------------------------------------------------------ the list */

/** Every form of the stay and its saved copies. With `open`, goes straight to that form. */
export async function openAdmissionForms(id, { open = null } = {}) {
  let a, history;
  try { ({ a, history } = await loadStay(id)); } catch (e) { apiError(e); return; }
  if (open && FORMS[open]) { editForm(a, open, latest(history, open)); return; }
  const copies = history.length ? `<div class="rounded-lg border border-outline-variant overflow-x-auto"><table class="tbl">
      <thead><tr><th>Form</th><th>Saved on</th><th>Saved by</th><th></th></tr></thead><tbody>
      ${history.map((r) => `<tr><td>${esc(FORMS[r.form_type]?.button || r.form_type)}${r.form_type === 'estimate' ? ` <span class="font-data-mono text-on-surface-variant">${rupees(estimateTotal(r.details.lines))}</span>` : ''}</td>
        <td class="text-body-sm whitespace-nowrap">${fmtDateTime(r.created_at)}</td><td class="text-body-sm">${esc(r.created_by_name || '—')}</td>
        <td class="text-right"><button class="btn-secondary btn-xs" data-reprint="${r.id}">Print again</button></td></tr>`).join('')}
      </tbody></table></div>` : '<p class="text-body-md text-on-surface-variant">No form has been saved for this stay yet.</p>';
  modal({
    title: `Reception forms — ${a.ip_no}`, subtitle: `${esc(a.patient_name)} · ${esc(a.uhid || '')}`, size: 'md',
    body: `<p class="text-body-md text-on-surface-variant">Each form is filled from the admission. Check it, then save and print it for signature. Signatures are taken on paper; printing does not record a signed consent.</p>
      <div class="flex flex-wrap gap-2 mt-4">
        <button class="btn-primary" data-form="admission">Admission form</button>
        <button class="btn-secondary" data-form="estimate">Estimate</button>
        <button class="btn-secondary" data-form="consent">Telugu / English consent</button>
        ${a.status === 'discharged' ? '<button class="btn-secondary" data-form="feedback">Discharge feedback</button>' : ''}
      </div>
      <h3 class="font-label-lg text-label-lg mt-5 mb-1.5">Saved copies${history.length ? ` <span class="font-data-mono text-on-surface-variant">${history.length}</span>` : ''}</h3>${copies}`,
    footer: '<button class="btn-secondary" data-close>Close</button>',
    onMount(root) {
      root.querySelectorAll('[data-form]').forEach((b) => (b.onclick = () => editForm(a, b.dataset.form, latest(history, b.dataset.form))));
      root.querySelectorAll('[data-reprint]').forEach((b) => (b.onclick = () => { const r = history.find((x) => x.id === +b.dataset.reprint); if (r) renderForm(a, r.form_type, r.details); }));
    },
  });
}

/** One form of the stay, opened for filling (used by the patient record: Admission form, Estimate). */
export const openAdmissionForm = (id, type) => openAdmissionForms(id, { open: type });

/* ------------------------------------------------------------------ filling a form */

const input = (name, label, value = '', attrs = '') => `<div><label class="field-label">${label}</label><input class="field" name="${name}" value="${esc(value ?? '')}" ${attrs}></div>`;
const MOBILE = 'type="tel" inputmode="tel" maxlength="16" placeholder="10-digit mobile number"';
const amountBox = (name, label, value, hint = '') => `<div><label class="field-label">${label}</label><input class="field text-right" type="number" min="0" step="0.01" name="${name}" value="${value === null || value === undefined || value === '' ? '' : esc(value)}">${hint ? `<p class="text-body-sm text-on-surface-variant mt-1">${hint}</p>` : ''}</div>`;

/** The lines of an estimate, typed one by one or picked from the hospital's rate list. */
function estimateEditor() {
  return `<div class="mt-4" data-est>
    <h3 class="font-label-lg text-label-lg">Estimate lines</h3>
    <p class="text-body-sm text-on-surface-variant">Pick a line from the hospital's rate list, or add a line and type it. Change the description, days / units and rate of any line. An estimate does not add charges to the bill.</p>
    <div class="flex flex-wrap gap-2 items-end mt-2">
      <div class="flex-1 min-w-[240px] relative"><label class="field-label">Add from the rate list</label>
        <input class="field field-sm" type="search" data-est-q placeholder="Search a room, service, procedure, test or scan…" autocomplete="off" aria-label="Search the rate list">
        <div class="hidden absolute z-20 left-0 right-0 border border-outline-variant rounded-lg bg-white shadow-lg max-h-56 overflow-y-auto" data-est-list></div></div>
      <button type="button" class="btn-secondary btn-sm" data-est-blank><span class="material-symbols-outlined text-[15px]">add</span>Add a line to type</button>
    </div>
    <div class="border border-outline-variant rounded-lg overflow-x-auto mt-2"><table class="tbl">
      <thead><tr><th style="width:40px">#</th><th>Description</th><th style="width:120px">Days / units</th><th style="width:140px">Rate (₹)</th><th style="width:130px" class="num">Amount</th><th style="width:48px"></th></tr></thead>
      <tbody data-est-rows></tbody>
      <tfoot><tr class="font-semibold"><td colspan="4" class="text-right">Total estimate</td><td class="num font-data-mono" data-est-total></td><td></td></tr></tfoot>
    </table></div>
  </div>`;
}

/** Wire the estimate lines. Returns read(): the lines as saved, or null (after saying what is wrong). */
function wireEstimate(box, startLines) {
  const body = box.querySelector('[data-est-rows]'), q = box.querySelector('[data-est-q]'), list = box.querySelector('[data-est-list]');
  const rows = () => [...body.querySelectorAll('tr[data-est-row]')];
  const services = (state.meta.services || []).filter((s) => s.active !== 0 && !['pharmacy', 'medicine', 'drug'].includes(s.category));
  const perUnit = (s) => (s.billing_unit === 'day' ? ' / day' : s.billing_unit === 'hour' ? ' / hour' : '');
  const recalc = () => {
    let total = 0;
    rows().forEach((tr, k) => {
      const amount = r2((+tr.querySelector('[data-est-days]').value || 0) * (+tr.querySelector('[data-est-rate]').value || 0));
      tr.querySelector('[data-est-n]').textContent = k + 1; tr.querySelector('[data-est-amt]').textContent = money(amount, 2); total += amount;
    });
    box.querySelector('[data-est-total]').textContent = money(r2(total), 2);
    if (!rows().length) body.innerHTML = '<tr data-est-empty><td colspan="6" class="text-center text-on-surface-variant py-4">No lines yet. Search the rate list above, or add a line and type it.</td></tr>';
  };
  const addRow = (line = {}) => {
    body.querySelector('[data-est-empty]')?.remove();
    const tr = document.createElement('tr'); tr.dataset.estRow = '1';
    tr.innerHTML = `<td class="font-data-mono text-on-surface-variant" data-est-n></td>
      <td><input class="field field-sm" data-est-desc maxlength="200" placeholder="What the charge is for" aria-label="Description" value="${esc(line.description || '')}"></td>
      <td><input class="field field-sm text-center" type="number" min="0.01" step="any" data-est-days aria-label="Days or units" value="${esc(line.days ?? 1)}"></td>
      <td><input class="field field-sm text-right" type="number" min="0" step="0.01" data-est-rate aria-label="Rate" value="${esc(line.rate ?? '')}"></td>
      <td class="num font-semibold font-data-mono" data-est-amt></td>
      <td><button type="button" class="btn-ghost btn-xs text-danger" data-est-rm title="Remove this line" aria-label="Remove this line"><span class="material-symbols-outlined text-[16px]">delete</span></button></td>`;
    body.append(tr); recalc();
    return tr;
  };
  (startLines || []).forEach((l) => addRow(l));
  recalc();
  body.addEventListener('input', recalc);
  body.addEventListener('click', (e) => { const rm = e.target.closest('[data-est-rm]'); if (rm) { rm.closest('tr').remove(); recalc(); } });
  box.querySelector('[data-est-blank]').onclick = () => addRow({ days: 1 }).querySelector('[data-est-desc]').focus();

  // the rate list: every word typed must be in the name, code or kind of the service
  const matches = () => { const words = q.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    return services.filter((s) => { const hay = `${s.name} ${s.code || ''} ${s.category || ''}`.toLowerCase(); return words.every((w) => hay.includes(w)); }).slice(0, 14); };
  const showList = () => { const found = matches();
    list.innerHTML = found.length ? found.map((s) => `<button type="button" class="flex w-full items-baseline justify-between gap-3 text-left px-3 py-1.5 hover:bg-surface-container-low" data-est-pick="${s.id}">
        <span>${esc(s.name)} <span class="text-body-sm text-on-surface-variant">${esc(s.category || '')}</span></span><span class="font-data-mono text-body-sm whitespace-nowrap">${money(s.price || 0)}${perUnit(s)}</span></button>`).join('')
      : q.value.trim() ? '<p class="px-3 py-2 text-body-sm text-on-surface-variant">Nothing in the rate list matches. Use “Add a line to type”.</p>' : '';
    list.classList.toggle('hidden', !list.innerHTML); };
  const pick = (id) => { const s = services.find((x) => x.id === +id); if (!s) return;
    const tr = addRow({ description: s.name, days: 1, rate: s.price || 0 });
    q.value = ''; list.classList.add('hidden'); tr.querySelector('[data-est-days]').select(); };
  q.addEventListener('input', showList);
  q.addEventListener('focus', showList);
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); const first = list.querySelector('[data-est-pick]'); if (first) pick(first.dataset.estPick); }
    if (e.key === 'Escape' && !list.classList.contains('hidden')) { e.stopPropagation(); list.classList.add('hidden'); }
  });
  // mousedown, not click: the choice is taken before the search box loses the cursor and the list closes
  list.addEventListener('mousedown', (e) => { const b = e.target.closest('[data-est-pick]'); if (b) { e.preventDefault(); pick(b.dataset.estPick); } });
  q.addEventListener('blur', () => setTimeout(() => list.classList.add('hidden'), 150));

  return () => {
    const lines = rows().map((tr) => ({ tr, description: tr.querySelector('[data-est-desc]').value.trim(), daysText: tr.querySelector('[data-est-days]').value, rateText: tr.querySelector('[data-est-rate]').value }))
      .filter((l) => l.description || l.rateText.trim());   // a row left wholly empty is not a line
    if (!lines.length) { toast('Add at least one estimate line', 'warning'); q.focus(); return null; }
    for (const l of lines) {
      const days = Number(l.daysText), rate = Number(l.rateText);
      const wrong = !l.description ? ['[data-est-desc]', 'Type what this line is for'] : !(l.daysText.trim() && Number.isFinite(days) && days > 0) ? ['[data-est-days]', 'Days / units must be more than zero']
        : !(l.rateText.trim() && Number.isFinite(rate) && rate >= 0) ? ['[data-est-rate]', 'Enter the rate of this line (0 or more)'] : null;
      if (wrong) { toast(wrong[1], 'warning'); l.tr.querySelector(wrong[0]).focus(); return null; }
      l.days = days; l.rate = rate;
    }
    return lines.map((l) => ({ description: l.description, days: l.days, rate: l.rate }));
  };
}

function editForm(a, type, previousCopy) {
  const fd = a.form_defaults || {}, previous = previousCopy?.details || null;
  const defaults = { attendant: a.attendant_name || '', relation: a.attendant_relation || '', mobile: a.attendant_mobile || a.mobile || '', diagnosis: a.diagnosis || '',
    procedures: '', language: 'Telugu / English', advance: 0, remarks: '', rating: null, address: '', room_rent: null, advance_paid: null, lines: [] };
  // what the stay holds now, then what the last saved copy said — except that an empty name, contact or diagnosis on that copy does not wipe a known one
  const kept = Object.fromEntries(Object.entries(previous || {}).filter(([key, value]) => !['attendant', 'relation', 'mobile', 'diagnosis', 'procedures', 'address'].includes(key) || String(value || '').trim()));
  const d = { ...defaults, ...fd, ...kept };
  const who = `<div class="grid grid-cols-1 md:grid-cols-3 gap-3 mt-3">${input('attendant', 'Patient / attendant name', d.attendant, 'maxlength="120"')}${input('relation', 'Relationship', d.relation, 'maxlength="60"')}${input('mobile', 'Contact number', d.mobile, MOBILE)}</div>`;
  const diagnosis = `<div class="mt-3">${input('diagnosis', type === 'admission' ? 'Diagnosis / complaints at admission' : 'Diagnosis / complaints from admission — review before signing', d.diagnosis, 'maxlength="400"')}</div>`;
  const byType = {
    admission: `${who}<div class="mt-3"><label class="field-label">Address</label><textarea class="field" name="address" rows="2" maxlength="400">${esc(d.address || '')}</textarea></div>${diagnosis}
      <div class="grid grid-cols-1 md:grid-cols-2 gap-3 mt-3">${amountBox('room_rent', 'Room / bed rent per day (₹)', d.room_rent, `${esc([a.ward_name, a.bed_no].filter(Boolean).join(' · '))}${a.bed_class ? ` · ${esc(a.bed_class)}` : ''}`)}
        ${amountBox('advance_paid', 'Advance paid (₹)', d.advance_paid, 'Printed on the form. Money is received from Collect advance, not here.')}</div>`,
    estimate: `${who}${diagnosis}${estimateEditor()}<div class="grid grid-cols-1 md:grid-cols-2 gap-3 mt-3">${amountBox('advance', 'Advance to be paid (₹)', d.advance, 'Printed on the estimate. It is not collected here.')}</div>`,
    consent: `${who}${diagnosis}<div class="grid grid-cols-1 md:grid-cols-2 gap-3 mt-3">${input('procedures', 'Specific proposed procedures', d.procedures, 'maxlength="400"')}${input('language', 'Language explained in', d.language, 'maxlength="60"')}</div>`,
    feedback: `${who}<label class="field-label mt-3">Experience: 1 = very poor, 5 = excellent</label><div class="flex flex-wrap gap-4">${FACES.map((face, i) => `<label><input type="radio" name="rating" value="${i + 1}" ${+d.rating === i + 1 ? 'checked' : ''}> ${face} ${i + 1}</label>`).join('')}</div>`,
  };
  modal({
    title: FORMS[type].window, subtitle: `${esc(a.patient_name)} · ${esc(a.ip_no || '')}`, size: type === 'estimate' ? 'lg' : 'md',
    body: `<div class="rounded-lg bg-surface-container-low p-3 text-body-md grid grid-cols-2 gap-x-4 gap-y-1">
        <div><b>${esc(a.patient_name)}</b></div><div class="font-data-mono text-right">${esc(a.uhid || '')}</div>
        <div>${esc(a.age_years ?? '')}y · ${esc(a.gender || '')}</div><div class="text-right">${esc(a.ip_no || '')}</div>
        <div>${esc(a.ward_name || '')} · ${esc(a.bed_no || '')}</div><div class="text-right">${esc(payerText(a))}</div></div>
      <p class="text-body-sm text-on-surface-variant mt-2">Filled from the admission. Attendant details you confirm here are recorded on the admission for later forms.${previousCopy ? ` Opened from the copy saved on ${fmtDateTime(previousCopy.created_at)}${previousCopy.created_by_name ? ` by ${esc(previousCopy.created_by_name)}` : ''}; saving keeps that copy and makes a new one.` : ''}</p>
      <form data-form-fields>${byType[type]}
        <div class="mt-3"><label class="field-label">Remarks</label><textarea class="field" name="remarks" rows="2" maxlength="600">${esc(d.remarks || '')}</textarea></div></form>`,
    footer: `<button class="btn-secondary" data-close>Cancel</button>${type === 'feedback' ? '<button class="btn-secondary" data-blank-feedback>Print blank feedback</button>' : ''}<button class="btn-primary" data-save-form>${type === 'feedback' ? 'Save feedback' : 'Save & print'}</button>`,
    onMount(root, close) {
      const box = root.querySelector('[role=dialog]') || root, form = box.querySelector('[data-form-fields]');
      form.addEventListener('submit', (e) => e.preventDefault());
      const readLines = type === 'estimate' ? wireEstimate(box, d.lines?.length ? d.lines : [{ days: 1 }]) : null;
      box.querySelector('[data-blank-feedback]')?.addEventListener('click', () => renderForm(a, type, { ...d, rating: null, remarks: '' }));
      const amount = (name, label) => { const text = String(form.elements[name]?.value ?? '').trim(); if (!text) return undefined;
        const n = Number(text); if (!Number.isFinite(n) || n < 0) { toast(`${label} must be an amount of 0 or more`, 'warning'); form.elements[name].focus(); return null; } return r2(n); };
      box.querySelector('[data-save-form]').onclick = async (e) => {
        const button = e.currentTarget, text = (name) => String(form.elements[name]?.value ?? '').trim();
        const details = { attendant: text('attendant'), relation: text('relation'), mobile: text('mobile'), remarks: text('remarks') };
        if (type !== 'feedback') details.diagnosis = text('diagnosis');
        if (type === 'admission') {
          details.address = text('address');
          for (const [name, label] of [['room_rent', 'Room / bed rent'], ['advance_paid', 'Advance paid']]) { const v = amount(name, label); if (v === null) return; if (v !== undefined) details[name] = v; }
        }
        if (type === 'consent') { details.procedures = text('procedures'); details.language = text('language'); }
        if (type === 'feedback') { details.rating = +new FormData(form).get('rating');
          if (!Number.isInteger(details.rating) || details.rating < 1 || details.rating > 5) { toast('Choose the patient’s feedback rating', 'warning'); return; } }
        if (type === 'estimate') {
          const lines = readLines(); if (!lines) return;
          const advance = amount('advance', 'Advance'); if (advance === null) return;
          details.lines = lines; details.advance = advance ?? 0;
        }
        busy(button, true);
        try {
          const saved = await api.post(`/ipd/admissions/${a.id}/forms`, { form_type: type, details });
          close();
          if (type === 'feedback') toast('Feedback saved', 'success', { action: { label: 'Print feedback', run: () => renderForm(a, type, saved.details) } });
          else renderForm(a, type, saved.details);
        } catch (err) { apiError(err); busy(button, false); }
      };
    },
  });
}

/* ------------------------------------------------------------------ the paper */

const STYLE = `<style>body{font-family:'Nirmala UI','Segoe UI',sans-serif;color:#172b4d;line-height:1.55}h2{font-size:17px;font-weight:700;text-align:center;margin:12px 0}h3{font-size:14px;font-weight:700;margin:12px 0 4px}p{margin:8px 0}
table{width:100%;border-collapse:collapse}th{background:#eef2f6;font-weight:700}.details{margin:12px 0}.details td{width:50%;vertical-align:top}.lines{margin:10px 0}.lines th,.lines td{border:1px solid #c9d1dc}.lines .n{text-align:right;white-space:nowrap}
.lines tfoot td{font-weight:700;background:#f6f8fa}ol.terms{margin:4px 0 0 20px;padding:0;list-style:decimal}ol.terms li{margin:3px 0}.signature{display:flex;justify-content:space-between;gap:24px;margin-top:44px}.signature span{flex:1}.signature span+span{text-align:right}
.box{border:1px solid #bbb;padding:12px;margin:12px 0}.blank{display:inline-block;min-width:170px;border-bottom:1px solid #555}@page{size:A4;margin:12mm}</style>`;

const cell = (label, value) => `<td><b>${label}:</b> ${value}</td>`;
const wide = (label, value) => `<tr><td colspan="2"><b>${label}:</b> ${value}</td></tr>`;
/** Title and the details every form starts with (the hospital letterhead is added by the print window). */
function heading(a, title, extraRows = '') {
  return `${STYLE}<h2>${esc(title)}</h2><table class="details">
    <tr>${cell('Patient', esc(a.patient_name))}${cell('Age / Gender', `${esc(a.age_years ?? '')} / ${esc(a.gender || '')}`)}</tr>
    <tr>${cell('UHID', esc(a.uhid || ''))}${cell('IP No', `${esc(a.ip_no || '')} · IPD`)}</tr>
    <tr>${cell('Ward / Bed', `${esc(a.ward_name || '')} / ${esc(a.bed_no || '')}`)}${cell('Payer', esc(payerText(a)))}</tr>
    <tr>${cell('Admission', fmtDateTime(a.admitted_at))}${cell('Doctor', esc(a.consultant_name || ''))}</tr>${extraRows}</table>`;
}
/** Lines of typed text as paragraphs (the wording of a paper is kept in Settings). */
const paragraphs = (text) => String(text || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);

function renderForm(a, type, d) {
  a = { ...a, ...d.patient_snapshot };
  const settings = state.meta.settings || {};
  const attendant = `${esc(d.attendant || '')}${d.relation ? ` · ${esc(d.relation)}` : ''}${d.mobile ? ` · ${esc(d.mobile)}` : ''}`;
  const signed = (right) => `<div class="signature"><span>Patient / Attendant signature<br>రోగి / సంబంధిత వ్యక్తి సంతకం</span><span>${right}</span></div>`;
  let extra = '', body = '', foot = '';
  if (type === 'admission') {
    const has = (v) => Number.isFinite(v);
    extra = `<tr>${cell('Mobile', esc(a.mobile || ''))}${cell('Admission type', esc(ADMISSION_TYPE[a.admission_type] || a.admission_type || ''))}</tr>
      ${wide('Address', esc(d.address || ''))}
      <tr>${cell('Room / bed rent', has(d.room_rent) ? `${rupees(d.room_rent)} per day${a.bed_class ? ` (${esc(a.bed_class)})` : ''}` : '<span class="blank"></span>')}${cell('Advance paid', has(d.advance_paid) ? rupees(d.advance_paid) : '<span class="blank"></span>')}</tr>
      ${wide('Diagnosis / complaints', esc(d.diagnosis || ''))}
      ${a.mlc ? wide('Medico-legal case', `Yes${a.mlc_no ? ` — MLC no. ${esc(a.mlc_no)}` : ''}`) : ''}
      ${wide('Attendant / next of kin', attendant)}
      ${wide('ID proof shown', '<span class="blank"></span> &nbsp; No. <span class="blank"></span>')}`;
    const terms = paragraphs(settings.admission_form_terms);
    body = `${terms.length ? `<h3>Declaration by the patient / attendant</h3><ol class="terms">${terms.map((t) => `<li>${esc(t)}</li>`).join('')}</ol>` : ''}
      ${d.remarks ? `<p><b>Remarks:</b> ${esc(d.remarks)}</p>` : ''}`;
    foot = `${signed(`Admission desk signature<br>${esc(state.user?.name || '')}`)}<p>Name: <span class="blank"></span> &nbsp; Relationship: <span class="blank"></span></p><p>Date / తేదీ: __________ Time / సమయం: __________</p>`;
  } else if (type === 'estimate') {
    const lines = d.lines || [], total = estimateTotal(lines);
    body = `<p><b>Diagnosis:</b> ${esc(d.diagnosis || '')}</p>
      <table class="lines"><thead><tr><th style="width:36px">#</th><th>Description</th><th class="n">Days / Units</th><th class="n">Rate</th><th class="n">Amount</th></tr></thead>
        <tbody>${lines.map((l, k) => `<tr><td>${k + 1}</td><td>${esc(l.description)}</td><td class="n">${esc(l.days)}</td><td class="n">${rupees(l.rate)}</td><td class="n">${rupees(r2(l.days * l.rate))}</td></tr>`).join('')}</tbody>
        <tfoot><tr><td colspan="4" class="n">Total estimate</td><td class="n">${rupees(total)}</td></tr></tfoot></table>
      <p><b>Advance to be paid:</b> ${rupees(d.advance || 0)}</p>
      ${paragraphs(settings.estimate_form_terms).map((t) => `<p>${esc(t)}</p>`).join('')}`;
  } else if (type === 'consent') {
    body = `<p><b>Attendant / సంబంధిత వ్యక్తి:</b> ${esc(d.attendant)} · ${esc(d.relation)}</p><p><b>Diagnosis / నిర్ధారణ:</b> ${esc(d.diagnosis)}</p><p><b>Proposed procedures / ప్రతిపాదిత ప్రక్రియలు:</b> ${esc(d.procedures || '________________')}</p>
      <div class="box"><h3>అధిక ప్రమాద సమ్మతి / High risk consent</h3><p>రోగి ${esc(a.patient_name)}ను చికిత్స కోసం ఆసుపత్రికి తీసుకువచ్చాను. పైన పేర్కొన్న నిర్ధారణ మరియు ప్రతిపాదిత చికిత్స / ప్రక్రియలను వైద్యుడు నాకు అర్థమయ్యే భాషలో వివరించారు. అవసరమైతే ICU చికిత్స, Intubation, Ventilator, Central Line, Arterial Line, CPR / DC Shock అవసరం కావచ్చని వివరించారు. చికిత్సలో గుండె ఆగిపోవడం మరియు మరణం సహా ప్రమాదాలు ఉండవచ్చని వివరించారు. నా ప్రశ్నలకు సమాధానాలు పొందిన తరువాత పైన పేర్కొన్న చికిత్స / ప్రక్రియలకు సమ్మతి ఇస్తున్నాను.</p>
      <p>I brought the patient named ${esc(a.patient_name)}, who is my ${esc(d.relation || '________')}, to hospital. The doctor explained the above diagnosis, proposed procedures and risks in a language I understand. Where indicated, ICU care, intubation / ventilation, central or arterial line and CPR / DC shock may be required. Risks may include cardiac arrest and death. After my questions were answered, I consent to the specified treatment / procedures.</p></div>
      <p><b>Language explained / వివరించిన భాష:</b> ${esc(d.language)}</p><p>Date / తేదీ: __________ Time / సమయం: __________</p>`;
  } else {
    body = `<p><b>Discharged:</b> ${fmtDateTime(a.discharged_at)}</p><p>Please rate your hospital experience / ఆసుపత్రి సేవలపై మీ అభిప్రాయం</p>
      <div class="box" style="font-size:25px;text-align:center">${FACES.map((face, i) => `${+d.rating === i + 1 ? '☑' : '☐'} ${face} ${i + 1}`).join(' &nbsp; ')}</div><p>1 Very poor · 2 Poor · 3 Average · 4 Good · 5 Excellent</p>`;
  }
  // the admission form carries the attendant in its details and its own signature lines; the others end the same way
  if (type !== 'admission') foot = `<p><b>Remarks:</b> ${esc(d.remarks || '')}</p><p><b>Attendant:</b> ${attendant}</p>
    ${signed(type === 'feedback' ? 'Reception acknowledgement' : 'Doctor signature / వైద్యుని సంతకం')}${type === 'estimate' ? '<div class="signature">Manager signature: __________________</div>' : ''}`;
  printDocument(FORMS[type].paper, heading(a, FORMS[type].heading, extra) + body + foot);
}
