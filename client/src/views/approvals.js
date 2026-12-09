/**
 * Approvals — what the desk has asked for and someone else decides: free visits / free treatment, and a bill discount
 * sent for approval (a desk gives any discount itself now; a request made earlier is still decided here). The visit and the bill were already saved; the approver clears the balance as free,
 * puts the discount on the bill, or declines (the amount then stays payable). Every decision goes to the audit trail.
 */
import { page, eyebrow, liveChip, card, live, mountPage, api, can, esc, bind, money, pill, ago, toast, confirmDialog, apiError, state } from './_kit.js';
import { payerRequestsPanel } from '../payer-change.js';

export async function mount(ctx) {
  const root = mountPage(ctx, page({
    wide: true, eyebrow: `${eyebrow('Billing', 'approval')} ${liveChip()}`, title: 'Approvals',
    subtitle: 'Free visits, waivers and larger discounts waiting for a decision.',
    body: '<div data-payer-requests></div><div data-list></div>',
  }));
  let rows = [];
  const loadRequests = payerRequestsPanel(root.querySelector('[data-payer-requests]'));
  const pct = (r) => (r.charges > 0 ? `${Math.round(r.approval_amount / r.charges * 1000) / 10}%` : '');

  async function load() {
    loadRequests();
    const d = await api.get('/approvals');
    rows = d.rows;
    const mine = (r) => r.requested_by === state.user?.id;
    const decide = (r) => (r.kind === 'discount' ? d.can_approve_discount : d.can_approve);
    const anyDecide = d.can_approve || d.can_approve_discount;
    root.querySelector('[data-list]').innerHTML = card({
      title: `${rows.length} waiting`, subtitle: anyDecide ? '' : 'You can see the requests; an approver decides them.', pad: false,
      body: `<div class="overflow-auto max-h-[70vh]"><table class="tbl"><thead><tr><th>Patient</th><th>Bill</th><th>Asked for</th><th class="num">Amount</th><th>Reason</th><th>Asked by</th><th></th></tr></thead><tbody>
        ${rows.map((r) => `<tr>
          <td><div class="font-label-lg">${esc(r.patient_name)}</div><div class="text-body-sm text-on-surface-variant">${esc(r.uhid)}${r.token_no ? ` · token ${r.token_no}` : ''}${r.doctor_name ? ` · ${esc(r.doctor_name)}` : ''}${r.department_name ? ` · ${esc(r.department_name)}` : ''}</div></td>
          <td><span class="font-data-mono text-body-sm">${esc(r.bill_no)}</span><div class="text-body-sm text-on-surface-variant">${esc(r.bill_type)}${r.stage ? ` · ${pill(r.stage)}` : ''}</div>
            <div class="text-body-sm text-on-surface-variant max-w-[220px] truncate" title="${esc(r.items || '')}">${esc(r.items || '')}</div></td>
          <td>${r.kind === 'discount' ? '<span class="pill-info">Discount</span>' : '<span class="pill-warning">Free treatment</span>'}</td>
          <td class="num"><div class="font-semibold">${money(r.kind === 'discount' ? r.approval_amount : r.balance, 2)}</div>
            <div class="text-body-sm text-on-surface-variant">${r.kind === 'discount' ? `${pct(r)} of ${money(r.charges, 2)}${r.discount > 0 ? ` · now ${money(r.discount, 2)}` : ''}` : `of ${money(r.total, 2)}`}</div></td>
          <td class="text-body-md max-w-[240px]">${esc(r.reason || '')}</td>
          <td class="text-body-sm">${esc(r.requested_by_name || '')}<div class="text-on-surface-variant">${ago(r.requested_at)}</div></td>
          <td class="text-right whitespace-nowrap">${decide(r) ? `<button class="btn-ghost btn-sm" data-reject="${r.id}">Decline</button>
            <button class="btn-primary btn-sm" data-approve="${r.id}">${r.kind === 'discount' ? 'Approve discount' : 'Approve free'}</button>`
            : `<span class="pill-warning pill-dot">Waiting</span>${r.kind === 'discount' && mine(r) ? ` <button class="btn-ghost btn-sm" data-reject="${r.id}" data-own="1">Take back</button>` : ''}`}</td></tr>`).join('')
          || '<tr><td colspan="7" class="text-center py-10 text-on-surface-variant">Nothing is waiting for approval.</td></tr>'}</tbody></table></div>`,
    });
  }

  const row = (id) => rows.find((r) => String(r.id) === String(id)) || {};
  bind(root, 'click', '[data-approve]', async (e, b) => {
    const r = row(b.dataset.approve);
    const c = r.kind === 'discount'
      ? await confirmDialog({ title: 'Approve this discount?', confirmLabel: 'Approve discount',
        message: `<b>${money(r.approval_amount, 2)}</b> (${pct(r)} of the charges) comes off bill ${esc(r.bill_no || '')} for ${esc(r.patient_name || '')}. It is recorded as approved by you.` })
      : await confirmDialog({ title: 'Approve as free?', message: 'The outstanding amount is cleared as free treatment. It stays visible at full value in reports but is never counted as money collected.', confirmLabel: 'Approve', requireReason: false });
    if (!c) return;
    try { await api.post(`/approvals/${b.dataset.approve}/approve`, {}); toast(r.kind === 'discount' ? 'Approved — the discount is on the bill' : 'Approved — bill cleared as free', 'success'); load(); } catch (err) { apiError(err); load(); }
  });
  bind(root, 'click', '[data-reject]', async (e, b) => {
    const r = row(b.dataset.reject), own = b.dataset.own === '1';
    const c = await confirmDialog({ title: own ? 'Take the request back?' : 'Decline the request?', message: r.kind === 'discount' ? 'The bill stays as it is, with no extra discount.' : 'The fee stays payable at the desk.', tone: 'danger', confirmLabel: own ? 'Take back' : 'Decline', requireReason: true });
    if (!c) return;
    try { await api.post(`/approvals/${b.dataset.reject}/reject`, { reason: c.reason }); toast(own ? 'Request taken back' : 'Request declined', 'success'); load(); } catch (err) { apiError(err); }
  });
  return live({ topics: ['approvals', 'billing'], events: ['approval.requested', 'approval.decided', 'payment.received', 'payer_request.created', 'payer_request.decided'], load });
}

export { can };
