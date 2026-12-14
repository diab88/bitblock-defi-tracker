// The back office page: sign-in for the one admin account, then customers, sign-ins, devices and usage.
// It talks only to ./api/ on its own hidden address; nothing here is part of the customer app.

// ---------- utilities ----------
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const view = $('#view');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const fmt = (n) => Number(n || 0).toLocaleString();
let me = null;      // the signed-in admin
let data = null;    // the latest overview
let leaving = false;

async function api(method, url, body) {
  const res = await fetch(`api/${url}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const d = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  if (!res.ok) {
    if (res.status === 401 && d?.code === 'signed_out' && me && !leaving) { leaving = true; location.reload(); }
    throw new Error(d?.error || `HTTP ${res.status}`);
  }
  return d;
}

function toast(msg, err = false) {
  const t = document.createElement('div');
  t.className = `t${err ? ' err' : ''}`;
  t.textContent = msg;
  $('#toast').append(t);
  setTimeout(() => t.remove(), err ? 6000 : 3000);
}
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

const utc = (s) => (s ? new Date(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`) : null);
const when = (s) => utc(s)?.toLocaleString() ?? '';
const day = (s) => utc(s)?.toLocaleDateString() ?? '—';
function ago(s) {
  const d = utc(s);
  if (!d) return '—';
  const m = Math.round((Date.now() - d) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const days = Math.round(h / 24);
  return days < 31 ? `${days} d ago` : d.toLocaleDateString();
}
const bytes = (n) => (!n ? '0 KB' : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const pct = (n, of) => (of ? Math.round((n / of) * 100) : 0);

const ACTIVITY = {
  signin: 'Signed in', failed: 'Failed sign-in', signup: 'Created an account', signout: 'Signed out', password_changed: 'Changed password',
  created: 'Account added', password_reset: 'Password reset', disabled: 'Account disabled', enabled: 'Account enabled',
  signed_out: 'Signed out everywhere', session_ended: 'Device signed out', deleted: 'Account deleted', legacy_moved: 'Earlier tracker moved in',
  details_changed: 'Name or email changed', plan_pro: 'Switched to Pro', plan_basic: 'Switched to Basic',
  admin_signin: 'Admin signed in', admin_failed: 'Failed admin sign-in', admin_signout: 'Admin signed out',
  admin_password_set: 'Admin password chosen', admin_password_changed: 'Admin password changed',
  signups_opened: 'Sign-ups opened', signups_closed: 'Sign-ups set to invite only',
};
const BAD = new Set(['failed', 'admin_failed', 'disabled', 'deleted']);
const GROUPS = {
  all: () => true,
  signins: (k) => ['signin', 'signup', 'signout'].includes(k),
  failed: (k) => k === 'failed' || k === 'admin_failed',
  changes: (k) => ['created', 'password_reset', 'password_changed', 'disabled', 'enabled', 'signed_out', 'session_ended', 'deleted', 'legacy_moved', 'details_changed', 'plan_pro', 'plan_basic'].includes(k),
  admin: (k) => k.startsWith('admin_') || k.startsWith('signups_'),
};

// ---------- charts ----------
const charts = [];
function destroyCharts() { while (charts.length) charts.pop().destroy(); }
function baseOptions(extra = {}) {
  const ink2 = cssVar('--ink-2'), muted = cssVar('--muted');
  return {
    responsive: true, maintainAspectRatio: false, animation: { duration: 250 },
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { labels: { color: ink2, boxWidth: 10, boxHeight: 10, useBorderRadius: true, borderRadius: 3 } },
      tooltip: { backgroundColor: cssVar('--surface'), titleColor: cssVar('--ink'), bodyColor: ink2, borderColor: cssVar('--border'), borderWidth: 1, padding: 10, boxPadding: 4, usePointStyle: true },
    },
    scales: {
      x: { ticks: { color: muted, maxRotation: 0, autoSkipPadding: 14 }, grid: { display: false }, border: { color: cssVar('--axis') } },
      y: { beginAtZero: true, ticks: { color: muted, precision: 0 }, grid: { color: cssVar('--grid') }, border: { display: false } },
    },
    ...extra,
  };
}
const chart = (canvas, config) => charts.push(new Chart(canvas, config));

// ---------- modal and drawer ----------
const modal = $('#modal');
function openModal(html, onSubmit) {
  modal.innerHTML = `<form method="dialog">${html}</form>`;
  const form = $('form', modal);
  form.querySelectorAll('[data-cancel]').forEach((b) => { b.type = 'button'; b.onclick = () => modal.close(); });
  form.onsubmit = guard(async (e) => {
    e.preventDefault();
    const btn = form.querySelector('[type=submit]');
    btn.disabled = true;
    try { await onSubmit(Object.fromEntries(new FormData(form)), form); modal.close(); } finally { btn.disabled = false; }
  });
  modal.showModal();
  form.querySelector('input:not([type=hidden]):not([readonly])')?.focus();
}
function confirmModal(title, text, label, fn, danger = false) {
  openModal(`<div class="modal-body"><h2>${esc(title)}</h2><p>${esc(text)}</p></div>
    <div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary${danger ? ' danger-fill' : ''}" type="submit">${esc(label)}</button></div>`, fn);
}
// `login` is what the customer signs in with: their email address, or the username of an account without one.
function showTempPassword(login, password, intro) {
  openModal(`<div class="modal-body"><h2>One-time password</h2><p>${esc(intro)}</p>
      <div class="secret"><code>${esc(password)}</code><button type="button" class="btn sm" data-copy>Copy</button></div>
      <p class="muted bo-note">Shown only now. Send it to them privately. They sign in with “${esc(login)}” and this password, then choose their own password.</p></div>
    <div class="modal-foot"><button class="btn primary" type="submit">Done</button></div>`, async () => {});
  $('[data-copy]', modal).onclick = guard(async () => { await navigator.clipboard.writeText(password); toast('Copied'); });
}

const drawer = $('#drawer');
const panel = $('.drawer-panel', drawer);
let drawerFor = null;
function closeDrawer() { drawer.classList.remove('open'); drawer.setAttribute('aria-hidden', 'true'); drawerFor = null; }
drawer.onclick = (e) => { if (e.target === drawer) closeDrawer(); };
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && drawer.classList.contains('open') && !modal.open) closeDrawer(); });

