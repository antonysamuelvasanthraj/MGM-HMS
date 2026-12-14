import {openSchemePatientPayment} from '../scheme-patient-pay.js';
import { collectBill } from '../collect.js';
import {printBill} from './bills.js';
import { printPatientPrescription } from '../patient-print.js';
/**
 * Pharmacy sales & dispensing (POS).
 *
 * Prescription → available batch/expiry selection → bill/payment → dispensing →
 * stock movement, all in one transaction so stock can never drift from the bill.
 */
import {
  page, eyebrow, liveChip, card, kpiRow, tableCard, live, mountPage, patientPicker,
  apiError, busy, api, qs, state, can, navigate,
  $, $$, esc, bind, toast, modal, renderRows, pill, money, moneyPlain, fmtDate, fmtTime, ago,
  kpi, spinner, emptyState, debounce, printDocument, todayISO, setting, headCount, on,
} from './_kit.js';
import { printReceipt, openNewPatient } from './op-registration.js';
import { confirmDialog, uid } from '../ui.js';
import { showBillingContext } from '../billing-context.js';
import { keyHint, deskKeys, cashGivenHTML, wireCashGiven } from '../desk-aids.js';

const cart = [];
// Inpatients are served from the IP store and charged to their running IP bill;
// everyone else from the OP store on a pharmacy bill.
let ipMode = null;               // { admission_id, ip_no } while serving an inpatient
const store = () => (ipMode ? 'IP' : 'OP');
/** What one unit of a batch is sold for: the price the server bills, and insists on (the selling price, else the MRP). */
// a rate is billed to the paisa and a line is that rate times the quantity (dispense() in server/routes/pharmacy.js): the counter adds up the same way
const paise = (v) => Math.round((+v + Number.EPSILON) * 100) / 100;
const priceOf = (b) => paise(b.selling_price || b.mrp || 0);
const lineAmount = (i) => paise(i.qty * paise(i.rate));
let patient = null;
let admissionLookupFailed=false;
let prescriptionId = null;
let rxPatientId = null;          // whose prescription is loaded: it is unloaded when someone else becomes the customer
let rxCache = [];
// prescription lines the counter's store could not give when the prescription was loaded: { rxId, items: [{ item, where }] }
let waiting = { rxId: null, items: [] };
let cashBox = null;                // the cash-given box of the counter that is open
let holdKey = '';                  // this counter's open bill, as the server knows it (server/counter-holds.js)
let holdSync = () => {};           // tells the server what the bill holds now: those units are kept for it

/** The other stores that hold a medicine, in words: "Central 240 · IP 60". Read from the server's answer (server/stock-where.js). */
const elsewhereText = (w) => (w?.elsewhere || []).map((s) => `${s.location} ${s.qty}`).join(' · ');
/**
 * Under a medicine the counter's store does not hold: the store that holds it, what is already asked for or on its way
 * here, and the button that moves it. `key` names the medicine for the click (data-move / data-move-rx).
 */
function whereLine(w, key) {
  if (!w) return '';
  const here = store(), parts = [];
  // a store that holds some of it is short, not empty; stock on its way here has left its store, but it is not "no stock"
  const kept = w.on_other_bills || 0;   // units of this store on a bill open at another counter: kept for that bill
  parts.push(w.here > 0 ? `<span class="pill-warning">Only ${w.here} ${kept ? 'free ' : ''}in the ${here} store</span>`
    : kept ? `<span class="pill-warning">None free in the ${here} store</span>`
    : w.elsewhere.length || w.on_the_way > 0 ? `<span class="pill-warning">Not in the ${here} store</span>` : '<span class="pill-danger">No stock in any store</span>');
  if (kept) parts.push(`<span><b>${kept}</b> on a bill open at another counter — kept for that bill</span>`);
  if (w.elsewhere.length) parts.push(`<span>In stock at ${w.elsewhere.map((s) => `<b>${esc(s.location)} ${s.qty}</b>`).join(' · ')}</span>`);
  else if (w.here > 0) parts.push('<span>No other store holds it.</span>');
  if (w.transfers) for (const tr of w.transfers) parts.push(tr.on_the_way > 0
    ? `<span>On the way from ${esc(tr.source)}: <b>${tr.on_the_way}</b></span><button type="button" class="btn-secondary btn-xs" data-open-transfer="${tr.id}">${can('inventory.write') ? 'Receive' : 'Open'} ${esc(tr.transfer_no)}</button>`
    : `<span>Asked from ${esc(tr.source)}: <b>${tr.qty}</b> — ${tr.status === 'approved' ? 'approved, not yet issued' : 'waits for approval'}</span><button type="button" class="btn-secondary btn-xs" data-open-transfer="${tr.id}">Open ${esc(tr.transfer_no)}</button>`);
  else {
    if (w.on_the_way > 0) parts.push(`<span>On the way to ${here}: <b>${w.on_the_way}</b> — not yet received</span>`);
    if (w.asked > 0) parts.push(`<span>Asked for ${here}: <b>${w.asked}</b> — not yet moved</span>`);
  }
  if (w.elsewhere.length) parts.push(can('inventory.write') ? `<button type="button" class="btn-primary btn-xs" ${key}>Move to ${here}</button>` : `<span class="text-on-surface-variant">Ask the store to move it to ${here}.</span>`);
  return `<div class="px-3 pb-1.5 text-body-sm flex flex-wrap items-center gap-x-2 gap-y-1">${parts.join('')}</div>`;
}

export async function mount(ctx) {
  const root = mountPage(ctx, layout({workspace:ctx.route==='/billing-desk'}));
  cart.length = 0; patient = null; prescriptionId = null; ipMode = null; admissionLookupFailed=false;
  waiting = { rxId: null, items: [] };
  holdKey = uid(12);
  paintSource(root);

  async function load() {
    if(patient){
      const selectedId=patient.id;
      const latest=await api.get(`/patients/${selectedId}`);
      if(patient?.id===selectedId){patient=latest;showPatient(root);}
    }
    const d = await api.get('/pharmacy/dispense/queue');
    d.rows=(d.rows || []).filter(row=>String(row.created_at || '').slice(0,10)===todayISO());
    d.stats.pending=d.rows.length;
    rxCache = d.rows;
    headCount(root, manualRx() ? `${d.stats.sales_today} sales today` : `${d.stats.pending} prescriptions waiting · ${d.stats.sales_today} sales today`);
    const strip = $('[data-kpis]', root); strip.className = 'flex flex-wrap gap-2';
    strip.innerHTML = [
      // manual dispensing has no e-prescription queue to point at
      manualRx() ? null : { label: 'Prescriptions waiting', value: d.stats.pending },
      { label: 'Sales today', value: d.stats.sales_today },
      { label: 'Revenue today', value: money(d.stats.revenue_today) },
      { label: 'Cart', value: `${cart.length} · ${money(cartTotal())}` },
    ].filter(Boolean).map(miniStat).join('');
    if ($('[data-rx]', root)) renderRows($('[data-rx]', root), d.rows, rxRow, { empty: 'No prescriptions waiting to be dispensed.' });
    // opened from the dashboard queue: load that prescription straight into the cart
    if (ctx.query.rx) { $(`[data-rx] tr[data-id="${+ctx.query.rx}"] [data-load-rx]`, root)?.click(); ctx.query.rx = null; }
  }

  const counter = wireCounter(root, load);
  bind(root, 'click', '[data-print-rx]', (e,b) => {
    const r = rxCache.find(x => x.id === +b.closest('tr').dataset.id);
    if (r) printPatientPrescription(r.patient_id, r.id);
  });
  bind(root, 'click', '[data-load-rx]', async (e, b) => {
    const rx = rxCache.find((x) => x.id === +b.closest('tr').dataset.id);
    if (!rx) return;
    patient = await api.get(`/patients/${rx.patient_id}`);admissionLookupFailed=false;
    $('[data-pharmacy-notes]', root).value = '';
    prescriptionId = rx.id; rxPatientId = rx.patient_id;
    ipMode = rx.admission_id ? { admission_id: rx.admission_id, ip_no: rx.ip_no || 'IP' } : null;
    cart.length = 0;
    counter.storeChanged();   // the entry row and the list were read for the store of the patient before
    const unlinked = [], nostock = [], short = [], substitutes = [], lacking = [];
    for (const item of rx.items) {
      if (!item.medicine_id) { unlinked.push(item.drug); continue; }
      if (item.dispensed_qty >= item.qty) continue;
      const batches = await api.get(`/pharmacy/batches?medicine_id=${item.medicine_id}&location=${store()}&hold_key=${holdKey}`);
      if (!batches.length) {
        const { rows: alts } = await api.get(`/pharmacy/medicines/${item.medicine_id}/alternatives${qs({ location: store() })}`).catch(() => ({ rows: [] }));
        if (alts.length) substitutes.push({ item, alts }); else nostock.push(item.medicine_name || item.drug);
        lacking.push(item);
        continue;
      }
      const wanted = Math.max(1, Math.round(item.qty - (item.dispensed_qty || 0))), need = takeForRx(item, batches);
      if (need > 0) { short.push(`${item.medicine_name || item.drug} — ${wanted - need} of ${wanted} in stock`); lacking.push(item); }
    }
    // what this store could not give is kept under the search box with the store that holds it, so it can be moved here
    const where = lacking.length ? await api.get(`/pharmacy/stock-where${qs({ location: store(), ids: lacking.map((i) => i.medicine_id).join(','), hold_key: holdKey })}`).catch(() => ({})) : {};
    waiting = { rxId: rx.id, items: lacking.map((item) => ({ item, where: where[item.medicine_id] || null })) };
    for (const s of substitutes) s.where = where[s.item.medicine_id] || null;   // the prescribed brand may sit in another store
    paintCart(root);
    showPatient(root);
    if (substitutes.length) counter.offerSubstitutes(substitutes);
    toast(`${cart.length} line(s) loaded${ipMode ? ' — inpatient: IP store, charged to the IP bill' : ''}`, cart.length ? 'success' : 'warning', {
      title: [unlinked.length && `Not in the medicine master: ${unlinked.join(', ')} — print for outside purchase; substitutions require doctor approval`,
        nostock.length && `Not in the ${store()} store: ${nostock.join(', ')} — shown under the search box with the store that holds it`,
        short.length && `Part stock — the rest stays pending on the prescription: ${short.join('; ')}`].filter(Boolean).join(' · ') || undefined,
      timeout: unlinked.length || nostock.length || short.length ? 10000 : 4200,
    });
    load();
  });

  const stop = live({ topics: ['pharmacy', 'clinical', 'billing', 'insurance', 'ipd'], events: ['prescription.saved', 'pharmacy.dispensed', 'stock.changed'], load });
  // stock that arrives while a bill is open — a transfer approved or received at another desk — is shown at once: the entry row,
  // the open list and the waiting prescription lines are read again; nothing typed is touched and the bill never changes by itself
  const off = on(['counter.hold', 'transfer.updated', 'stock.changed', 'pharmacy.dispensed', 'sales_return.created', 'purchase.received', 'purchase.verified', 'indent.dispensed'],
    debounce(() => { if (root.isConnected) counter.follow(); }, 400));
  const dispose = () => { off(); stop(); counter.offKeys(); counter.offHold(); };
  dispose.ready = stop.ready;   // the billing desk and the router wait for the first load
  return dispose;
}

