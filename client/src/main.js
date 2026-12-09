/* theme first, before anything paints: calm blue unless Settings chose MGM maroon */
try { document.documentElement.dataset.theme = localStorage.getItem('hms_theme') || 'calm'; } catch { document.documentElement.dataset.theme = 'calm'; }
document.querySelector('meta[name="theme-color"]')?.setAttribute('content', document.documentElement.dataset.theme === 'maroon' ? '#39171D' : '#062F5C');
import { api, token, setToken } from './api.js';
import { state, loadSession, loadMeta, refreshBadges, signIn, signOut, can, setting } from './store.js';
import { $, $$, toast, esc, initials, debounce, fmtTime, modal, labelFields, pageSkeleton } from './ui.js';
import { connect, on, onState as onWsState, subscribe } from './ws.js';
import { renderSidebar, initSidebarChrome } from './shell/sidebar.js';
import { startRouter, navigate, render } from './router.js';
import { watchAppUpdates } from './app-updates.js';
import { installInputBehavior } from './input-behavior.js';
import { startOpenLines, typedIn } from './open-line.js';
import { modeKey, MODE_WORDS } from './paper-mode.js';

boot();
watchAppUpdates();
installInputBehavior();

function openingSkeleton() {
  const overlay = document.createElement('div');
  overlay.className = 'session-loading';
  overlay.innerHTML = pageSkeleton('your workspace');
  document.body.append(overlay);
  const gate = $('#auth-gate');
  gate.inert = true;
  return () => { overlay.remove(); gate.inert = false; };
}

async function boot() {
  if (!token()) return showSignIn();
  const finish = openingSkeleton();
  try {
    await loadSession();
    await loadMeta();
    await refreshBadges();
    showShell();
  } catch (e) {
    if(e.status === 401) setToken('');
    showSignIn();
    if(e.status !== 401) toast('Could not open your workspace. Please try signing in again.', 'warning');
  } finally { finish(); }
}

/* --------------------------------------------------------------- sign in */

