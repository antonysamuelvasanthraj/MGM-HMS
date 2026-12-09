/**
 * View router.
 *
 * Each route loads its live controller from client/src/views. Converted design
 * exports remain available as references and are never executed at runtime.
 */
import { $, esc, pageSkeleton, closeLayers } from './ui.js';
import { state, loadMeta, can, setting } from './store.js';
import { NAV, titleFor, sectionFor } from './shell/nav.js';
import { markActive } from './shell/sidebar.js';
import { resetTopics, announce } from './ws.js';
import {paperScreenBlocked,modeKey} from './paper-mode.js';

let started = false;
let current = null;          // { route, dispose }
let navToken = 0;

export function navigate(path, { replace = false } = {}) {
  if (path === location.pathname + location.search) return render(path);
  if (replace) history.replaceState({}, '', path);
  else history.pushState({}, '', path);
  return render(path);
}

export function startRouter() {
  if (started) return render(location.pathname + location.search);
  started = true;
  window.addEventListener('popstate', () => render(location.pathname + location.search));
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[href^="/"]');
    if (e.defaultPrevented || e.button !== 0 || e.shiftKey || e.altKey || !a || a.target === '_blank' || a.hasAttribute('data-stub') || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    if (a.closest('#modal-root, #drawer-root')) closeLayers();   // going to another screen from a window or the side panel: they do not stay on top of it
    navigate(a.getAttribute('href'));
  });
  return render(location.pathname + location.search);
}

function parse(path) {
  const [pathname, search] = path.split('?');
  const parts = pathname.split('/').filter(Boolean);
  const name = parts[0] || 'dashboard';
  return { name, params: parts.slice(1), query: Object.fromEntries(new URLSearchParams(search || '')), route: `/${name}`, path };
}