const cartTotal = () => paise(cart.reduce((s, i) => s + lineAmount(i), 0));
/**
 * Put a prescription line on the bill from the batches the counter's store holds: earliest expiry first, never more than a
 * batch holds, never more than is still to be given — after what is on the bill for that line already, so a second run adds
 * nothing twice. `as` ({ id, name }) is a same-generic brand given in place of the prescribed one; `batches` are then its own.
 * Returns what the store could not give — it stays pending on the prescription.
 */
function takeForRx(item, batches, as = null) {
  const medicine = as?.id ?? item.medicine_id, name = as ? `${as.name} (for ${item.medicine_name || item.drug})` : item.medicine_name || item.drug;
  const onBill = cart.filter((l) => l.prescription_item_id === item.id).reduce((s, l) => s + l.qty, 0);
  let need = Math.max(1, Math.round(item.qty - (item.dispensed_qty || 0))) - onBill;
  for (const batch of batches) {
    if (need <= 0) break;
    const used = cart.filter((l) => l.batch_id === batch.id).reduce((s, l) => s + l.qty, 0);
    const take = Math.min(need, Math.floor(batch.qty) - used);
    if (take <= 0) continue;
    // more of a batch already on the bill for this line (stock was moved here since): the same bill line grows
    const same = cart.find((l) => l.batch_id === batch.id && l.prescription_item_id === item.id && l.medicine_id === medicine);
    if (same) { same.qty += take; same.stock = batch.qty; }
    else cart.push({
      medicine_id: medicine, name, qty: take,
      rate: priceOf(batch), batch_id: batch.id, batch_no: batch.batch_no || '—', expiry: batch.expiry, stock: batch.qty,
      prescription_item_id: item.id,
    });
    need -= take;
  }
  return Math.max(0, need);
}
/** Settings → Department workflow → Pharmacy: manual dispensing from the paper prescription. */
const manualRx = () => setting('workflow_pharmacy', 'eprescription') === 'manual';            // queue hidden
const paperRx = () => ['manual', 'both'].includes(setting('workflow_pharmacy', 'eprescription')); // paper fields shown

function layout({workspace=false}={}) {
  return page({
    wide: true,
    eyebrow: `${eyebrow('Pharmacy counter', 'local_pharmacy')} ${liveChip()}`,
    title: 'Pharmacy Sales & Dispensing',
    subtitle: 'Sell and dispense medicines.',
    actions: workspace?'<a href="/reports?report=pharmacy_patient_register" class="btn-secondary">Sales register</a>':`<a href="/stock" class="btn-secondary"><span class="material-symbols-outlined text-[18px]">inventory_2</span> Stock</a>
      <a href="/bills?type=PHARM" class="btn-secondary">Completed bills / reprint</a><a href="/reports?report=pharmacy_patient_register" class="btn-secondary">Sales register</a>
      <a href="/medicines" class="btn-secondary"><span class="material-symbols-outlined text-[18px]">pill</span> Medicine master</a>`,
    body: `
      ${kpiRow([], 4)}
      <div class="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_340px] gap-3 items-start">
        <div class="space-y-3 min-w-0 xl:col-start-1">
          ${card({
            title: 'Create sales order', subtitle: 'Customer and doctor, then the medicines, then payment.',
            body: `<div class="grid grid-cols-1 md:grid-cols-[300px_1fr] xl:grid-cols-1 2xl:grid-cols-[300px_1fr] gap-3"><div><label class="field-label">Customer * ${keyHint('F3')}</label><div class="flex flex-wrap items-center gap-x-2 gap-y-1"><div class="flex-1 min-w-[220px] max-w-md 2xl:max-w-none 2xl:basis-full" data-picker></div><button type="button" class="btn-ghost btn-xs" data-quick-reg><span class="material-symbols-outlined text-[15px]">person_add</span> New patient</button></div></div>
              <div>
                <label class="field-label">Order items — add medicine ${keyHint('F2')}</label>
                <div class="flex gap-2 items-start">
                  <div class="relative flex-1">
                    <input class="field" data-msearch placeholder="Search medicine (name, generic, code or HSN) — pick it, then enter the quantity" autocomplete="off">
                    <div class="hidden absolute left-0 right-0 top-11 z-30 card shadow-md max-h-80 overflow-y-auto" data-mlist></div>
                  </div>
                  <input class="field text-center" style="width:90px" type="number" min="1" placeholder="Qty" data-newqty aria-label="Quantity">
                  <button type="button" class="btn-primary" data-addline><span class="material-symbols-outlined text-[18px]">add</span> Add line</button>
                </div>
                <div class="mt-1.5 flex flex-wrap items-center gap-x-5 gap-y-1 text-body-md" data-linepreview aria-live="polite"><span class="text-on-surface-variant">Unit price, quantity and line total show here as you enter a line.</span></div>
              </div>
              
            </div>
            <div class="mt-2 hidden rounded border border-outline-variant" data-waiting role="status" aria-live="polite"></div>
            <div class="mt-2 text-body-sm" data-stock-source></div><div class="mt-2 text-body-sm text-on-surface-variant" data-pat-name>No patient selected — a walk-in sale still needs a patient record.</div>
            ${paperRx() ? `<div class="grid grid-cols-1 md:grid-cols-2 gap-3 mt-3 pt-3 border-t border-outline-variant">
              <div><label class="field-label">Paper prescription by</label><select class="field" data-rx-doctor><option value="">— outside doctor / OTC —</option>${(state.meta?.doctors || []).filter((d) => d.role === 'doctor').map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('')}</select></div>
              <div><label class="field-label">Prescription reference / outside doctor</label><input class="field" data-rx-note placeholder="e.g. Rx dated today, Dr. K. Rao"></div></div>` : ''}`,
          })}
          <section class="card">
            <header class="px-4 h-12 flex items-center justify-between border-b border-outline-variant">
              <h2 class="panel-title">Bill</h2>
              <div class="flex gap-1"><button class="btn-ghost btn-xs" data-held>Held bills</button><button class="btn-ghost btn-xs" data-hold>Hold ${keyHint('F8')}</button><button class="btn-ghost btn-xs" data-cancel-bill title="Discard this unsaved bill. Nothing is billed or stock-moved." ${cart.length||patient?"":"disabled"}>Cancel bill</button><button class="btn-ghost btn-xs" data-clear>New bill</button></div>
            </header>
            <div class="max-h-[46vh] overflow-y-auto" data-cart></div>
          </section>
        </div>

        <aside class="card xl:sticky xl:top-[4.5rem] xl:col-start-2 xl:row-start-1 ${manualRx() ? '' : 'xl:row-span-2'}" aria-label="Bill total and payment">
          <div class="p-4 space-y-2.5">
            <div class="flex items-center justify-between text-body-lg">
              <span class="text-on-surface-variant">Sub-total</span><span class="font-data-mono" data-sub>₹0</span></div>
            <p class="text-body-sm text-on-surface-variant">Medicines are billed at the selling price. Pharmacy discounts are disabled.</p>
            <div class="flex items-center justify-between pt-2 border-t border-outline-variant">
              <span class="font-title-md text-title-md">Bill value</span>
              <span class="font-headline-lg text-headline-lg text-primary" data-total>₹0</span></div>
            <h3 class="panel-title pt-1">Payment details ${keyHint('F4')}</h3>
            <div class="grid grid-cols-3 gap-2 pt-1" data-modes>
              ${[['cash', 'Cash', 'payments'], ['upi', 'UPI', 'qr_code_2'], ['card', 'Card', 'credit_card']]
                .map(([v, l, i], idx) => `<button type="button" data-v="${v}" aria-pressed="${idx === 0}"
                  class="flex items-center justify-center gap-1.5 h-9 rounded border ${idx === 0 ? 'border-primary bg-primary-fixed text-primary' : 'border-outline-variant text-on-surface-variant hover:bg-surface-container-low'}">
                  <span class="material-symbols-outlined text-[16px]">${i}</span>
                  <span class="font-label-md text-label-md">${l}</span></button>`).join('')}
            </div>
            <p class="text-body-sm text-info hidden" data-collection-note></p>
            ${cashGivenHTML()}
            <button class="btn-primary w-full !h-11" data-dispense>
              <span class="material-symbols-outlined text-[18px]">medication</span> Dispense & bill ${keyHint('F9')}</button>
            <div><label class="field-label">Pharmacy notes</label><textarea class="field" rows="2" data-pharmacy-notes placeholder="Instructions or issue notes — saved with the bill"></textarea></div>
          </div>
        </aside>
        ${manualRx() ? '' : `<div class="min-w-0 xl:col-start-1">${tableCard({
          title: 'Prescriptions waiting', maxHeight: '38vh', id: 'rxq',
          columns: [{ label: 'Patient' }, { label: 'Doctor' }, { label: 'Items' }, { label: 'Status' }, { label: 'Raised' }, { label: '', width: '120px' }],
        }).replace('data-rows', 'data-rx')}</div>`}
      </div>`,
  });
}