async function showSignIn() {
  const gate = $('#auth-gate');
  gate.classList.remove('hidden');
  $('#app-shell').classList.add('hidden');


  gate.innerHTML = `
    <div class="min-h-full grid lg:grid-cols-[1.15fr_1fr]">
      <!-- Left branding panel -->
      <div class="hidden lg:flex flex-col justify-between p-12 text-white/90 relative overflow-hidden"
           style="background:var(--login-bg)">
        <!-- pattern overlay -->
        <div class="absolute inset-0 opacity-[0.04]" style="background-image:radial-gradient(circle at 25% 55%, white 1px, transparent 1px),radial-gradient(circle at 75% 20%, white 1px, transparent 1px),radial-gradient(circle at 45% 85%, white 1px, transparent 1px),radial-gradient(circle at 85% 70%, white 1px, transparent 1px); background-size:70px 70px, 45px 45px, 55px 55px, 40px 40px;"></div>
        <!-- glow orbs -->
        <div class="absolute top-0 right-0 w-[480px] h-[480px] rounded-full opacity-[0.08]" style="background:radial-gradient(circle,rgb(var(--c-accent)) 0%,transparent 65%); transform:translate(35%,-35%);"></div>
        <div class="absolute bottom-0 left-0 w-72 h-72 rounded-full opacity-[0.06]" style="background:radial-gradient(circle,rgb(var(--c-accent)) 0%,transparent 65%); transform:translate(-35%,35%);"></div>
        <div class="absolute top-1/2 left-1/2 w-96 h-96 rounded-full opacity-[0.04]" style="background:radial-gradient(circle,#ffffff 0%,transparent 65%); transform:translate(-50%,-50%);"></div>

        <div class="relative">
          <div class="flex items-center gap-3">
            <div class="rounded-xl flex items-center justify-center" style="background:rgb(var(--c-accent) / 0.15); border:1px solid rgb(var(--c-accent) / 0.3);">
              <img src="/branding/logo" style="width:190px;height:auto;background:white;border-radius:8px;padding:4px" alt="MGM Superspeciality Hospitals">
            </div>
            <div>
              <div class="font-headline-lg text-headline-lg text-white tracking-tight">MGM HMS</div>
              <div class="font-label-sm text-label-sm uppercase tracking-widest" style="color:rgb(var(--c-accent)); opacity:0.85">Srikalahasthi, Andhra Pradesh</div>
            </div>
          </div>
        </div>

        <div class="relative max-w-lg">
          <h1 class="text-[38px] leading-[1.1] font-bold text-white tracking-tight">100 beds.<br><span style="color:var(--login-hi)">Care for every speciality.</span></h1>
          <p class="mt-4 text-body-lg text-white/60 leading-relaxed">Our mission is to bring healthcare of International standards within the reach of every individual. We are committed to excellence in education, research and healthcare for the benefit of humanity.</p>
          <div class="grid grid-cols-2 gap-3 mt-8">
            ${[
              ['groups', 'Live Patient Flow', 'Token queue synced to every desk'],
              ['payments', 'Unified Billing', 'One bill, multiple collection points'],
              ['science', 'Integrated Diagnostics', 'Lab & imaging from consultation'],
              ['dns', 'Runs on Your Server', 'No internet dependency required'],
            ].map(([i, t, s]) => `
              <div class="p-3.5 rounded-xl flex flex-col gap-1.5" style="background:rgba(255,255,255,0.05); border:1px solid rgba(255,255,255,0.07); backdrop-filter:blur(4px);">
                <span class="material-symbols-outlined text-[20px]" style="color:rgb(var(--c-accent))">${i}</span>
                <div class="font-label-lg text-label-lg text-white">${t}</div>
                <div class="text-body-sm text-white/45">${s}</div>
              </div>`).join('')}
          </div>
        </div>

        <div class="relative flex items-center gap-3 font-label-sm text-label-sm text-white/25">
          <span class="w-1.5 h-1.5 rounded-full bg-white/25"></span>NABH-aligned
          <span class="w-1.5 h-1.5 rounded-full bg-white/25"></span>Data stays on the hospital server
          <span class="w-1.5 h-1.5 rounded-full bg-white/25"></span>v1.0
        </div>
      </div>

      <!-- Right sign-in panel -->
      <div class="grid place-items-center p-6 overflow-y-auto" style="background:linear-gradient(160deg,#FAFBFC 0%,#F2F4F7 100%)">
        <div class="w-full max-w-[380px]">
          <div class="lg:hidden flex items-center gap-2.5 mb-8">
            <div class="w-9 h-9 rounded-xl flex items-center justify-center" style="background:rgb(var(--c-primary) / 0.1);border:1px solid rgb(var(--c-primary) / 0.2)">
              <img src="/branding/logo" style="width:36px;height:26px;object-fit:contain;background:white" alt="MGM Hospitals">
            </div>
            <div>
              <div class="font-headline-md text-primary leading-none">MGM HMS</div>
              <div class="font-label-sm text-label-sm text-on-surface-variant">Multi-Speciality Hospital</div>
            </div>
          </div>

          <div class="mb-7">
            <h2 class="font-headline-lg text-headline-lg text-on-surface">Staff sign in</h2>
            <p class="text-body-lg text-on-surface-variant mt-1">Use the credentials issued by your administrator.</p>
          </div>

          <form id="signin-form" class="space-y-4" autocomplete="on">
            <div>
              <label class="field-label" for="si-user">Login ID</label>
              <div class="relative">
                <span class="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-[18px] text-on-surface-variant pointer-events-none">person</span>
                <input id="si-user" name="username" class="field !pl-10" autocomplete="username" required placeholder="Your login ID">
              </div>
            </div>
            <div>
              <label class="field-label" for="si-pass">Password</label>
              <div class="relative">
                <span class="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-[18px] text-on-surface-variant pointer-events-none">lock</span>
                <input id="si-pass" name="password" type="password" class="field !pl-10 pr-10" autocomplete="current-password" required placeholder="••••••">
                <button type="button" id="si-eye" class="absolute right-1 top-1 btn-ghost !h-8 !w-8 !px-0" aria-label="Show password">
                  <span class="material-symbols-outlined text-[18px]">visibility</span>
                </button>
              </div>
            </div>
            <div>
              <label class="field-label" for="si-counter">Counter / desk <span class="normal-case tracking-normal text-on-surface-variant/70">(cash desks only)</span></label>
              <select id="si-counter" class="field"><option value="">Not at a cash counter</option></select>
            </div>

            <div id="si-error" class="hidden flex items-center gap-2 p-3 rounded-lg bg-danger-bg border border-danger/20 text-danger text-body-md">
              <span class="material-symbols-outlined text-[18px] shrink-0">error</span>
              <span id="si-error-text"></span>
            </div>

            <button class="btn-primary w-full mt-1" style="height:46px; font-size:14px; letter-spacing:0.01em;" id="si-submit">
              <span class="material-symbols-outlined text-[18px]">login</span> Sign in to MGM HMS
            </button>
          </form>

          <p class="mt-7 pt-6 border-t border-outline-variant text-body-sm text-on-surface-variant">Staff accounts are managed by the hospital administrator.</p>
        </div>
      </div>
    </div>`;


  // No credentials are ever listed on the sign-in page; demo logins are handed out separately.

  // Load counters
  fetch('/api/counters').then(r => r.ok ? r.json() : []).then(counters => {
    const sel = $('#si-counter');
    if (!sel || !counters.length) return;
    counters.forEach(c => {
      const o = document.createElement('option');
      o.value = c.id; o.textContent = c.name;
      sel.appendChild(o);
    });
  }).catch(() => {});

  // Password toggle
  const form = $('#signin-form');
  $('#si-eye').onclick = () => {
    const p = $('#si-pass');
    p.type = p.type === 'password' ? 'text' : 'password';
    $('#si-eye').firstElementChild.textContent = p.type === 'password' ? 'visibility' : 'visibility_off';
  };

  // Shared login flow
  const doLogin = async (user, pass, counter) => {
    const btn = $('#si-submit');
    btn.disabled = true;
    $('#si-error').classList.add('hidden');
    const finish = openingSkeleton();
    try {
      await signIn(user, pass, counter || null);
      await loadMeta(true);
      await refreshBadges();
      gate.classList.add('hidden');
      gate.innerHTML = '';
      showShell();
      if (location.pathname === '/login' || location.pathname === '/') navigate('/dashboard', { replace: true });
    } catch (err) {
      $('#si-error-text').textContent = err.status === 401 ? 'Login ID or password is not recognised.'
        : err.status === 429 ? 'Too many wrong attempts. Wait 10 minutes and try again, or ask the administrator.'
        : `Sign-in failed: ${err.message}`;
      $('#si-error').classList.remove('hidden');
    } finally { finish(); btn.disabled = false; }
  };

  form.onsubmit = async (e) => {
    e.preventDefault();
    await doLogin($('#si-user').value.trim(), $('#si-pass').value, $('#si-counter').value);
  };
  $('#si-user').focus();
}