// ---------- sign-in ----------
// Step 1 asks for the username. The server answers whether to ask for the password or, on the admin's very
// first sign-in, to choose one (which is then saved).
function renderSignIn(step = 'username', username = '') {
  document.body.classList.add('bo-signed-out');
  $('#top').classList.add('hidden');
  const heads = {
    username: ['Back office', 'Sign in with the admin account.'],
    password: ['Sign in', `Username <strong>${esc(username)}</strong> · <a href="#" data-back>change</a>`],
    'choose-password': ['Choose your password', `First sign-in for <strong>${esc(username)}</strong>. The password you choose is saved, and from now on you sign in with it.`],
  };
  const [title, intro] = heads[step];
  view.innerHTML = `<div class="bo-auth"><div class="auth">
    <div class="auth-brand"><img src="/logo.png" alt="" width="44" height="44"><span class="brand-text"><span class="brand-name">BitBlock</span><span class="brand-sub"><b>Back office</b></span></span></div>
    <div class="card"><h1>${title}</h1><p class="intro">${intro}</p>
      <p class="error hidden" id="authError" role="alert"></p>
      <form class="form" id="authForm">
        ${step === 'username'
    ? '<label class="full">Username<input name="username" autocomplete="username" required autocapitalize="none" spellcheck="false" maxlength="64"></label>'
    : `<input name="username" autocomplete="username" value="${esc(username)}" class="hidden" readonly tabindex="-1">`}
        ${step === 'username' ? '' : `<label class="full">${step === 'password' ? 'Password' : 'New password <span class="hint">at least 10 characters</span>'}
          <input name="password" type="password" autocomplete="${step === 'password' ? 'current-password' : 'new-password'}" required ${step === 'password' ? '' : 'minlength="10"'}></label>`}
        ${step === 'choose-password' ? '<label class="full">Repeat the password<input name="password2" type="password" autocomplete="new-password" required></label>' : ''}
        <button class="btn primary block full" type="submit">${step === 'username' ? 'Continue' : step === 'password' ? 'Sign in' : 'Save password and sign in'}</button>
      </form>
    </div></div></div>`;
  const form = $('#authForm');
  const fail = (msg) => { $('#authError').textContent = msg; $('#authError').classList.remove('hidden'); };
  $('[data-back]')?.addEventListener('click', (e) => { e.preventDefault(); renderSignIn('username', username); });
  form.querySelector('input:not([readonly])').focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    const btn = form.querySelector('[type=submit]');
    btn.disabled = true;
    try {
      if (step === 'username') {
        const name = f.username.trim();
        if (!name) throw new Error('Enter the username.');
        const { next } = await api('POST', 'start', { username: name });
        return renderSignIn(next, name);
      }
      if (step === 'choose-password' && f.password !== f.password2) throw new Error('The two passwords don’t match.');
      await api('POST', step === 'password' ? 'login' : 'setup', { username: f.username, password: f.password });
      leaving = true;
      location.reload();
    } catch (err) { fail(err.message); btn.disabled = false; }
  };
}

async function signOut() {
  leaving = true;
  await fetch('api/logout', { method: 'POST' }).catch(() => {});
  location.hash = '';
  location.reload();
}

function changePassword() {
  openModal(`<div class="modal-body"><h2>Change your password</h2><p>Your other back-office sessions will be signed out.</p>
      <div class="form">
        <input name="username" value="${esc(me.username)}" autocomplete="username" class="hidden" readonly tabindex="-1">
        <label class="full">Current password<input name="current" type="password" autocomplete="current-password" required></label>
        <label class="full">New password <span class="hint">at least 10 characters</span><input name="next" type="password" autocomplete="new-password" minlength="10" required></label>
        <label class="full">Repeat new password<input name="next2" type="password" autocomplete="new-password" required></label></div></div>
    <div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary" type="submit">Save password</button></div>`,
  async (f) => {
    if (f.next !== f.next2) throw new Error('The two new passwords don’t match.');
    await api('POST', 'password', { current: f.current, next: f.next });
    toast('Password changed');
  });
}

