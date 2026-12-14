/**
 * Stock transfers — Central store to OP, IP, ICU, ER, OT and ward stores.
 *
 * One approval completes a transfer (Settings → Pharmacy & stock, on unless switched off): the in-charge's Approve — or
 * an emergency transfer, with a reason — issues the stock from the source (first expiry first) and receives it in the
 * destination in the same step. With the setting off the steps are separate: requested → approved → issued → received,
 * with partial receipt and a reasoned close for anything short. Every step records who did it and when.
 *
 * newTransfer() and openTransfer() are also opened from the dispensing counter (views/pharmacy.js), where a medicine that
 * sits in another store is moved to the counter's store without leaving the bill.
 */
import {
  page, eyebrow, liveChip, card, live, mountPage, api, qs, can, esc, bind, pill, modal, drawer, toast, busy, apiError,
  confirmDialog, fmtDate, fmtDateTime, kpi, state, setting, debounce,
} from './_kit.js';

const LOCS = ['Central', 'OP', 'IP', 'ICU', 'ER', 'OT', 'Ward', 'LAB'];
const STATUS = [['', 'All'], ['requested', 'Requested'], ['approved', 'Approved'], ['issued', 'Issued'], ['partially_received', 'Partly received'], ['received', 'Received'], ['rejected', 'Rejected'], ['cancelled', 'Cancelled']];
const statusPill = (s) => ({ requested: pill('pending', 'Requested'), approved: pill('approved'), issued: pill('in_progress', 'Issued — in transit'),
  partially_received: pill('partial', 'Partly received'), received: pill('received'), rejected: pill('rejected'), cancelled: pill('cancelled') })[s] || pill(s);
/** One approval completes a transfer: approve, issue and receive are one step (the server reads the same setting). */
const oneStep = () => setting('transfer_one_step', '1') === '1';
/** This login may approve a request it raised itself: the in-charge of a pharmacy run by one person, or the administrator. */
const approvesOwn = () => can('inventory.approve') && (state.user?.role === 'admin' || setting('transfer_self_approve', '1') === '1');
/** What an act did, as the history of a transfer reads it. */
const HISTORY = { request: 'requested', approve: 'approved', issue: 'issued', receive: 'received', close: 'closed short', reject: 'rejected', cancel: 'cancelled',
  emergency_issue: 'issued as an emergency', ratify: 'emergency move approved', approve_move: 'approved and moved — issued and received in one step',
  emergency_move: 'moved as an emergency — issued and received in one step', issue_receive: 'issued and received in one step' };