/* ----------------------------------------------------------------- shell */

function showShell() {
  $('#auth-gate').classList.add('hidden');
  $('#app-shell').classList.remove('hidden');

  $('#rail-campus').textContent = setting('campus', 'Multi-Speciality Hospital');
  $('#user-name').textContent = state.user.name;
  $('#user-role').textContent = state.user.designation || state.user.role;
  $('#user-initials').textContent = initials(state.user.name);
  { const badge = $('#env-badge'); const demo = state.meta?.environment === 'demo'; badge?.classList.toggle('hidden', !demo); badge?.classList.toggle('flex', demo); }

  renderSidebar();
  initSidebarChrome();
  initTopbar();
  connect();
  wireRealtime();
  startOpenLines();   // a patient, a bill number, a receipt or a report line opens what it names, on every screen
  startRouter();

  setInterval(() => { $('#clock').textContent = new Date().toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true }); }, 1000);
  setInterval(refreshBadgesAndRail, 45000);
}

/** Change my own password: the current one is asked for, the new one is typed twice. */
function changeMyPassword() {
  const min = Math.max(4, parseInt(setting('password_min_length', '6'), 10) || 6);
  modal({
    title: 'Change my password', size: 'sm',
    subtitle: `Signed in as ${esc(state.user.username || state.user.name)}`,
    body: `<form class="space-y-3" autocomplete="off" data-pw-form>
        <div><label class="field-label">Current password</label><input class="field" type="password" name="current" autocomplete="current-password" required></div>
        <div><label class="field-label">New password</label><input class="field" type="password" name="password" autocomplete="new-password" minlength="${min}" required>
          <p class="text-body-sm text-on-surface-variant mt-1">At least ${min} characters. Not your user name, one repeated character or a common word.</p></div>
        <div><label class="field-label">New password again</label><input class="field" type="password" name="again" autocomplete="new-password" required></div>
        <label class="flex items-center gap-2 text-body-md"><input type="checkbox" data-show> Show what I type</label>
        <p class="text-body-sm text-on-surface-variant">Your other sign-ins (another computer or phone) are signed out when the password changes. This one stays signed in.</p>
      </form>`,
    footer: `<button class="btn-secondary" data-close>Cancel</button><button class="btn-primary" data-save>Change password</button>`,
    onMount(root, close) {
      const form = root.querySelector('[data-pw-form]');
      const save = root.querySelector('[data-save]');
      root.querySelector('[data-show]').onchange = (e) => form.querySelectorAll('input[name]').forEach((i) => { i.type = e.target.checked ? 'text' : 'password'; });
      form.current.focus();
      const send = async () => {
        if (!form.reportValidity()) return;
        if (form.password.value !== form.again.value) { toast('The two new passwords are not the same', 'warning'); form.again.focus(); form.again.select(); return; }
        if (form.password.value === form.current.value) { toast('The new password is the same as the current one', 'warning'); form.password.focus(); return; }
        save.disabled = true;
        try {
          await api.post('/auth/password', { current: form.current.value, password: form.password.value });
          close();
          toast('Password changed. Use the new one the next time you sign in.', 'success');
        } catch (err) {
          save.disabled = false;
          const { apiError } = await import('./views/_kit.js');
          apiError(err, 'Password not changed');
          const wrong = err?.payload?.error === 'current_password_wrong';
          (wrong ? form.current : form.password).focus();
          (wrong ? form.current : form.password).select();
        }
      };
      save.onclick = send;
      form.onsubmit = (e) => { e.preventDefault(); send(); };
      form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('input[name]')) { e.preventDefault(); const order = [form.current, form.password, form.again]; const i = order.indexOf(e.target); if (i < 2) order[i + 1].focus(); else send(); } });
    },
  });
}

