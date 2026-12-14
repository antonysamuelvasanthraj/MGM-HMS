import {openSchemePatientPayment} from '../scheme-patient-pay.js';
import {canChangePayer,openPayerChange} from '../payer-change.js';
import {printLetterhead} from '../ui.js';
import {rupeesInWords} from '../bill-print.js';
/**
 * Billing & invoice management.
 *
 * Billing is charge creation. Collection is receiving money against a bill —
 * a separate act, on a separate screen, against the same records.
 */
import {
  page, eyebrow, liveChip, kpiRow, tableCard, filterBar, wireFilters, live, mountPage, card,
  apiError, busy, api, qs, state, can, setting, navigate, downloadCSV, patientPicker, compactMoney,
  $, $$, esc, bind, toast, modal, drawer, confirmDialog, renderRows, pill, money,
  fmtDate, fmtDateTime, kpi, emptyState, todayISO, printDocument, billStatus, remindBill,
 modeLabel, receiptKind, headCount, showPendingDues,
} from './_kit.js';
import { openCollect, printReceipt } from './op-registration.js';
import { showBillingContext } from '../billing-context.js';
import { keyHint, deskKeys, cashGivenHTML, wireCashGiven } from '../desk-aids.js';

let f = { date: '', type: 'all', status: 'all', q: '' };
let cache = [];

export async function mount(ctx) {
  f={date:todayISO(),type:'all',status:'all',q:''};
  if (['OP','IP','PHARM','LAB','IMAGING','PKG','ER'].includes(ctx.query.type)) f.type=ctx.query.type;
  if (ctx.query.due) { f.date=''; f.status='outstanding'; }   // job "Collect pending payment": every unpaid bill, any date
  const root = mountPage(ctx, layout());
  let overview=false;
  if(ctx.query.type==='PHARM')root.querySelectorAll('[data-new],[data-op-procedure],[data-new-op],[data-new-ip],[data-bill-view="ip"],[data-bill-view="pharmacy"],a[href="/collections"]').forEach(button=>button.remove());
  wireFilters(root, (v) => { f = { ...f, ...v }; load(); });
  if (ctx.query.due) {   // the unpaid list itself is the job: no figure tiles above it, the cursor waits in Find
    $('[data-kpis]', root)?.classList.add('hidden');
    root.classList.add('bills-due');   // fewer columns, so the Collect button is on screen without scrolling sideways
    root.querySelector('[data-bill-view="today"]')?.parentElement.insertAdjacentHTML('beforebegin', '<style>.bills-due table:has([data-rows]) th:nth-child(3),.bills-due [data-rows] td:nth-child(3),.bills-due table:has([data-rows]) th:nth-child(6),.bills-due [data-rows] td:nth-child(6),.bills-due table:has([data-rows]) th:nth-child(9),.bills-due [data-rows] td:nth-child(9),.bills-due table:has([data-rows]) th:nth-child(11),.bills-due [data-rows] td:nth-child(11){display:none}</style><div class="rounded-lg border border-primary bg-primary/5 px-4 py-2.5 text-body-lg" data-due-hint><b>Collect pending payment:</b> every bill with money still to collect, from any date. Type the patient’s name, mobile or bill number in <b>Find</b>, then click <b>Collect</b> on the row.</div>');
    setTimeout(() => root.querySelector('[data-f="q"]')?.focus(), 80);
  }

  async function load() {
    if(ctx.query.type==='PHARM')f.type='PHARM';
    const d = await api.get(`${overview?'/pharmacy-bills-overview':'/bills'}${qs({ ...f, limit: 300 })}`);
    cache = d.rows;
    const s = d.summary;
    $('[data-kpis]', root).innerHTML = [
      { label: 'Bills shown', value: s.n, icon: 'receipt_long', sub: f.date ? fmtDate(f.date) : 'All dates' },
      { label: 'Billed value', value: compactMoney(s.total), icon: 'request_quote', sub: 'Gross of discounts' },
      { label: 'Collected', value: compactMoney(s.paid), icon: 'paid', tone: 'success', sub: 'Against these bills' },
      { label: 'Outstanding', value: compactMoney(s.balance), icon: 'schedule', tone: s.balance > 0 ? 'warning' : 'success', sub: 'Patient dues and pending payer charges' },
    ].map(kpi).join('');
    renderRows($('[data-rows]', root), d.rows, rowHTML, { empty: f.date===todayISO()?'No bills created today. Open Current IPD running bills to see active inpatient accounts.':'No bills match this filter.' });
    $('[data-count]', root).textContent = `${d.rows.length} bill(s)`;
    headCount(root, `${compactMoney(s.balance)} outstanding`);
  }

  bind(root, 'click', '[data-remind]', (e, b) => remindBill(+b.dataset.remind));
  bind(root, 'click', '[data-act]', async (e, b) => {
    const id = +b.closest('tr').dataset.id;
    if (b.dataset.act === 'open') navigate(`/bill/${id}`);
    if (b.dataset.act === 'collect') openCollect(null, load, { billId: id });
    if (b.dataset.act === 'print') printBill(id);
    if (b.dataset.act === 'discharge') {   // a running in-patient bill that is paid: finish the stay from here
      const row = cache.find((x) => x.id === id);
      const { doDischarge } = await import('./discharge.js');
      try { await doDischarge({ id: row.running_admission_id, patient_name: row.patient_name, financial_category: row.payer_type, ip_no: row.ip_no, bed_no: row.bed_no }, load); }
      catch (err) { if (!err?.handled) apiError(err, 'Could not discharge'); }
    }
  });
  bind(root,'click','[data-new-op]',async()=>{const {openBillingRegistration}=await import('./op-registration.js');await openBillingRegistration(load);});
  bind(root, 'click', '[data-new]', () => newBill(load, ctx.query.new === 'op'));
  bind(root,'click','[data-change-payer]',()=>modal({title:'Change payer / billing category',size:'xl',body:'<div style="min-height:380px"><label class="field-label">Patient</label><div data-payer-patient></div><div data-payer-visits class="mt-3"></div></div>',footer:'<button class="btn-secondary" data-close>Close</button>',onMount(dialog,close){patientPicker(dialog.querySelector('[data-payer-patient]'),async patient=>{try{const visits=await api.get('/encounters?patient_id='+patient.id);const host=dialog.querySelector('[data-payer-visits]');host.innerHTML=visits.length?visits.map(v=>`<button class="btn-secondary block mt-2" data-payer-visit="${v.id}">${esc(v.encounter_no)} · ${esc(v.kind||'')} · ${esc(v.stage||'')}</button>`).join(''):'No visits found for this patient.';host.querySelectorAll('[data-payer-visit]').forEach(button=>button.onclick=()=>{close();openPayerChange(+button.dataset.payerVisit,load);});}catch(error){apiError(error);}});}}));
  bind(root,'click','[data-op-procedure]',()=>newBill(load,true));
  bind(root,'click','[data-new-ip]',async()=>{const {admitPatient}=await import('./admissions.js');await admitPatient(load);});
  // The list in view (today / running in-patient bills / pharmacy / all) is shown on its button and kept in the address,
  // so coming Back from Bill details — or a refresh — returns to the same list instead of dropping to today's bills.
  const markView=(view)=>root.querySelectorAll('[data-bill-view]').forEach((b)=>{const on=b.dataset.billView===view;b.classList.toggle('btn-primary',on);b.classList.toggle('btn-secondary',!on);b.setAttribute('aria-pressed',on?'true':'false');});
  const setView=(view)=>{
    overview=view==='pharmacy';
    f={date:view==='today'?todayISO():'',type:view==='ip'?'IP':view==='pharmacy'?'PHARM':'all',status:'all',q:'',active_ip:view==='ip'?'1':''};
    for(const field of root.querySelectorAll('[data-f]'))field.value=f[field.dataset.f] || (['type','status'].includes(field.dataset.f)?'all':'');
    markView(view);
    root.classList.toggle('bills-ip',view==='ip');   // running in-patient bills: fewer columns, so the status and Collect / Discharge are on screen
    const url=new URL(location.href);if(view==='today')url.searchParams.delete('view');else url.searchParams.set('view',view);
    history.replaceState(history.state,'',url.pathname+url.search);
  };
  root.querySelector('[data-bill-view]')?.parentElement.insertAdjacentHTML('beforebegin','<style>.bills-ip table:has([data-rows]) th:nth-child(3),.bills-ip [data-rows] td:nth-child(3),.bills-ip table:has([data-rows]) th:nth-child(6),.bills-ip [data-rows] td:nth-child(6),.bills-ip table:has([data-rows]) th:nth-child(9),.bills-ip [data-rows] td:nth-child(9),.bills-ip table:has([data-rows]) th:nth-child(11),.bills-ip [data-rows] td:nth-child(11),.bills-ip [data-remind]{display:none}.bills-ip table:has([data-rows]) th,.bills-ip .tbl [data-rows] td{padding-left:8px;padding-right:8px}.bills-ip [data-rows] td:first-child{max-width:130px}.bills-ip [data-rows] td:last-child{white-space:normal;min-width:250px}.bills-ip [data-rows] td:last-child>*{margin:2px 0}</style>');
  bind(root,'click','[data-bill-view]',(_event,button)=>{setView(button.dataset.billView);load();});
  if(['ip','pharmacy','all'].includes(ctx.query.view)&&ctx.query.type!=='PHARM'&&!ctx.query.due)setView(ctx.query.view);
  else if(!ctx.query.due&&!ctx.query.type)markView('today');
  if ((ctx.query.new === 'op' || ctx.query.new === 'proc') && (can('billing.create') || can('op.collect'))) newBill(load, true);
  if (ctx.query.new === 'ip' && can('ipd.admit')) import('./admissions.js').then((m) => m.admitPatient(load));
  bind(root, 'click', '[data-export]', () => downloadCSV(`bills-${f.date || 'all'}.csv`, cache.map((b) => ({
    bill: b.bill_no, date: b.bill_date, type: b.bill_type, uhid: b.uhid, patient: b.patient_name,
    doctor: b.doctor_name, counter: b.counter_name, payer: b.payer_type,
    gross: b.gross, discount: b.discount, tax: b.tax, total: b.total, paid: b.paid, balance: b.balance, status: b.status,
  }))));

  if (ctx.query.bill) openBill(+ctx.query.bill, load).catch(apiError);
  return live({ topics: ['billing'], events: ['bill.created', 'bill.updated', 'payment.received', 'payment.cancelled', 'refund.created'], load });
}

function layout() {
  return page({
    eyebrow: `${eyebrow('Charge management', 'receipt_long')} ${liveChip()}`,
    title: 'Billing & Invoice Management',
    subtitle: 'Raise and review bills. Collect against a bill here.',
    actions: `${can('op.collect') || can('finance.view') || can('admin.view') ? `<a href="/collections" class="btn-secondary"><span class="material-symbols-outlined text-[18px]">point_of_sale</span> Collections</a>` : ''}
      ${canChangePayer(true)?'<button class="btn-secondary" data-change-payer>Change payer / billing category</button>':''}
      <button class="btn-secondary" data-export><span class="material-symbols-outlined text-[18px]">download</span> Export</button>
      ${can('op.register')&&setting('workflow_doctor','portal')!=='manual'?'<button class="btn-secondary" data-new-op>OP visit / consultation fee</button>':''}
      ${can('ipd.admit')?'<button class="btn-secondary" data-new-ip>New IPD admission / bill</button>':''}
      ${can('op.collect') || can('admin.view') ? `<button class="btn-primary" data-new><span class="material-symbols-outlined text-[18px]">add</span> New bill</button>` : ''}`,
    body: `
      <div class="flex flex-wrap gap-2"><button class="btn-secondary" data-bill-view="today">Today’s bills</button><button class="btn-secondary" data-bill-view="ip">Current IPD running bills</button><button class="btn-secondary" data-bill-view="pharmacy">Pharmacy bills — view only</button><button class="btn-secondary" data-bill-view="all">All bills / history</button></div>
      ${kpiRow([], 4)}
      ${filterBar([
        { type: 'search', key: 'q', label: 'Find', placeholder: 'Bill number, patient, UHID or mobile' },
        { type: 'date', key: 'date', label: 'Bill date', value: f.date, width: 'w-[150px]' },
        { type: 'select', key: 'type', label: 'Type', value: f.type, options: [
          { value: 'all', label: 'All types' }, { value: 'OP', label: 'Outpatient' }, { value: 'IP', label: 'Inpatient' },
          { value: 'LAB', label: 'Laboratory' }, { value: 'IMAGING', label: 'Imaging' }, { value: 'PHARM', label: 'Pharmacy' }, { value: 'ER', label: 'Emergency' }, { value: 'PKG', label: 'Package' }] },
        { type: 'select', key: 'status', label: 'Status', value: f.status, options: [
          { value: 'all', label: 'All' }, { value: 'outstanding', label: 'Outstanding' }, { value: 'unpaid', label: 'Unpaid' },
          { value: 'partial', label: 'Part paid' }, { value: 'paid', label: 'Paid' }, { value: 'cancelled', label: 'Cancelled' }] },
        { type: 'select', key: 'payer_mismatch', label: 'Payer check', value: f.payer_mismatch || '', options: [
          { value: '', label: 'All bills' }, { value: '1', label: 'Self-pay, but payer on patient record' }] },
      ])}
      ${tableCard({
        title: 'Bills', actions: `<span class="font-data-mono text-body-sm text-on-surface-variant" data-count></span>`,
        maxHeight: '60vh',
        columns: [{ label: 'Doctor' }, { label: 'Patient' }, { label: 'Visit / file ID' }, { label: 'Invoice number' }, { label: 'Bill date' },
          { label: 'Discount', cls: 'text-right' }, { label: 'Total', cls: 'text-right' }, { label: 'Due', cls: 'text-right' },
          { label: 'Categories' }, { label: 'Bill status' }, { label: 'Bill type' }, { label: 'Action', width: '230px' }],
      })}`,
  });
}