export async function mount(ctx) {
  const f = { status: '', location: '' };
  const root = mountPage(ctx, page({
    wide: true, eyebrow: `${eyebrow('Pharmacy', 'swap_horiz')} ${liveChip()}`, title: 'Stock transfers',
    subtitle: 'GRN stock arrives in Central. Transfer it into OP or IP before dispensing there.',
    actions: can('inventory.write') ? '<a class="btn-secondary" href="/stock-adjustment">Stock adjustment</a><button class="btn-primary" data-new><span class="material-symbols-outlined text-[18px]">add</span>New transfer</button>' : '',
    body: `<div class="card p-3 mb-3 text-body-sm">${oneStep()
        ? '<b>Stock route:</b> GRN → Central → Transfer → OP / IP → Pharmacy billing. One approval moves the stock: it is issued from the sending store and received in the other in the same step. An emergency transfer moves it at once and the in-charge approves it afterwards.'
        : '<b>Stock route:</b> GRN → Central → Request → Approve → Issue → Receive in OP / IP → Pharmacy billing. Issued stock is in transit; it becomes available for sale only after Receive.'}</div><div data-loc class="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-3"></div>
      <div class="card p-3 flex flex-wrap items-end gap-2">
        <div><label class="field-label">Status</label><select class="field field-sm !h-9" data-k="status">${STATUS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
        <div><label class="field-label">Location</label><select class="field field-sm !h-9" data-k="location"><option value="">All</option>${LOCS.map((l) => `<option>${l}</option>`).join('')}</select></div>
      </div><div data-list></div>`,
  }));

  async function load() {
    const [rows, locs] = await Promise.all([api.get(`/pharmacy/transfers${qs(f)}`), api.get('/pharmacy/locations')]);
    root.querySelector('[data-loc]').innerHTML = locs.stock.map((l) => kpi({ label: l.location, value: Number(l.units || 0).toLocaleString('en-IN'),
      sub: `${Number(l.usable_units || 0)} usable · ${Number(l.expired_units || 0)} expired · ${l.batches} batches`, icon: l.location === 'Central' ? 'warehouse' : 'storefront', tone: l.location === 'Central' ? 'info' : 'neutral' })).join('');
    root.querySelector('[data-list]').innerHTML = card({
      title: `${rows.length} transfers`, pad: false,
      body: `<div class="overflow-auto max-h-[62vh]"><table class="tbl"><thead><tr><th>Transfer</th><th>Route</th><th class="num">Lines</th><th class="num">Requested</th><th class="num">Issued</th><th class="num">Received</th><th>Status</th><th>Requested</th></tr></thead><tbody>
        ${rows.map((t) => `<tr class="cursor-pointer hover:bg-surface-container-low" data-open="${t.id}" title="Open to approve, issue or receive"><td class="font-data-mono"><span class="text-primary underline underline-offset-2">${esc(t.transfer_no)}</span></td><td>${esc(t.source)} → ${esc(t.destination)}</td>
          <td class="num">${t.line_count}</td><td class="num">${t.qty_requested}</td><td class="num">${t.qty_issued}</td><td class="num">${t.qty_received}</td>
          <td>${statusPill(t.status)}${t.emergency && !t.ratified_by ? ' <span class="pill-danger pill-dot">Emergency</span>' : ''}</td><td class="text-body-sm">${fmtDate(t.requested_at)} · ${esc(t.requested_by_name || '')}</td></tr>`).join('')
          || '<tr><td colspan="8" class="text-center py-10 text-on-surface-variant">No transfers yet</td></tr>'}</tbody></table></div>`,
    });
  }

  root.addEventListener('change', (e) => { const k = e.target.dataset.k; if (k) { f[k] = e.target.value; load(); } });
  bind(root, 'click', '[data-new]', () => newTransfer(load));
  bind(root, 'click', '[data-open]', (e, b) => openTransfer(+b.dataset.open, load));
  if (ctx.query.id) openTransfer(+ctx.query.id, load);
  return live({ topics: ['inventory', 'pharmacy'], events: ['transfer.updated', 'stock.changed', 'purchase.received'], load });
}

/**
 * The window that asks for a transfer — and, when one approval completes a transfer, makes it.
 * `after(transfer)` runs once it is saved. `preset` fills it for a caller that already knows what is wanted:
 * { source, destination, lines: [{ medicine_id, qty }], reason, openAfter: false (do not open the saved request) }.
 */