function initTopbar() {
  /* --- user menu --- */
  $('#user-chip').onclick = () => {
    const u = state.user;
    modal({
      title: u.name, size: 'sm',
      subtitle: `${esc(u.designation || u.role)}${u.reg_no ? ` · Reg ${esc(u.reg_no)}` : ''}`,
      body: `<dl class="grid grid-cols-[120px_1fr] gap-y-2 text-body-lg">
          <dt class="text-on-surface-variant">Staff code</dt><dd class="font-data-mono">${esc(u.staff_code)}</dd>
          <dt class="text-on-surface-variant">Role</dt><dd>${esc(u.role)}</dd>
          ${u.qualification ? `<dt class="text-on-surface-variant">Qualification</dt><dd>${esc(u.qualification)}</dd>` : ''}
          ${u.counter ? `<dt class="text-on-surface-variant">Counter</dt><dd>${esc(u.counter.name)}</dd>` : ''}
        </dl>
        <div class="mt-4 pt-3 border-t border-outline-variant flex flex-wrap gap-2">
          <button class="btn-secondary btn-sm" data-change-password><span class="material-symbols-outlined text-[16px]">key</span> Change my password</button>
          <a href="/my-access" class="btn-secondary btn-sm" data-close>My access & diagnostics</a>
          <a href="/local-sync" class="btn-secondary btn-sm" data-close>Server & sync</a>
        </div>`,
      footer: `<button class="btn-secondary" data-close>Close</button>
               <button class="btn-danger" id="do-signout"><span class="material-symbols-outlined text-[16px]">logout</span> Sign out</button>`,
      onMount(root, close) {
        root.querySelector('#do-signout').onclick = () => { close(); signOut(); };
        root.querySelector('[data-change-password]').onclick = () => { close(); changeMyPassword(); };
      },
    });
  };

  /* --- notifications --- */
  $('#notif-btn').onclick = async () => {
    const list = await api.get('/notifications').catch(() => []);
    state.notifications = list;
    $('#notif-dot').classList.add('hidden');
    // opening the bell marks what it shows as read
    for (const n of list.filter((x) => !x.read_at)) api.post(`/notifications/${n.id}/read`).catch(() => {});
    const unread = list.filter(n => !n.read_at);
    const iconMap = { danger: ['error', 'danger-bg', 'danger'], warning: ['warning', 'warning-bg', 'warning'], info: ['info', 'info-bg', 'info'], success: ['check_circle', 'success-bg', 'success'] };
    modal({
      title: `Notifications${unread.length ? ` (${unread.length} new)` : ''}`, size: 'md',
      body: list.length ? `<ul class="divide-y divide-outline-variant -mx-5 -my-4">${list.map((n) => {
        const [ic, bg, fg] = iconMap[n.level] || iconMap.info;
        const dt = n.created_at ? new Date(n.created_at.replace(' ','T')) : null;
        const dtStr = dt ? dt.toLocaleString('en-IN', { day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit', hour12:true }) : '';
        return `
        <li class="px-5 py-3 flex gap-3 ${!n.read_at ? 'bg-surface-container-low/50' : ''} hover:bg-surface-container-low transition-colors">
          <div class="w-8 h-8 rounded-lg bg-${bg} grid place-items-center shrink-0 mt-0.5">
            <span class="material-symbols-outlined text-[16px] text-${fg}">${ic}</span>
          </div>
          <div class="min-w-0 flex-1">
            <div class="flex items-start justify-between gap-2">
              <div class="font-label-lg text-label-lg">${esc(n.title)}</div>
              ${!n.read_at ? '<span class="w-1.5 h-1.5 rounded-full bg-primary shrink-0 mt-1.5"></span>' : ''}
            </div>
            ${n.body ? `<div class="text-body-md text-on-surface-variant mt-0.5">${esc(n.body)}</div>` : ''}
            <div class="font-data-mono text-label-sm text-on-surface-variant/60 mt-1">${dtStr}</div>
          </div>
          ${n.link ? `<a href="${esc(n.link)}" class="btn-secondary btn-xs shrink-0 self-center" data-close>Open</a>` : ''}
        </li>`;
      }).join('')}</ul>`
        : `<div class="grid place-items-center py-10 text-center">
            <div class="w-12 h-12 rounded-2xl bg-surface-container flex items-center justify-center mb-2">
              <span class="material-symbols-outlined text-[24px] text-on-surface-variant/40">notifications_off</span>
            </div>
            <div class="font-title-md text-title-md">All clear</div>
            <div class="text-body-lg text-on-surface-variant mt-1">Nothing needs your attention right now.</div>
           </div>`,
      footer: `<button class="btn-secondary" data-close>Close</button>`,
    });
  };

  /* --- quick actions in the top bar (shown by permission, on every screen) --- */
  {
    const acts = [
      ['New patient', 'person_add', '/patient-record?new=1', can('patient.create'), true],
      ['Book appointment', 'event', '/appointments?new=1', can('appt.create'), false],
      ['New bill', 'add', '/bills?new=op', can('billing.create') || can('op.collect'), false],
      ['OP procedure', 'healing', '/bills?new=proc', can('billing.create') || can('op.collect'), false],
      ['IPD admission', 'bed', '/bills?new=ip', can('ipd.admit'), false],
    ].filter((a) => a[3]);
    const host = $('#quick-actions');
    if (host) {
      host.innerHTML = acts.map(([label, icon, to, , primary]) => `<a href="${to}" data-route="${to}" class="${primary ? 'btn-primary' : 'btn-secondary'} !h-9 !px-2.5 text-body-sm whitespace-nowrap" title="${label}" aria-label="${label}"><span class="material-symbols-outlined text-[16px]">${icon}</span><span data-qa-label>${label}</span></a>`).join('');
      host.onclick = (e) => { const a = e.target.closest('a[data-route]'); if (a) { e.preventDefault(); navigate(a.dataset.route); } };
      // the top bar never runs wider than the screen: quick actions shorten to icons (last first), then the demo badge goes
      const fit = () => {
        const bar = document.querySelector('#topbar > div'), env = document.getElementById('env-badge');
        if (!bar) return;
        const labels = [...host.querySelectorAll('[data-qa-label]')];
        labels.forEach((l) => l.classList.remove('hidden')); env?.classList.remove('!hidden');
        const over = () => bar.scrollWidth > bar.clientWidth + 1 || ($('#global-search')?.offsetWidth || 999) < 220;
        for (let i = labels.length - 1; i >= 0 && over(); i--) labels[i].classList.add('hidden');
        if (over()) env?.classList.add('!hidden');
      };
      fit(); setTimeout(fit, 700); window.addEventListener('resize', fit);
      // widths change when the icon font arrives, the name is filled in or a chip appears: fit again each time
      document.fonts?.ready?.then(fit).catch(() => {});
      const right = document.querySelector('#topbar > div')?.lastElementChild;
      if (right && window.ResizeObserver) new ResizeObserver(() => fit()).observe(right);
    }
  }

  /* --- new version bar: tabs left open learn when the screens were updated on the server --- */
  {
    let seen = null;
    const check = async () => {
      try {
        const { v } = await (await fetch('/api/app-version', { cache: 'no-store' })).json();
        if (seen === null) { seen = v; document.body.insertAdjacentHTML('beforeend', `<div id="build-stamp" title="The version of the screens this tab loaded" style="position:fixed;bottom:2px;right:6px;z-index:5;font:10px monospace;color:#8a94a3">build ${String(v).slice(-5)}</div>`); return; }
        if (v !== seen && !document.getElementById('update-bar') && !document.getElementById('app-update-notice')) {
          document.body.insertAdjacentHTML('afterbegin', '<div id="update-bar" role="status" style="position:fixed;z-index:200;left:0;right:0;top:0;display:flex;gap:12px;justify-content:center;align-items:center;padding:8px;background:#0b3d6b;color:#fff;font-size:14px">A new version of MGM HMS is ready. <button id="update-reload" style="background:#fff;color:#0b3d6b;border:0;border-radius:6px;padding:4px 12px;font-weight:600;cursor:pointer">Reload now</button></div>');
          document.getElementById('update-reload').onclick = () => location.reload();
        }
      } catch { /* offline: try again later */ }
    };
    check(); setInterval(check, 60000); window.addEventListener('focus', check);
  }

  /* --- sync chip --- */
  $('#sync-chip').onclick = () => navigate('/local-sync');
  $('#conn-chip').onclick = () => toast(`${document.getElementById('conn-text').textContent} — screens update by themselves while this is green.`, 'info');

  /* --- global search --- */
  const input = $('#global-search');
  const panel = $('#search-results');
  const typeColors = { patient: 'bg-info-bg text-info', bill: 'bg-warning-bg text-warning', encounter: 'bg-primary-fixed text-primary', token: 'bg-success-bg text-success' };
  const run = debounce(async () => {
    const q = input.value.trim();
    if (q.length < 2) { panel.classList.add('hidden'); return; }
    const { results } = await api.get(`/search?q=${encodeURIComponent(q)}`).catch(() => ({ results: [] }));
    if (!results.length) {
      panel.innerHTML = `<div class="p-5 text-center">
        <span class="material-symbols-outlined text-[24px] text-on-surface-variant/40">search_off</span>
        <div class="text-body-lg text-on-surface-variant mt-1">No match for &ldquo;${esc(q)}&rdquo;</div>
      </div>`;
    } else {
      panel.innerHTML = `<div class="px-3 pt-2.5 pb-1.5 font-label-sm text-label-sm uppercase tracking-widest text-on-surface-variant border-b border-outline-variant/50">${results.length} result${results.length !== 1 ? 's' : ''}</div>` +
        results.map((r, i) => `
        <button class="w-full flex items-center gap-3 px-3 py-2.5 text-left hover:bg-surface-container-low transition-colors ${i ? 'border-t border-outline-variant/50' : ''}"
                data-goto="${esc(r.route)}">
          <div class="w-8 h-8 rounded-lg bg-surface-container-low grid place-items-center shrink-0">
            <span class="material-symbols-outlined text-[17px] text-on-surface-variant">${r.icon}</span>
          </div>
          <span class="min-w-0 flex-1">
            <span class="block font-label-lg text-label-lg truncate">${esc(r.title)}</span>
            <span class="block text-body-sm text-on-surface-variant truncate">${esc(r.sub)}</span>
          </span>
          <span class="pill ${typeColors[r.type] || 'bg-neutral-bg text-neutral'}">${esc(r.type)}</span>
        </button>`).join('');
    }
    panel.classList.remove('hidden');
  }, 220);

  input.addEventListener('input', run);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { panel.classList.add('hidden'); input.blur(); }
    if (e.key === 'Enter') {
      const code = input.value.trim();
      // a scanner types the whole code and Enter: open the sample / patient / admission / bill it names
      if (/^[A-Za-z0-9-]{5,}$/.test(code)) {
        api.get(`/scan/${encodeURIComponent(code)}`).then((hit) => { panel.classList.add('hidden'); input.value = ''; navigate(hit.route); })
          .catch(() => { const f = panel.querySelector('[data-goto]'); if (f) f.click(); });
        return;
      }
      const f = panel.querySelector('[data-goto]'); if (f) f.click();
    }
  });
  panel.addEventListener('click', (e) => {
    const b = e.target.closest('[data-goto]');
    if (!b) return;
    panel.classList.add('hidden');
    input.value = '';
    navigate(b.dataset.goto);
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#global-search') && !e.target.closest('#search-results')) panel.classList.add('hidden');
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); input.focus(); input.select(); }
  });
}