function rxRow(r) {
  const short = r.items.filter((i) => i.stock !== null && i.stock < (i.qty || 0)).length;
  return `
    <td><div class="font-label-lg text-label-lg">${esc(r.patient_name)}</div>
      <div class="font-data-mono text-label-sm text-on-surface-variant">${esc(r.uhid)}${r.token_no ? ` · Tok ${r.token_no}` : ''}</div></td>
    <td class="text-body-md">${esc(r.doctor_name || '—')}</td>
    <td><span class="font-data-mono">${r.done_count}/${r.item_count}</span>
      ${short ? `<span class="pill-warning pill-dot">${short} short</span>` : ''}</td>
    <td><span class="pill-neutral">${esc(r.admission_id ? 'IPD' : r.encounter_kind === 'EMG' ? 'ER' : 'OPD')}</span>
      <span class="pill-info">${esc(({self:'Self-pay',credit:'Credit · due',insurance:'Insurance / TPA',aarogyasri:'Aarogyasri',corporate:'Corporate',trust:'Trust',free:'Free'})[r.payer_type] || r.payer_type || 'Self-pay')}</span>
      <div>${r.status === 'partial' ? '<span class="pill-warning">Partially dispensed</span>' : pill(r.status)}</div></td>
    <td class="text-body-sm">${ago(r.created_at)}</td>
    <td class="text-right"><button class="btn-secondary btn-xs" data-print-rx>Print prescription</button> <button class="btn-primary btn-xs" data-load-rx>Load</button></td>`;
}