export async function render(path) {
  const ctx = parse(path);
  const my = ++navToken;

  // tear down the previous view
  try { current?.dispose?.(); } catch (e) { console.error('[dispose]', e); }
  current = null;
  resetTopics();

  state.route = ctx.route;
  state.screenMode = modeKey();   // the way of working this screen is drawn with: main.js draws it again when the hospital changes it
  markActive(ctx.route);
  if(paperScreenBlocked(ctx.route)){
    $('#view').innerHTML=PAPER_RECORD;
    return;
  }
  const billingDesk=ctx.route==='/billing-desk';
  const title = billingDesk?(ctx.query.desk==='pharmacy'?'Pharmacy Billing':'Reception Billing'):titleFor(ctx.route);
  const section=billingDesk?(ctx.query.desk==='pharmacy'?'Pharmacy':'Reception & OPD'):sectionFor(ctx.route);
  $('#page-title').textContent = title;
  $('#breadcrumb').innerHTML = `<span>${section || 'MGM HMS'}</span>
    <span class="material-symbols-outlined text-[13px] opacity-50">chevron_right</span>
    <span class="text-on-surface">${title}</span>`;
  document.title = `${title} · MGM HMS`;

  const host = $('#view');
  host.removeAttribute('aria-busy');
  const entries = NAV.flatMap(group => group.items).filter(item => item.route.split('?')[0] === ctx.route);
  if(entries.length&&entries.every(item=>item.manual&&setting(item.manual[0])===item.manual[1])){
    host.innerHTML='<div class="card p-6"><h2 class="text-headline-md">Paper mode</h2><p class="mt-2">This digital queue is turned off in Paper mode. Register visits and manage billing from the patient record.</p><a class="btn-primary mt-4" href="/patients">Open patients</a></div>';
    return;
  }
  if (entries.length && !entries.some(item => !item.perm || (Array.isArray(item.perm) ? item.perm.some(can) : can(item.perm)))) {
    host.innerHTML = `<div class="card p-6"><h2 class="text-headline-md">Access restricted</h2><p class="mt-2 text-on-surface-variant">Your role does not have access to this screen.</p><a href="/dashboard" class="btn-primary mt-4">Go to my dashboard</a></div>`;
    return;
  }
  host.innerHTML = pageSkeleton(title);
  host.setAttribute('aria-busy','true');

  // Only live controllers run; exported design scripts are reference material.
  let mod;
  // an address that names no screen at all is answered plainly, without trying to load anything
  if (!/^[a-z][a-z0-9-]*$/.test(ctx.name)) { host.removeAttribute('aria-busy'); host.innerHTML = notFound(ctx.name); return; }
  try {
    mod = await import(`./views/${ctx.name}.js`);
  } catch (e) {
    if (my !== navToken) return;
    host.removeAttribute('aria-busy');
    // the server answers 404 for a screen file that does not exist: that is a mistyped address, not a failed download
    let missing = false;
    try { missing = (await fetch(new URL(`./views/${ctx.name}.js`, import.meta.url), { method: 'HEAD', cache: 'no-store' })).status === 404; } catch { /* offline: fall through to the reload message */ }
    if (my !== navToken) return;
    if (missing) { host.innerHTML = notFound(ctx.name); return; }
    console.error(`[view ${ctx.name}]`, e);
    host.innerHTML = `<div class="p-6"><h2 class="text-headline-md">Could not load ${esc(title)}</h2>
      <p class="mt-2 text-on-surface-variant">The screen files could not be loaded. Reload to get the latest version.</p>
      <button class="btn-primary mt-4" data-reload-screen>Reload screen</button></div>`;
    host.querySelector('[data-reload-screen]').onclick = () => window.location.reload();
    return;
  }
  if (my !== navToken) return;
  host.scrollTop = 0;
  window.scrollTo(0, 0);
  announce(ctx.route);
  if (mod?.mount) {
    try {
      // Staff and tariffs may have changed on another desk since sign-in.
      await loadMeta(true);
      if (my !== navToken) return;
      // the hospital may have gone over to paper since this login last read the settings
      state.screenMode = modeKey();
      if (paperScreenBlocked(ctx.route)) { host.removeAttribute('aria-busy'); host.innerHTML = PAPER_RECORD; return; }
      host.innerHTML = `<div class="page-load-stage"><div class="view-root" inert aria-hidden="true"></div><div class="page-load-cover">${pageSkeleton(title)}</div></div>`;
      const dispose = await mod.mount({ ...ctx, host, root: host.querySelector('.view-root') || host });
      if (my !== navToken) { if (typeof dispose === 'function') dispose(); return; }
      current = { route: ctx.route, dispose: typeof dispose === 'function' ? dispose : null };
      if (dispose?.ready) await dispose.ready;
      if (my !== navToken) return;
      const stage = host.querySelector('.page-load-stage');
      if (stage) {
        const root = stage.querySelector('.view-root');
        root.removeAttribute('inert');
        root.removeAttribute('aria-hidden');
        root.classList.remove('view-enter');
        stage.replaceWith(root);
        root.classList.add('view-enter');
      }
      host.removeAttribute('aria-busy');
    } catch (e) {
      if (my !== navToken) return;
      host.removeAttribute('aria-busy');
      console.error(`[mount ${ctx.name}]`, e);
      host.innerHTML = `<div class="p-6"><h2 class="text-headline-md">Could not load ${esc(title)}</h2>
        <p class="mt-2 text-on-surface-variant">${esc(e.message)}</p><button class="btn-primary mt-4" data-retry>Try again</button></div>`;
      host.querySelector('[data-retry]').onclick = () => render(path);
    }
  } else {
    host.removeAttribute('aria-busy');
    host.innerHTML = notFound(ctx.name);
  }
}

const PAPER_RECORD = '<div class="p-6"><h2>Paper mode</h2><p>This clinical record is maintained on paper. Electronic documentation is available in Hybrid or Paperless mode.</p><a href="/dashboard">Return to dashboard</a></div>';

function notFound(name) {
  return `<div class="grid place-items-center py-24 text-center">
    <span class="material-symbols-outlined text-[44px] text-on-surface-variant/40">explore_off</span>
    <div class="font-headline-md text-headline-md mt-2">No such screen</div>
    <p class="text-body-lg text-on-surface-variant mt-1">There is nothing at <span class="font-data-mono">/${esc(name)}</span>. Check the address, or pick a screen from the menu.</p>
    <a href="/dashboard" class="btn-primary mt-4">Go to my dashboard</a>
  </div>`;
}

export const currentRoute = () => state.route;