export async function newTransfer(after = () => {}, preset = {}) {
  // a caller that names one store twice has read the stock wrongly: the window is never opened the other way round instead
  if (preset.source && preset.source === preset.destination) { toast(`${preset.source} already holds this stock — there is nothing to move`, 'warning'); return; }
  const read = (await api.get('/pharmacy/medicines?limit=1000')).rows, cut = read.length >= 1000;
  const meds = read.filter((m) => m.active !== 0);
  /** What every store holds of medicines the first 1,000 names do not reach: read where stock is read (server/stock-where.js). */
  const holdings = async (list) => {
    const where = list.length ? await api.get(`/pharmacy/stock-where${qs({ location: 'Central', ids: list.map((m) => m.id).join(',') })}`).catch(() => ({})) : {};
    for (const m of list) {
      const w = where[m.id];
      m.held = w ? Object.fromEntries([['Central', w.here], ...w.elsewhere.map((s) => [s.location, s.qty])]) : null;   // null: could not be read
      m.beyond = true;
    }
  };
  // a medicine the caller names that the first 1,000 names do not reach is read by itself
  for (const l of preset.lines || []) {
    if (!l.medicine_id || meds.some((m) => m.id === l.medicine_id)) continue;
    const m = await api.get(`/pharmacy/medicines/${+l.medicine_id}`).catch(() => null);
    if (m && m.active !== 0) { await holdings([m]); meds.push(m); }
  }
  // the medicine is typed, never a silent first-in-list: type a few letters, pick from the suggestions, Enter in Qty adds the next line
  // one key for this window, sent with every save of it: a save that is sent twice (its reply was lost) is one transfer
  const windowKey = `trf-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  const seen = new Map(); for (const m of meds) seen.set(m.name, (seen.get(m.name) || 0) + 1);
  const byLabel = new Map(meds.map((m) => [seen.get(m.name) > 1 ? `${m.name} · ${m.code || m.id}` : m.name, m]));
  const labelOf = (id) => [...byLabel].find(([, m]) => m.id === id)?.[0] || '';
  /** A master of more than a thousand medicines: a name the first thousand do not reach is looked up by what is typed. True when it brought any. */
  const reach = async (q) => {
    if (!cut || q.length < 3 || byLabel.has(q)) return false;
    const fresh = (await api.get(`/pharmacy/medicines${qs({ q, limit: 30, active: 1 })}`)).rows.filter((m) => !meds.some((x) => x.id === m.id));
    if (!fresh.length) return false;
    await holdings(fresh);
    for (const m of fresh) {
      if (meds.some((x) => x.id === m.id)) continue;   // a second look-up brought it meanwhile
      meds.push(m); byLabel.set(byLabel.has(m.name) ? `${m.name} · ${m.code || m.id}` : m.name, m);
    }
    return true;
  };
  // every line carries its own + (the next line goes right under it) and its own ×
  const line = (l = {}) => `<div data-l class="grid gap-2 items-center grid-cols-[minmax(0,1fr)_minmax(0,1fr)_32px_32px] md:grid-cols-[minmax(0,1fr)_110px_120px_32px_32px]">
    <input class="field field-sm !h-9 col-span-4 md:col-span-1 min-w-0" data-med list="transfer-medicines" placeholder="Type the medicine name and pick it" autocomplete="off" value="${esc(labelOf(l.medicine_id))}">
    <input class="field field-sm !h-9 text-right" type="number" min="1" step="1" data-qty placeholder="Qty" value="${l.qty > 0 ? +l.qty : ''}">
    <span class="text-body-sm text-on-surface-variant" data-avail></span>
    <button type="button" class="btn-secondary !h-9 !w-8 !px-0" data-plus aria-label="Add another medicine under this one" title="Add another medicine"><span class="material-symbols-outlined text-[18px]">add</span></button>
    <button type="button" class="btn-ghost !h-9 !w-8 !px-0" data-rm aria-label="Remove this medicine" title="Remove this line">×</button></div>`;
  const first = (preset.lines || []).filter((l) => labelOf(l.medicine_id));
  const source = LOCS.includes(preset.source) ? preset.source : 'Central';
  // who may finish the move here: the in-charge on their own approval; anyone else asks, or moves it as an emergency
  const moveNow = oneStep() && approvesOwn();
  modal({
    title: 'New stock transfer', size: 'lg', subtitle: 'Quantities are in dispensing units (tablets, ml, vials…).',
    body: `<datalist id="transfer-medicines"></datalist>
      <div class="grid grid-cols-2 gap-3 mb-3"><div><label class="field-label">From</label><select class="field" data-src>${LOCS.map((l) => `<option ${l === source ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div><label class="field-label">To</label><select class="field" data-dst></select></div></div>
      <p class="text-body-sm text-on-surface-variant -mt-1 mb-3">To send stock back to a supplier, first transfer it from its store to Central, then use Return to supplier.</p>
      <div class="space-y-2" data-lines>${(first.length ? first : [{}]).map(line).join('')}</div>
      <button type="button" class="btn-secondary btn-sm mt-2" data-add><span class="material-symbols-outlined text-[16px]">add</span> Add medicine</button>
      <p class="text-body-sm text-on-surface-variant mt-1">Type a few letters of the medicine and pick it · Enter moves to Qty · Enter in Qty, or <b>+</b>, adds the next line.</p>
      <label class="field-label mt-3">Reason / notes</label><input class="field" data-reason placeholder="e.g. weekly ward top-up" value="${esc(preset.reason || '')}">
      <p class="text-body-sm text-on-surface-variant mt-2">${moveNow ? 'Transfer now moves the stock at once, on your own approval as in-charge or administrator: it is approved, issued and received in this one step. A login without that right moves stock only as an emergency transfer, with a reason.'
        : oneStep() ? 'A request waits for the in-charge, whose approval moves the stock. If it cannot wait, Emergency transfer moves it now, with a reason, and the in-charge approves it afterwards.'
          : 'The request is approved by the in-charge, issued by the sending store and received by the store it goes to.'}</p>`,
    footer: `<button class="btn-secondary" data-close>Cancel</button>${moveNow ? '<button class="btn-primary" data-save="approve">Transfer now</button>'
      : `${oneStep() ? '<button class="btn-secondary" data-save="emergency" title="Move the stock now, with a reason; the in-charge approves it afterwards">Emergency transfer</button>' : ''}<button class="btn-primary" data-save="request">Request transfer</button>`}`,
    async onMount(el, close) {
      const host = el.querySelector('[data-lines]');
      const src = () => el.querySelector('[data-src]').value;
      let stock = [], stockFor = 'Central', failedFor = '';   // what a store other than Central holds, read once per store
      /** What the sending store holds of a medicine; null when that could not be read — nothing is shown then, never a wrong zero. */
      const have = (id) => {
        const m = meds.find((x) => x.id === id);
        if (m?.beyond) return m.held ? Number(m.held[src()] || 0) : null;
        if (src() === 'Central') return Number(m?.central_stock || 0);
        return stockFor === src() ? Number(stock.find((x) => x.id === id)?.location_stock || 0) : null;
      };
      const holds = (m) => { const n = have(m.id); return n == null ? '' : `${n.toLocaleString('en-IN')} in ${src()}`; };
      const avail = async () => {
        const from = src();
        if (from !== 'Central' && stockFor !== from) {
          try { const rows = (await api.get(`/pharmacy/medicines?limit=1000&location=${from}`)).rows; stock = rows; stockFor = from; }
          catch (err) { if (failedFor !== from) { failedFor = from; apiError(err, `Could not read what ${from} holds — the quantities are checked when the transfer is saved`); } }
          if (from !== src()) return;   // another store was chosen while this one was read: its own read paints
        }
        // suggestions carry what the sending store holds, so an empty one is seen before it is picked
        el.querySelector('#transfer-medicines').innerHTML = [...byLabel].map(([label, m]) => `<option value="${esc(label)}">${esc(holds(m))}</option>`).join('');
        host.querySelectorAll('[data-l]').forEach((l) => {
          const m = byLabel.get(l.querySelector('[data-med]').value.trim()), note = l.querySelector('[data-avail]'), n = m ? have(m.id) : null;
          note.textContent = m ? holds(m) : '';
          note.classList.toggle('text-danger', n != null && +l.querySelector('[data-qty]').value > n);   // asking for more than the store holds
        });
      };
      // a name the first thousand medicines do not reach is looked up while it is typed, and joins the suggestions
      const more = debounce(async (q) => { try { if (await reach(q)) avail(); } catch { /* looked up again when the transfer is saved */ } }, 300);
      /** A new empty line: right under `under` (its own +), or at the end. */
      const addLine = (under = null) => {
        if (under) under.insertAdjacentHTML('afterend', line()); else host.insertAdjacentHTML('beforeend', line());
        (under ? under.nextElementSibling : host.lastElementChild).querySelector('[data-med]').focus();
      };
      el.querySelector('[data-add]').onclick = () => addLine();
      host.addEventListener('input', (e) => { avail(); if (cut && e.target.matches?.('[data-med]')) more(e.target.value.trim()); });
      host.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        if (e.target.matches('[data-med]')) { e.preventDefault(); e.target.closest('[data-l]').querySelector('[data-qty]').focus(); }
        else if (e.target.matches('[data-qty]') && +e.target.value > 0) { e.preventDefault(); addLine(e.target.closest('[data-l]')); }
      });
      const dst = el.querySelector('[data-dst]');
      const fillDst = (want = dst.value) => { dst.innerHTML = LOCS.filter((l) => l !== src()).map((l) => `<option ${l === want ? 'selected' : ''}>${l}</option>`).join(''); };
      el.querySelector('[data-src]').onchange = () => { fillDst(); avail(); };
      dst.addEventListener('change', () => host.querySelector('[data-med]').focus());
      host.onclick = (e) => {
        const l = e.target.closest('[data-l]');
        if (!l) return;
        if (e.target.closest('[data-plus]')) addLine(l);
        else if (e.target.closest('[data-rm]')) {
          if (host.children.length > 1) l.remove();
          else { l.querySelector('[data-med]').value = ''; l.querySelector('[data-qty]').value = ''; }   // the only line is emptied, not removed
          avail();
        }
      };
      fillDst(LOCS.includes(preset.destination) ? preset.destination : undefined);
      avail();   // not waited for: a slow or failed read of the sending store never leaves the buttons below without their work
      // a window that already names the medicine starts in its quantity; otherwise Central is the usual sender, so the first choice is where the stock goes
      setTimeout(() => { const open = first.length ? [...host.querySelectorAll('[data-qty]')].find((q) => !(+q.value > 0)) : null; (open || (first.length ? host.querySelector('[data-qty]') : dst)).focus(); if (first.length) (open || host.querySelector('[data-qty]')).select?.(); }, 70);
      el.querySelectorAll('[data-save]').forEach((btn) => (btn.onclick = async () => {
        const how = btn.dataset.save;
        const rows = [...host.children].map((l) => ({ box: l.querySelector('[data-med]'), qtyBox: l.querySelector('[data-qty]'), name: l.querySelector('[data-med]').value.trim(), qty: +l.querySelector('[data-qty]').value })).filter((l) => l.name || l.qty > 0);
        if (cut && rows.some((l) => l.name && !byLabel.has(l.name))) {
          for (const l of rows) if (l.name && !byLabel.has(l.name)) await reach(l.name).catch(() => false);
          avail();
        }
        const unknown = rows.find((l) => !byLabel.has(l.name));
        if (unknown) { toast(unknown.name ? `“${unknown.name}” is not in the medicine list — pick it from the suggestions` : 'Type the medicine for the line that has a quantity', 'warning'); unknown.box.focus(); return; }
        const noQty = rows.find((l) => !(l.qty > 0));
        if (noQty) { toast(`Enter the quantity for ${noQty.name}`, 'warning'); noQty.qtyBox.focus(); return; }
        const part = rows.find((l) => !Number.isInteger(l.qty));
        if (part) { toast(`${part.name}: a transfer is in whole units — ${part.qty} cannot be moved`, 'warning'); part.qtyBox.focus(); return; }
        if (!rows.length) { toast('Add at least one medicine and its quantity', 'warning'); host.querySelector('[data-med]').focus(); return; }
        const twice = rows.find((l, i) => rows.findIndex((x) => byLabel.get(x.name).id === byLabel.get(l.name).id) !== i);
        if (twice) { toast(`${twice.name} is on two lines — keep one line for it, with the whole quantity`, 'warning'); twice.box.focus(); return; }
        const body = { source: src(), destination: dst.value, lines: rows.map((l) => ({ medicine_id: byLabel.get(l.name).id, qty: l.qty })), reason: el.querySelector('[data-reason]').value.trim(), request_key: windowKey };
        if (how === 'emergency') {
          const c = await confirmDialog({ title: 'Emergency transfer', message: `The stock moves from ${esc(body.source)} to ${esc(body.destination)} now, before the in-charge approves. The move is flagged and the in-charge must approve it afterwards.`,
            tone: 'danger', requireReason: true, reasonLabel: 'Why it cannot wait', confirmLabel: 'Move now' });
          if (!c) return;
          Object.assign(body, { now: 'emergency', emergency_reason: c.reason });
        } else if (how === 'approve') body.now = 'approve';
        busy(btn, true);
        try {
          const t = await api.post('/pharmacy/transfers', body);
          close();
          const moved = t.status === 'received';
          toast(moved ? `${t.transfer_no}: the stock is now in ${t.destination}${t.emergency ? ' — an emergency move, for the in-charge to approve' : ''}` : `${t.transfer_no} requested${oneStep() ? ' — the in-charge’s approval moves the stock' : ''}`, 'success');
          after(t);
          if (!moved && preset.openAfter !== false) openTransfer(t.id, after, { closeWhenReceived: !!preset.closeWhenReceived });
        } catch (err) { apiError(err, 'Transfer not saved'); busy(btn, false); }
      }));
    },
  });
}