/* -------------------------------------------------------------- realtime */

/**
 * The Hospital Admin changed the hospital's way of working while this screen was open. The screen is drawn again
 * at once, so a desk never goes on working the old way — unless something is being typed or a window is open:
 * then nothing is taken away, and the reader is told and refreshes when ready.
 */
let modeNotice = null;   // takes down the "mode changed" notice that is waiting on a screen with typed work
function followModeChange() {
  const mode = MODE_WORDS[setting('hospital_mode')] || 'a new';
  const here = () => location.pathname + location.search;
  const busyHere = typedIn(document.getElementById('view')) || !!document.querySelector('#modal-root [role=dialog]') || typedIn(document.getElementById('drawer-root'));
  if (!busyHere) {
    navigate(here());
    toast(`The hospital now works in ${mode} mode. This screen has been brought up to date.`, 'info', { title: 'Hospital mode changed', timeout: 9000 });
    return;
  }
  const at = here();
  modeNotice?.();
  const close = toast(`The hospital now works in ${mode} mode. Nothing you typed was touched: finish it, then refresh this screen.`, 'warning',
    { title: 'Hospital mode changed', timeout: 0, action: { label: 'Refresh this screen now', run: () => { if (here() === at) navigate(at); } } });
  // the notice stays until this screen is drawn the new way — by its button, by going to another screen, or because
  // the hospital went back to the mode this screen was drawn with
  const watch = setInterval(() => { if (state.screenMode === modeKey()) stop(); }, 1000);
  const stop = () => { clearInterval(watch); close(); if (modeNotice === stop) modeNotice = null; };
  modeNotice = stop;
}

