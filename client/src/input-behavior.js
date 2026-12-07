let installed = false;
export function installInputBehavior() {
  if (installed) return;
  installed = true;
  const zeroField = target => target instanceof HTMLInputElement && target.type === 'number' && !target.readOnly && !target.disabled && /^0(?:\.0+)?$/.test(target.value);
  document.addEventListener('focusin', event => {
    if (zeroField(event.target)) event.target.select();
  });
  document.addEventListener('click', event => {
    if (zeroField(event.target)) event.target.select();
  });
  // A mouse wheel turned over a focused number box changes its value one step per notch — on an amount box that is a
  // paisa lost for every notch, without anyone typing. The wheel scrolls the window the box is in; it never changes a number.
  document.addEventListener('wheel', event => {
    const el = event.target;
    if (!(el instanceof HTMLInputElement) || el.type !== 'number' || document.activeElement !== el) return;
    event.preventDefault();
    let box = el.parentElement;
    while (box && !(box.scrollHeight > box.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
    (box || document.scrollingElement || document.documentElement).scrollBy({ top: event.deltaY, left: event.deltaX });
  }, { passive: false });
  // The same for the arrow keys in a money box (step of paise): up / down must not nudge an amount by a paisa.
  document.addEventListener('keydown', event => {
    const el = event.target;
    if ((event.key !== 'ArrowUp' && event.key !== 'ArrowDown') || !(el instanceof HTMLInputElement) || el.type !== 'number') return;
    if (el.step === 'any' || (Number(el.step) > 0 && Number(el.step) < 1)) event.preventDefault();
  });
  // Do not rewrite on input: number fields temporarily report "0" while a
  // decimal is being composed, and rewriting it would turn 0.05 into 5.
}
