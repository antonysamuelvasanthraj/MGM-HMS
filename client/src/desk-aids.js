// What the billing desks share: the function keys and the "cash given" box. The pharmacy counter, the reception billing page
// and the payment window use them, so a key and the change to return mean the same at every desk.
import { money } from './ui.js';

/** The small key name shown beside the box or button it reaches. */
export const keyHint = (key) => `<kbd class="key-hint">${key}</kbd>`;

/**
 * Function keys of a desk: `keys` maps a key name ('F2') to what it does. The desk acts only while it is in front — a window
 * or a drawer opened over it has the keyboard. Returns the function that takes the keys away again; a desk that has left the
 * page for good loses them by itself.
 */
export function deskKeys(host, keys) {
  const shown = (el) => !!el && !el.classList.contains('hidden');
  const covered = () => {
    const windows = document.getElementById('modal-root'), drawers = document.getElementById('drawer-root');
    if (windows?.contains(host)) return false;            // the desk is itself the window in front
    if (shown(windows)) return true;
    return shown(drawers) && !drawers.contains(host);
  };
  const off = () => document.removeEventListener('keydown', onKey);
  function onKey(e) {
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    const act = keys[e.key];
    if (!act) return;
    // a window stacked over a billing window takes it off the page for a moment; with nothing over it, it has gone for good
    if (!host.isConnected) { if (!covered()) off(); return; }
    if (covered()) return;
    e.preventDefault();
    if (!e.repeat) act(e);
  }
  document.addEventListener('keydown', onKey);
  return off;
}

/** The box where the desk types the cash the patient handed over; under it the change to return. Nothing of it is saved. */
export const cashGivenHTML = () => `<div class="hidden rounded-lg border border-outline-variant bg-white px-3 py-2" data-cash-box>
    <label class="flex items-center justify-between gap-3 text-body-md"><span>Cash given by the patient (₹)</span>
      <input class="field field-sm !h-9 text-right font-data-mono" style="width:120px" type="number" min="0" step="1" inputmode="decimal" data-cash-given></label>
    <div class="flex items-center justify-between gap-3 mt-1.5" aria-live="polite"><span class="text-body-md text-on-surface-variant" data-cash-word>Change to return</span>
      <strong class="font-data-mono text-title-md" data-cash-change>—</strong></div></div>`;

/**
 * `cashNow()` answers the cash being taken now; with none (another mode, a payer, nothing to pay) the box is hidden.
 * Short of the amount, the line says how much is still to receive — in words, not by colour alone.
 */
export function wireCashGiven(root, cashNow) {
  const box = root.querySelector('[data-cash-box]'), input = box.querySelector('[data-cash-given]');
  const word = box.querySelector('[data-cash-word]'), amount = box.querySelector('[data-cash-change]');
  const paint = () => {
    const due = Math.max(0, Number(cashNow()) || 0);
    box.classList.toggle('hidden', !(due > 0.005));
    const given = input.value === '' ? null : Math.max(0, +input.value || 0);
    const short = given != null && given < due - 0.005;
    word.textContent = short ? 'Still to receive' : 'Change to return';
    amount.textContent = given == null ? '—' : money(Math.abs(given - due), 2);
    amount.classList.toggle('text-warning', short);
    amount.classList.toggle('text-success', given != null && !short);
  };
  input.addEventListener('input', paint);
  paint();
  return { paint, input, value: () => input.value, set: (v) => { input.value = v ?? ''; paint(); }, clear: () => { input.value = ''; paint(); } };
}