function wireRealtime() {
  onWsState((s) => {
    const dot = $('#conn-dot'), text = $('#conn-text');
    if (!dot) return;
    const map = { live: ['#16A34A', `Live · ${s.clients} online`], connecting: ['#D97706', 'Connecting…'], offline: ['#B91C1C', 'Offline'] };
    const [colour, label] = map[s.status] || map.offline;
    dot.style.background = colour;
    dot.style.animation = s.status === 'live' ? '' : 'none';
    text.textContent = label;
  });

  subscribe(['dashboard', 'system']);
  // a setting was saved on another desk (or this desk was offline while one was): the menu follows, and when the
  // hospital has changed its way of working — paper, hybrid, paperless — the open screen follows too
  const followSettings=async()=>{
    try {
      await loadMeta(true);
      renderSidebar();
      $('#rail-campus').textContent=setting('campus','Multi-Speciality Hospital');
      if (state.screenMode !== undefined && modeKey() !== state.screenMode) followModeChange();
    } catch { /* The normal reconnect refresh retries metadata. */ }
  };
  on(['settings.changed','realtime.connected'],followSettings);
  on('roles.changed',async data=>{
    if(data?.role!==state.user?.role)return;
    try{await loadSession();await loadMeta(true);renderSidebar();}catch{/* Authentication failures use the normal session handler. */}
  });

  on('notify', (d) => {
    if (d.role && d.role !== state.user.role) return;
    toast(d.body || '', d.level || 'info', { title: d.title });
  });

  on(['encounter.created', 'encounter.stage', 'encounter.updated', 'queue.changed', 'payment.received', 'payment.cancelled', 'lab.critical', 'lab.verified',
      'bill.created', 'bill.updated', 'bill.authorized', 'orders.created', 'order.updated', 'admission.created', 'admission.updated', 'admission.discharged',
      'emergency.created', 'emergency.updated', 'indent.created', 'indent.dispensed', 'indent.updated', 'transfer.updated', 'stock.changed',
      'prescription.saved', 'pharmacy.dispensed', 'appointment.created', 'appointment.updated', 'approval.requested', 'approval.decided',
      'claim.created', 'claim.updated', 'staff-work.changed', 'quality.created', 'quality.updated', 'ot.created', 'ot.updated', 'maternity.updated', 'sync.updated'],
    throttle(refreshBadgesAndRail, 3000));

  // name every form field after its visible label, on every screen and dialog as it is drawn
  {
    let pending = 0;
    const run = () => { pending = 0; for (const id of ['view', 'modal-root']) { const el = document.getElementById(id); if (el) labelFields(el); } document.querySelectorAll('[role=dialog]').forEach(labelFields); };
    new MutationObserver(() => { if (!pending) pending = requestAnimationFrame(run); }).observe(document.body, { childList: true, subtree: true });
  }

  on('lab.critical', (d) => {
    if (!d?.critical) return;
    toast(`${d.order?.label || 'Lab result'} — ${d.critical} critical value(s)`, 'danger',
      { title: 'Critical result', timeout: 12000, action: can('lab.result') || can('patient.clinical')
        ? { label: 'Record the call', run: () => navigate('/critical-results') } : { label: 'Open laboratory', run: () => navigate('/laboratory') } });
  });

  on('emergency.created', (d) => {
    if (['1', '2'].includes(d?.triage)) {
      toast(`${d.complaint || 'New emergency'} · ${d.bay || ''}`, 'danger',
        { title: `Emergency P${d.triage} arrival`, timeout: 10000, action: { label: 'Emergency desk', run: () => navigate('/emergency') } });
    }
  });

  window.addEventListener('surely:unauthorised', () => {
    setToken('');
    location.href = '/login';
  });
}

async function refreshBadgesAndRail() {
  await refreshBadges();
  renderSidebar();
  try {
    const h = await api.get('/system/health');
    const n = (h.sync_queued || 0) + (h.sync_failed || 0);
    $('#sync-text').textContent = n;
    $('#sync-chip').classList.toggle('border-warning', n > 0);
    // shown only while something is waiting to sync — an empty queue is not news
    $('#sync-chip').classList.toggle('sm:flex', n > 0);
  } catch {}
}

function throttle(fn, ms) {
  let last = 0, pending = null;
  return (...a) => {
    const now = Date.now();
    if (now - last > ms) { last = now; fn(...a); }
    else { clearTimeout(pending); pending = setTimeout(() => { last = Date.now(); fn(...a); }, ms); }
  };
}

// expose a couple of helpers for the converted design scripts
window.MGMHMS = window.SurelyHMS = { navigate, toast, state };