function rowHTML(b) {
  const due = b.patient_due ?? b.balance;
  return `
    <td>${esc(b.doctor_name || '—')}</td>
    <td><div class="font-label-lg text-label-lg">${esc(b.patient_name)}</div>
      <div class="font-data-mono text-label-sm text-on-surface-variant">${esc(b.uhid)}${b.token_no ? ` · Tok ${b.token_no}` : ''}${b.bill_type === 'IP' && b.ip_no ? ` · ${esc(b.ip_no)}` : ''}</div></td>
    <td class="font-data-mono text-body-sm">${esc(b.encounter_no || '—')}</td>
    <td class="font-data-mono text-body-sm">${esc(b.bill_no)}</td>
    <td>${fmtDate(b.bill_date)}</td>
    <td class="num">${Number(b.discount || 0) + Number(b.line_discount || 0) > 0 ? money(Number(b.discount || 0) + Number(b.line_discount || 0), 2) : '0.00'}</td>
    <td class="num font-semibold">${money(b.total, 2)}</td>
    <td class="num ${due > 0.005 ? 'text-danger font-semibold' : 'text-on-surface-variant'}">${due > 0.005 ? money(due, 2) : '—'}</td>
    <td class="text-body-sm capitalize">${esc(String(b.categories || '').replaceAll(',', ', '))}</td>
    <td>${billStatus(b)}${b.running_stay ? `<div class="mt-1"><span class="pill-info" title="The patient is still in the bed — the bill keeps running until discharge">Still admitted${b.bed_no ? ` · ${esc(b.bed_no)}` : ''}</span></div>` : ''}</td>
    <td><span class="pill-neutral">${b.bill_type === 'IP' ? 'Inpatient' : b.bill_type === 'PHARM' ? 'Pharmacy' : b.bill_type === 'OP' ? 'Outpatient' : esc(b.bill_type)}</span>${b.payer_type !== 'self' ? ` <span class="pill-info">${esc(b.payer_type)}</span>` : ''}</td>
    <td class="text-right whitespace-nowrap">
      ${!b.view_only && (b.patient_due ?? b.balance) > 0 && b.status !== 'cancelled' && can('payment.collect') ? `<button class="btn-primary btn-xs" data-act="collect">${b.payer_pending > 0 ? 'Patient share' : 'Collect'}</button>` : ''}
      ${b.payer_pending > 0 ? '<span class="pill-neutral">Payer pending</span>' : ''}
      ${!b.view_only && b.balance > 0 && !b.payer_pending && b.status !== 'cancelled' && (can('payment.collect') || can('finance.view') || can('admin.view')) ? `<button class="btn-ghost btn-xs" data-remind="${b.id}" title="Send a due reminder">Remind</button>` : ''}
      ${b.view_only?'<span class="pill-neutral">View only · collect at pharmacy</span>':'<a class="btn-secondary btn-xs" href="/bill/${b.id}">Bill details</a>'}
      ${!b.view_only && b.running_stay && b.running_admission_id && !((b.patient_due ?? b.balance) > 0.5) && can('ipd.discharge') ? '<button class="btn-primary btn-xs" data-act="discharge" title="The bill is paid — complete the discharge and release the bed">Discharge</button>' : ''}
      ${b.view_only?'':'<button class="btn-ghost btn-xs" data-act="print" title="Print"><span class="material-symbols-outlined text-[15px]">print</span></button>'}
    </td>`;
}

export async function openBill(id, after) {
  const b = await api.get(`/bills/${id}`);
  const grouped=new Map();
  for(const item of b.items){const key=item.admission_charge_id?`plan:${item.admission_charge_id}:${item.rate}`:`item:${item.id}`;if(!grouped.has(key))grouped.set(key,{name:item.admission_charge_id?item.description.replace(/\s+—\s+day\s+\d+.*$/i,''):item.description,unit:item.charge_unit || 'once',qty:0,rate:item.rate,discount:0,amount:0});const row=grouped.get(key);row.qty+=Number(item.qty || 0);row.discount+=Number(item.discount || 0);row.amount+=Number(item.amount || 0);}
  drawer({
    title: b.bill_no, subtitle: `${esc(b.patient_name)} · ${esc(b.uhid)} · ${fmtDateTime(b.created_at)}`, width: 'bill-detail-panel',
    body: `<div class="p-5 space-y-4 bill-detail-content" data-about="bill:${+b.id}">
      <div class="flex flex-wrap items-center gap-2">${billStatus(b)}<span class="pill-neutral">${esc(b.bill_type)}</span>
        ${b.encounter_no ? `<a href="/visit/${b.encounter_id}" class="btn-ghost btn-xs">Visit ${esc(b.encounter_no)}</a>` : ''}
        <a href="/patient/${b.patient_id}" class="btn-ghost btn-xs">Patient record</a></div>
      <div class="grid grid-cols-2 gap-x-6 gap-y-1 text-body-md border border-outline-variant rounded-lg p-3"><div>Invoice no.: <b>${esc(b.bill_no)}</b></div><div>Doctor: <b>${esc(b.doctor_name || 'Unassigned')}</b></div>${b.referral_name ? `<div>Referred by: <b>${esc(b.referral_name)}</b></div>` : ''}<div>Patient: <b>${esc(b.patient_name)}</b></div><div>Patient ID: <b>${esc(b.uhid)}</b></div><div>Gender: <b>${esc(b.gender || '—')}</b></div><div>Mobile: <b>${esc(b.mobile || '—')}</b></div><div>Date: <b>${esc(fmtDate(b.bill_date || b.created_at))}</b></div><div>Status: <b>${esc(b.status)}</b></div></div>
      <p class="text-body-md">Paid amount (Rs.): <b>${esc(rupeesInWords(b.paid))}</b></p>
      <div class="bill-totals-strip"><div><span>Total charges</span><b>${money(b.total,2)}</b></div><div><span>Received</span><b>${money(b.paid,2)}</b></div><div><span>${b.balance<0?'Advance held':'Balance due'}</span><b>${money(Math.abs(b.balance),2)}</b></div></div>
      ${b.package_usage?`<div class="card p-3"><b>Package: ${esc(b.package_usage.package.name)}</b><p>Agreed price ${money(b.package_usage.price,2)} · Extras ${money(b.package_usage.excess+b.package_usage.excluded,2)} · Estimated package total ${money(b.package_usage.patient_owes,2)}</p><p class="text-body-sm">The ledger below shows actual charges. Covered charges are adjusted at discharge; collect an agreed deposit during the stay.</p></div>`:''}
      ${b.items.some(i => i.batch_id) && can('reports.pharmacy') ? `<a class="btn-secondary" href="/reports?report=pharmacy_sales_gst_profit&amp;patient=${encodeURIComponent(b.uhid || b.patient_name)}">Pharmacy GST, batch costs & profit report</a>` : ''}
      <section><h3 class="panel-title mb-2">Charges by service</h3><div class="bill-ledger-scroll"><table class="tbl bill-summary"><thead><tr><th>Service / equipment</th><th>Unit</th><th class="num">Net qty</th><th class="num">Rate</th><th class="num">Discount</th><th class="num">Amount</th></tr></thead><tbody>${[...grouped.values()].map(row=>`<tr><td>${esc(row.name)}</td><td>${esc(({day:'Day',hour:'Hour',once:'Visit / item'})[row.unit] || row.unit)}</td><td class="num">${row.qty}</td><td class="num">${money(row.rate,2)}</td><td class="num">${row.discount?money(row.discount,2):'—'}</td><td class="num font-semibold">${money(row.amount,2)}</td></tr>`).join('')}</tbody></table></div></section>
      <details class="bill-line-details" open><summary>Day-wise ledger & line actions (${b.items.length} entries)</summary><div class="bill-ledger-scroll">
      <table class="tbl bill-ledger"><thead><tr><th>Particulars</th><th>Category</th><th class="text-right">Qty</th>
        <th class="text-right">Rate</th><th class="text-right">Discount</th><th class="text-right">Amount</th>
        ${can('billing.create') && b.status !== 'cancelled' ? '<th style="width:44px"></th>' : ''}</tr></thead>
        <tbody>${b.items.map((i) => `<tr>
          <td>${esc(i.description)}${i.line_doctor_name ? `<div class="text-label-sm text-on-surface-variant">Ordered by ${esc(i.line_doctor_name)}</div>` : ''}${i.visiting_doctor_name ? `<div class="text-label-sm text-on-surface-variant">Visiting: ${esc(i.visiting_doctor_name)}${i.visiting_role ? ` (${esc(i.visiting_role)})` : ''}</div>` : ''}</td><td class="capitalize text-body-md">${esc(i.category || '')}</td>
          <td class="num">${i.qty}</td><td class="num">${money(i.rate, 2)}</td>
          <td class="num">${i.discount ? money(i.discount, 2) : '—'}</td>
          <td class="num font-semibold">${money(i.amount, 2)}</td>
          ${can('billing.create') && b.status !== 'cancelled' ? `<td class="text-right whitespace-nowrap">
            ${['procedure', 'emergency'].includes(i.category) && i.amount > 0 && !i.waiver_of ? `<button class="btn-ghost btn-xs" data-cons="${i.id}" title="Consumables used in this procedure">Consumables</button>` : ''}
            ${b.bill_type === 'IP' && can('billing.edit') && !i.batch_id && i.revenue_head !== 'PHARMACY' && !i.waiver_of ? `<button class="btn-ghost btn-xs" data-line-doctor="${i.id}" title="The doctor this charge counts under">Doctor</button>` : ''}
            ${['procedure', 'consultation', 'surgery', 'anaesthesia', 'professional'].includes(i.category) && !i.batch_id && i.amount > 0 && !i.waiver_of ? `<button class="btn-ghost btn-xs" data-vd="${i.id}" title="Assign this clinical fee to a treating doctor">Treating dr</button>` : ''}
            ${(can('billing.discount') || can('payment.authorize')) && b.bill_type !== 'PHARM' && !i.batch_id && !['pharmacy', 'medicine', 'drug'].includes(String(i.category || '').toLowerCase()) && i.amount > 0 && !i.waiver_of ? `<button class="btn-ghost btn-xs" data-line-disc="${i.id}" title="Discount on this line, in ₹ or %">Discount</button>` : ''}
            ${i.admission_charge_id?'<span class="text-body-sm">Charge plan</span>':can('billing.edit')?`<button class="btn-ghost btn-xs" data-edit-line="${i.id}" title="Correct the quantity or rate (admin)"><span class="material-symbols-outlined text-[15px]">edit</span></button><button class="btn-ghost btn-xs" data-del="${i.id}" title="Remove this charge (admin)"><span class="material-symbols-outlined text-[15px]">delete</span></button>`:''}</td>` : ''}
        </tr>`).join('')}</tbody>
        <tfoot>
          <tr><td colspan="5" class="text-right text-on-surface-variant py-1.5">Gross</td><td class="num">${money(b.gross, 2)}</td></tr>
          ${b.discount ? `<tr><td colspan="5" class="text-right text-on-surface-variant py-1.5">Discount${b.discount_reason ? ` — ${esc(b.discount_reason)}` : ''}</td>
            <td class="num text-warning">− ${money(b.discount, 2)}</td></tr>` : ''}
          ${b.tax ? `<tr><td colspan="5" class="text-right text-on-surface-variant py-1.5">Tax</td><td class="num">${money(b.tax, 2)}</td></tr>` : ''}
          <tr><td colspan="5" class="text-right font-title-md py-1.5">Total</td><td class="num font-headline-md">${money(b.total, 2)}</td></tr>
          ${b.advance_paid > 0.005 ? `<tr><td colspan="5" class="text-right text-success py-1.5">Advance received</td><td class="num text-success">${money(b.advance_paid, 2)}</td></tr>` : ''}
          <tr><td colspan="5" class="text-right text-success py-1.5">${b.advance_paid > 0.005 ? 'Paid (other than advance)' : 'Received'}</td><td class="num text-success">${money(b.advance_paid > 0.005 || b.refunded > 0.005 ? b.payments_paid : b.paid, 2)}</td></tr>
          ${b.refunded > 0.005 ? `<tr><td colspan="5" class="text-right text-danger py-1.5">Refunded to patient</td><td class="num text-danger">− ${money(b.refunded, 2)}</td></tr>` : ''}
          <tr><td colspan="5" class="text-right font-title-md py-1.5">Balance</td>
            <td class="num font-headline-md ${b.balance > 0 ? 'text-danger' : 'text-success'}">${money(b.balance, 2)}</td></tr>
        </tfoot></table></div></details>
      ${b.notes ? card({ title: 'Bill / pharmacy notes', body: `<p class="text-body-md whitespace-pre-wrap">${esc(b.notes)}</p>` }) : ''}
      ${b.payments.length ? card({ title: 'Receipts', pad: false, body: `<table class="tbl">
        <tbody>${b.payments.map((p) => `<tr>
          <td><div class="font-data-mono text-body-sm">${esc(p.receipt_no)}</div>
            <div class="text-label-sm text-on-surface-variant">${fmtDateTime(p.created_at)} · ${esc(p.received_by_name || '')}</div></td>
          <td>${receiptKind(p)} ${esc(modeLabel(p.mode))}${p.cancelled ? ' · <span class="text-danger font-semibold">Cancelled</span>' : ''}</td>
          <td class="num ${p.cancelled ? 'line-through text-on-surface-variant' : p.amount < 0 ? 'text-danger' : 'text-success'} font-semibold">${money(p.amount, 2)}</td>
          <td class="text-right"><button class="btn-ghost btn-xs" data-rec="${p.id}">Print</button>
            ${can('payment.cancel') && !p.cancelled && p.amount > 0 ? `<button class="btn-ghost btn-xs" data-cancel-pay="${p.id}">Cancel</button>` : ''}</td>
        </tr>`).join('')}</tbody></table>` }) : ''}
    </div>`,
    footer: `<button class="btn-secondary" data-close>Close</button>
      <button class="btn-secondary" data-print>Print bill</button>
      ${b.admission&&can('ipd.view')?'<button class="btn-secondary" data-ip-plan>Hourly / daily charges & package</button>':''}
      ${can('billing.create') && b.status !== 'cancelled' ? `<button class="btn-secondary" data-add-item>Add charge</button>
        ${b.bill_type !== 'PHARM' ? '<button class="btn-secondary" data-discount>Discount</button>' : ''}${can('billing.edit') ? '<button class="btn-secondary" data-edit-bill>Edit bill (lines)</button><button class="btn-secondary" data-doctor>Change doctor</button>' : ''}` : ''}
      ${can('billing.cancel') && b.status !== 'cancelled' ? `<button class="btn-danger" data-cancel>Cancel bill</button>` : ''}
      ${b.payer_pending > 0 ? `<span class="pill-neutral">Payer pending ${money(b.payer_pending)}</span>` : ''}
      ${(b.patient_due ?? b.balance) > 0 && b.status !== 'cancelled' && can('payment.collect') ? `<button class="btn-primary" data-pay>${b.package_usage&&b.admission?.status!=='discharged'?'Collect deposit':`Collect ${b.payer_pending > 0 ? 'patient share ' : ''}${money(b.patient_due ?? b.balance)}`}</button>` : ''}`,
    onMount(root, close) {
      const extraActions=[root.querySelector('[data-edit-bill]'),root.querySelector('[data-doctor]'),root.querySelector('[data-cancel]')].filter(Boolean);
      root.querySelector('[data-edit-bill]')?.addEventListener('click',()=>{close();editBill(id,()=>{after?.();openBill(id,after);});});
      if(extraActions.length){const menu=document.createElement('details');menu.className='bill-more-actions';menu.innerHTML='<summary class="btn-secondary">More actions</summary><div></div>';for(const button of extraActions)menu.lastElementChild.append(button);const footer=root.querySelector('aside').lastElementChild;footer.insertBefore(menu,root.querySelector('[data-pay]'));}
      root.querySelector('[data-print]').onclick = () => printBill(id);
      root.querySelector('[data-ip-plan]')?.addEventListener('click',async()=>{const {openAdmission}=await import('./admissions.js');close();await openAdmission(b.admission.id,after);});
      root.querySelectorAll('[data-vd]').forEach((x) => (x.onclick = async () => {
        const line = b.items.find((i) => i.id === +x.dataset.vd);
        const docs = await api.get('/visiting-doctors?active=1').catch(() => []);
        if (!docs.length) { toast('No visiting doctors yet — add them under Finance → Visiting Doctors', 'warning'); return; }
        modal({ title: 'Visiting doctor for this line', subtitle: line.description, size: 'sm', stack: true,
          body: `<label class="field-label">Doctor</label><select class="field" data-doc><option value="">— none (hospital) —</option>${docs.map((d) => `<option value="${d.id}" ${d.id === line.visiting_doctor_id ? 'selected' : ''}>${esc(d.name)}${d.speciality ? ` · ${esc(d.speciality)}` : ''}</option>`).join('')}</select>
            <label class="field-label mt-3">Role</label><select class="field" data-role>${['surgeon', 'anaesthetist', 'consultant', 'assistant', 'session', 'day'].map((r) => `<option ${r === (line.visiting_role || 'consultant') ? 'selected' : ''}>${r}</option>`).join('')}</select>
            <p class="text-body-sm text-on-surface-variant mt-2">Their share is earned only on what this bill collects.</p>`,
          footer: '<button class="btn-secondary" data-close>Cancel</button><button class="btn-primary" data-ok>Save</button>',
          onMount(r2, close2) { r2.querySelector('[data-ok]').onclick = async () => {
            try { await api.patch(`/bills/${id}/items/${line.id}/visiting`, { visiting_doctor_id: r2.querySelector('[data-doc]').value || null, role: r2.querySelector('[data-role]').value }); close2(); toast('Saved', 'success'); close(); openBill(id, after); }
            catch (e) { apiError(e); } }; } });
      }));
      root.querySelectorAll('[data-line-doctor]').forEach((x) => (x.onclick = () => {
        const line = b.items.find((i) => i.id === +x.dataset.lineDoctor);
        const docs = (state.meta.doctors || []).filter((d) => d.role === 'doctor');
        modal({ title: 'Doctor for this charge', subtitle: line.description, size: 'sm', stack: true,
          body: `<label class="field-label">Counts under</label><select class="field" data-doc><option value="">The stay's doctor${b.doctor_name ? ` — ${esc(b.doctor_name)}` : ''}</option>${docs.map((d) => `<option value="${d.id}" ${d.id === line.doctor_id ? 'selected' : ''}>${esc(d.name)}${d.dept_name ? ` · ${esc(d.dept_name)}` : ''}</option>`).join('')}</select>
            <label class="field-label mt-3">Reason</label><input class="field" data-reason maxlength="200" placeholder="e.g. ordered by the duty doctor at night">
            <p class="text-body-sm text-on-surface-variant mt-2">A daily or hourly charge keeps this doctor for the days still to come.</p>`,
          footer: '<button class="btn-secondary" data-close>Cancel</button><button class="btn-primary" data-ok>Save</button>',
          onMount(r2, close2) { r2.querySelector('[data-ok]').onclick = async (e) => {
            const reason = r2.querySelector('[data-reason]').value.trim();
            if (!reason) { toast('Give the reason', 'warning'); r2.querySelector('[data-reason]').focus(); return; }
            busy(e.currentTarget, true);
            try { await api.patch(`/bills/${id}/items/${line.id}/doctor`, { doctor_id: r2.querySelector('[data-doc]').value || null, reason }); close2(); toast('Saved', 'success'); close(); openBill(id, after); }
            catch (err) { apiError(err); busy(e.currentTarget, false); } }; } });
      }));
      root.querySelectorAll('[data-cons]').forEach((x) => (x.onclick = async () => {
        const { openConsumables } = await import('../consumables.js');
        const line = b.items.find((i) => i.id === +x.dataset.cons);
        openConsumables({ source_type: 'bill_item', source_id: line.id, title: line.description, location: b.bill_type === 'ER' ? 'ER' : 'OP' }, () => { close(); openBill(id, after); after?.(); });
      }));
      root.querySelector('[data-pay]')?.addEventListener('click', () => { close(); openCollect(null, after, { billId: id }); });
      root.querySelector('[data-add-item]')?.addEventListener('click', () => { close();
        // a stay still running: the billing page, where the new charges are paid now or left due on the running bill
        if (b.bill_type === 'IP' && b.admission && b.admission.status !== 'discharged' && canRaiseReceptionBill()) { newBill(() => after?.(), false, { patientId: b.patient_id }); return; }
        addCharge(id, after); });
      root.querySelector('[data-discount]')?.addEventListener('click', () => { close(); setDiscount(b, after); });
      root.querySelectorAll('[data-line-disc]').forEach((x) => (x.onclick = async () => {
        const { discountWindow } = await import('../collect.js');
        discountWindow(b, b.items.find((i) => i.id === +x.dataset.lineDisc), () => { close(); openBill(id, after); after?.(); });
      }));
      root.querySelectorAll('[data-edit-line]').forEach((x) => (x.onclick = () => {
        const line = b.items.find((i) => i.id === +x.dataset.editLine);
        modal({ title: 'Correct this charge', subtitle: esc(line.description), size: 'sm', stack: true,
          body: `<div class="grid grid-cols-2 gap-3"><div><label class="field-label">Quantity</label><input class="field" type="number" min="0.01" step="0.01" data-eq value="${line.qty}"></div>
            <div><label class="field-label">Rate (₹)</label><input class="field" type="number" min="0" step="0.01" data-er value="${line.rate}"></div></div>
            <label class="field-label mt-3">Reason *</label><input class="field" data-ereason placeholder="e.g. wrong quantity entered">
            <p class="text-body-sm text-on-surface-variant mt-2">Recorded in the audit trail with the old and new values. A bill with money already received must have its receipt cancelled first.</p>`,
          footer: '<button class="btn-secondary" data-close>Cancel</button><button class="btn-primary" data-esave>Save correction</button>',
          onMount(r2, close2) { r2.querySelector('[data-esave]').onclick = async (ev) => {
            const reason = r2.querySelector('[data-ereason]').value.trim(); if (!reason) { toast('Enter the reason for the correction', 'warning'); return; }
            busy(ev.currentTarget, true, 'Saving');
            try { await api.patch(`/bills/${id}/items/${line.id}`, { qty: +r2.querySelector('[data-eq]').value, rate: +r2.querySelector('[data-er]').value, reason }); close2(); close(); toast('Charge corrected', 'success'); openBill(id, after); after?.(); }
            catch (e) { apiError(e, 'Charge not corrected'); busy(ev.currentTarget, false); } }; } });
      }));
      root.querySelector('[data-doctor]')?.addEventListener('click', () => {
        close();
        modal({title:'Change billing doctor',subtitle:'Changes revenue attribution for this bill. Patient visits and collected amounts stay unchanged.',body:`<label class="field-label">Doctor</label><select class="field" data-doctor-id><option value="">Choose doctor</option>${(state.meta.doctors || []).filter(d=>d.role==='doctor').map(d=>`<option value="${d.id}" ${d.id===b.doctor_id?'selected':''}>${esc(d.name)} · ${esc(d.dept_name || '')}</option>`).join('')}</select><label class="field-label mt-3">Reason *</label><input class="field" data-doctor-reason>`,footer:'<button class="btn-secondary" data-close>Cancel</button><button class="btn-primary" data-save-doctor>Save doctor</button>',onMount(dialog,done){dialog.querySelector('[data-save-doctor]').onclick=async e=>{const button=e.currentTarget;busy(button,true);try{await api.patch(`/bills/${id}/doctor`,{doctor_id:+dialog.querySelector('[data-doctor-id]').value,reason:dialog.querySelector('[data-doctor-reason]').value});done();toast('Billing doctor updated','success');after();openBill(id,after);}catch(err){apiError(err);busy(button,false);}};}});
      });
      root.querySelector('[data-cancel]')?.addEventListener('click', async () => {
        const r = await confirmDialog({ title: 'Cancel this bill?', message: 'The charge is voided. Any receipt already issued must be refunded separately.', confirmLabel: 'Cancel bill', tone: 'danger', requireReason: true });
        if (!r) return;
        await api.post(`/bills/${id}/cancel`, { reason: r.reason });
        close(); toast('Bill cancelled', 'success'); after();
      });
      root.addEventListener('click', async (e) => {
        const del = e.target.closest('[data-del]');
        if (del) {
          const r = await confirmDialog({ title: 'Remove this charge?', message: 'Only possible before any money is collected on the bill and before the service is performed.', confirmLabel: 'Remove', tone: 'danger', requireReason: true });
          if (!r) return;
          await api.del(`/bills/${id}/items/${del.dataset.del}?reason=${encodeURIComponent(r.reason)}`); close(); openBill(id, after); after(); return;
        }
        const rec = e.target.closest('[data-rec]');
        if (rec) { printReceipt(await api.get(`/payments/${rec.dataset.rec}/receipt`)); return; }
        const cp = e.target.closest('[data-cancel-pay]');
        if (cp) {
          const r = await confirmDialog({ title: 'Cancel this receipt?', message: 'The money is removed from the day’s collection and the bill balance reopens.', confirmLabel: 'Cancel receipt', tone: 'danger', requireReason: true });
          if (!r) return;
          await api.post(`/payments/${cp.dataset.cancelPay}/cancel`, { reason: r.reason });
          close(); toast('Receipt cancelled', 'success'); after();
        }
      });
    },
  });
}