function wireCounter(root, reload) {
  // patient
  // quick registration: the new (or existing) patient is picked straight away, no codes to type
  const pickPatient = async (p) => {
    $('[data-pharmacy-notes]', root).value = '';
    patient = p; ipMode = null; admissionLookupFailed = false;
    const input = $('[data-pp-input]', root); if (input) input.value = `${p.name} — ${p.uhid}`;
    storeChanged();
    unloadRxFor(p);
    showPatient(root); paintCart(root);
    setTimeout(() => $('[data-msearch]', root)?.focus(), 80);   // customer chosen: the cursor goes to the medicine box
  };
  $('[data-quick-reg]', root).onclick = () => openNewPatient(async (p) => pickPatient(await api.get(`/patients/${p.id}`)));
  patientPicker($('[data-picker]', root), async (p) => {
    $('[data-pharmacy-notes]', root).value = '';
    patient = p;
    unloadRxFor(p);
    ipMode = null;
    admissionLookupFailed=true;
    try {
      const adm = (await api.get(`/ipd/admissions${qs({ q: p.uhid })}`)).rows.find((a) => a.patient_id === p.id && a.status !== 'discharged');
      if(patient?.id!==p.id)return;
      if (adm) ipMode = { admission_id: adm.id, ip_no: adm.ip_no };
      admissionLookupFailed=false;
    } catch(error) { if(patient?.id!==p.id)return;apiError(error,'Could not verify OP / IP stock source. Select the patient again.'); }
    if (!admissionLookupFailed) storeChanged();   // also the other way: a bill of IP batches cannot be sold to a walk-in from OP
    if (cart.length && ipMode) { cart.length = 0; paintCart(root); toast('Cart cleared — this patient is admitted, so medicines come from the IP store', 'info'); }
    showPatient(root);
    setTimeout(() => $('[data-msearch]', root)?.focus(), 80);   // customer chosen: the cursor goes to the medicine box
  }, { placeholder: 'UHID, name or mobile — any patient', autofocus: manualRx() });   // paper counter opens with the cursor in Customer; with e-prescriptions the waiting list must keep updating, so nothing is focused
  root.addEventListener('change', (e) => {
    if (!e.target.matches('[data-ipmode]')) return;
    if (cart.length) { cart.length = 0; paintCart(root); }
    ipMode = JSON.parse(e.target.dataset.ipmode);
    storeChanged();
    e.target.checked = true;
    showPatient(root, JSON.parse(e.target.dataset.ipmode));
  });

  // medicine search
  const input = $('[data-msearch]', root);
  const list = $('[data-mlist]', root);
  // what can be pressed in the list: a medicine in stock here, a move from another store, a transfer already raised
  const STEPS = '[data-m]:not([disabled]), [data-move], [data-open-transfer]';
  const whereOf = new Map();   // medicine id → where it sits, as the last search read it
  let asked = 0;               // the search last sent: an older answer, or one read for another store, is dropped
  const search = debounce(async () => {
    const q = input.value.trim();
    if (q.length < 2) { asked++; list.classList.add('hidden'); return; }
    const mine = ++asked, at = store();
    // every medicine comes with the other stores that hold it: what this store lacks is moved here from the list
    const { rows } = await api.get(`/pharmacy/medicines${qs({ q, limit: 20, active: 1, location: at, where: 1, hold_key: holdKey })}`);
    if (mine !== asked || at !== store()) return;
    for (const m of rows) { m.stock = m.location_stock; whereOf.set(m.id, m.where); }
    list.innerHTML = rows.length ? rows.map((m) => `<div class="border-b border-outline-variant/60 last:border-0">
      <button type="button" class="w-full text-left px-3 py-2 hover:bg-surface-container-low
        ${m.stock <= 0 ? 'opacity-50' : ''}" data-m="${m.id}" data-main ${m.stock <= 0 ? 'disabled' : ''}>
        <div class="flex items-center justify-between gap-2">
          <span class="font-label-lg text-label-lg truncate">${esc(m.name)}${['H', 'H1', 'X'].includes(String(m.schedule || '').toUpperCase()) ? ` <span class="pill-warning" title="Prescription required">Sch ${esc(m.schedule)} · Rx</span>` : ''}</span>
          <span class="font-data-mono text-body-sm" title="Price of the batch that will be dispensed (first expiry)">${money(m.next_price ?? m.mrp ?? 0, 2)}</span></div>
        <div class="text-body-sm text-on-surface-variant">${esc(m.generic || '')} · ${esc(m.form || '')} ·
          ${store()} stock <span class="${m.stock <= m.reorder_level ? 'text-danger font-semibold' : ''}">${m.stock}${m.stock > 0 && m.stock <= m.reorder_level ? ' (low)' : ''}</span>${m.stock > 0 && m.on_other_bills ? ` · ${m.on_other_bills} more on another open bill` : ''}
          ${m.next_expiry ? ` · exp ${fmtDate(m.next_expiry)}` : ''}${m.stock > 0 && elsewhereText(m.where) ? ` · also in ${esc(elsewhereText(m.where))}` : ''}</div>
      </button>${m.stock <= 0 ? `${whereLine(m.where, `data-move="${m.id}"`)}<div class="px-3 pb-2 text-body-sm" data-alt-for="${m.id}"></div>` : ''}</div>`).join('') : `<div class="px-3 py-3 text-body-md text-on-surface-variant">No medicine matches “${esc(q)}”.</div>`;
    list.classList.remove('hidden');
    // out of stock here: offer brands with the same composition that are on the shelf
    for (const m of rows.filter((x) => x.stock <= 0).slice(0, 5)) {
      api.get(`/pharmacy/medicines/${m.id}/alternatives${qs({ location: at })}`).then(({ rows: alts }) => {
        const host = list.querySelector(`[data-alt-for="${m.id}"]`);
        if (!host || mine !== asked || at !== store()) return;
        host.innerHTML = alts.length
          ? `<span class="text-on-surface-variant">Same generic in stock:</span> ${alts.slice(0, 4).map((x) => `<button type="button" class="pill-success !cursor-pointer" data-m="${x.id}" title="${esc(x.generic || '')} · ${esc(x.form || '')}">${esc(x.name)} · ${x.location_stock} · ${money(x.next_price ?? 0, 2)}</button>`).join(' ')}`
          : '<span class="text-on-surface-variant">No same-generic brand in stock here.</span>';
      }).catch(() => {});
    }
  }, 220);
  input.addEventListener('input', search);
  input.addEventListener('blur', () => setTimeout(() => { if (!list.contains(document.activeElement)) list.classList.add('hidden'); }, 180));
  list.addEventListener('focusout', () => setTimeout(() => { if (!list.contains(document.activeElement) && document.activeElement !== input) list.classList.add('hidden'); }, 180));
  // keyboard and barcode scanner: Enter takes the first in-stock match — never a same-generic brand, which is offered and
  // chosen, not slipped in for a scanned brand that is out of stock; ↓ moves into the list
  input.addEventListener('keydown', (e) => {
    const first = () => list.querySelector('[data-main]:not([disabled])');
    const firstStep = () => list.querySelector(STEPS);   // nothing in stock here: the arrow still reaches "Move to …"
    if (e.key === 'Escape') { list.classList.add('hidden'); return; }
    if (e.key === 'ArrowDown' && firstStep()) { e.preventDefault(); list.classList.remove('hidden'); (first() || firstStep()).focus(); }
    if (e.key !== 'Enter' || input.value.trim().length < 2) return;
    e.preventDefault();
    let tries = 0;  // a scanner types faster than the search: wait for the results of this text
    const pick = () => {
      const b = !list.classList.contains('hidden') && first();
      if (b) b.click(); else if (++tries < 10) setTimeout(pick, 120);
      // every match is out of stock here: say so instead of doing nothing
      else if (!list.classList.contains('hidden') && list.querySelector('[data-m][disabled]')) toast(`Nothing matching “${input.value.trim()}” is free to give in the ${store()} store — the list shows where it sits`, 'warning', { title: `Nothing to give from the ${store()} store`, timeout: 6000 });
    };
    pick();
  });
  list.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); document.activeElement?.closest(STEPS)?.click(); return; }
    if (e.key === 'Escape') { e.preventDefault(); list.classList.add('hidden'); input.focus(); return; }
    if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    const all = [...list.querySelectorAll(STEPS)], i = all.indexOf(document.activeElement);
    e.preventDefault();
    (all[i + (e.key === 'ArrowDown' ? 1 : -1)] || (e.key === 'ArrowUp' ? input : all[i]))?.focus();
  });
  // the prescribed brand is out of stock: the pharmacist may give an equivalent (same composition and form)
  function offerSubstitutes(subs) {
    modal({
      title: 'Prescribed brand out of stock', subtitle: `Same-generic brands in the ${store()} store`, size: 'md',
      body: subs.map(({ item, alts, where }, i) => `<div class="mb-3"><div class="font-label-lg">${esc(item.medicine_name || item.drug)} × ${Math.max(1, Math.round(item.qty - (item.dispensed_qty || 0)))}</div>
        <div class="text-body-sm text-on-surface-variant mb-1">${esc(alts[0].generic || '')} · ${esc(alts[0].form || '')}</div>
        ${elsewhereText(where) ? `<div class="text-body-sm mb-1">The prescribed brand is in stock at <b>${esc(elsewhereText(where))}</b> — choose “Do not substitute” to move it to ${store()} from the line under the search box.</div>` : ''}
        ${alts.map((x, j) => `<label class="flex items-center gap-2 py-1"><input type="radio" name="sub${i}" value="${x.id}" ${j === 0 ? 'checked' : ''}>
          <span class="flex-1">${esc(x.name)}${x.manufacturer ? ` <span class="text-body-sm text-on-surface-variant">${esc(x.manufacturer)}</span>` : ''}</span>
          <span class="font-data-mono text-body-sm">${x.location_stock} in stock · ${money(x.next_price ?? 0, 2)}</span></label>`).join('')}
        <label class="flex items-center gap-2 py-1 text-on-surface-variant"><input type="radio" name="sub${i}" value=""> Do not substitute (leave pending)</label></div>`).join(''),
      footer: '<button class="btn-secondary" data-close>Skip</button><button class="btn-primary" data-add-subs>Add substitutes</button>',
      onMount(el, close) {
        const add = el.querySelector('[data-add-subs]');
        add.onclick = async () => {
          if (add.disabled) return;   // a second press while the first is read adds nothing twice
          busy(add, true);
          try {
            const chosen = subs.map(({ item }, i) => ({ item, id: +el.querySelector(`[name="sub${i}"]:checked`)?.value })).filter((c) => c.id);
            const at = store(), rx = prescriptionId, before = cart.length;
            const read = await Promise.all(chosen.map((c) => Promise.all([api.get(`/pharmacy/batches?medicine_id=${c.id}&location=${at}&hold_key=${holdKey}`), api.get(`/pharmacy/medicines/${c.id}`)])));
            if (rx !== prescriptionId || at !== store()) { close(); return; }   // another prescription or patient meanwhile
            // nothing is awaited from here on: every line joins the bill together, after what the bill holds for it already
            chosen.forEach((c, i) => takeForRx(c.item, read[i][0], read[i][1]));
            close(); paintCart(root);
            if (cart.length > before) toast('Substitutes added — the bill notes which brand each replaces', 'success');
            else if (chosen.length) toast(`The ${at} store holds no more of the chosen brands now — nothing was added`, 'warning');
          } catch (error) { apiError(error, 'Could not add the substitutes'); busy(add, false); }
        };
      },
    });
  }

  // mousedown keeps focus in the search box (so the list stays open); click also comes from Enter and scanners
  list.addEventListener('mousedown', (e) => { if (e.target.closest('[data-m], [data-move], [data-open-transfer]')) e.preventDefault(); });
  const readWhere = async (ids) => api.get(`/pharmacy/stock-where${qs({ location: store(), ids: [].concat(ids).join(','), hold_key: holdKey })}`);
  /**
   * Stock that sits in another store is moved to this counter's store in the transfer window, opened here over the bill:
   * nothing typed on the bill is lost. Central sends first, as it does everywhere; the window lets another store be chosen.
   */
  /** The store to ask: Central when it covers what is needed, else a store that does, else the one that holds most. */
  const pickSource = (elsewhere, need) => elsewhere.find((s) => s.location === 'Central' && s.qty >= need)
    || elsewhere.find((s) => s.qty >= need) || [...elsewhere].sort((a, b) => b.qty - a.qty)[0];
  async function moveHere(id, qty = 0) {
    try {
      // read now, not as the list last showed it: another counter may have taken the stock since
      const from = pickSource((await readWhere(id))[id]?.elsewhere || [], Math.max(1, qty));
      if (!from) { toast('No other store holds this medicine now', 'warning'); return; }
      const { newTransfer } = await import('./stock-transfers.js');
      list.classList.add('hidden'); backToEntry();
      // with the steps apart (Settings → Pharmacy & stock) a request opens, so its next step is at hand; it closes itself once received
      await newTransfer((t) => afterMove({ moved: t }), { source: from.location, destination: store(), lines: [{ medicine_id: id, qty: qty ? Math.min(qty, Math.floor(from.qty)) : 0 }],
        reason: `Needed at the ${store()} counter`, openAfter: setting('transfer_one_step', '1') === '0', closeWhenReceived: true });
    } catch (error) { apiError(error, 'Could not open the transfer window'); }
  }
  async function openMove(transferId) {
    try { const { openTransfer } = await import('./stock-transfers.js'); list.classList.add('hidden'); backToEntry(); await openTransfer(transferId, (t) => afterMove({ moved: t }), { closeWhenReceived: true }); }
    catch (error) { apiError(error, 'Could not open the transfer'); }
  }
  /**
   * A window opened over the bill gives the cursor back to where the next thing is typed: the button that was pressed is
   * often painted away meanwhile (the list is hidden, the waiting lines are drawn again), and a cursor left on it is nowhere.
   */
  function backToEntry() {
    const box = pending ? $('[data-newqty]', root) : input;
    if (box && document.activeElement !== box) box.focus({ preventScroll: true });
  }
  /**
   * A loaded prescription belongs to its patient. When someone else becomes the customer it is unloaded: its lines leave the
   * bill and its waiting lines go — they cannot be sold to another person (the server refuses it). Lines added by hand stay.
   */
  function unloadRxFor(p) {
    if (!prescriptionId || rxPatientId === p.id) return;
    const before = cart.length, waited = waiting.rxId === prescriptionId && waiting.items.length;
    for (let i = cart.length - 1; i >= 0; i--) if (cart[i].prescription_item_id) cart.splice(i, 1);
    const gone = before - cart.length;
    prescriptionId = null; rxPatientId = null; waiting = { rxId: null, items: [] };
    paintCart(root);
    if (gone || waited) toast(`The prescription loaded before was for another patient${gone ? ` — its ${gone} line${gone > 1 ? 's are' : ' is'} taken off the bill` : ''}.${cart.length ? ' The lines added by hand stay.' : ''}`, 'info', { title: 'Prescription unloaded', timeout: 7000 });
  }
  /**
   * The bill, the entry row and the list are read for one store. When the next patient is served from the other store
   * (admitted: IP; everyone else: OP) nothing of the first may stay — its batches cannot be sold from the second.
   */
  let servedFrom = store();
  function storeChanged() {
    if (store() === servedFrom) return;
    servedFrom = store();
    pending = null; whereOf.clear(); asked++; list.classList.add('hidden'); input.value = ''; $('[data-newqty]', root).value = ''; preview();
    waiting = { rxId: null, items: [] };
    if (cart.length) { cart.length = 0; toast(`Cart cleared — this patient is ${ipMode ? 'admitted' : 'not admitted'}, so medicines come from the ${store()} store`, 'info'); }
    paintCart(root);
  }
  /**
   * Stock has moved, or a request was raised: read again what the entry row, the search list and the waiting prescription
   * lines show. The bill changes by itself in one case only: the pharmacist's own move has just brought a medicine into this
   * store (`moved`: that transfer, received here) and the prescription waits for that medicine — that line joins the bill.
   * Every other waiting line is only read again, so a line the pharmacist lowered or took off is never grown or put back; a
   * line the store can now give offers "Add to the bill". When the stock came by someone else's act (quiet — a realtime
   * event) nothing typed is touched and the cursor stays where it is.
   */
  async function afterMove({ quiet = false, moved = null } = {}) {
    try {
      const at = store();
      const brought = !quiet && moved?.status === 'received' && moved.destination === at ? new Set((moved.lines || []).map((l) => l.medicine_id)) : new Set();
      if (pending) {
        const id = pending.m.id, [batches, where] = await Promise.all([api.get(`/pharmacy/batches?medicine_id=${id}&location=${at}&hold_key=${holdKey}`), readWhere(id)]);
        if (pending?.m.id === id && at === store()) { pending.batches = batches; pending.where = where[id]; preview(); }
      } else if (input.value.trim().length >= 2 && (!quiet || (document.activeElement === input && !list.classList.contains('hidden')))) { search(); if (!quiet) input.focus(); }
      const rx = waiting.rxId;
      if (!waiting.items.length || rx !== prescriptionId) return;
      const mine = waiting.items.filter((x) => brought.has(x.item.medicine_id));
      const [where, ...read] = await Promise.all([readWhere(waiting.items.map((x) => x.item.medicine_id)),
        ...mine.map((x) => api.get(`/pharmacy/batches?medicine_id=${x.item.medicine_id}&location=${at}&hold_key=${holdKey}`))]);
      if (waiting.rxId !== rx || prescriptionId !== rx || at !== store()) return;   // another prescription or patient meanwhile
      // nothing is awaited from here on: the bill and the waiting lines change together, and what changed is painted at once
      const added = [];
      mine.forEach((x, i) => {
        if (!waiting.items.includes(x)) return;
        const before = stillNeeded(x.item), need = before > 0 && read[i].length ? takeForRx(x.item, read[i]) : before;
        if (before > need) added.push(`${before - need} of ${x.item.medicine_name || x.item.drug}`);
      });
      // a line given in full stays in the list, unseen: taken off the bill later, it waits again
      waiting = { rxId: rx, items: waiting.items.map((x) => ({ item: x.item, where: where[x.item.medicine_id] || x.where })) };
      if (added.length) { paintCart(root); toast(`Added to the bill from the ${at} store: ${added.join(', ')}`, 'success'); } else paintWaiting(root);
    } catch (error) { if (!quiet) apiError(error, 'Could not read the stock again'); }
  }
  const stillNeeded = (item) => Math.max(1, Math.round(item.qty - (item.dispensed_qty || 0))) - cart.filter((l) => l.prescription_item_id === item.id).reduce((s, l) => s + l.qty, 0);
  bind(root, 'click', '[data-move-rx]', (e, b) => {
    const x = waiting.items[+b.dataset.moveRx];
    if (x) moveHere(x.item.medicine_id, Math.max(1, stillNeeded(x.item)));   // asked for what the prescription still needs, after what is on the bill
  });
  // stock for a waiting line arrived by someone else's act: the pharmacist puts it on the bill
  bind(root, 'click', '[data-take-rx]', async (e, b) => {
    const x = waiting.items[+b.dataset.takeRx], rx = waiting.rxId, at = store();
    if (!x || rx !== prescriptionId) return;
    try {
      const batches = await api.get(`/pharmacy/batches?medicine_id=${x.item.medicine_id}&location=${at}&hold_key=${holdKey}`);
      if (waiting.rxId !== rx || prescriptionId !== rx || at !== store() || !waiting.items.includes(x)) return;
      const before = stillNeeded(x.item), need = before > 0 && batches.length ? takeForRx(x.item, batches) : before;
      paintCart(root);   // at once: what is on the bill is on the screen
      toast(before > need ? `${before - need} of ${x.item.medicine_name || x.item.drug} added to the bill${need > 0 ? ` — ${need} more needed` : ''}` : `The ${at} store holds no more of ${x.item.medicine_name || x.item.drug} now`, before > need ? 'success' : 'warning');
      if (need > 0) {
        // the store gave less than was shown: say again where the rest sits
        const w = (await readWhere(x.item.medicine_id).catch(() => ({})))[x.item.medicine_id];
        if (w && waiting.rxId === rx && waiting.items.includes(x)) { x.where = w; paintWaiting(root); }
      }
    } catch (error) { apiError(error, 'Could not read the stock again'); }
  });
  bind(root, 'click', '[data-waiting] [data-open-transfer]', (e, b) => openMove(+b.dataset.openTransfer));
  bind(root, 'click', '[data-move-pending]', () => {
    if (!pending) return;
    // what the quantity typed needs beyond every batch this store holds
    const typed = Math.max(0, Math.floor(+$('[data-newqty]', root).value || 0)), here = pending.batches.reduce((s, x) => s + freeOf(x), 0);
    moveHere(pending.m.id, Math.max(0, typed - here));
  });
  list.addEventListener('click', async (e) => {
    const move = e.target.closest('[data-move]'), transfer = e.target.closest('[data-open-transfer]');
    if (move) { moveHere(+move.dataset.move); return; }
    if (transfer) { openMove(+transfer.dataset.openTransfer); return; }
    const b = e.target.closest('[data-m]');
    if (!b) return;
    const batches = await api.get(`/pharmacy/batches?medicine_id=${b.dataset.m}&location=${store()}&hold_key=${holdKey}`);
    if (!batches.length) {
      // a brand offered from the "same generic" line may have sold out meanwhile: say where it is now
      const w = (await readWhere(b.dataset.m).catch(() => ({})))[b.dataset.m];
      toast(`${w?.on_other_bills ? `Nothing left to give in the ${store()} store: ${w.on_other_bills} on a bill open at another counter, kept for that bill` : `No sellable batch in the ${store()} store`}${elsewhereText(w) ? ` — in stock at ${elsewhereText(w)}` : ''}`, 'warning'); search(); return;
    }
    const m = await api.get(`/pharmacy/medicines/${b.dataset.m}`);
    if(patient){
      try{
        const check=await api.get(`/pharmacy/allergy-check?patient_id=${patient.id}&medicine_id=${m.id}`);
        if(check.conflicts.length){pending=null;preview();toast(`ALLERGY — cannot dispense: ${check.conflicts.map(c=>`${c.medicine}: ${c.allergy}`).join('; ')}`,'danger');return;}
      }catch(error){pending=null;preview();apiError(error,'Could not verify medicine allergies');return;}
    }
    // the chosen medicine waits in the entry row until a quantity is typed; Enter or Add line puts it in the bill
    pending = { m, batches, where: whereOf.get(m.id) || (await readWhere(m.id).catch(() => ({})))[m.id] || null };
    input.value = m.name; list.classList.add('hidden');
    preview();
    const quantity=$('[data-newqty]', root);
    quantity.focus();quantity.select();
  });
  /** Units of a batch on this bill (but for one line), and what the batch can still give this bill. */
  const onBill = (batchId, except = null) => cart.reduce((t, l) => t + (l.batch_id === batchId && l !== except ? l.qty : 0), 0);
  const freeOf = (batch) => Math.max(0, Math.floor(Number(batch.qty) || 0) - onBill(batch.id));
  /**
   * What is on the bill is kept for it. The server is told each time the bill changes, and once a minute while it is open; it
   * answers what each batch can give this bill after the open bills of the other counters. A batch that gives less than the
   * bill holds — another counter put it on a bill first, or the stock has gone — brings its lines down at once, and says why.
   */
  let holdSent = '', holdTurn = 0, holdChanged = Date.now();
  async function sendHold({ again = false } = {}) {
    const by = new Map();
    for (const l of cart) if (l.batch_id) by.set(l.batch_id, (by.get(l.batch_id) || 0) + l.qty);
    const at = store(), lines = [...by].map(([batch_id, qty]) => ({ batch_id, qty })), sig = lines.length ? `${at}|${lines.map((l) => `${l.batch_id}:${l.qty}`).join(',')}` : '';
    if (sig === holdSent && !(again && sig)) return;
    if (sig !== holdSent) holdChanged = Date.now();   // the bill was touched: the time it may wait untouched starts again
    holdSent = sig;
    const turn = ++holdTurn;
    try {
      const r = await api.put('/pharmacy/counter-hold', { key: holdKey, location: at, lines, idle_seconds: Math.round((Date.now() - holdChanged) / 1000) });
      if (turn !== holdTurn || at !== store()) return;   // the bill changed again meanwhile: the answer to that is the one read
      const cut = [];
      let stale = false;
      for (const a of r.lines || []) {
        for (const l of cart) if (l.batch_id === a.batch_id && l.stock !== a.free && a.held >= a.asked) { l.stock = a.free; stale = true; }
        let over = onBill(a.batch_id) - a.held;
        if (a.held >= a.asked || over <= 0) continue;
        let name = '';
        for (let i = cart.length - 1; i >= 0 && over > 0; i--) {
          const l = cart[i];
          if (l.batch_id !== a.batch_id) continue;
          const less = Math.min(l.qty, over);
          name = l.name; l.qty -= less; over -= less; l.stock = a.free;
          if (l.qty <= 0) cart.splice(i, 1);
        }
        const who = (a.others || []).map((o) => `${o.qty} on the open bill of ${o.by}`).join(', ');
        cut.push(`${name}: ${a.held ? `only ${a.held}` : 'nothing'} left to give in the ${at} store${who ? ` — ${who}` : ''}`);
      }
      if (cut.length) {
        paintCart(root);
        toast(cut.join(' · '), 'warning', { title: 'The bill was brought down to what the store can give', timeout: 10000 });
        afterMove({ quiet: true });
      } else if (stale && !$('[data-cart]', root).contains(document.activeElement)) paintCart(root);
    } catch (error) { holdSent = ' '; }   // not told: said again with the next change; the sale itself is checked by the server
  }
  holdSync = debounce(() => sendHold(), 200);
  const beat = setInterval(() => { if (root.isConnected && cart.length) sendHold({ again: true }); }, 50000);
  // the page is closed or left with a bill open: its stock is given back at once (a browser that dies is found out by its silence)
  const leave = () => { if (holdSent.trim()) { holdSent = ''; api.del(`/pharmacy/counter-hold/${holdKey}`, { keepalive: true }).catch(() => {}); } };
  window.addEventListener('pagehide', leave);
  const offHold = () => { clearInterval(beat); holdSync.cancel(); holdSync = () => {}; window.removeEventListener('pagehide', leave); leave(); };
  let pending = null;
  function preview() {
    const box = $('[data-linepreview]', root);
    if (!pending) { box.innerHTML = '<span class="text-on-surface-variant">Unit price, quantity and line total show here as you enter a line.</span>'; return; }
    if (!pending.batches.length) {
      // every unit of it went onto another bill, or out of the store, while it waited here
      const w = pending.where, other = elsewhereText(w);
      box.innerHTML = `<span class="pill-warning">Nothing left to give in the ${store()} store</span>${w?.on_other_bills ? `<span><b>${w.on_other_bills}</b> on a bill open at another counter — kept for that bill</span>` : ''}${other ? `<span>In stock at <b>${esc(other)}</b></span>${can('inventory.write') ? `<button type="button" class="btn-secondary btn-xs" data-move-pending>Move to ${store()}</button>` : ''}` : ''}`;
      return;
    }
    // the batch the line comes from: the first that can still give something after what is on this bill
    const batch = pending.batches.find((x) => freeOf(x) > 0) || pending.batches[0], rate = priceOf(batch), qty = Math.max(0, Math.floor(+$('[data-newqty]', root).value || 0));
    // a quantity above what the batch gives is said before the line is added, with where the rest comes from
    const first = freeOf(batch), here = pending.batches.reduce((s, x) => s + freeOf(x), 0), other = elsewhereText(pending.where), short = qty > first;
    const onThis = pending.batches.reduce((t, x) => t + onBill(x.id), 0);
    box.innerHTML = `<span>Unit price <b class="font-data-mono">${money(rate, 2)}</b></span><span>Qty billed <b class="font-data-mono">${qty}</b></span><span>Line total <b class="font-data-mono">${money(Math.min(qty, Math.max(first, 0)) * rate, 2)}</b></span><span class="text-on-surface-variant">Batch ${esc(batch.batch_no)} · ${first} to give${here > first ? ` · ${here} in all ${store()} batches` : ''}${onThis ? ` · ${onThis} on this bill already` : ''}${other ? ` · also in ${esc(other)}` : ''}</span>${!here
      ? `<span class="pill-warning">Nothing more in the ${store()} store${onThis ? ' — what it holds is on this bill' : ''}</span>${other && can('inventory.write') ? `<button type="button" class="btn-secondary btn-xs" data-move-pending>Move more to ${store()}</button>` : ''}`
      : short ? (qty <= here ? `<span class="pill-info">This batch gives ${first} — the other ${qty - first} come from the next batch, as another line</span>`
        : `<span class="pill-warning">The ${store()} store can give ${here} — ${qty - here} short</span>${other && can('inventory.write') ? `<button type="button" class="btn-secondary btn-xs" data-move-pending>Move more to ${store()}</button>` : ''}`) : ''}`;
  }
  $('[data-newqty]', root).addEventListener('input', preview);
  /**
   * A line is put on the bill from the batches the store can still give, first expiry first. One line a batch: more of a batch
   * that is on the bill grows its line, it is never a second line; and no line holds more than its batch gives. What the
   * store cannot give is said, with the store that holds it — nothing is put on the bill that could not be sold.
   */
  const addLine = () => {
    if (!pending) { toast('Search and pick a medicine first', 'warning'); input.focus(); return; }
    const qty = Math.max(1, Math.floor(+$('[data-newqty]', root).value || 1)), { m, batches } = pending;
    let need = qty;
    for (const batch of batches) {
      if (need <= 0) break;
      const take = Math.min(need, freeOf(batch));
      if (take <= 0) continue;
      const same = cart.find((l) => l.batch_id === batch.id && !l.prescription_item_id);
      if (same) { same.qty += take; same.stock = batch.qty; }
      else cart.push({ medicine_id: m.id, name: m.name, qty: take, rate: priceOf(batch), batch_id: batch.id,
        batch_no: batch.batch_no, expiry: batch.expiry, stock: batch.qty, batches });
      need -= take;
    }
    const given = qty - need, other = elsewhereText(pending.where), at = store(), id = m.id;
    const move = need > 0 && other && can('inventory.write') ? { label: `Move ${need} to ${at}`, run: () => moveHere(id, need) } : undefined;
    if (!given) {
      // nothing could be added: the medicine stays in the entry row, so it can be moved here and added
      toast(`${m.name}: the ${at} store has nothing more to give${batches.some((x) => onBill(x.id)) ? ' — what it holds is on this bill already' : ''}.${other ? ` In stock at ${other}.` : ''}`, 'warning', { timeout: 9000, action: move });
      preview(); $('[data-newqty]', root).select(); return;
    }
    if (need > 0) toast(`${given} of ${m.name} added — the ${at} store is ${need} short of the ${qty} asked.${other ? ` In stock at ${other}.` : ''}`, 'warning', { timeout: 9000, action: move });
    pending = null; input.value = ''; $('[data-newqty]', root).value = ''; preview();
    paintCart(root); input.focus();
  };
  bind(root, 'click', '[data-addline]', addLine);
  $('[data-newqty]', root).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addLine(); } });
  input.addEventListener('input', () => { pending = null; preview(); });

  // cart interactions
  let toldMax = 0;
  bind(root, 'input', '[data-qty]', (e, el) => {
    const i = +el.closest('[data-line]').dataset.line, line = cart[i];
    let qty = Math.max(1, Math.floor(+el.value || 1));
    // a line never holds more than its batch can give (after the other lines of that batch on this bill)
    const max = line.stock == null ? Infinity : Math.max(1, Math.floor(Number(line.stock) || 0) - onBill(line.batch_id, line));
    if (qty > max) {
      qty = max; el.value = max;
      if (Date.now() - toldMax > 4000) { toldMax = Date.now(); toast(`Batch ${line.batch_no} can give ${max}. For more, add ${line.name} again: the rest comes from the next batch, or is moved from the store that holds it.`, 'warning', { timeout: 7000 }); }
    }
    cart[i].qty = qty;
    const amt = el.closest('tr')?.querySelector('[data-amt]'); if (amt) amt.textContent = money(lineAmount(cart[i]), 2);
    paintTotals(root);
  });
  bind(root, 'change', '[data-batch]', (e, el) => {
    const i = +el.closest('[data-line]').dataset.line;
    const b = cart[i].batches?.find((x) => x.id === +el.value);
    if (b) {
      // the other batch gives what it holds after the lines of it already on this bill
      const free = Math.floor(Number(b.qty) || 0) - onBill(b.id, cart[i]);
      if (free <= 0) { toast(`Batch ${b.batch_no} is on this bill in full already`, 'warning'); paintCart(root); return; }
      if (cart[i].qty > free) toast(`Batch ${b.batch_no} can give ${free}: the line is now ${free}`, 'warning');
      Object.assign(cart[i], { batch_id: b.id, batch_no: b.batch_no, expiry: b.expiry, rate: priceOf(b), stock: b.qty, qty: Math.min(cart[i].qty, free) });
      // one line a batch: a line of the same kind that already has this batch takes the quantity
      const same = cart.find((l, k) => k !== i && l.batch_id === b.id && (l.prescription_item_id || null) === (cart[i].prescription_item_id || null));
      if (same) { same.qty += cart[i].qty; cart.splice(i, 1); }
    }
    paintCart(root);
  });
  bind(root, 'click', '[data-rm]', (e, el) => { cart.splice(+el.closest('[data-line]').dataset.line, 1); paintCart(root); });
  $('[data-cancel-bill]', root).onclick = async () => {
    if (cart.length && !(await confirmDialog({ title: 'Cancel this bill?', message: `The ${cart.length} unsaved medicine line${cart.length > 1 ? 's' : ''} will be cleared. Nothing has been billed or taken from stock. Held bills are not affected.`, confirmLabel: 'Cancel bill', tone: 'danger' }))) return;
    cart.length = 0; prescriptionId = null; patient = null; ipMode = null; $('[data-pharmacy-notes]', root).value = ''; storeChanged(); showPatient(root); $('[data-pp-input]', root).value = ''; paintCart(root);
  };
  $('[data-clear]', root).onclick = () => { cart.length = 0; prescriptionId = null;patient=null;ipMode=null; $('[data-pharmacy-notes]', root).value = '';storeChanged();showPatient(root);$('[data-pp-input]',root).value=''; paintCart(root); };
  $('[data-hold]', root).onclick = async () => {
    if (!patient || !cart.length) { toast('Choose a patient and add medicines before holding the bill', 'warning'); return; }
    try {
      await api.post('/pharmacy/held-bills', {patient_id:patient.id,items:cart,notes:$('[data-pharmacy-notes]',root).value, prescription_id:prescriptionId, admission_id:ipMode?.admission_id, ip_no:ipMode?.ip_no});
      cart.length=0; prescriptionId=null; patient=null; ipMode=null; $('[data-pharmacy-notes]',root).value=''; storeChanged(); showPatient(root);paintCart(root);toast('Bill held. Stock is checked again when completed.','success');
    } catch(e) { apiError(e); }
  };
  $('[data-held]', root).onclick = async () => {
    try {
      const rows=await api.get('/pharmacy/held-bills');
      modal({title:'Held pharmacy bills',size:'lg',body:rows.length?`<table class="tbl"><thead><tr><th>Patient</th><th>Held at</th><th>Staff</th><th></th></tr></thead><tbody>${rows.map(r=>`<tr><td>${esc(r.patient_name)} · ${esc(r.uhid)}</td><td>${esc(r.created_at)}</td><td>${esc(r.held_by)}</td><td><button class="btn-primary btn-xs" data-resume="${r.id}">Resume</button></td></tr>`).join('')}</tbody></table>`:'<p>No held bills.</p>',footer:'<button class="btn-secondary" data-close>Close</button>',onMount(dialog,close){
        // one resume at a time: a second click on the same row (or a repeat event) must not resume the bill again
        let busy=false;
        dialog.addEventListener('click',async e=>{
          const button=e.target.closest('[data-resume]'); if(!button||busy)return;
          const id=button.dataset.resume;
          if(cart.length){toast('Hold or clear the current bill first','warning');return;}
          busy=true; button.disabled=true;
          try{
            const held=await api.post(`/pharmacy/held-bills/${id}/resume`,{});
            patient=held.patient;admissionLookupFailed=false;prescriptionId=held.prescription_id;rxPatientId=held.prescription_id?held.patient?.id??null:null;ipMode=held.admission_id?{admission_id:held.admission_id,ip_no:held.ip_no}:null;
            storeChanged();   // before the held lines come back: they belong to the store of this patient
            cart.push(...held.items);$('[data-pharmacy-notes]',root).value=held.notes||'';showPatient(root);paintCart(root);
            afterMove({ quiet: true });   // the lines of this prescription that waited for stock when it was held are read again, not shown as they were
            close();toast('Bill resumed. Quantities and batches are rechecked at completion.','success');
          }catch(err){
            if(err.payload?.error==='held_bill_unavailable'){toast('This held bill was already resumed or removed','warning');button.closest('tr')?.remove();}
            else apiError(err);
          }finally{busy=false;if(button.isConnected)button.disabled=false;}
        });
      }});
    } catch(e){apiError(e);}
  };

  let mode = 'cash';
  // cash given and the change to return: shown while cash is taken at this counter (not for an in-patient or a payer)
  cashBox = wireCashGiven(root, () => (mode === 'cash' && !$('[data-modes]', root).classList.contains('hidden') ? cartTotal() : 0));
  $('[data-modes]', root).addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    const all = $$('[data-modes] [data-v]', root), next = all[(all.indexOf(e.target.closest('[data-v]')) + (e.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length];
    if (next) { e.preventDefault(); next.click(); next.focus(); }
  });
  $('[data-modes]', root).onclick = (e) => {
    const b = e.target.closest('[data-v]'); if (!b) return;
    mode = b.dataset.v;
    cashBox.paint();
    $$('[data-modes] [data-v]', root).forEach((x) => {
      const on = x === b;
      x.setAttribute('aria-pressed', String(on));
      x.className = x.className.replace(/border-primary bg-primary-fixed text-primary|border-outline-variant text-on-surface-variant hover:bg-surface-container-low/,
        on ? 'border-primary bg-primary-fixed text-primary' : 'border-outline-variant text-on-surface-variant hover:bg-surface-container-low');
    });
  };

  $('[data-dispense]', root).onclick = async (ev) => {
    if (!patient) { toast('Select the patient first', 'warning'); return; }
    if(admissionLookupFailed){toast('Select the patient again so OP / IP stock can be verified','warning');return;}
    if (!cart.length) { toast('The bill is empty', 'warning'); return; }
    const actionButton = ev.currentTarget;
    busy(actionButton, true, 'Dispensing');
    try {
      const r = await api.post('/pharmacy/dispense', {
        patient_id: patient.id, prescription_id: prescriptionId, location: store(), admission_id: ipMode?.admission_id,
        discount: 0,
        notes: $('[data-pharmacy-notes]', root).value.trim(),
        ...(paperRx() ? { rx_doctor_id: +($('[data-rx-doctor]', root)?.value || 0) || undefined, rx_note: $('[data-rx-note]', root)?.value.trim() || undefined } : {}),
        mode, collect: false, hold_key: holdKey,
        items: cart.map((i) => ({ medicine_id: i.medicine_id, qty: i.qty, rate: i.rate, batch_id: i.batch_id, prescription_item_id: i.prescription_item_id })),
      });
      if (ipMode) {
        // An in-patient issue is a charge on the running IP bill, not a pharmacy sale: say what was issued (not the
        // whole IP bill), and give the pharmacy its own paper — the IP bill itself belongs to the billing desk.
        const lines = cart.map((i) => ({ description: i.name, qty: i.qty, rate: i.rate, batch_no: i.batch_no, expiry: i.expiry, amount: lineAmount(i) }));
        const total = Math.round(lines.reduce((t, l) => t + l.amount, 0) * 100) / 100;
        const slip = { name: patient.name, uhid: patient.uhid, ip_no: ipMode.ip_no, bill_no: r.bill.bill_no, lines, total, at: new Date().toLocaleString('en-IN'), by: state.user?.name || '' };
        toast(`${money(total, 2)} of medicines added to in-patient bill ${r.bill.bill_no}. No money is taken at the pharmacy — it is settled at the billing desk.`, 'success', {
          title: `Issued to ${patient.name} · ${ipMode.ip_no}`, timeout: 12000,
          action: { label: 'Print issue slip', run: () => printIssueSlip(slip) },
        });
        // only a login that can open in-patient bills is offered the payment window (a pharmacy-only login cannot see them)
        if (seesIpBills() && can('payment.collect') && (['self','credit'].includes(r.bill.payer_type || 'self') || r.bill.patient_due > 0)) collectBill(r.bill.id, reload, { current: { title: 'Medicines just issued', lines, total, charge_group: r.charge_group } });   // received now, or left due on the IP bill
      } else toast(`${r.bill.bill_no} · ${money(r.bill.total, 2)} dispensed`, 'success', {
        title: 'Sale complete',
        action: { label: 'Print bill', run: () => printBill(r.bill.id) },   // the GST tax invoice is the pharmacy document; no separate receipt
      });
      if (ipMode) { /* handled above */ }
      else if (r.bill.payer_type === 'self' && r.bill.balance > 0) collectBill(r.bill.id, reload, { mode: mode === 'card' ? 'debit_card' : mode, given: mode === 'cash' ? cashBox.value() : '' }); // keep the counter's chosen mode, and the cash typed there
      else if (r.bill.deferred_collection) toast('Recorded against the patient and payer case / approved due. Collect only the patient share; payer settlement is recorded when received.', 'info');
      ipMode = null;
      $('[data-pharmacy-notes]', root).value = '';
      cart.length = 0; prescriptionId = null; patient = null;
      storeChanged();
      showPatient(root);
      $('[data-pat-name]', root).textContent = 'No patient selected.';
      $('[data-pp-input]', root).value = '';
      paintCart(root); reload();
      if (manualRx()) $('[data-pp-input]', root)?.focus();   // paper counter: the cursor is back in Customer for the next person (it returns there when the payment window closes)
    } catch (e) {
      if(e.payload?.error==='medicine_allergy_conflict')toast(`ALLERGY — dispensing blocked: ${(e.payload.conflicts||[]).map(c=>`${c.medicine}: ${c.allergy}`).join('; ')}`,'danger');
      else if (e.payload?.error === 'insufficient_stock' && e.payload.detail) {
        // nothing was billed: the sentence names the store that holds the medicine — long enough to read, with the move one press away
        const p = e.payload, mayMove = can('inventory.write') && p.medicine_id && p.elsewhere?.length && !(p.batch_id && p.here > 0);
        toast(p.detail, 'warning', { title: 'Not enough stock — nothing was billed or issued', timeout: 15000,
          action: mayMove ? { label: `Move ${p.short} to ${store()}`, run: () => moveHere(p.medicine_id, p.short) } : undefined });
      }
      else apiError(e, 'Could not complete the sale');
    }
    finally { busy(actionButton, false); }
  };

  paintCart(root);
  // the keys of the counter: the same at the reception billing page
  const focusBox = (sel) => { const el = $(sel, root); if (el) { el.focus(); el.select?.(); } };
  const offKeys = deskKeys(root, {
    F2: () => focusBox('[data-msearch]'),
    F3: () => focusBox('[data-pp-input]'),
    F4: () => ($('[data-modes]', root).classList.contains('hidden') ? $('[data-dispense]', root) : $('[data-modes] [aria-pressed="true"]', root))?.focus(),
    F8: () => $('[data-hold]', root).click(),
    F9: () => { const b = $('[data-dispense]', root); if (!b.disabled) b.click(); },
  });
  return { offerSubstitutes, storeChanged, follow: () => afterMove({ quiet: true }), offKeys, offHold };
}