// ---------- pages ----------
const TABS = { overview: renderOverview, customers: renderCustomers, activity: renderActivity, settings: renderSettings };
const tab = () => (TABS[location.hash.slice(1)] ? location.hash.slice(1) : 'overview');
async function route(reload = true) {
  if (!me) return;
  $$('.bo-tabs a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab()));
  destroyCharts();
  try {
    if (reload || !data) data = await api('GET', 'overview');
    TABS[tab()]();
  } catch (e) { view.innerHTML = `<div class="card empty"><h2>Something went wrong</h2><p>${esc(e.message)}</p></div>`; }
}
window.addEventListener('hashchange', () => { closeDrawer(); if (modal.open) modal.close(); route(); });
const refresh = () => route(true);

const head = (eyebrow, title, text, actions = '') => `<div class="page-head"><div><div class="eyebrow">${eyebrow}</div><h1>${title}</h1><p>${text}</p></div>${actions ? `<div class="actions">${actions}</div>` : ''}</div>`;
const kpi = (label, value, sub, hero = false) => `<div class="card kpi${hero ? ' hero' : ''}"><div class="label">${label}</div><div class="value">${value}</div><div class="sub">${sub}</div></div>`;
const addButton = '<button class="btn primary" data-add>+ Add customer</button>';
const fullName = (c) => [c.firstName, c.lastName].filter(Boolean).join(' ');
// How a customer is shown: their name, else their email address, else (older accounts) their username.
const label = (c) => fullName(c) || c.email || c.username;
// What they sign in with: the email address, or the username of an account made without one before 3.5.
const loginOf = (c) => c.email || c.username;
// First name, last name and email fields, filled with a customer's current values. The email address is needed
// for new accounts and can't be removed once there: customers sign in with it.
const detailFields = (c = {}, { optionalNames = false, emailRequired = !!c.email } = {}) => {
  const opt = optionalNames ? ' <span class="hint">optional</span>' : '';
  return `
      <label>First name${opt}<input name="firstName" value="${esc(c.firstName || '')}" maxlength="60" autocomplete="off"></label>
      <label>Last name${opt}<input name="lastName" value="${esc(c.lastName || '')}" maxlength="60" autocomplete="off"></label>
      <label class="full">Email address <span class="hint">they sign in with it</span><input name="email" type="email" value="${esc(c.email || '')}" maxlength="254" autocomplete="off" autocapitalize="none" spellcheck="false"${emailRequired ? ' required' : ''}></label>`;
};
const details = (f) => ({ firstName: f.firstName, lastName: f.lastName, email: f.email });
function bindAdd() {
  $$('[data-add]').forEach((b) => (b.onclick = () => openModal(`<div class="modal-body"><h2>Add customer</h2>
      <p>You get a one-time password to send them. They sign in with their email address and choose their own password.</p><div class="form">
      ${detailFields({}, { optionalNames: true, emailRequired: true })}</div></div>
    <div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary" type="submit">Create account</button></div>`,
  async (f) => {
    const r = await api('POST', 'customers', details(f));
    setTimeout(() => showTempPassword(r.email || r.username, r.temporaryPassword, `The account for “${r.email || r.username}” is ready.`));
    refresh();
  })));
}
// A short list with proportional bars, e.g. sign-ins by browser.
function bars(rows, total, label = (r) => r.name, value = (r) => r.n) {
  if (!rows.length || !total) return '<p class="muted bo-none">No sign-ins in the last 30 days.</p>';
  return `<div class="bo-bars">${rows.map((r) => `<div class="bo-bar"><span>${esc(label(r))}</span><span class="bo-track"><i style="width:${pct(value(r), total)}%"></i></span><b>${pct(value(r), total)}%</b></div>`).join('')}</div>`;
}

let insightBy = 'strategies';
function renderOverview() {
  const d = data, k = d.kpis;
  const attention = d.attention.slice(0, 6);
  view.innerHTML = `${head('Back office', 'Overview', 'How customers use the tracker. You see counts and sign-in details, never their amounts or entries.', `<button class="btn" data-refresh>Refresh</button>${addButton}`)}
  ${attention.length ? `<section class="card bo-attention"><div class="card-head"><div><h2>Needs attention</h2><p>${d.attention.length} item(s)</p></div></div>
    <ul>${attention.map((x) => `<li><span class="tag ${x.kind === 'failed' || x.kind === 'disabled' ? 'bad' : 'warn'}">${esc(x.kind === 'failed' ? 'sign-ins' : x.kind === 'temporary' ? 'password' : x.kind)}</span>
      <a href="#customers" data-open="${x.id}">${esc(x.email || x.username)}</a><span class="muted">${esc(x.text)}</span></li>`).join('')}</ul></section>` : ''}
  <section class="grid kpis bo-kpis">
    ${kpi('Customers', fmt(k.customers), `${k.pro} on Pro · ${k.disabled} disabled · ${k.temporary} with a one-time password`, true)}
    ${kpi('Active today', fmt(k.activeToday), `${k.active7d} in 7 days · ${k.active30d} in 30 days`)}
    ${kpi('New customers, 30 days', fmt(k.new30d), `${k.new7d} in the last 7 days`)}
    ${kpi('Sign-ins, 30 days', fmt(k.signins30d), `<span class="${k.failed24h ? 'neg' : ''}">${k.failed24h} failed in the last 24 h</span>`)}
    ${kpi('Signed-in devices', fmt(k.devices), 'browsers that are signed in right now')}
    ${kpi('Positions tracked', fmt(k.positions), `${k.openPositions} open · ${k.added30d} added in 30 days`)}
    ${kpi('Entries', fmt(k.entries), `${k.wallets} wallets · ${k.portfolios} portfolios`)}
    ${kpi('Storage', bytes(k.storageBytes), 'all customers’ trackers together')}
  </section>
  <section class="grid cols-3-2 bo-row">
    <div class="card"><div class="card-head"><div><h2>Daily activity</h2><p>Last 30 days</p></div></div><div class="chart-box sm"><canvas id="cDaily"></canvas></div></div>
    <div class="card"><div class="card-head"><div><h2>When customers sign in</h2><p>Sign-ins by hour, your local time, last 30 days</p></div></div><div class="chart-box sm"><canvas id="cHours"></canvas></div></div>
  </section>
  <section class="grid bo-three bo-row">
    ${[['Device type', d.devices.types], ['Browser', d.devices.browsers], ['Operating system', d.devices.systems]].map(([t, rows]) =>
      `<div class="card"><div class="card-head"><div><h2>${t}</h2><p>Share of sign-ins, last 30 days</p></div></div>${bars(rows, rows.reduce((s, r) => s + r.n, 0))}</div>`).join('')}
  </section>
  <section class="grid cols-2 bo-row">
    <div class="card"><div class="card-head"><div><h2>How customers use it</h2><p>Share of the ${d.adoption.customers} customer account(s)</p></div></div>
      ${bars([['Added at least one position', d.adoption.withPositions], ['Added a position in the last 30 days', d.adoption.addedRecently], ['Use wallets', d.adoption.withWallets], ['Use more than one portfolio', d.adoption.multiPortfolio]]
        .map(([name, n]) => ({ name, n })), d.adoption.customers)}</div>
    <div class="card"><div class="card-head"><div><h2>What customers track</h2><p>Names only, ranked by number of customers</p></div>
      <div class="segmented" id="insightSeg">${[['strategies', 'Strategies'], ['chains', 'Chains'], ['protocols', 'Protocols'], ['currencies', 'Currencies']].map(([v, l]) => `<button data-v="${v}" class="${insightBy === v ? 'on' : ''}">${l}</button>`).join('')}</div></div>
      <div class="table-wrap" id="insightTable">${insightTable(d.insights[insightBy])}</div></div>
  </section>`;

  const [, c2, c3, , , , , c8] = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => cssVar(`--s${i}`));
  const base = baseOptions();
  chart($('#cDaily'), { data: { labels: d.daily.map((x) => utc(`${x.date} 12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })), datasets: [
    { type: 'line', label: 'Active customers', data: d.daily.map((x) => x.active), borderColor: cssVar('--accent'), backgroundColor: cssVar('--accent'), tension: 0.3, pointRadius: 0, borderWidth: 2, order: 0 },
    { type: 'bar', label: 'Sign-ins', data: d.daily.map((x) => x.signin), backgroundColor: c2, borderRadius: 3, order: 1 },
    { type: 'bar', label: 'New accounts', data: d.daily.map((x) => x.signup), backgroundColor: c3, borderRadius: 3, order: 1 },
    { type: 'bar', label: 'Failed', data: d.daily.map((x) => x.failed), backgroundColor: c8, borderRadius: 3, order: 1 },
  ] }, options: base });
  // The server counts by UTC hour; shift to the browser's time zone (whole hours).
  const shift = -Math.round(new Date().getTimezoneOffset() / 60);
  const local = Array.from({ length: 24 }, (_, h) => d.hours[(((h - shift) % 24) + 24) % 24]);
  chart($('#cHours'), { type: 'bar', data: { labels: local.map((_, h) => `${String(h).padStart(2, '0')}h`), datasets: [{ label: 'Sign-ins', data: local, backgroundColor: c2, borderRadius: 3 }] },
    options: baseOptions({ plugins: { ...base.plugins, legend: { display: false } } }) });

  $$('#insightSeg button').forEach((b) => (b.onclick = () => {
    insightBy = b.dataset.v;
    $$('#insightSeg button').forEach((x) => x.classList.toggle('on', x === b));
    $('#insightTable').innerHTML = insightTable(d.insights[insightBy]);
  }));
  $('[data-refresh]').onclick = guard(refresh);
  $$('[data-open]').forEach((a) => (a.onclick = () => setTimeout(() => openCustomer(Number(a.dataset.open)))));
  bindAdd();
}

function insightTable(rows) {
  if (!rows.length) return '<p class="muted bo-none">Nothing tracked yet.</p>';
  return `<table><thead><tr><th>Name</th><th class="num">Customers</th><th class="num">Positions</th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td>${esc(r.name)}</td><td class="num">${r.customers}</td><td class="num">${r.positions}</td></tr>`).join('')}</tbody></table>`;
}

// ---------- customers ----------
const FILTERS = {
  all: ['All', () => true],
  active: ['Active (30 days)', (c) => c.daysActive30d > 0],
  inactive: ['Inactive', (c) => c.status === 'active' && c.daysActive30d === 0],
  pro: ['Pro', (c) => c.plan === 'pro'],
  temporary: ['One-time password', (c) => c.mustChangePassword],
  disabled: ['Disabled', (c) => c.status === 'disabled'],
};
let filter = 'all', search = '';
const origin = (c) => ({ signup: 'signed up', admin: 'added by you', legacy: 'earlier tracker moved in' })[c.createdBy] || 'from version 3.0';
const statusTags = (c) => [c.plan === 'pro' ? '<span class="tag accent">Pro</span>' : '', c.status === 'disabled' ? '<span class="tag bad">disabled</span>' : '', c.mustChangePassword ? '<span class="tag warn">one-time password</span>' : ''].filter(Boolean).join(' ');

function renderCustomers() {
  const d = data;
  view.innerHTML = `${head('Back office', 'Customers', `${d.customers.length} account(s). Passwords are never shown or stored readably; a reset gives the customer a one-time password.`,
      `<a class="btn" href="api/customers.csv" download>Download CSV</a>${addButton}`)}
    <div class="filters bo-filters"><input type="search" id="search" placeholder="Search name, email or IP address" value="${esc(search)}" aria-label="Search customers">
      <div class="segmented" id="filterSeg">${Object.entries(FILTERS).map(([v, [l, fn]]) => `<button data-v="${v}" class="${filter === v ? 'on' : ''}">${l} <span class="muted">${d.customers.filter(fn).length}</span></button>`).join('')}</div></div>
    <section class="card"><div class="table-wrap" id="customerTable"></div></section>`;
  const draw = () => {
    const q = search.trim().toLowerCase();
    const list = d.customers.filter(FILTERS[filter][1])
      .filter((c) => !q || [c.username, fullName(c), c.email, c.lastIp].some((v) => (v || '').toLowerCase().includes(q)));
    $('#customerTable').innerHTML = !list.length ? '<div class="empty"><p>No customers match.</p></div>'
      : `<table class="admin-table bo-table"><thead><tr><th>Customer</th><th>Last active</th><th>Last sign-in</th><th class="num">Sign-ins</th><th class="num">Days active</th><th class="num">Devices</th><th class="num">Positions</th><th class="num">Entries</th><th class="num">Storage</th><th></th></tr></thead><tbody>
      ${list.map((c) => { const u = c.usage; return `<tr data-id="${c.id}" tabindex="0">
        <td class="wrap"><strong>${esc(label(c))}</strong> ${statusTags(c)}
          <span class="sub">${c.email ? (fullName(c) ? `${esc(c.email)} · ` : '') : `<span class="bo-missing">No email</span> · signs in as ${esc(c.username)} · `}Joined ${day(c.createdAt)} · ${origin(c)}</span></td>
        <td title="${esc(when(c.lastSeenAt))}">${ago(c.lastSeenAt)}</td>
        <td title="${esc(when(c.lastLoginAt))}">${ago(c.lastLoginAt)}<span class="sub">${esc(c.lastDevice || '')}${c.lastIp ? ` · ${esc(c.lastIp)}` : ''}</span></td>
        <td class="num">${c.logins30d}<span class="sub">${c.logins} in total${c.failedLogins30d ? ` · <span class="neg">${c.failedLogins30d} failed</span>` : ''}</span></td>
        <td class="num">${c.daysActive30d}<span class="sub">of 30</span></td>
        <td class="num">${c.activeSessions}</td>
        <td class="num">${u ? `${u.positions}<span class="sub">${u.open} open</span>` : '—'}</td>
        <td class="num">${u?.entries ?? '—'}</td>
        <td class="num">${u ? bytes(u.sizeBytes) : '—'}</td>
        <td><button class="btn sm" data-manage>Manage</button></td></tr>`; }).join('')}</tbody></table>`;
    $$('#customerTable tr[data-id]').forEach((row) => {
      const open = () => openCustomer(Number(row.dataset.id));
      row.onclick = open;
      row.onkeydown = (e) => { if (e.key === 'Enter') open(); };
    });
  };
  draw();
  $('#search').oninput = (e) => { search = e.target.value; draw(); };
  $$('#filterSeg button').forEach((b) => (b.onclick = () => { filter = b.dataset.v; $$('#filterSeg button').forEach((x) => x.classList.toggle('on', x === b)); draw(); }));
  bindAdd();
}

// One customer: details, signed-in devices, their own activity, and the actions.
async function openCustomer(id) {
  const r = await api('GET', `customers/${id}`).catch((e) => { toast(e.message, true); return null; });
  if (!r) return;
  const c = r.customer, u = c.usage, who = label(c);
  drawerFor = id;
  const metric = (label, v) => `<div><div class="label">${label}</div><div class="v">${v}</div></div>`;
  panel.innerHTML = `<div class="drawer-head"><div><div class="eyebrow">Customer</div><h2 id="drawerTitle" class="bo-drawer-title">${esc(who)} ${statusTags(c)}</h2>
      <p class="muted">Joined ${esc(when(c.createdAt))} · ${origin(c)}</p></div><button class="icon-btn" data-close aria-label="Close"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button></div>
    <div class="actions bo-actions">
      <button class="btn" data-act="plan">${c.plan === 'pro' ? 'Switch to Basic' : 'Switch to Pro'}</button>
      <button class="btn" data-act="reset">Reset password</button>
      <button class="btn" data-act="signout" ${c.activeSessions ? '' : 'disabled'}>Sign out everywhere</button>
      <button class="btn" data-act="${c.status === 'disabled' ? 'enable' : 'disable'}">${c.status === 'disabled' ? 'Enable account' : 'Disable account'}</button>
      <button class="btn danger" data-act="delete">Delete</button></div>
    <h3 class="bo-h3">Details <button class="btn sm" data-act="details">Edit</button></h3>
    <div class="metric-grid bo-details">${metric('Name', fullName(c) ? esc(fullName(c)) : '<span class="muted">—</span>')}
      ${metric('Email address', c.email ? `<a href="mailto:${esc(c.email)}">${esc(c.email)}</a>` : '<span class="muted">—</span>')}${metric('Username', esc(c.username))}
      ${metric('Plan', c.plan === 'pro' ? 'Pro <span class="muted">· can add portfolios</span>' : 'Basic <span class="muted">· one portfolio</span>')}</div>
    <h3 class="bo-h3">Sign-ins</h3>
    <div class="metric-grid">${metric('Last sign-in', ago(c.lastLoginAt))}${metric('Last active', ago(c.lastSeenAt))}${metric('Days active, 30 days', `${c.daysActive30d} of 30`)}
      ${metric('Sign-ins, 30 days', c.logins30d)}${metric('Sign-ins in total', c.logins)}${metric('Failed, 30 days', `<span class="${c.failedLogins30d ? 'neg' : ''}">${c.failedLogins30d}</span>`)}</div>
    <h3 class="bo-h3">Usage <span class="muted">counts only</span></h3>
    ${u ? `<div class="metric-grid">${metric('Portfolios', u.portfolios)}${metric('Wallets', u.wallets)}${metric('Positions', `${u.positions} <span class="muted">(${u.open} open)</span>`)}
      ${metric('Entries', u.entries)}${metric('Latest entry date', u.lastEntryDate ? esc(u.lastEntryDate) : '—')}${metric('Storage', bytes(u.sizeBytes))}</div>` : '<p class="muted">No tracker yet.</p>'}
    <h3 class="bo-h3">Signed-in devices <span class="muted">${r.sessions.length}</span></h3>
    ${r.sessions.length ? `<div class="table-wrap"><table class="admin-table"><thead><tr><th>Device</th><th>IP address</th><th>Signed in</th><th>Last active</th><th></th></tr></thead><tbody>
      ${r.sessions.map((s) => `<tr><td>${esc(s.device)}</td><td>${esc(s.ip || '—')}</td><td title="${esc(when(s.createdAt))}">${ago(s.createdAt)}</td><td title="${esc(when(s.lastSeenAt))}">${ago(s.lastSeenAt)}</td>
        <td><button class="btn sm" data-end="${s.id}">Sign out</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">Not signed in anywhere.</p>'}
    <h3 class="bo-h3">Activity</h3>
    ${activityTable(r.activity, false)}`;
  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  $('[data-close]', panel).onclick = closeDrawer;

  const url = `customers/${c.id}`;
  const after = async (msg) => { if (msg) toast(msg); await refresh(); if (drawerFor === c.id) openCustomer(c.id); };
  const act = (name, fn) => { const b = $(`[data-act="${name}"]`, panel); if (b) b.onclick = guard(fn); };
  act('reset', () => confirmModal('Reset password?', `${who} gets a new one-time password and is signed out everywhere. Their tracker isn’t changed.`, 'Reset password', async () => {
    const x = await api('POST', `${url}/reset-password`);
    setTimeout(() => showTempPassword(loginOf(c), x.temporaryPassword, `New one-time password for “${who}”.`));
    after();
  }));
  act('details', () => openModal(`<div class="modal-body"><h2>Name and email of “${esc(who)}”</h2>
      <p>Leave a name empty to clear it. The email address can be changed, not removed: it’s how they sign in.</p><div class="form">${detailFields(c)}</div></div>
    <div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary" type="submit">Save</button></div>`,
  async (f) => { await api('PUT', `${url}/details`, details(f)); after('Details saved'); }));
  act('plan', () => (c.plan === 'pro'
    ? confirmModal('Switch to Basic?', `${who} keeps their ${u?.portfolios ?? 1} portfolio(s) and everything in them, but can’t add more portfolios.`, 'Switch to Basic',
      async () => { await api('PUT', `${url}/plan`, { plan: 'basic' }); after(`${who} is on Basic`); })
    : confirmModal('Switch to Pro?', `${who} can add more portfolios with the + button next to their portfolio.`, 'Switch to Pro',
      async () => { await api('PUT', `${url}/plan`, { plan: 'pro' }); after(`${who} is on Pro`); })));
  act('signout', async () => { const x = await api('POST', `${url}/sign-out`); after(`Signed ${who} out of ${x.sessions} device(s)`); });
  act('disable', () => confirmModal('Disable account?', `${who} is signed out and can’t sign in until you enable the account again. Their data is kept.`, 'Disable', async () => { await api('POST', `${url}/disable`); after('Account disabled'); }));
  act('enable', async () => { await api('POST', `${url}/enable`); after('Account enabled'); });
  act('delete', () => openModal(`<div class="modal-body"><h2>Delete “${esc(who)}”?</h2>
      <p>This deletes the account and its whole tracker${u ? ` (${u.portfolios} portfolio(s), ${u.positions} position(s))` : ''}. It can’t be undone. Ask them to download a backup first if they might want their data.</p>
      <div class="form"><label class="full"><span>Type ${c.email ? 'the email address' : 'the username'} <strong>${esc(loginOf(c))}</strong> to confirm</span><input name="confirm" autocomplete="off" autocapitalize="none" spellcheck="false" required></label></div></div>
    <div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary danger-fill" type="submit">Delete for good</button></div>`,
  async (f) => { await api('DELETE', url, { confirm: f.confirm.trim() }); closeDrawer(); toast(`Deleted ${who}`); refresh(); }));
  $$('[data-end]', panel).forEach((b) => (b.onclick = guard(async () => { await api('POST', `${url}/sessions/${b.dataset.end}/end`); after('Device signed out'); })));
}

// ---------- activity ----------
function activityTable(rows, withAccount = true) {
  if (!rows.length) return '<div class="empty"><p>No activity.</p></div>';
  return `<div class="table-wrap"><table class="admin-table"><thead><tr><th>When</th>${withAccount ? '<th>Account</th>' : ''}<th>Event</th><th>IP address</th><th>Device</th></tr></thead><tbody>
    ${rows.map((x) => `<tr><td title="${esc(when(x.at))}">${ago(x.at)}</td>${withAccount ? `<td>${x.user_id ? `<a href="#activity" data-open="${x.user_id}">${esc(x.email || x.username)}</a>` : esc(x.username || '—')}</td>` : ''}
      <td><span class="${BAD.has(x.kind) ? 'neg' : ''}">${esc(ACTIVITY[x.kind] || x.kind)}</span>${x.by_user ? `<span class="sub">by ${esc(x.by_user)}</span>` : ''}</td>
      <td>${esc(x.ip || '—')}</td><td title="${esc(x.user_agent || '')}">${esc(x.device || '—')}${x.by_user ? '<span class="sub">the admin’s, who did this</span>' : ''}</td></tr>`).join('')}</tbody></table></div>`;
}
let group = 'all', activitySearch = '';
function renderActivity() {
  const d = data;
  view.innerHTML = `${head('Back office', 'Activity', `Sign-ins, account changes and back-office sign-ins, newest first. Kept for ${d.activityRetentionDays} days.`)}
    <div class="filters bo-filters"><input type="search" id="aSearch" placeholder="Search account or IP address" value="${esc(activitySearch)}" aria-label="Search activity">
      <div class="segmented" id="groupSeg">${[['all', 'All'], ['signins', 'Sign-ins'], ['failed', 'Failed'], ['changes', 'Account changes'], ['admin', 'Back office']].map(([v, l]) => `<button data-v="${v}" class="${group === v ? 'on' : ''}">${l}</button>`).join('')}</div></div>
    <section class="card" id="activityCard"></section>`;
  const draw = () => {
    const q = activitySearch.trim().toLowerCase();
    const rows = d.activity.filter((x) => GROUPS[group](x.kind)).filter((x) => !q || [x.username, x.email].some((v) => (v || '').toLowerCase().includes(q)) || (x.ip || '').includes(q));
    $('#activityCard').innerHTML = activityTable(rows);
    $$('#activityCard [data-open]').forEach((a) => (a.onclick = (e) => { e.preventDefault(); openCustomer(Number(a.dataset.open)); }));
  };
  draw();
  $('#aSearch').oninput = (e) => { activitySearch = e.target.value; draw(); };
  $$('#groupSeg button').forEach((b) => (b.onclick = () => { group = b.dataset.v; $$('#groupSeg button').forEach((x) => x.classList.toggle('on', x === b)); draw(); }));
}

// ---------- settings ----------
function renderSettings() {
  const d = data, L = d.legacy;
  const address = `${location.origin}${location.pathname}`;
  view.innerHTML = `${head('Back office', 'Settings', 'Sign-ups, your admin account and this back office.')}
  <section class="grid cols-2 bo-settings">
    <div class="card"><div class="card-head"><div><h2>New accounts</h2><p>Whether anyone can create an account on the sign-in page</p></div></div>
      <div class="segmented" id="signupSeg"><button data-v="open" class="${d.settings.signupOpen ? 'on' : ''}">Sign-ups open</button><button data-v="closed" class="${d.settings.signupOpen ? '' : 'on'}">Invite only</button></div>
      <p class="muted bo-note">${d.settings.signupOpen ? 'Anyone with the link can create an account.' : 'Only you add accounts (Customers → Add customer). The landing page offers Sign in only.'}</p></div>
    <div class="card"><div class="card-head"><div><h2>Your admin account</h2><p>The only admin. It has no tracker and can’t be used on the customer pages.</p></div>
      <button class="btn" data-pw>Change password</button></div>
      <div class="metric-grid bo-two"><div><div class="label">Username</div><div class="v">${esc(me.username)}</div></div><div><div class="label">Last sign-in</div><div class="v">${esc(when(d.admin.lastLoginAt))}</div></div>
        <div><div class="label">Sign-ins</div><div class="v">${d.admin.logins}</div></div><div><div class="label">Password set</div><div class="v">${esc(day(d.admin.passwordSetAt))}</div></div></div></div>
    <div class="card"><div class="card-head"><div><h2>Back office address</h2><p>Keep it private: there is no link to it anywhere.</p></div></div>
      <div class="secret"><code class="bo-address">${esc(address)}</code><button type="button" class="btn sm" data-copy-address>Copy</button></div>
      <p class="muted bo-note">To use a different address, set <code>ADMIN_PATH</code> (8–64 letters, digits, - or _) and restart the app.</p></div>
    <div class="card"><div class="card-head"><div><h2>Tracker from the earlier version</h2><p>The single-user tracker from before accounts existed</p></div></div>
      ${L.available ? `<p>It has ${L.positions ?? 'some'} position(s). Move it into a new customer account: you get a one-time password for that account. The original file is kept as it was.</p>
        <form class="form bo-inline" id="legacyForm"><label class="full">Username for the account<input name="username" required maxlength="32" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="e.g. adam"></label>
          <button class="btn primary" type="submit">Move into new account</button></form>`
        : L.adopted ? `<p class="muted">Moved into the account <strong>${esc(L.adopted.username)}</strong>${L.adopted.at ? ` on ${esc(day(L.adopted.at))}` : ''}.</p>` : '<p class="muted">There is none on this server.</p>'}</div>
    <div class="card"><div class="card-head"><div><h2>Privacy</h2><p>What is kept about customers</p></div></div>
      <ul class="bo-list"><li>Sign-in activity, with IP address and browser, is kept for ${d.activityRetentionDays} days.</li>
        <li>Passwords are stored only as one-way hashes. Nobody, including you, can read them.</li>
        <li>You see counts from each tracker, never amounts or entries.</li></ul></div>
  </section>`;
  $$('#signupSeg button').forEach((b) => (b.onclick = guard(async () => {
    await api('PUT', 'settings', { signupOpen: b.dataset.v === 'open' });
    toast(b.dataset.v === 'open' ? 'Anyone can now create an account' : 'Only you can add accounts now');
    refresh();
  })));
  $('[data-pw]').onclick = changePassword;
  $('[data-copy-address]').onclick = guard(async () => { await navigator.clipboard.writeText(address); toast('Copied'); });
  const lf = $('#legacyForm');
  if (lf) lf.onsubmit = guard(async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(lf));
    const r = await api('POST', 'legacy/adopt', { username: f.username });
    showTempPassword(r.username, r.temporaryPassword, `The earlier tracker is now in the account “${r.username}”.`);
    refresh();
  });
}

// ---------- start ----------
const isLight = () => document.documentElement.dataset.theme === 'light';
$('#themeBtn').onclick = () => {
  document.documentElement.dataset.theme = isLight() ? 'dark' : 'light';
  try { localStorage.setItem('theme', document.documentElement.dataset.theme); } catch {}
  if (me) route(false);
};
$('#pwBtn').onclick = changePassword;
$('#outBtn').onclick = signOut;
Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;

(async () => {
  let s;
  try { s = await api('GET', 'session'); } catch { view.innerHTML = '<div class="card empty"><h2>Can’t reach the server</h2><p>Check your connection and reload the page.</p></div>'; return; }
  if (!s.admin) return renderSignIn();
  me = s.admin;
  document.body.classList.remove('bo-signed-out');
  $('#top').classList.remove('hidden');
  $('#meInitial').textContent = me.username[0];
  $('#meName').textContent = me.username;
  route();
})();