/** Add charges to an existing bill — same layout as the billing screen: search + qty + Add line, a lines table, % discounts. */
function addCharge(billId, after) {
  const r2 = (n) => Math.round(n * 100) / 100;
  modal({
    title: 'Add charges', size: 'xl',
    body: `<div data-entry-host></div>
      <div class="flex justify-end mt-1"><button type="button" class="btn-ghost btn-xs" data-free-line>+ Free-text charge</button></div>
      <div class="border border-outline-variant rounded-lg overflow-auto mt-2"><table class="tbl"><thead><tr><th>Service</th><th style="width:90px">Qty</th><th style="width:110px">Rate (₹)</th>
        <th style="width:150px"><span data-ac-head>Discount (₹)</span> <label class="inline-flex items-center gap-1 normal-case cursor-pointer"><input type="checkbox" data-ac-pct> %</label></th>
        <th style="width:110px" class="text-right">Amount</th><th style="width:50px"></th></tr></thead>
        <tbody data-ac-rows><tr data-empty><td colspan="6" class="text-center text-on-surface-variant py-4">Search a service above and press Add line.</td></tr></tbody></table></div>
      <div class="grid md:grid-cols-2 gap-3 mt-3">
        <div><label class="field-label">Discount reason (required for a discount)</label><input class="field" data-discount-reason placeholder="e.g. senior citizen, staff family"></div>
        <div class="flex items-end justify-end gap-6 text-body-lg"><span>Lines <b data-ac-n>0</b></span><span>Discount <b class="font-data-mono" data-ac-disc>${money(0, 2)}</b></span><span>Total <b class="font-data-mono text-primary" data-ac-total>${money(0, 2)}</b></span></div></div>`,
    footer: `<button class="btn-secondary" data-close>Cancel</button>${can('payment.collect') ? '<button class="btn-secondary" data-ok data-then-pay>Add & collect payment</button>' : ''}<button class="btn-primary" data-ok>Add charges</button>`,
    onMount(root, close) {
      const q = (x) => root.querySelector(x), body = q('[data-ac-rows]'), rows = () => [...body.querySelectorAll('tr[data-line]')];
      const pct = () => q('[data-ac-pct]').checked;
      const discOf = (tr) => { const qty = +tr.querySelector('[data-q]').value || 0, rate = +tr.querySelector('[data-r]').value || 0, v = Math.max(0, +tr.querySelector('[data-d]').value || 0); return pct() ? r2(qty * rate * Math.min(100, v) / 100) : Math.min(v, qty * rate); };
      const recalc = () => {
        let t = 0, d = 0;
        for (const tr of rows()) { const g = (+tr.querySelector('[data-q]').value || 0) * (+tr.querySelector('[data-r]').value || 0), dd = discOf(tr); tr.querySelector('[data-a]').textContent = money(g - dd, 2); t += g - dd; d += dd; }
        q('[data-ac-n]').textContent = rows().length; q('[data-ac-disc]').textContent = money(d, 2); q('[data-ac-total]').textContent = money(t, 2);
        q('[data-empty]')?.classList.toggle('hidden', rows().length > 0);
      };
      const addRow = (sv, qty) => {
        const tr = document.createElement('tr'); tr.dataset.line = '1'; if (sv) tr.dataset.svc = sv.id;
        tr.innerHTML = `<td>${sv ? esc(sv.name) : '<input class="field field-sm" data-desc placeholder="Describe the charge">'}</td>
          <td><input class="field field-sm text-center" type="number" min="0.01" step="0.01" data-q value="${qty}"></td>
          <td><input class="field field-sm" type="number" min="0" step="0.01" data-r value="${sv ? sv.price || 0 : 0}"></td>
          <td><input class="field field-sm" type="number" min="0" step="0.01" data-d value="0"></td>
          <td class="num font-semibold" data-a></td>
          <td><button type="button" class="btn-ghost btn-xs text-danger" data-rm title="Remove line"><span class="material-symbols-outlined text-[16px]">delete</span></button></td>`;
        if (sv) tr.dataset.name = sv.name;
        body.append(tr); recalc();
      };
      serviceEntry(q('[data-entry-host]'), addRow);
      q('[data-free-line]').onclick = () => { addRow(null, 1); rows().at(-1).querySelector('[data-desc]').focus(); };
      body.addEventListener('click', (e) => { const b = e.target.closest('[data-rm]'); if (b) { b.closest('tr').remove(); recalc(); } });
      root.addEventListener('input', recalc);
      q('[data-ac-pct]').onchange = () => {
        for (const tr of rows()) { const d = tr.querySelector('[data-d]'), g = (+tr.querySelector('[data-q]').value || 0) * (+tr.querySelector('[data-r]').value || 0), v = +d.value || 0;
          d.value = v ? (pct() ? (g ? r2(v / g * 100) : 0) : r2(g * v / 100)) : 0; }
        q('[data-ac-head]').textContent = pct() ? 'Discount (%)' : 'Discount (₹)'; recalc();
      };
      root.querySelectorAll('[data-ok]').forEach((btn) => (btn.onclick = async (ev) => {
        const lines = rows().map((tr) => ({ tr, service_id: tr.dataset.svc ? +tr.dataset.svc : null, description: tr.dataset.name || tr.querySelector('[data-desc]')?.value.trim() || '',
          qty: +tr.querySelector('[data-q]').value || 0, rate: +tr.querySelector('[data-r]').value || 0, discount: discOf(tr) }));
        if (!lines.length) { toast('Add at least one line', 'warning'); return; }
        if (lines.some((l) => !l.description || l.qty <= 0)) { toast('Every line needs a description and a quantity', 'warning'); return; }
        const why = q('[data-discount-reason]').value.trim();
        if (lines.some((l) => l.discount > 0) && !why) { toast('Enter the discount reason', 'warning'); q('[data-discount-reason]').focus(); return; }
        const thenPay = btn.hasAttribute('data-then-pay');
        // the lines of this save share one key: money taken for them prints a receipt of these lines only
        const group = `add-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        busy(ev.currentTarget, true, 'Saving');
        let done = 0;
        try {
          for (const l of lines) {
            await api.post(`/bills/${billId}/items`, { service_id: l.service_id, description: l.description, qty: l.qty, rate: l.rate, discount: l.discount,
              discount_reason: l.discount > 0 ? (pct() ? `${why} (entered in %)` : why) : '', charge_group: group });
            done++; l.tr.remove();
          }
          close(); toast(`${done} charge${done > 1 ? 's' : ''} added`, 'success'); after?.();
          if (thenPay) {
            const { collectBill } = await import('../collect.js');
            const total = r2(lines.reduce((t, l) => t + l.qty * l.rate - l.discount, 0));
            collectBill(billId, after, { current: { title: 'Charges just added', lines: lines.map((l) => ({ description: l.description, qty: l.qty, amount: r2(l.qty * l.rate - l.discount) })), total, charge_group: group } });
          }
        } catch (e) { apiError(e, done ? `${done} line(s) added, then one failed` : 'Charges not added'); busy(ev.currentTarget, false); recalc(); if (done) after?.(); }
      }));
      recalc();
    },
  });
}

/** Shared billing-screen style service picker: search box + qty + "Add line", calling onAdd(service, qty). */
function serviceEntry(host, onAdd, { disabled = false } = {}) {
  const svcs = (state.meta.services || []).filter((x) => x.active !== 0);
  host.innerHTML = `<div class="flex flex-wrap gap-2 items-end">
      <div class="flex-1 min-w-[240px] relative"><label class="field-label">Service</label><input class="field field-sm" type="search" data-se-q placeholder="Search and select a service…" autocomplete="off" ${disabled ? 'disabled' : ''}>
        <div class="hidden absolute z-20 left-0 right-0 border border-outline-variant rounded-lg bg-white shadow-lg max-h-56 overflow-y-auto" data-se-list></div></div>
      <div style="width:80px"><label class="field-label">Qty</label><input class="field field-sm text-center" type="number" min="1" value="1" data-se-qty ${disabled ? 'disabled' : ''}></div>
      <button type="button" class="btn-primary btn-sm" data-se-add ${disabled ? 'disabled' : ''}><span class="material-symbols-outlined text-[15px]">add</span> Add line</button>
      <div class="w-full text-body-md text-on-surface-variant" data-se-preview>Unit price and line total show here.</div></div>`;
  const q = host.querySelector('[data-se-q]'), list = host.querySelector('[data-se-list]'), qty = host.querySelector('[data-se-qty]'), preview = host.querySelector('[data-se-preview]');
  let chosen = null;
  const show = () => { preview.innerHTML = chosen ? `Unit price <b>${money(chosen.price, 2)}</b> · Qty <b>${Math.max(1, +qty.value || 1)}</b> · Line total <b>${money((chosen.price || 0) * Math.max(1, +qty.value || 1), 2)}</b>` : 'Unit price and line total show here.'; };
  q.addEventListener('input', () => {
    chosen = null; show();
    const t = q.value.trim().toLowerCase(); if (!t) { list.classList.add('hidden'); return; }
    const hits = svcs.filter((x) => `${x.name} ${x.code || ''}`.toLowerCase().includes(t)).slice(0, 30);
    list.innerHTML = hits.map((x) => `<button type="button" class="block w-full text-left px-3 py-1.5 text-body-md hover:bg-surface-container-low" data-se-pick="${x.id}">${esc(x.name)} — ${money(x.price, 2)}</button>`).join('') || '<div class="px-3 py-2 text-body-sm text-on-surface-variant">No matching service</div>';
    list.classList.remove('hidden');
  });
  list.addEventListener('click', (e) => { const b = e.target.closest('[data-se-pick]'); if (!b) return; chosen = svcs.find((x) => x.id === +b.dataset.sePick); q.value = chosen.name; list.classList.add('hidden'); show(); qty.focus(); });
  qty.addEventListener('input', show);
  const add = () => { if (!chosen) { toast('Pick the service from the list', 'warning'); q.focus(); return; } onAdd(chosen, Math.max(1, +qty.value || 1)); chosen = null; q.value = ''; qty.value = 1; show(); q.focus(); };
  host.querySelector('[data-se-add]').onclick = add;
  qty.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
}

/**
 * Edit a mistaken bill line by line (billing.edit — admin by default): quantity, rate and discount (₹ or %) of every
 * line, remove lines (daily charge-plan lines are waived), add new ones, one reason for the whole correction —
 * a daily charge of a stay is one line: the days it was used, its rate and a discount (fewer days waives the later ones) —
 * and the payment status: cancel a receipt or a due / free / payer entry, or record a payment or approved due.
 */
export async function editBill(id, after) {
  let b;
  try { b = await api.get(`/bills/${id}`); } catch (e) { apiError(e, 'Could not open the bill'); return; }
  const paid = Number(b.paid) > 0.005 || Number(b.covered_amount) > 0.005;
  // an advance or a payment on account of a running stay never locks its lines; a payer / due / free entry, or money taken for the line itself, does
  const openStay = b.bill_type === 'IP' && b.admission && !['discharged', 'requested', 'cancelled'].includes(b.admission.status);
  const paidGroups = new Set((b.payments || []).filter((x) => !x.cancelled && Number(x.amount) > 0 && x.charge_group).map((x) => x.charge_group));
  const moneyLock = (i) => Number(b.covered_amount) > 0.005 || (Number(b.paid) > 0.005 && (!openStay || !!(i?.charge_group && paidGroups.has(i.charge_group))));
  const isMed = (i) => b.bill_type === 'PHARM' || !!i.batch_id || ['pharmacy', 'medicine', 'drug'].includes(String(i.category || '').toLowerCase());
  const waivedIds = new Set(b.items.filter((i) => i.waiver_of).map((i) => i.waiver_of));
  // a daily charge of the stay is one row: the days it was used, its rate and a discount; fewer days waives the later days
  const plans = new Map();
  for (const i of b.items) if (i.admission_charge_id && Number(i.amount) > 0 && !i.waiver_of && !waivedIds.has(i.id)) {
    const k = String(i.admission_charge_id); if (!plans.has(k)) plans.set(k, { chargeId: i.admission_charge_id, name: i.description.replace(/\s+—\s+day\s+\d+.*$/i, ''), unit: i.charge_unit || 'day', lines: [], ids: [], qty: 0, amount: 0, discount: 0, from: '', to: '' });
    const g = plans.get(k); g.lines.push(i); g.ids.push(i.id); g.qty += Number(i.qty); g.amount += Number(i.amount); g.discount += Number(i.discount || 0);
    const d = (i.description.match(/\((\d{4}-\d{2}-\d{2})\)/) || [])[1] || String(i.created_at || '').slice(0, 10); if (!g.from || d < g.from) g.from = d; if (!g.to || d > g.to) g.to = d;
  }
  for (const g of plans.values()) {
    g.lines.sort((x, y) => (Number(x.charge_cycle) || 0) - (Number(y.charge_cycle) || 0) || x.id - y.id);
    g.rate = Number(g.lines.at(-1).rate); g.mixed = g.lines.some((l) => Number(l.rate) !== g.rate); g.discount = Math.round(g.discount * 100) / 100;
  }
  const planLock = moneyLock(null);
  const normal = b.items.filter((i) => !i.admission_charge_id && Number(i.amount) > 0 && !i.waiver_of && !waivedIds.has(i.id));
  const lockOf = (i) => isMed(i) ? 'Medicine — use a sales return' : moneyLock(i) ? 'Money received — tick Remove to waive it, or cancel the receipt below to change qty / rate' : '';
  const waivable = (i) => moneyLock(i) && !isMed(i);
  const dmy = (d) => String(d || '').split('-').reverse().join('-');
  const lineRow = (i) => { const lock = lockOf(i); return `<tr data-line-id="${i.id}" data-locked="${lock ? 1 : 0}"${waivable(i) ? ' data-waive="1"' : ''}>
      <td class="text-body-md">${esc(i.description)}${lock ? `<div class="text-label-sm text-on-surface-variant">${esc(lock)}</div>` : ''}</td>
      <td><input class="field field-sm text-center" type="number" min="0.01" step="0.01" data-eq value="${i.qty}" ${lock ? 'disabled' : ''}></td>
      <td><input class="field field-sm" type="number" min="0" step="0.01" data-er value="${i.rate}" ${lock ? 'disabled' : ''}></td>
      <td><input class="field field-sm" type="number" min="0" step="0.01" data-ed value="${i.discount || 0}" ${lock || isMed(i) ? 'disabled' : ''}></td>
      <td class="num font-semibold" data-ea>${money(i.amount, 2)}</td>
      <td class="text-center">${lock && !waivable(i) ? '' : `<input type="checkbox" data-erm title="${waivable(i) ? 'Remove (waive) this charge' : 'Remove this line'}">`}</td></tr>`; };
  const planRow = ([k, g]) => { const n = g.ids.length, hourly = g.unit === 'hour', dates = `${dmy(g.from)}${g.to !== g.from ? ` – ${dmy(g.to)}` : ''}`;
    if (planLock) return `<tr data-plan="${k}" data-locked="1">
      <td class="text-body-md">${esc(g.name)} <span class="text-on-surface-variant">× ${n} day${n > 1 ? 's' : ''}</span><div class="text-label-sm text-on-surface-variant">${dates} · daily charge — money received: tick Remove to waive it, or cancel the receipt below to change days / rate</div></td>
      <td class="num">${Math.round(g.qty * 100) / 100}</td><td class="num">${money(g.rate, 2)}</td><td class="num text-on-surface-variant">${g.discount > 0 ? money(g.discount, 2) : '—'}</td>
      <td class="num font-semibold" data-ea>${money(g.amount, 2)}</td>
      <td class="text-center"><input type="checkbox" data-erm title="Remove (waive) these daily charges"></td></tr>`;
    return `<tr data-plan="${k}" data-locked="0">
      <td class="text-body-md">${esc(g.name)}<div class="text-label-sm text-on-surface-variant">${dates} · ${hourly ? `hourly charge, ${Math.round(g.qty * 100) / 100} h over ${n} day${n > 1 ? 's' : ''} · Qty is the days, rate per hour` : 'daily charge · Qty is the days'} · fewer days waives the later days${g.mixed ? ' · rates differ by day; a new rate is used for every day' : ''}</div></td>
      <td><input class="field field-sm text-center" type="number" min="1" max="${n}" step="1" data-eq value="${n}" title="Days used (at most ${n})"></td>
      <td><input class="field field-sm" type="number" min="0" step="0.01" data-er value="${g.rate}" title="${hourly ? 'Rate per hour' : 'Rate per day'}"></td>
      <td><input class="field field-sm" type="number" min="0" step="0.01" data-ed value="${g.discount}" title="Discount on this charge, shared over its days"></td>
      <td class="num font-semibold" data-ea>${money(g.amount, 2)}</td>
      <td class="text-center"><input type="checkbox" data-erm title="Remove (waive) these daily charges"></td></tr>`; };
  const settle = (b.settlements || []).filter((x) => x.status !== 'cancelled');
  const receipts = (b.payments || []).filter((x) => !x.cancelled && Number(x.amount) > 0);
  modal({
    title: `Edit bill ${b.bill_no}`, subtitle: `${esc(b.patient_name || '')} · ${esc(b.uhid || '')} · billed ${fmtDateTime(b.created_at)} · ${esc(b.bill_type)}`, size: 'xl',
    body: `<section class="mb-3 rounded-lg border-2 border-outline-variant p-3 bg-surface-container-low">
        <div class="flex flex-wrap items-center justify-between gap-2"><h3 class="font-label-lg flex items-center gap-2">Payment status ${billStatus(b)}${settle.some((x) => ["due", "credit"].includes(x.mode)) ? '<span class="pill-warning pill-dot">Approved due</span>' : ''}${settle.some((x) => x.mode === "free") ? '<span class="pill-info pill-dot">Free</span>' : ''}</h3>
          <span class="text-body-md">Paid <b>${money(b.paid, 2)}</b> · Due <b class="${b.balance > 0.005 ? 'text-danger' : ''}">${money(b.balance, 2)}</b>${b.discount > 0 ? ` · Bill discount <b>${money(b.discount, 2)}</b>` : ''}</span></div>
        ${receipts.length || settle.length ? `<div class="max-h-44 overflow-auto mt-2"><table class="tbl"><tbody>
          ${receipts.map((x) => `<tr><td class="font-data-mono text-body-sm">${esc(x.receipt_no)}</td><td>${esc(modeLabel(x.mode))}${x.reference ? ` · ${esc(x.reference)}` : ''}</td><td class="text-body-sm">${fmtDateTime(x.created_at)}</td><td class="num">${money(x.amount, 2)}</td>
            <td class="text-right">${can('payment.cancel') ? `<button type="button" class="btn-ghost btn-xs text-danger" data-x-pay="${x.id}">Cancel receipt</button>` : ''}</td></tr>`).join('')}
          ${settle.map((x) => `<tr><td class="font-data-mono text-body-sm">${esc(x.settlement_no || '')}</td><td>${esc(modeLabel(x.mode))}${x.reason ? ` · ${esc(x.reason)}` : ''}</td><td class="text-body-sm">${fmtDateTime(x.created_at)}</td><td class="num">${money(x.amount, 2)}</td>
            <td class="text-right">${can('payment.authorize') && !(Number(x.settled_amount) > 0) ? `<button type="button" class="btn-ghost btn-xs text-danger" data-x-set="${x.id}">Cancel ${esc(modeLabel(x.mode))}</button>` : ''}</td></tr>`).join('')}
        </tbody></table></div>` : '<p class="text-body-md text-on-surface-variant mt-1">Nothing received or approved yet — the bill is pending.</p>'}
        <div class="flex flex-wrap gap-2 mt-2">${b.status !== 'cancelled' && can('payment.cancel') && (receipts.length || settle.length) ? '<button type="button" class="btn-danger btn-sm" data-x-rollback><span class="material-symbols-outlined text-[15px]">undo</span> Roll back payment status</button>' : ''}
          ${b.status !== 'cancelled' && can('payment.collect') && b.balance > 0.005 ? '<button type="button" class="btn-secondary btn-sm" data-x-collect>Record payment / approved due / free</button>' : ''}
          ${can('billing.discount') || can('payment.authorize') ? '<button type="button" class="btn-secondary btn-sm" data-x-disc>Overall bill discount</button>' : ''}</div>
        <p class="text-body-sm text-on-surface-variant mt-1"><b>Roll back</b> cancels every receipt and due / free / payer entry on this bill in one step (one reason, audited) — the bill goes back to pending, its lines become editable, and the payment can be recorded again.</p>
      </section>
      <div data-entry-host class="mb-3"></div>
      <div class="border border-outline-variant rounded-lg overflow-auto"><table class="tbl"><thead><tr><th>Service</th><th style="width:90px">Qty</th><th style="width:110px">Rate (₹)</th>
        <th style="width:140px"><span data-ed-head>Discount (₹)</span> <label class="inline-flex items-center gap-1 normal-case cursor-pointer"><input type="checkbox" data-ed-pct> %</label></th>
        <th style="width:110px" class="text-right">Amount</th><th style="width:70px" class="text-center">Remove</th></tr></thead>
        <tbody data-erows>${[...plans.entries()].map(planRow).join('')}${normal.map(lineRow).join('')}</tbody></table></div>
      <div class="grid md:grid-cols-2 gap-3 mt-3">
        <div><label class="field-label">Reason for this correction *</label><input class="field" data-ereason placeholder="e.g. wrong quantity / wrong service entered"></div>
        <div class="flex items-end justify-end gap-6 text-body-lg"><span>Was <b class="font-data-mono">${money(b.total, 2)}</b></span><span>New total <b class="font-data-mono text-primary" data-enew>${money(b.total, 2)}</b></span></div></div>`,
    footer: `<button class="btn-secondary" data-close>Close</button><button class="btn-primary" data-esave>Save changes</button>`,
    onMount(root, close) {
      const q = (x) => root.querySelector(x), rows = () => [...root.querySelectorAll('[data-erows] tr')];
      const r2 = (n) => Math.round(n * 100) / 100, pct = () => q('[data-ed-pct]').checked;
      const reopen = () => { close(); editBill(id, after); after?.(); };
      // a daily charge: the days kept are the first ones; its value is the units of those days at the rate typed (each day's own rate while it is unchanged)
      const daysOf = (tr) => { const g = plans.get(tr.dataset.plan); return Math.min(g.lines.length, Math.max(1, Math.floor(+tr.querySelector('[data-eq]').value || 0))); };
      const grossOf = (tr) => {
        const rate = +tr.querySelector('[data-er]').value || 0;
        if (!tr.dataset.plan) return (+tr.querySelector('[data-eq]').value || 0) * rate;
        const g = plans.get(tr.dataset.plan), kept = g.lines.slice(0, daysOf(tr)), same = Math.abs(rate - g.rate) < 0.005;
        return r2(kept.reduce((t, l) => t + Number(l.qty) * (same ? Number(l.rate) : rate), 0));
      };
      const discOf = (tr) => { const v = Math.max(0, +tr.querySelector('[data-ed]').value || 0); return pct() ? r2(grossOf(tr) * Math.min(100, v) / 100) : v; };
      const lockedAmount = (tr) => tr.dataset.plan ? plans.get(tr.dataset.plan).amount : Number(b.items.find((i) => i.id === +tr.dataset.lineId)?.amount || 0);
      const recalc = () => {
        // other minus lines already on the bill (credit notes, package adjustments); a waiver and the line it waives are both left out
        let t = r2(b.items.filter((i) => Number(i.amount) < 0 && !i.waiver_of).reduce((s2, i) => s2 + Number(i.amount), 0));
        for (const tr of rows()) {
          const removed = tr.querySelector('[data-erm]')?.checked; tr.style.opacity = removed ? .45 : 1;
          if (tr.dataset.locked === '1') { if (!removed) t += lockedAmount(tr); continue; }
          const amt = r2(grossOf(tr) - discOf(tr));
          tr.querySelector('[data-ea]').textContent = money(amt, 2); if (!removed) t += amt;
        }
        q('[data-enew]').textContent = money(Math.max(0, r2(t - Number(b.discount || 0))), 2);
      };
      root.addEventListener('input', recalc); root.addEventListener('change', recalc);
      q('[data-ed-pct]').onchange = () => {
        for (const tr of rows()) { const d = tr.querySelector('[data-ed]'); if (!d || d.disabled) continue; const gross = grossOf(tr), v = +d.value || 0;
          d.value = v ? (pct() ? (gross ? r2(v / gross * 100) : 0) : r2(gross * v / 100)) : 0; }
        q('[data-ed-head]').textContent = pct() ? 'Discount (%)' : 'Discount (₹)'; recalc();
      };
      serviceEntry(q('[data-entry-host]'), (sv, qty) => {
        const holder = document.createElement('tbody');
        holder.innerHTML = lineRow({ id: 0, description: sv.name, qty, rate: sv.price || 0, discount: 0, amount: (sv.price || 0) * qty, category: sv.category });
        const line = holder.firstElementChild; line.dataset.newService = sv.id; line.dataset.locked = '0'; delete line.dataset.waive;
        line.querySelectorAll('input[disabled]').forEach((x) => { x.disabled = false; }); line.querySelector('td div')?.remove();
        line.lastElementChild.innerHTML = '<input type="checkbox" data-erm title="Remove this line">';
        line.querySelector('td').insertAdjacentHTML('beforeend', '<div class="text-label-sm text-success">New line</div>');
        q('[data-erows]').append(line); recalc();
      }, { disabled: b.status === 'cancelled' });
      recalc();
      // payment status: cancel a receipt / settlement, or record a payment, due or free through the payment window
      root.querySelectorAll('[data-x-pay]').forEach((x) => (x.onclick = async () => {
        const r = await confirmDialog({ title: 'Cancel this receipt?', message: 'The money is removed from the day’s collection and the bill becomes due again.', confirmLabel: 'Cancel receipt', tone: 'danger', requireReason: true });
        if (!r) return; try { await api.post(`/payments/${x.dataset.xPay}/cancel`, { reason: r.reason }); toast('Receipt cancelled', 'success'); reopen(); } catch (e) { apiError(e, 'Receipt not cancelled'); }
      }));
      root.querySelectorAll('[data-x-set]').forEach((x) => (x.onclick = async () => {
        const r = await confirmDialog({ title: 'Cancel this entry?', message: 'The approved due / free / payer amount is removed and the bill becomes due again.', confirmLabel: 'Cancel entry', tone: 'danger', requireReason: true });
        if (!r) return; try { await api.post(`/accounts/receivables/${x.dataset.xSet}/cancel`, { reason: r.reason }); toast('Entry cancelled', 'success'); reopen(); } catch (e) { apiError(e, 'Entry not cancelled'); }
      }));
      q('[data-x-rollback]')?.addEventListener('click', async () => {
        const r = await confirmDialog({ title: `Roll back payment status of ${b.bill_no}?`, tone: 'danger', requireReason: true, confirmLabel: 'Roll back',
          message: `This cancels ${receipts.length} receipt${receipts.length === 1 ? '' : 's'} (${money(receipts.reduce((t, x) => t + Number(x.amount), 0), 2)})${settle.length ? ` and ${settle.length} due / free / payer entr${settle.length === 1 ? 'y' : 'ies'}` : ''}. The money leaves the day’s collection and the bill becomes pending.` });
        if (!r) return;
        try { const x = await api.post(`/bills/${id}/rollback-payments`, { reason: r.reason }); toast(`Payment status rolled back — ${x.receipts} receipt(s), ${x.settlements} entr${x.settlements === 1 ? 'y' : 'ies'} cancelled`, 'success'); reopen(); }
        catch (e) { apiError(e, 'Payment status not rolled back'); }
      });
      q('[data-x-collect]')?.addEventListener('click', async () => { close(); const { collectBill } = await import('../collect.js'); collectBill(id, () => { after?.(); editBill(id, after); }); });
      q('[data-x-disc]')?.addEventListener('click', async () => { const { discountWindow } = await import('../collect.js'); discountWindow(b, null, reopen); });
      q('[data-esave]').onclick = async (ev) => {
        const reason = q('[data-ereason]').value.trim();
        const jobs = [];
        for (const tr of rows()) {
          const removed = tr.querySelector('[data-erm]')?.checked;
          if (tr.dataset.plan) {
            const g = plans.get(tr.dataset.plan);
            if (removed) { for (const itemId of g.ids) jobs.push(['waive', { id: itemId }]); continue; }
            if (tr.dataset.locked === '1') continue;
            const days = daysOf(tr), rate = +tr.querySelector('[data-er]').value || 0, discount = r2(discOf(tr)), change = {};
            if (days !== g.lines.length) change.days = days;
            if (Math.abs(rate - g.rate) > 0.005) change.rate = rate;
            if (Math.abs(discount - g.discount) > 0.05) change.discount = discount;
            if (Object.keys(change).length) jobs.push(['plan', { chargeId: g.chargeId, ...change }]);
            continue;
          }
          if (tr.dataset.waive) { if (removed) jobs.push(['waive', { id: +tr.dataset.lineId }]); continue; }
          if (tr.dataset.locked === '1') continue;
          const qty = +tr.querySelector('[data-eq]').value || 0, rate = +tr.querySelector('[data-er]').value || 0, discount = discOf(tr);
          if (tr.dataset.newService) { if (!removed) jobs.push(['add', { service_id: +tr.dataset.newService, qty, rate, discount, discount_reason: reason }]); continue; }
          const it = b.items.find((i) => i.id === +tr.dataset.lineId);
          if (removed) jobs.push(['del', it]);
          else if (qty !== Number(it.qty) || rate !== Number(it.rate) || Math.abs(discount - Number(it.discount || 0)) > 0.005) jobs.push(['edit', { id: it.id, qty, rate, discount }]);
        }
        if (!jobs.length) { toast('Nothing changed', 'info'); return; }
        if (!reason) { toast('Enter the reason for this correction', 'warning'); q('[data-ereason]').focus(); return; }
        busy(ev.currentTarget, true, 'Saving');
        let done = 0;
        try {
          // additions first, removals last, so the bill never drops below its overall discount part-way through
          for (const [kind, x] of [...jobs.filter((j) => j[0] === 'add'), ...jobs.filter((j) => ['edit', 'plan'].includes(j[0])), ...jobs.filter((j) => ['del', 'waive'].includes(j[0]))]) {
            if (kind === 'add') await api.post(`/bills/${id}/items`, x);
            else if (kind === 'plan') { const { chargeId, ...change } = x; await api.patch(`/bills/${id}/charges/${chargeId}`, { ...change, reason }); }
            else if (kind === 'edit') await api.patch(`/bills/${id}/items/${x.id}`, { qty: x.qty, rate: x.rate, discount: x.discount, reason });
            else if (kind === 'waive') await api.post(`/bills/${id}/items/${x.id}/waive`, { reason });
            else await api.del(`/bills/${id}/items/${x.id}?reason=${encodeURIComponent(reason)}`);
            done++;
          }
          close(); toast(`Bill ${b.bill_no} corrected — ${done} change${done > 1 ? 's' : ''} saved`, 'success'); after?.();
        } catch (e) { apiError(e, done ? `${done} change(s) saved, then one failed` : 'Changes not saved'); busy(ev.currentTarget, false); if (done) { close(); after?.(); } }
      };
    },
  });
}

async function setDiscount(b, after) {
  const { discountWindow } = await import('../collect.js');
  discountWindow(b, null, after);
}

export const canRaiseReceptionBill=()=>can('billing.create') && (
  can('admin.view') || can('finance.view') || can('insurance.view') || can('dash.owner') ||
  !(['pharmacy','pharmacy_all','pharmacy_admin','store'].includes(state.user?.role) || (can('pharmacy.dispense') && !can('op.collect')))
);

export async function newBill(after, opd = false, {patientId=null,encounterId=null,inlineHost=null}={}) {
  if(!canRaiseReceptionBill()){toast('Reception billing access is required to raise this bill.','warning');return;}
  let packages;
  try { packages = (await api.get('/packages')).filter(p => p.active); }
  catch (e) { apiError(e, 'Could not load packages'); return; }
  let initialPatient=null;
  if(patientId){try{initialPatient=await api.get(`/patients/${patientId}`);}catch(error){apiError(error,'Could not load the selected patient');return;}}
  let activeAdmission=null;
  if(initialPatient&&can('ipd.view')){const data=await api.get(`/ipd/admissions${qs({q:initialPatient.uhid})}`);activeAdmission=data.rows.find(admission=>admission.patient_id===initialPatient.id&&admission.status!=='discharged') || null;}
  const ipRequestKey=`ip-charge-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let picked = null;
  const items = [];
  const servicesFor = type => state.meta.services.filter(s => !['pharmacy','medicine','drug'].includes(s.category)).filter(s => type!=='IP'||!['day','hour'].includes(s.billing_unit)).filter(s => type === 'LAB' ? s.category === 'lab' : type === 'IMAGING' ? s.category === 'imaging' : !opd || (['procedure','other'].includes(s.category) && s.billing_unit !== 'day'));
  let visits = [];
  let offKeys = null;   // the function keys of this page; they go when it closes
  modal({ inlineHost, onClose: () => offKeys?.(),
    title: opd ? 'OPD procedures & basic charges' : 'Services & payment', subtitle: 'Add consultation, procedures, lab tests, imaging or a package for the selected patient.', size: 'full',
    body: `<form data-nb class="space-y-3"><div data-billing-context></div>
      <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div class="md:col-span-2"><label class="field-label">Patient * ${keyHint('F3')}</label><div data-picker></div></div>
        <div><label class="field-label">Bill type</label><select class="field" name="bill_type">
          <option value="OP">Outpatient</option>${activeAdmission?'<option value="IP">IPD — add to running bill</option>':''}<option value="LAB">Laboratory</option>
          <option value="IMAGING">Imaging</option><option value="PKG">Package</option></select></div>
      </div>
      <div ${state.meta.settings.hospital_mode==='paper'||state.meta.settings.workflow_doctor==='manual'?'hidden':''}><label class="field-label">Patient visit (optional)</label><select class="field" name="encounter_id"><option value="">Choose the patient first</option></select><p class="text-body-sm text-on-surface-variant mt-1">Choose a visit for clinical context. The billing doctor is selected below.</p></div>
      <div><label class="field-label" data-doctor-label>Billing doctor</label><select class="field" name="doctor_id"><option value="" data-doctor-none>Choose billing doctor / unassigned</option>${(state.meta.doctors || []).filter(d => d.role === 'doctor').map(d => `<option value="${d.id}">${esc(d.name)}${d.dept_name ? ` · ${esc(d.dept_name)}` : ''}</option>`).join('')}</select><p class="text-body-sm text-on-surface-variant mt-1" data-doctor-hint>Choose any active doctor to attribute this bill's revenue. This does not change the patient's consultation or visit.</p></div>
      <div class="hidden space-y-3" data-packages>
        <div><label class="field-label">Package category</label><select class="field" data-package-kind><option value="hospital">Hospital packages — patient billing</option><option value="payer">TPA / insurance / scheme packages</option></select></div>
        <div><label class="field-label">Choose package</label><select class="field" name="package_id"></select></div>
        <div class="text-body-md text-on-surface-variant" data-package-detail></div>
        ${can('insurance.view') ? '<button type="button" class="btn-secondary hidden" data-payer-case>Open Insurance & Payer Cases</button>' : ''}
        <p class="text-body-sm">Packages contain bundled services and are billed at the package price. They are separate from the service tariff.</p>
      </div>
      <label class="hidden items-center gap-2 text-body-sm" data-ip-patient-pay><input type="checkbox" name="patient_payable"> Payable by patient — these new charges are excluded from scheme / TPA coverage</label>
      <div data-entry class="flex flex-wrap gap-2 items-end">
        <div class="flex-1 min-w-[240px]"><label class="field-label">Service ${keyHint('F2')}</label><input class="field field-sm" type="search" data-service-search placeholder="Search and select a service…" aria-label="Search services" autocomplete="off"><select hidden data-svc id="nb-service-list"><option value="">Choose a service…</option></select></div>
        <div style="width:80px"><label class="field-label">Qty</label><input class="field field-sm text-center" type="number" min="1" value="1" data-newqty></div>
        <button type="button" class="btn-primary btn-sm" data-add><span class="material-symbols-outlined text-[15px]">add</span> Add line</button>
        <div class="w-full text-body-md" data-linepreview aria-live="polite"><span class="text-on-surface-variant">Unit price and line total show here. Added lines list below; change the quantity or discount there.</span></div>
      </div>
      <div class="border border-outline-variant rounded-lg overflow-hidden" data-services>
        <table class="tbl"><thead><tr><th>Service</th><th style="width:80px">Qty</th>
          <th style="width:110px">Rate</th><th style="width:130px"><span data-line-disc-head>Service discount (₹)</span> <label class="inline-flex items-center gap-1 normal-case font-medium cursor-pointer" title="Enter each line's discount as a percentage of that line"><input type="checkbox" data-line-pct> %</label></th><th style="width:110px" class="text-right">Amount</th>
          <th style="width:44px"></th></tr></thead><tbody data-lines></tbody></table>
      </div>
      <div class="flex items-center justify-end gap-4">
        <div><label class="field-label" data-overall-disc-label>Overall bill discount (₹)</label><div class="flex items-center gap-2"><input class="field field-sm" name="overall_discount" type="number" min="0" step="0.01" value="0"><label class="flex items-center gap-1 text-body-md font-medium whitespace-nowrap cursor-pointer" title="Enter the overall discount as a percentage of the bill"><input type="checkbox" data-overall-pct> %</label></div></div>
        <div><label class="field-label">Reason for discounts</label><input class="field field-sm" data-new-discount-reason placeholder="Required for service or overall discount"></div>
        <span class="text-body-lg"><span data-total-label>Total</span> <strong class="font-headline-md text-primary" data-t>₹0.00</strong></span>
      </div>
      <input type="checkbox" name="collect" checked hidden aria-hidden="true" tabindex="-1">
      <p class="text-body-sm" data-pay-note>Enter payment received now. Any unpaid balance is recorded as credit.</p>
      <div class="space-y-3 p-3 bg-surface-container-low rounded-xl border border-outline-variant" data-pay>
        <div class="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-outline-variant pb-2">
          <span class="text-body-sm font-medium text-on-surface-variant">Payment Method: ${keyHint('F4')}</span>
          <label class="flex items-center gap-1.5 text-body-sm cursor-pointer font-medium">
            <input type="radio" name="pay_type" value="single" checked> Single mode
          </label>
          <label class="flex items-center gap-1.5 text-body-sm cursor-pointer font-medium">
            <input type="radio" name="pay_type" value="split"> Split payment
          </label>
          <label class="flex items-center gap-1.5 text-body-sm cursor-pointer font-medium">
            <input type="radio" name="pay_type" value="due"> <span data-due-label>Approved Due / Credit</span>
          </label>
        </div>

        <!-- Single Mode -->
        <div class="space-y-3" data-single-wrap>
          <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label class="field-label">Mode</label>
              <select class="field" name="single_mode">
                <option value="cash">Cash</option>
                <option value="upi">UPI</option>
                <option value="debit_card">Debit Card</option>
                <option value="credit_card">Credit Card</option>
                <option value="bank_transfer">Bank Transfer</option>
                <option value="cheque">Cheque</option>
              </select>
            </div>
            <div>
              <label class="field-label">Paying Now (₹)</label>
              <input class="field font-semibold" type="number" step="0.01" name="single_amount" value="0">
            </div>
            <div>
              <label class="field-label">Reference / Txn ID</label>
              <input class="field" name="single_ref" placeholder="Optional for Cash">
            </div>
          </div>
          <div class="hidden p-2 rounded-lg bg-warning-bg border border-warning/25 text-body-sm text-warning" data-single-due-box>
            <div class="flex items-center justify-between font-medium">
              <span data-single-due-title>Partial payment detected</span>
              <span data-single-due-amt>Balance Due: ₹0.00</span>
            </div>
            <div class="mt-1.5 flex items-center gap-2" data-single-due-why>
              <label class="whitespace-nowrap text-on-surface-variant text-xs">Due reason:</label>
              <input class="field field-sm flex-1 text-xs" name="single_due_reason" placeholder="e.g. Balance to pay at next visit / discharge">
            </div>
          </div>
        </div>

        <!-- Split Mode -->
        <div class="hidden space-y-2.5" data-split-wrap>
          <div class="text-body-sm text-on-surface-variant flex items-center justify-between">
            <span>Split total across multiple payment modes:</span>
            <button type="button" class="btn-ghost btn-xs text-xs" data-fill-due>+ Add remaining as Due</button>
          </div>
          <div class="space-y-2" data-split-lines></div>
          <button type="button" class="btn-secondary btn-xs" data-add-split-line>
            <span class="material-symbols-outlined text-[15px]">add</span> Add payment mode
          </button>
        </div>

        <!-- Full Due / Credit Mode -->
        <div class="hidden space-y-2.5" data-due-wrap>
          <div class="p-2.5 rounded-lg bg-info-bg border border-info/25 text-body-sm text-info" data-due-note>
            Full bill amount will be recorded as <strong>Approved Due (Credit)</strong>. Patient or payer can settle at a later date.
          </div>
          <div class="space-y-2.5" data-due-reason>
          <div>
            <label class="field-label">Due / Credit Reason *</label>
            <input class="field" name="full_due_reason" placeholder="e.g. Corporate employee / Family credit / Deferred payment">
          </div>
          <div class="flex items-center gap-1.5 flex-wrap">
            <span class="text-body-sm text-on-surface-variant text-xs">Quick reasons:</span>
            <button type="button" class="btn-ghost btn-xs text-xs" data-quick-due="Patient will pay at next visit">Pay at next visit</button>
            <button type="button" class="btn-ghost btn-xs text-xs" data-quick-due="Doctor approved credit">Doctor approved</button>
            <button type="button" class="btn-ghost btn-xs text-xs" data-quick-due="Cash shortage — paying later">Cash shortage</button>
            <button type="button" class="btn-ghost btn-xs text-xs" data-quick-due="Corporate / TPA co-pay due">Corporate / TPA</button>
          </div>
          </div>
        </div>

        ${cashGivenHTML()}

        <!-- Payment Live Summary -->
        <div class="grid grid-cols-3 gap-2 pt-2 border-t border-outline-variant text-center font-data-mono text-body-sm">
          <div class="bg-surface rounded p-1.5">
            <div class="text-on-surface-variant text-[11px] font-sans uppercase" data-sum-total-label>Bill Total</div>
            <div class="font-bold text-title-sm text-on-surface" data-sum-total>₹0.00</div>
          </div>
          <div class="bg-surface rounded p-1.5">
            <div class="text-on-surface-variant text-[11px] font-sans uppercase">Collecting Now</div>
            <div class="font-bold text-title-sm text-success" data-sum-paid>₹0.00</div>
          </div>
          <div class="bg-surface rounded p-1.5">
            <div class="text-on-surface-variant text-[11px] font-sans uppercase" data-sum-due-label>Remaining Due</div>
            <div class="font-bold text-title-sm text-primary" data-sum-due>₹0.00</div>
          </div>
        </div>
      </div>
    </form>`,
    footer: `<span class="mr-auto text-body-sm text-on-surface-variant">${keyHint('F2')} service ${keyHint('F3')} patient ${keyHint('F4')} payment ${keyHint('F9')} save</span><button class="btn-secondary" data-close>Cancel</button><button class="btn-primary" data-save>Create bill</button>`,
    onMount(modalRoot, close) {
      // the pending-dues popup stacks over this window and detaches it from #modal-root for a moment,
      // so every lookup is made inside this window's own dialog, not the shared modal root
      const root = modalRoot.querySelector('[role="dialog"]') || modalRoot;
      const form = root.querySelector('[data-nb]');
      const billingContextOptions={editable:true,onLoaded:context=>{
        if(!picked)return;
        picked.payer_type=context.payer_type;
        if(context.payer_type!=='self'){
          form.collect.checked=false;
          root.querySelector('[data-pay]').classList.add('hidden');
        }
      }};
      let currentBillTotal = 0;
      const payTypeNow = () => form.querySelector('input[name="pay_type"]:checked')?.value || 'single';
      const cash = wireCashGiven(root, () => {
        if (!form.collect.checked || root.querySelector('[data-pay]').classList.contains('hidden')) return 0;
        if (payTypeNow() === 'single') return form.single_mode.value === 'cash' ? Math.max(0, +form.single_amount.value || 0) : 0;
        if (payTypeNow() === 'split') return [...root.querySelectorAll('[data-split-row]')].filter((r) => r.querySelector('[data-split-mode]').value === 'cash').reduce((sum, r) => sum + Math.max(0, +r.querySelector('[data-split-amt]').value || 0), 0);
        return 0;
      });
      form.single_mode.addEventListener('change', () => cash.paint());
      // the keys of the billing page: the same at the pharmacy counter
      const focusBox = (sel) => { const el = root.querySelector(sel); if (el && !el.disabled) { el.focus(); el.select?.(); } };
      offKeys = deskKeys(root, {
        F2: () => focusBox(form.bill_type.value === 'PKG' ? '[name="package_id"]' : '[data-service-search]'),
        F3: () => focusBox('[data-pp-input]'),
        F4: () => { if (!root.querySelector('[data-pay]').classList.contains('hidden')) focusBox({ single: '[name="single_mode"]', split: '[data-split-mode]', due: '[name="full_due_reason"]' }[payTypeNow()]); },
        F9: () => { const b = root.querySelector('[data-save]'); if (!b.disabled) b.click(); },
      });
      // discounts: rupees, or a percentage of the line / of the bill when "Discounts in %" is ticked
      const linePct = () => !!root.querySelector('[data-line-pct]')?.checked, overallPct = () => !!root.querySelector('[data-overall-pct]')?.checked;
      const pctOn = () => linePct() || overallPct();
      const r2d = (n) => Math.round(n * 100) / 100;
      const lineDisc = (tr) => { const q = +tr.querySelector('[data-q]').value || 0, r = +tr.querySelector('[data-r]').value || 0, v = Math.max(0, +tr.querySelector('[data-d]').value || 0); return linePct() ? r2d(q * r * Math.min(100, v) / 100) : v; };
      let subtotalBeforeOverall = 0;
      const overallDisc = (base = subtotalBeforeOverall) => { const v = Math.max(0, Number(form.overall_discount.value || 0)); return overallPct() ? r2d(base * Math.min(100, v) / 100) : v; };

      const calcPaymentSummary = () => {
        const payType = form.querySelector('input[name="pay_type"]:checked')?.value || 'single';
        let paid = 0;
        let due = 0;

        if (payType === 'due') {
          paid = 0;
          due = currentBillTotal;
        } else if (payType === 'single') {
          paid = Math.max(0, +form.single_amount.value || 0);
          due = Math.max(0, currentBillTotal - paid);
          const dueBox = root.querySelector('[data-single-due-box]');
          if (dueBox) {
            dueBox.classList.toggle('hidden', due <= 0.005);
            // on a running in-patient bill the rest is simply still due on that bill: no reason is asked, because none is kept
            const onStay = form.bill_type.value === 'IP';
            root.querySelector('[data-single-due-title]').textContent = onStay ? 'Part paid now' : 'Partial payment detected';
            root.querySelector('[data-single-due-amt]').textContent = onStay ? `Stays due on the running bill: ${money(due, 2)}` : `Balance Due: ${money(due, 2)}`;
            root.querySelector('[data-single-due-why]').classList.toggle('hidden', onStay);
          }
        } else if (payType === 'split') {
          const lines = [...root.querySelectorAll('[data-split-row]')].map((r) => ({
            mode: r.querySelector('[data-split-mode]').value,
            amount: Math.max(0, +r.querySelector('[data-split-amt]').value || 0),
          }));
          paid = lines.filter(l => l.mode !== 'due').reduce((sum, l) => sum + l.amount, 0);
          const dueLine = lines.find(l => l.mode === 'due');
          due = dueLine ? dueLine.amount : Math.max(0, currentBillTotal - paid);
        }

        root.querySelector('[data-sum-total]').textContent = money(currentBillTotal, 2);
        root.querySelector('[data-sum-paid]').textContent = money(paid, 2);
        root.querySelector('[data-sum-due]').textContent = money(due, 2);
        cash.paint();
        ipSaveLabel();
      };

      const syncBillTotalToPayment = (newTotal) => {
        currentBillTotal = newTotal;
        const payType = form.querySelector('input[name="pay_type"]:checked')?.value || 'single';
        if (payType === 'single') {
          form.single_amount.value = currentBillTotal;
        }
        calcPaymentSummary();
      };

      // In-patient charges: the same payment block, in the words of a running bill. What is not paid now stays due on it,
      // and the save button says what will happen to the money before it is pressed.
      const ipMode = () => form.bill_type.value === 'IP';
      const ipCollecting = () => ipMode() && form.collect.checked && !root.querySelector('[data-pay]').classList.contains('hidden');
      const ipWording = () => {
        const ip = ipMode();
        root.querySelector('[data-due-label]').textContent = ip ? 'Leave due on the running bill' : 'Approved Due / Credit';
        root.querySelector('[data-due-note]').innerHTML = ip ? 'Nothing is collected now. These charges stay <strong>due on the running in-patient bill</strong> and are collected later, from an advance or at discharge.'
          : 'Full bill amount will be recorded as <strong>Approved Due (Credit)</strong>. Patient or payer can settle at a later date.';
        root.querySelector('[data-due-reason]').classList.toggle('hidden', ip);
        root.querySelector('[data-sum-total-label]').textContent = ip ? 'New Charges' : 'Bill Total';
        root.querySelector('[data-sum-due-label]').textContent = ip ? 'Stays Due on the IP Bill' : 'Remaining Due';
        // a stay under a payer has no payment part on this page (the bill is shared with the payer), so the note must not ask for money here
        const payerStay = ip && !!picked?.payer_type && !['self', 'credit'].includes(picked.payer_type);
        root.querySelector('[data-pay-note]').textContent = !ip ? 'Enter payment received now. Any unpaid balance is recorded as credit.'
          : payerStay ? 'These charges go on the running IP bill and are shared between the payer and the patient the way the bill is. No money is taken on this page: collect the patient’s part with “Collect deposit / co-pay” on the running bill.'
          : 'Enter what is paid now for these charges. Whatever is not paid stays due on the running IP bill; choose “Leave due on the running bill” when nothing is paid now.';
      };
      const ipSaveLabel = () => {
        const save = root.querySelector('[data-save]');
        if (!ipMode() || save.disabled) return;
        if (!ipCollecting()) { save.textContent = 'Add charges to IP bill'; return; }
        const payType = form.querySelector('input[name="pay_type"]:checked')?.value || 'single';
        const paid = payType === 'due' ? 0 : payType === 'single' ? Math.max(0, +form.single_amount.value || 0)
          : [...root.querySelectorAll('[data-split-row]')].filter((r) => r.querySelector('[data-split-mode]').value !== 'due').reduce((sum, r) => sum + Math.max(0, +r.querySelector('[data-split-amt]').value || 0), 0);
        const due = Math.max(0, r2d(currentBillTotal - paid));
        save.textContent = !(currentBillTotal > 0.005) ? 'Add charges to IP bill'
          : paid > 0.005 ? `Add charges · collect ${money(paid, 2)} now${due > 0.005 ? ` · ${money(due, 2)} stays due` : ''}` : `Add charges · leave ${money(currentBillTotal, 2)} due`;
      };

      const packageDetail = () => {
        const p = packages.find(p => String(p.id) === form.package_id.value);
        const payer = root.querySelector('[data-package-kind]').value === 'payer';
        const payerMode = form.bill_type.value === 'PKG' && payer;
        root.querySelector('[data-payer-case]')?.classList.toggle('hidden', !payerMode);
        root.querySelector('[data-save]').disabled = payerMode;
        form.collect.disabled = payerMode;
        if (payerMode) { form.collect.checked = false; root.querySelector('[data-pay]').classList.add('hidden'); }
        root.querySelector('[data-package-detail]').textContent = payer
          ? `${p ? `${p.payer_name} · ${money(p.price)} · ${p.item_count} included services. ` : ''}TPA packages are assigned on Insurance & Payer Cases to the matching payer, with approval and patient-pay exclusions. This screen does not create a cash bill for a TPA contract.`
          : p ? `${money(p.price)} · ${p.item_count} included services${p.los_days ? ` · ${p.los_days}-day stay` : ''}. ${p.inclusions || p.description || ''}${p.exclusions ? ` Exclusions: ${p.exclusions}` : ''}` : 'Choose an active hospital package. Configure packages in the Packages screen.';
        const pkgAmt = !payer && p ? p.price : 0;
        if (form.bill_type.value === 'PKG') {
          root.querySelector('[data-t]').textContent = money(pkgAmt, 2);
          syncBillTotalToPayment(Math.max(0,pkgAmt-overallDisc(pkgAmt)));
          root.querySelector('[data-t]').textContent=money(currentBillTotal,2);
        }
      };

      const packageChoices = () => {
        const payer = root.querySelector('[data-package-kind]').value === 'payer';
        const choices = packages.filter(p => !!p.payer_id === payer);
        form.package_id.innerHTML = '<option value="">'+(choices.length ? 'Choose package…' : 'No active packages in this category')+'</option>' + choices.map(p => `<option value="${p.id}">${esc(p.name)} · ${esc(p.payer_name || 'Hospital')} · ${money(p.price)}</option>`).join('');
        packageDetail();
        if(form.bill_type.value==='IP'){const payer=picked?.payer_type&&!['self','credit'].includes(picked.payer_type);form.collect.disabled=false;form.collect.checked=!payer;root.querySelector('[data-pay]').classList.toggle('hidden',payer);}
      };

      root.querySelector('[data-package-kind]').onchange = packageChoices;
      const payerCaseButton = root.querySelector('[data-payer-case]');
      if (payerCaseButton) payerCaseButton.onclick = () => { close(); navigate('/insurance'); };
      form.package_id.onchange = packageDetail;

      form.bill_type.onchange = () => {
        const eligible=form.bill_type.value==='IP'&&['insurance','aarogyasri','corporate','trust'].includes(activeAdmission?.financial_category);
        root.querySelector('[data-ip-patient-pay]').classList.toggle('hidden',!eligible);
        if(!eligible)form.patient_payable.checked=false;
        const pkg = form.bill_type.value === 'PKG';
        const heading=root.querySelector('[role="dialog"] h2,[data-inline-workflow] h2');
        if(heading)heading.textContent = {LAB:'Laboratory bill',IMAGING:'Imaging bill',PKG:'Package bill',OP:opd?'OPD procedures & basic charges':'Services & payment'}[form.bill_type.value];
        if(form.bill_type.value==='IP'&&heading)heading.textContent=`IPD charges · ${activeAdmission.ip_no}`;
        root.querySelector('[data-packages]').classList.toggle('hidden', !pkg);
        root.querySelector('[data-services]').classList.toggle('hidden', pkg);
        form.collect.disabled = pkg && root.querySelector('[data-package-kind]').value === 'payer';
        if(form.bill_type.value==='IP'){const payer=picked?.payer_type&&!['self','credit'].includes(picked.payer_type);form.collect.disabled=false;form.collect.checked=!payer;root.querySelector('[data-pay]').classList.toggle('hidden',payer);}
        form.encounter_id.disabled=form.bill_type.value==='IP';
        if(activeAdmission&&form.bill_type.value==='OP'&&String(form.encounter_id.value)===String(activeAdmission.encounter_id)){
          const outpatient=presentVisit();
          form.encounter_id.value=outpatient?.id || '';
          form.doctor_id.value=outpatient?.doctor_id || '';
          showBillingContext(root.querySelector('[data-billing-context]'),picked.id,form.encounter_id.value,billingContextOptions);
        }
        // on a stay the doctor is that of these charges: the consultant, or the duty / emergency doctor who ordered them
        const onStay=form.bill_type.value==='IP'&&activeAdmission;
        root.querySelector('[data-doctor-label]').textContent=onStay?'Doctor for these charges':'Billing doctor';
        root.querySelector('[data-doctor-none]').textContent=onStay?`The stay's consultant${activeAdmission.consultant_name?` — ${activeAdmission.consultant_name}`:''}`:'Choose billing doctor / unassigned';
        root.querySelector('[data-doctor-hint]').textContent=onStay?'Leave the consultant, or choose the duty or emergency doctor who ordered these charges: they count under that doctor in the doctor-wise reports.':"Choose any active doctor to attribute this bill's revenue. This does not change the patient's consultation or visit.";
        root.querySelector('[data-total-label]').textContent=form.bill_type.value==='IP'?'New charges':'Total';
        if(activeAdmission&&form.bill_type.value==='IP'){form.encounter_id.value=activeAdmission.encounter_id;showBillingContext(root.querySelector('[data-billing-context]'),picked.id,activeAdmission.encounter_id,billingContextOptions);}
        root.querySelector('[data-save]').textContent=form.bill_type.value==='IP'?'Add charges to IP bill':'Create bill';
        ipWording();
        packageDetail();
        if(form.bill_type.value==='IP'){const payer=picked?.payer_type&&!['self','credit'].includes(picked.payer_type);form.collect.disabled=false;form.collect.checked=!payer;root.querySelector('[data-pay]').classList.toggle('hidden',payer);}
        body.replaceChildren(); if (!pkg) total();
      };
      packageChoices();

      // The present visit: an out-patient visit of today (or of yesterday, for the night shift) that is still open.
      // An older visit, a closed visit or a stay that has ended is never chosen by itself — the bill is then saved without a visit.
      const presentVisit = () => {
        const d = new Date(); d.setDate(d.getDate() - 1);
        const days = [todayISO(), `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`];
        return visits.find(visit => visit.kind === 'OP' && !['closed', 'cancelled'].includes(visit.stage) && days.includes(String(visit.visit_date || '').slice(0, 10))) || null;
      };
      const selectPatient=async (p) => {
        picked = p;
        setTimeout(() => root.querySelector('[data-service-search]')?.focus(), 80);   // patient chosen: the cursor goes to the service box
        if(can('ipd.view')){
          const data=await api.get(`/ipd/admissions${qs({q:p.uhid})}`);
          if(picked.id!==p.id)return;
          activeAdmission=data.rows.find(admission=>admission.patient_id===p.id&&admission.status!=='discharged') || null;
          const option=form.bill_type.querySelector('option[value="IP"]');
          if(activeAdmission&&!option)form.bill_type.add(new Option('IPD — add to running bill','IP'));
          if(!activeAdmission&&option){option.remove();form.bill_type.value='OP';form.encounter_id.disabled=false;form.doctor_id.disabled=false;form.collect.disabled=false;}
        }
        showBillingContext(root.querySelector('[data-billing-context]'),p.id,null,billingContextOptions);
        form.encounter_id.innerHTML = '<option value="">Loading visits…</option>';
        try {
          const rows = await api.get('/encounters?patient_id=' + p.id);
          if (picked.id !== p.id) return;
          // visits a bill may be tied to: out-patient visits, and the stay the patient is in now — never a stay that has ended
          visits = rows.filter(e => e.stage !== 'cancelled' && (e.kind === 'OP' || (e.kind === 'IP' && !!activeAdmission && String(e.id) === String(activeAdmission.encounter_id))));
          form.encounter_id.innerHTML = '<option value="">Standalone bill — no visit link</option>' + visits.map(e => `<option value="${e.id}">${esc(e.encounter_no)} · ${fmtDate(e.visit_date)}${e.kind === 'IP' ? ' · present stay' : e.stage === 'closed' ? ' · closed' : ''}</option>`).join('');
          const preferred=visits.find(visit=>String(visit.id)===String(encounterId)) || presentVisit();
          if (preferred) { form.encounter_id.value = preferred.id; form.doctor_id.value = preferred.doctor_id || ''; }
          if(activeAdmission){form.bill_type.value='IP';form.bill_type.onchange();form.doctor_id.value=activeAdmission.consultant_id || '';if(form.doctor_id.selectedIndex<0)form.doctor_id.value='';}
          showBillingContext(root.querySelector('[data-billing-context]'),p.id,form.encounter_id.value,billingContextOptions);
        } catch (err) { apiError(err, 'Could not load patient visits'); }
      };
      const picker=patientPicker(root.querySelector('[data-picker]'),selectPatient,{autofocus:!initialPatient});
      // opened for a known patient (patient record, patient bills, a stay): the pending-bills window comes up as it does when the patient is searched
      if(initialPatient){picker.input.value=`${initialPatient.name} — ${initialPatient.uhid}`;selectPatient(initialPatient);setTimeout(()=>showPendingDues(initialPatient),140);}

      form.encounter_id.onchange = () => { const visit = visits.find(v => String(v.id) === form.encounter_id.value); if (visit) form.doctor_id.value = visit.doctor_id || ''; if(picked)showBillingContext(root.querySelector('[data-billing-context]'),picked.id,form.encounter_id.value,billingContextOptions); };
      const body = root.querySelector('[data-lines]');
      const total = () => {
        let t = 0;
        [...body.children].forEach((tr) => {
          const q = +tr.querySelector('[data-q]').value || 0, r = +tr.querySelector('[data-r]').value || 0, d = lineDisc(tr);
          const base=Number((q*r-d).toFixed(2));
          const service=state.meta.services.find(service=>String(service.id)===tr.querySelector('[data-s]').value);
          const amt = base+Number((base*Number(service?.gst_pct || 0)/100).toFixed(2));
          tr.querySelector('[data-a]').textContent = money(amt, 2);
          t += amt;
        });
        subtotalBeforeOverall=t;
        t=Math.max(0,t-overallDisc(t));
        root.querySelector('[data-t]').textContent = money(t, 2);
        syncBillTotalToPayment(t);
      };

      const svcInput = root.querySelector('[data-svc]'), qtyInput = root.querySelector('[data-newqty]'), preview = root.querySelector('[data-linepreview]');
      // a service with no rate in Fees & Tariffs is still offered (flagged): the desk types the rate on the line
      const priced = s => Number(s.price) > 0;
      const serviceLabel = s => priced(s) ? `${s.name} — ${money(s.price,2)}` : `${s.name} — rate not set (type the rate)`;
      const searchInput=root.querySelector('[data-service-search]');
      const suggestions=document.createElement('div');
      suggestions.className='hidden border border-outline-variant rounded-lg bg-white mb-2';
      suggestions.style.maxHeight='220px';
      suggestions.style.overflowY='auto';
      suggestions.setAttribute('aria-label','Matching services');
      searchInput.after(suggestions);
      const fillList = () => {
        const selected=svcInput.value;
        const query=searchInput.value.trim().toLowerCase();
        // every word typed must be in the name or code, in any order ("tibia both" finds BOTH BONE TIBIA FRACTURE)
        const words=query.split(/\s+/).filter(Boolean);
        const matches=servicesFor(form.bill_type.value).filter(s=>{if(!query)return priced(s);const hay=`${s.name} ${s.code||''}`.toLowerCase();return words.every(w=>hay.includes(w));}).sort((a,b)=>priced(b)-priced(a));
        svcInput.innerHTML='<option value="">Choose a service…</option>'+matches.map(s=>`<option value="${s.id}">${esc(serviceLabel(s))}</option>`).join('');
        if(matches.some(s=>String(s.id)===selected))svcInput.value=selected;
        else if(matches.length===1)svcInput.value=String(matches[0].id);
        suggestions.classList.toggle('hidden',!query);
        suggestions.innerHTML=query?(matches.length?matches.slice(0,30).map(s=>`<button type="button" class="block w-full text-left p-2" data-service-result="${s.id}">${esc(serviceLabel(s))}</button>`).join(''):'<p class="p-2">No matching services.</p>'):'';
      };
      suggestions.addEventListener('click',event=>{
        const button=event.target.closest('[data-service-result]');
        if(!button)return;
        svcInput.value=button.dataset.serviceResult;
        searchInput.value=servicesFor(form.bill_type.value).find(s=>String(s.id)===svcInput.value)?.name||searchInput.value;
        suggestions.classList.add('hidden');
        showPreview();qtyInput.focus();qtyInput.select();
      });
      suggestions.addEventListener('keydown',event=>{
        const buttons=[...suggestions.querySelectorAll('[data-service-result]')];
        const index=buttons.indexOf(document.activeElement);
        if(event.key==='ArrowDown'||event.key==='ArrowUp'){
          event.preventDefault();
          const next=index+(event.key==='ArrowDown'?1:-1);
          if(next<0)searchInput.focus();
          else buttons[Math.min(next,buttons.length-1)]?.focus();
        }
        if(event.key==='Enter'){event.preventDefault();buttons[index]?.click();}
        if(event.key==='Escape'){event.preventDefault();suggestions.classList.add('hidden');searchInput.focus();}
      });
      searchInput.addEventListener('keydown',event=>{
        if(event.key==='Escape')suggestions.classList.add('hidden');
        if(event.key==='ArrowDown'){event.preventDefault();suggestions.querySelector('button')?.focus();}
        if(event.key==='Enter'){event.preventDefault();suggestions.querySelector('button')?.click();}
      });
      searchInput.addEventListener('input',()=>{fillList();showPreview();});
      fillList(); form.bill_type.addEventListener('change', fillList);
      const chosen = () => {
        const list=servicesFor(form.bill_type.value), value=svcInput.value.trim();
        const exact=list.find(s=>String(s.id)===value);
        if(exact)return exact;
        const matches=list.filter(s=>s.name===value);
        return matches.length===1?matches[0]:undefined;
      };
      const showPreview = () => { const sv = chosen(), q = Math.max(0, +qtyInput.value || 0);
        preview.innerHTML = sv ? `<span>Unit price <b>${money(sv.price, 2)}</b></span> &nbsp; <span>Qty <b>${q}</b></span> &nbsp; <span>Line total <b>${money(q * sv.price, 2)}</b></span>` : '<span class="text-on-surface-variant">Unit price and line total show here. Added lines list below; change the quantity or discount there.</span>'; };
      svcInput.addEventListener('input', showPreview); qtyInput.addEventListener('input', showPreview);
      // a line is added only from the entry row: service + quantity, then it drops into the list below
      const addLine = (sv = chosen(), qty = Math.max(1, +qtyInput.value || 1)) => {
        if (!sv) { if (svcInput.value.trim()) toast('Pick the service from the list', 'warning'); svcInput.focus(); return; }
        const tr = document.createElement('tr');
        tr.innerHTML = `<td><span class="font-label-lg">${esc(sv.name)}</span><select class="hidden" data-s><option value="${sv.id}" data-p="${sv.price}" selected>${esc(sv.name)}</option></select></td>
          <td><input class="field field-sm text-center" type="number" min="1" data-q value="${qty}"></td>
          <td><input class="field field-sm" type="number" step="0.01" data-r value="${sv.price || 0}"></td>
          <td><input class="field field-sm" type="number" step="0.01" data-d value="0"></td>
          <td class="num" data-a>₹0.00</td>
          <td class="text-right"><button type="button" class="btn-ghost btn-xs" data-rm><span class="material-symbols-outlined text-[15px]">close</span></button></td>`;
        body.append(tr);
        searchInput.value = '';
        svcInput.value = '';
        fillList();
        suggestions.classList.add('hidden');
        qtyInput.value = '1';
        showPreview(); total();
        if (priced(sv)) { searchInput.focus(); return; }
        // no rate in the master: the cursor waits in the Rate box of the new line; Enter goes back to the search
        const rateBox = tr.querySelector('[data-r]');
        rateBox.value = ''; rateBox.placeholder = 'Type rate'; rateBox.title = 'No rate is set for this service — type the amount to charge';
        rateBox.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); searchInput.focus(); } });
        rateBox.focus();
        toast(`${sv.name} has no rate set — type the amount in its Rate box`, 'warning');
      };
      qtyInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addLine(); } });
      svcInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (chosen()) qtyInput.select(); } });
      form.overall_discount.oninput=()=>form.bill_type.value==='PKG'?packageDetail():total();
      // switching a % tick converts the values already typed, so the discount itself does not change
      root.querySelector('[data-line-pct]').onchange=(e)=>{
        const toPct=e.target.checked;
        [...body.children].forEach(tr=>{const q=+tr.querySelector('[data-q]').value||0,r=+tr.querySelector('[data-r]').value||0,d=tr.querySelector('[data-d]'),v=+d.value||0,gross=q*r;d.value=v?(toPct?(gross?r2d(v/gross*100):0):r2d(gross*v/100)):0;d.max=toPct?100:'';});
        root.querySelector('[data-line-disc-head]').textContent=toPct?'Service discount (%)':'Service discount (₹)';
        form.bill_type.value==='PKG'?packageDetail():total();
      };
      root.querySelector('[data-overall-pct]').onchange=(e)=>{
        const toPct=e.target.checked;
        const base=form.bill_type.value==='PKG'?(packages.find(p=>String(p.id)===form.package_id.value)?.price||0):subtotalBeforeOverall;
        const o=+form.overall_discount.value||0;form.overall_discount.value=o?(toPct?(base?r2d(o/base*100):0):r2d(base*o/100)):0;form.overall_discount.max=toPct?100:'';
        root.querySelector('[data-overall-disc-label]').textContent=toPct?'Overall bill discount (%)':'Overall bill discount (₹)';
        form.bill_type.value==='PKG'?packageDetail():total();
      };
      root.querySelector('[data-add]').onclick = () => addLine();
      body.addEventListener('input', total);
      body.addEventListener('click', (e) => { if (e.target.closest('[data-rm]')) { e.target.closest('tr').remove(); total(); } });

      // Payment Type Toggling
      form.collect.addEventListener('change', () => {
        root.querySelector('[data-pay]').classList.toggle('hidden', !form.collect.checked);
        if (form.collect.checked) calcPaymentSummary();
      });

      const updatePayTypeUI = () => {
        const type = form.querySelector('input[name="pay_type"]:checked')?.value || 'single';
        root.querySelector('[data-single-wrap]').classList.toggle('hidden', type !== 'single');
        root.querySelector('[data-split-wrap]').classList.toggle('hidden', type !== 'split');
        root.querySelector('[data-due-wrap]').classList.toggle('hidden', type !== 'due');
        if (type === 'split' && root.querySelector('[data-split-lines]').children.length === 0) {
          addSplitRow('cash', currentBillTotal);
        }
        calcPaymentSummary();
      };

      form.querySelectorAll('input[name="pay_type"]').forEach((radio) => {
        radio.addEventListener('change', updatePayTypeUI);
      });

      // Split lines logic
      const splitLinesHost = root.querySelector('[data-split-lines]');
      const addSplitRow = (mode = 'cash', amount = 0) => {
        const div = document.createElement('div');
        div.className = 'grid grid-cols-1 md:grid-cols-[140px_1fr_1fr_36px] gap-2 items-center bg-surface p-2 rounded-lg border border-outline-variant';
        div.setAttribute('data-split-row', '');
        div.innerHTML = `
          <select class="field field-sm" data-split-mode>
            <option value="cash" ${mode === 'cash' ? 'selected' : ''}>Cash</option>
            <option value="upi" ${mode === 'upi' ? 'selected' : ''}>UPI</option>
            <option value="debit_card" ${mode === 'debit_card' ? 'selected' : ''}>Debit Card</option>
            <option value="credit_card" ${mode === 'credit_card' ? 'selected' : ''}>Credit Card</option>
            <option value="bank_transfer" ${mode === 'bank_transfer' ? 'selected' : ''}>Bank Transfer</option>
            <option value="cheque" ${mode === 'cheque' ? 'selected' : ''}>Cheque</option>
            <option value="due" ${mode === 'due' ? 'selected' : ''}>Approved Due</option>
          </select>
          <input class="field field-sm font-semibold" type="number" step="0.01" data-split-amt value="${amount}" placeholder="Amount ₹">
          <input class="field field-sm" data-split-ref placeholder="${mode === 'due' ? 'Due reason / note' : 'Reference / Txn ID'}">
          <button type="button" class="btn-ghost btn-xs text-danger" data-split-rm><span class="material-symbols-outlined text-[17px]">close</span></button>
        `;
        splitLinesHost.append(div);
        div.querySelector('[data-split-mode]').onchange = (e) => {
          if (e.target.value === 'due') div.querySelector('[data-split-ref]').placeholder = 'Due reason / note';
          else div.querySelector('[data-split-ref]').placeholder = 'Reference / Txn ID';
          calcPaymentSummary();
        };
        div.querySelector('[data-split-amt]').oninput = calcPaymentSummary;
        div.querySelector('[data-split-rm]').onclick = () => { div.remove(); calcPaymentSummary(); };
        calcPaymentSummary();
      };

      root.querySelector('[data-add-split-line]').onclick = () => {
        const rows = [...splitLinesHost.querySelectorAll('[data-split-row]')];
        const used = rows.reduce((s, r) => s + (+r.querySelector('[data-split-amt]').value || 0), 0);
        const rem = Math.max(0, currentBillTotal - used);
        addSplitRow('upi', rem);
      };

      root.querySelector('[data-fill-due]')?.addEventListener('click', () => {
        const rows = [...splitLinesHost.querySelectorAll('[data-split-row]')];
        const used = rows.reduce((s, r) => s + (+r.querySelector('[data-split-amt]').value || 0), 0);
        const rem = Math.max(0, currentBillTotal - used);
        if (rem <= 0) { toast('No remaining balance to mark as Due', 'info'); return; }
        addSplitRow('due', rem);
      });

      root.querySelectorAll('[data-quick-due]').forEach((btn) => {
        btn.onclick = () => { form.full_due_reason.value = btn.dataset.quickDue; };
      });

      form.single_amount.oninput = calcPaymentSummary;
      // lines are added from the entry row

      root.querySelector('[data-save]').onclick = async (ev) => {
        if (!picked) { toast('Choose the patient', 'warning'); return; }
        const pkg = form.bill_type.value === 'PKG' ? packages.find(p => String(p.id) === form.package_id.value) : null;
        if (form.bill_type.value === 'PKG' && root.querySelector('[data-package-kind]').value === 'payer') { toast('Assign this TPA package on the matching Insurance & Payer Case', 'warning'); return; }
        if (form.bill_type.value === 'PKG' && !pkg) { toast('Choose a hospital package', 'warning'); return; }
        const lines = pkg ? [{description: `${pkg.name} (package)`, category:'package',qty:1,rate:pkg.price}] : [...body.children].map((tr) => ({
          service_id: tr.querySelector('[data-s]').value || null,
          description: tr.querySelector('[data-s]').selectedOptions[0]?.textContent || 'Service',
          qty: +tr.querySelector('[data-q]').value, rate: +tr.querySelector('[data-r]').value,
          discount: lineDisc(tr),
        })).filter((l) => l.service_id || l.rate > 0);
        if (!lines.length) { toast('Add at least one charge', 'warning'); return; }
        if (opd && lines.some(l => l.rate <= 0 || l.qty <= 0)) { toast('Enter the procedure price and quantity. Request approved free treatment against the bill if needed.', 'warning'); return; }
        const actionButton = ev.currentTarget;
        busy(actionButton, true, 'Creating');
        try {
          const payload = {
            patient_id: picked.id,
            admission_id:form.bill_type.value==='IP'?activeAdmission?.id:undefined,
            request_key:form.bill_type.value==='IP'?ipRequestKey:undefined,
            encounter_id: +form.encounter_id.value || null,
            doctor_id: +form.doctor_id.value || null,
            bill_type: form.bill_type.value,
            patient_payable:form.bill_type.value==='IP'&&form.patient_payable.checked,
            package_id: pkg?.id,
            items: lines,
            discount:pkg?overallDisc(pkg.price):overallDisc(),
            collect: form.collect.checked,
            discount_reason: (() => { const why = (root.querySelector('[data-new-discount-reason]')?.value || '').trim(); return why && pctOn() ? `${why} (entered in %)` : why; })(),   // the reason stays required: the % note is added only to a typed reason
          };

          const ipCharge = form.bill_type.value === 'IP';
          if (ipCharge) payload.collect = false;   // IP: the charges go on the running bill first, then the payment below is settled on it
          if (form.collect.checked && !ipCharge) {
            const payType = form.querySelector('input[name="pay_type"]:checked')?.value || 'single';
            if (payType === 'due') {
              payload.lines = [{
                mode: 'due',
                amount: currentBillTotal,
                reason: form.full_due_reason.value.trim() || 'Approved due',
              }];
            } else if (payType === 'split') {
              const splitRows = [...splitLinesHost.querySelectorAll('[data-split-row]')].map(r => ({
                mode: r.querySelector('[data-split-mode]').value,
                amount: Math.max(0, +r.querySelector('[data-split-amt]').value || 0),
                reference: r.querySelector('[data-split-ref]').value.trim() || undefined,
                reason: r.querySelector('[data-split-mode]').value === 'due' ? (r.querySelector('[data-split-ref]').value.trim() || 'Approved due balance') : undefined,
              })).filter(r => r.amount > 0);
              const remaining = Math.round((currentBillTotal - splitRows.reduce((sum, line) => sum + line.amount, 0)) * 100) / 100;
              if (remaining > 0) splitRows.push({ mode: 'due', amount: remaining, reason: 'Outstanding balance — credit' });
              payload.lines = splitRows;
            } else {
              const sAmt = Math.max(0, +form.single_amount.value || 0);
              const sMode = form.single_mode.value;
              const sRef = form.single_ref.value.trim();
              const dueReason = form.single_due_reason?.value?.trim();
              if (sAmt < currentBillTotal && sAmt > 0) {
                payload.lines = [
                  { mode: sMode, amount: sAmt, reference: sRef || undefined },
                  { mode: 'due', amount: Math.max(0, currentBillTotal - sAmt), reason: dueReason || 'Balance due' },
                ];
              } else if (sAmt === 0) {
                payload.lines = [{ mode: 'due', amount: currentBillTotal, reason: dueReason || 'Approved due' }];
              } else {
                payload.mode = sMode;
                payload.collect_amount = sAmt;
                payload.reference = sRef || undefined;
              }
            }
          }

          const b = await api.post('/bills', payload);
          let received = 0, settled = null;
          if (ipCharge && form.collect.checked) {
            // the money received now, from the same payment block as an OP bill; whatever is not paid stays due on the IP bill
            const payType = form.querySelector('input[name="pay_type"]:checked')?.value || 'single';
            const payLines = payType === 'single'
              ? [{ mode: form.single_mode.value, amount: Math.max(0, +form.single_amount.value || 0), reference: form.single_ref.value.trim() || undefined }]
              : payType === 'split' ? [...splitLinesHost.querySelectorAll('[data-split-row]')].map(r => ({
                  mode: r.querySelector('[data-split-mode]').value, amount: Math.max(0, +r.querySelector('[data-split-amt]').value || 0),
                  reference: r.querySelector('[data-split-ref]').value.trim() || undefined })).filter(r => r.mode !== 'due') : [];
            const money2 = payLines.filter(l => l.amount > 0).map(l => ({ ...l, amount: Math.round(l.amount * 100) / 100, transaction_id: l.reference }));
            if (money2.length) {
              try {
                // money taken for the charges just added is the payment of those charges, not a deposit; more than they come to is left for the server to name
                const paidNow = money2.reduce((t, l) => t + l.amount, 0);
                const r = await api.post(`/bills/${b.id}/settle`, { request_key: `${ipRequestKey}-pay`, lines: money2, category: b.payer_type || 'self', notes: 'Paid with IP charges',
                  charge_group: ipRequestKey,   // the receipt lists these charges, not the whole running bill
                  ...(paidNow <= currentBillTotal + 0.005 ? { purpose: 'settlement' } : {}) });
                settled = r; received = r.received || money2.reduce((t, l) => t + l.amount, 0);
              } catch (err) { close(); after(); apiError(err, `Charges added to ${b.bill_no}, but the payment was not saved — collect it from the bill`); return; }
            }
          }
          close();
          // money received now: show the bill and receipt to print (not for due / free only)
          const { paidWindow } = await import('../collect.js');
          if (ipCharge && settled && received > 0) { paidWindow(settled.bill, settled, after); return; }
          if (!ipCharge && Number(b.paid) > 0.005) { paidWindow(b, { bill: b, received: Number(b.paid), receipts: (b.payments || []).filter((x) => !x.cancelled), settlements: [] }, after); return; }
          toast(ipCharge ? `${b.bill_no} updated · ${money(currentBillTotal, 2)} added${received ? ` · ${money(received, 2)} received` : ' · left as due'}` : `${b.bill_no} created · ${money(b.total)}`, 'success');
          after();
        } catch (e) { apiError(e, 'Could not create the bill'); busy(actionButton, false); }
      };
    },
  });
}

/**
 * Print a bill. Every bill — reception, pharmacy or in-patient — prints on the same sheet (bill-print.js):
 * every line item, the totals with advance / paid / refunded apart, and every receipt one by one.
 * An in-patient bill prints the whole stay (the emergency bill it came in on included).
 */
export async function printBill(id) {
  const b = await api.get(`/bills/${id}`);
  const { billDoc, stayDoc, showDoc } = await import('../bill-print.js');
  if (b.bill_type === 'IP' && b.admission?.id) {
    try { return showDoc(stayDoc(await api.get(`/ipd/admissions/${b.admission.id}/print-pack`))); } catch { /* no ward access: the bill itself carries every line */ }
  }
  return showDoc(billDoc(b));
}