/** closeWhenReceived: opened over other work (the dispensing counter) — once the stock has arrived the drawer closes instead of showing the finished transfer. */
export async function openTransfer(id, after = () => {}, { closeWhenReceived = false } = {}) {
  const t = await api.get(`/pharmacy/transfers/${id}`);
  const w = can('inventory.write'), one = oneStep();
  const actions = [];
  const incharge = can('inventory.approve');
  const mayApprove = incharge && (t.requested_by !== state.user?.id || state.user?.role === 'admin' || setting('transfer_self_approve', '1') === '1');
  if ((w || incharge) && t.status === 'requested') actions.push(`${incharge ? '<button class="btn-secondary" data-act="reject">Reject</button>' : ''}${w ? `<button class="btn-secondary" data-act="cancel">Cancel</button>
    ${one && mayApprove ? '' : `<button class="btn-secondary" data-act="emergency" ${one ? 'data-complete' : ''} title="${one ? 'Move the stock now without the in-charge; they approve it afterwards' : 'Issue now without the in-charge; they approve it later'}">${one ? 'Emergency transfer' : 'Emergency issue'}</button>`}` : ''}
    ${mayApprove ? `<button class="btn-primary" data-act="approve" ${one ? 'data-complete' : ''}>${one ? 'Approve and move' : 'Approve'}</button>` : incharge ? '<span class="text-body-sm text-on-surface-variant">You raised this request — another in-charge, the manager or the owner approves it.</span>' : ''}`);
  // two people per transfer, as for an approval: whoever asked for the stock or moved it as an emergency does not approve that move
  const ownMove = [t.requested_by, t.issued_by].includes(state.user?.id) && state.user?.role !== 'admin' && setting('transfer_self_approve', '1') !== '1';
  if (t.emergency && !t.ratified_by && incharge) actions.push(ownMove ? '<span class="text-body-sm text-on-surface-variant">You made this emergency move — another in-charge, the manager or the owner approves it.</span>'
    : '<button class="btn-primary" data-act="ratify">Approve emergency move</button>');
  if (w && t.status === 'approved') actions.push(`<button class="btn-secondary" data-act="cancel">Cancel</button><button class="btn-primary" data-act="issue" ${one ? 'data-complete' : ''}>${one ? 'Issue and receive' : 'Issue stock'}</button>`);
  if (w && ['issued', 'partially_received'].includes(t.status)) actions.push(`${t.status === 'partially_received' ? '<button class="btn-secondary" data-act="close">Close short</button>' : ''}<button class="btn-primary" data-act="receive">Receive</button>`);
  const editable = t.status === 'requested', receiving = ['issued', 'partially_received'].includes(t.status);
  const next = { requested: one ? `In-charge: approve — the stock is issued from ${t.source} and received in ${t.destination} in the same step.` : 'In-charge: approve the requested stock.',
    approved: one ? `Issue and receive: the approved stock moves from ${t.source} to ${t.destination} in one step.` : 'Central / source store: issue the approved stock.',
    issued: 'Destination store: receive the physically delivered units.', partially_received: 'Receive the remaining units, or close short with a reason.',
    received: 'Complete. The destination can now dispense these medicines.' }[t.status] || 'Review the history below.';
  drawer({
    title: t.transfer_no, subtitle: `${esc(t.source)} → ${esc(t.destination)} · ${fmtDate(t.requested_at)}`, width: 'max-w-3xl',
    body: `<div class="p-5 space-y-4"><div class="p-3 rounded bg-surface-container-low text-body-sm"><b>Next step:</b> ${esc(next)}</div>
      <div class="flex flex-wrap gap-2 items-center">${statusPill(t.status)}${t.emergency ? (t.ratified_by ? `<span class="pill-success">Emergency · approved by ${esc(t.ratified_by_name || '')}</span>` : '<span class="pill-danger pill-dot">Emergency move · awaiting in-charge approval</span>') : ''}${t.reason ? `<span class="text-body-md text-on-surface-variant">${esc(t.reason)}</span>` : ''}${t.status === 'requested' && !can('inventory.approve') ? `<span class="text-body-sm text-on-surface-variant">Waiting for the store in-charge to approve. If it cannot wait, use ${one ? 'Emergency transfer' : 'Emergency issue'}.</span>` : ''}</div>
      <table class="tbl"><thead><tr><th>Medicine</th><th class="num">Requested</th><th class="num">Approved</th><th class="num">Issued</th><th class="num">Received</th><th class="num">At source</th></tr></thead><tbody>
      ${t.lines.map((l) => `<tr><td>${esc(l.medicine_name)} <span class="text-on-surface-variant text-body-sm">${esc(l.dispensing_unit || '')}</span>
          ${l.issues.length ? `<div class="mt-1 space-y-1">${l.issues.map((i) => `<div class="flex items-center gap-2 text-body-sm text-on-surface-variant">Batch ${esc(i.batch_no)} · exp ${esc(i.expiry.slice(0, 7))} · ${i.qty}
            ${receiving && i.qty > i.qty_received ? `<input class="field field-sm !h-7 !w-20 text-right" type="number" min="0" max="${i.qty - i.qty_received}" value="${i.qty - i.qty_received}" data-issue="${i.id}" aria-label="Quantity received">` : `· got ${i.qty_received}`}</div>`).join('')}</div>` : ''}</td>
        <td class="num">${l.qty_requested}</td>
        <td class="num">${editable ? `<input class="field field-sm !h-8 !w-20 text-right" type="number" min="0" max="${l.qty_requested}" value="${l.qty_requested}" data-approve="${l.id}" aria-label="Approved quantity">` : (l.qty_approved ?? '—')}</td>
        <td class="num">${l.qty_issued}</td><td class="num">${l.qty_received}</td><td class="num ${l.source_stock < (l.qty_approved ?? l.qty_requested) && ['requested', 'approved'].includes(t.status) ? 'text-danger' : ''}">${l.source_stock}${l.source_stock < (l.qty_approved ?? l.qty_requested) && ['requested', 'approved'].includes(t.status) ? ' <span class="pill-danger">short</span>' : ''}</td></tr>`).join('')}</tbody></table>
      <div class="grid grid-cols-2 md:grid-cols-4 gap-2 text-body-sm">${[['Requested', t.requested_by_name, t.requested_at], ['Approved', t.approved_by_name, t.approved_at], ['Issued', t.issued_by_name, t.issued_at], ['Received', t.received_by_name, t.received_at]]
        .map(([l, u, at]) => `<div class="rounded-lg bg-surface-container-low px-3 py-2"><div class="font-label-sm uppercase text-on-surface-variant">${l}</div><div>${esc(u || '—')}</div><div class="text-on-surface-variant">${at ? fmtDateTime(at) : ''}</div></div>`).join('')}</div>
      <div><h3 class="panel-title mb-1">History</h3><ul class="text-body-sm space-y-1">${t.history.map((h) => { const act = h.action.replace('transfer.', ''); return `<li>${fmtDateTime(h.created_at)} · <b>${esc(HISTORY[act] || act.replace(/_/g, ' '))}</b> by ${esc(h.user_name || '')}${h.reason ? ` — ${esc(h.reason)}` : ''}</li>`; }).join('')}</ul></div>
    </div>`,
    footer: actions.join(''),
    onMount(el, close) {
      el.querySelectorAll('[data-act]').forEach((b) => (b.onclick = async () => {
        const act = b.dataset.act, complete = b.dataset.complete !== undefined;
        let body = complete ? { complete: true } : {};
        if (['reject', 'cancel', 'close', 'emergency'].includes(act)) {
          const c = await confirmDialog({ title: act === 'emergency' ? (complete ? 'Emergency transfer' : 'Emergency issue') : `${act === 'close' ? 'Close with shortfall' : act[0].toUpperCase() + act.slice(1)} transfer`,
            message: act === 'emergency' ? (complete ? `The stock moves from ${esc(t.source)} to ${esc(t.destination)} now, before the in-charge approves. The move is flagged and the in-charge must approve it afterwards.`
                : 'Stock is issued now, before the in-charge approves. The move is flagged and the in-charge must approve it afterwards.')
              : act === 'close' ? 'Anything not received goes back to the source batch.' : 'This cannot be undone.', tone: 'danger', requireReason: true,
            reasonLabel: act === 'emergency' ? 'Why it cannot wait' : 'Reason', confirmLabel: act === 'emergency' ? (complete ? 'Move now' : 'Issue now') : 'Confirm' });
          if (!c) return;
          body.reason = c.reason;
        }
        if (act === 'approve') body.lines = [...el.querySelectorAll('[data-approve]')].map((i) => ({ id: +i.dataset.approve, qty_approved: +i.value }));
        if (act === 'receive') body.issues = [...el.querySelectorAll('[data-issue]')].map((i) => ({ id: +i.dataset.issue, qty: +i.value }));
        busy(b, true);
        try {
          const done = await api.post(`/pharmacy/transfers/${t.id}/${act}`, body);
          // said by what the transfer now is, not by the button: a move asked in one step that the server made step by step reads as that step
          const moved = done.status === 'received' && ['approve', 'emergency', 'issue'].includes(act);
          toast(moved ? `${done.transfer_no}: the stock is now in ${done.destination}${act === 'emergency' ? ' — an emergency move, for the in-charge to approve' : ''}`
            : `Transfer ${({ approve: 'approved', issue: 'issued', receive: 'received', close: 'closed', reject: 'rejected', cancel: 'cancelled', emergency: 'issued (emergency)', ratify: 'approved' })[act]}`, 'success');
          close(); after(done);
          if (!(closeWhenReceived && done.status === 'received')) openTransfer(t.id, after, { closeWhenReceived });
        } catch (err) { apiError(err); busy(b, false); }
      }));
    },
  });
}