/** Same rule as the server's bill visibility: a pharmacy-desk login sees pharmacy bills only, never the in-patient bill. */
const seesIpBills = () => can('admin.view') || can('finance.view') || can('insurance.view') || can('dash.owner')
  || (!['pharmacy', 'pharmacy_all', 'store', 'pharmacy_admin'].includes(state.user?.role) && can('op.collect'));

/** The paper that goes to the ward with medicines issued to an in-patient. Not a receipt: the amount is on the IP bill. */
async function printIssueSlip(s) {
  const { issueSlipDoc, showDoc } = await import('../bill-print.js');   // the same sheet as every bill
  showDoc(issueSlipDoc(s));
}

/** A small figure chip — the pharmacy counter needs the numbers, not big cards. */
const miniStat = ({ label, value }) => `<div class="inline-flex items-baseline gap-2 px-3 py-1 rounded-lg border border-outline-variant bg-white"><span class="text-label-sm uppercase tracking-wider text-on-surface-variant">${esc(label)}</span><b class="text-body-lg tnum">${value}</b></div>`;

/** Prescription lines that wait for stock: each with the store that holds it and the button that moves it here. Gone with the prescription. */
function paintWaiting(root) {
  const box = $('[data-waiting]', root);
  if (!box) return;
  const wanted = (item) => Math.max(1, Math.round(item.qty - (item.dispensed_qty || 0)));
  const onBill = (item) => cart.filter((l) => l.prescription_item_id === item.id).reduce((s, l) => s + l.qty, 0);
  // a line given in full since (a substitute, or stock that was moved here) no longer waits
  const lines = waiting.rxId === prescriptionId ? waiting.items.map((x, i) => ({ ...x, i })).filter((x) => onBill(x.item) < wanted(x.item)) : [];
  box.classList.toggle('hidden', !lines.length);
  // what the store holds of a medicine beyond what is on the bill: stock that arrived since, by someone else's move
  const free = (x) => Math.max(0, Math.floor(x.where?.here || 0) - cart.filter((l) => l.medicine_id === x.item.medicine_id).reduce((s, l) => s + l.qty, 0));
  box.innerHTML = !lines.length ? '' : `<div class="px-3 pt-2 font-label-lg text-label-lg">On the prescription — the ${store()} store does not hold enough</div>${lines.map((x) => `<div class="border-t border-outline-variant/60 first:border-0"><div class="px-3 pt-1.5 text-body-md"><b>${esc(x.item.medicine_name || x.item.drug)}</b> × ${wanted(x.item)}${onBill(x.item) ? ` <span class="text-on-surface-variant">(${onBill(x.item)} on the bill, ${wanted(x.item) - onBill(x.item)} more needed)</span>` : ''}</div>${free(x) > 0
    ? `<div class="px-3 pb-1.5 text-body-sm flex flex-wrap items-center gap-x-2 gap-y-1"><span class="pill-success">Now in the ${store()} store: ${free(x)}</span><button type="button" class="btn-primary btn-xs" data-take-rx="${x.i}">Add to the bill</button></div>`
    : whereLine(x.where, `data-move-rx="${x.i}"`) || '<div class="px-3 pb-1.5 text-body-sm text-on-surface-variant">Where it sits could not be read.</div>'}</div>`).join('')}`;
}

/** "Cancel bill" can be pressed while there is something to cancel: a customer chosen, or a line on the bill. */
function paintCancel(root) {
  const b = $('[data-cancel-bill]', root);
  if (b) b.disabled = !(cart.length || patient);
}

function paintCart(root) {
  paintWaiting(root);
  paintCancel(root);
  const cartCard = $('[data-kpis]', root)?.lastElementChild;
  if (cartCard) cartCard.outerHTML = miniStat({ label: 'Cart', value: `${cart.length} · ${money(cartTotal())}` });
  const box = $('[data-cart]', root);
  box.innerHTML = `<table class="tbl w-full"><thead><tr><th>S.No</th><th>Product</th><th>Batch · Expiry</th><th class="num">Unit price</th><th class="num">Stock</th><th class="num" style="width:90px">Qty</th><th class="num">Amount</th><th></th></tr></thead><tbody>${cart.map((i, idx) => `
    <tr data-line="${idx}"><td>${idx + 1}</td><td class="font-label-lg min-w-0">${esc(i.name)}</td>
      <td>${i.batches?.length > 1
          ? `<select class="field field-sm" data-batch>${i.batches.map((b) => `<option value="${b.id}" ${b.id === i.batch_id ? 'selected' : ''}>${esc(b.batch_no)} · exp ${fmtDate(b.expiry)} · ${b.qty} left</option>`).join('')}</select>`
          : `<span class="text-body-sm text-on-surface-variant">${esc(i.batch_no)}${i.expiry ? ` · ${fmtDate(i.expiry)}` : ''}</span>`}</td>
      <td class="num">${money(paise(i.rate), 2)}</td><td class="num">${i.stock ?? '—'}</td>
      <td class="num"><input class="field field-sm text-center" type="number" min="1" step="1" ${i.stock == null ? '' : `max="${Math.max(1, Math.floor(i.stock) - cart.reduce((t, l) => t + (l !== i && l.batch_id === i.batch_id ? l.qty : 0), 0))}"`} value="${i.qty}" data-qty aria-label="Quantity of ${esc(i.name)}"></td>
      <td class="num font-data-mono" data-amt>${money(lineAmount(i), 2)}</td>
      <td><button class="btn-ghost btn-xs" data-rm aria-label="Remove"><span class="material-symbols-outlined text-[15px]">close</span></button></td></tr>`).join('') || '<tr><td colspan="8" class="text-center py-8 text-on-surface-variant">No items yet — search a medicine above, or load a prescription.</td></tr>'}</tbody></table>`;
  paintTotals(root);
}

function paintTotals(root) {
  const sub = cartTotal();
  $('[data-sub]', root).textContent = money(sub, 2);
  $('[data-total]', root).textContent = money(sub, 2);
  if (!cart.length) cashBox?.clear();   // a bill that is done, held or cancelled takes the cash typed for it away
  else cashBox?.paint();
  holdSync();                           // what is on the bill now is kept for it; an empty bill keeps nothing
}

/** The line under the entry row: the store this counter sells from, and how a medicine kept in another store gets here. */
function paintSource(root) {
  const source = root.querySelector('[data-stock-source]');
  if (source) source.innerHTML = `<b>Dispensing store: ${store()}</b>. A medicine that sits in another store is shown with that store and its quantity — ${can('inventory.write') ? `move it to ${store()} from the list, then bill it` : `ask the store in-charge to move it to ${store()}`}.${can('inventory.view') ? ' <a href="/stock-transfers" target="_blank" rel="noopener" class="text-primary underline">Open stock transfers</a> (in a new tab — this bill stays open)' : ''}`;
}

/** Patient line under the counter, with the IP / OP store switch for admitted patients. */
function showPatient(root, adm = ipMode) {
  paintSource(root);
  paintCancel(root);
  const deferred = ipMode || (patient && patient.payer_type !== 'self');
  $('[data-modes]', root)?.classList.toggle('hidden', !!deferred);
  cashBox?.paint();
  const note = $('[data-collection-note]', root);
  if (note) {
    note.classList.toggle('hidden', !deferred);
    note.textContent = ipMode ? (seesIpBills() ? 'Added to the running IP bill. After issue, record any payment received now, or leave it due.' : 'In-patient: the medicines are added to the running IP bill. No money is taken at the pharmacy — the bill is settled at the billing desk. Print the issue slip after issuing.')
      : 'Recorded as payer / approved due. Only self-pay is collected immediately; co-pay and exclusions are collected separately.';
  }
  const el = $('[data-pat-name]', root);
  root.querySelector('[data-package-summary]')?.remove();
  root.querySelector('[data-billing-context]')?.remove();
  root.querySelector('[data-pharmacy-allergies]')?.remove();
  if (!patient) { el.textContent = 'No patient selected.'; return; }
  if(patient.allergies?.length){
    const warning=document.createElement('div');warning.dataset.pharmacyAllergies='';warning.setAttribute('role','alert');
    warning.className='mt-3 p-3 rounded border bg-danger-bg text-danger';
    warning.innerHTML=`<strong>ALLERGIES:</strong> ${patient.allergies.map(a=>`${esc(a.substance)} · ${esc(a.severity)}`).join('; ')}`;el.after(warning);
  }
  const currentPatient = patient.id;
  const contextBox=document.createElement('div');contextBox.dataset.billingContext='';contextBox.className='mt-3';el.after(contextBox);showBillingContext(contextBox,currentPatient);
  api.get(`/pharmacy/patient-package/${currentPatient}`).then(p => {
    if (!p || patient?.id !== currentPatient || !root.isConnected) return;
    const box = document.createElement('div');
    box.dataset.packageSummary = '';
    box.className = 'mt-3 rounded border border-outline-variant p-3 text-body-sm';
    box.innerHTML = `<strong>${esc(p.package_name)}</strong> · ${esc(p.claim_no)} · ${esc(p.status)}<br>
      Package ${money(p.package_price,2)} · Running charges ${money(p.billed,2)} · Medicines / consumables ${money(p.pharmacy_billed,2)} · Patient exclusions ${money(p.patient_exclusions,2)}<br>
      <strong>Includes:</strong> ${esc(p.inclusions || 'See approved package service lines')}<br><strong>Excludes:</strong> ${esc(p.exclusions || 'Review case exclusions')}<br>
      ${(p.usage||[]).map(u=>`<div>${esc(u.name)}: ${u.used} / ${u.allowance} used${u.excess?` · ${u.excess} above allowance`:''}</div>`).join('')}
      <span>${esc(p.coverage_note||'Charges remain itemised until discharge. Coverage and co-pay follow the approved case; this display does not approve unlisted items.')}</span>
      <a class="ml-2 underline" href="${p.source==='hospital'?'/packages':'/insurance'}">${p.source==='hospital'?'Review hospital package':'Review payer case'}</a>`;
    el.after(box);
  }).catch(()=>{});
  el.innerHTML = `${esc(patient.name)} · ${esc(patient.uhid)}${patient.outstanding > 0 ? ` · outstanding ${money(patient.outstanding)}` : ''}
    ${adm ? `<span class="ml-3 inline-flex items-center gap-1.5 font-medium text-info">Inpatient ${esc(adm.ip_no)} — IP store · charged to this admission</span>` : '<span class="ml-2 pill-neutral">OP store · pharmacy bill</span>'}`;
}
