// ---------- utilities ----------
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const view = $('#view');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const today = () => new Date().toISOString().slice(0, 10);
const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

// Every API call is scoped to the active portfolio; the server falls back to the first one if unknown.
let currentPortfolio = (() => { try { return Number(localStorage.getItem('portfolio')) || null; } catch { return null; } })();
async function api(method, url, body) {
  const headers = { ...(body ? { 'content-type': 'application/json' } : {}), ...(currentPortfolio ? { 'x-portfolio': String(currentPortfolio) } : {}) };
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  if (!res.ok) {
    if (res.status === 401 && data?.code === 'signed_out') signedOut();
    else if (res.status === 403 && data?.code === 'must_change_password') openPasswordForm(true);
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}

function toast(msg, err = false) {
  const t = document.createElement('div');
  t.className = `t${err ? ' err' : ''}`;
  t.textContent = msg;
  $('#toast').append(t);
  setTimeout(() => t.remove(), err ? 6000 : 3000);
}
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

const usd = (v, compact = false) => v === null || v === undefined ? '—'
  : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: compact && Math.abs(v) >= 1e5 ? 'compact' : 'standard', maximumFractionDigits: Math.abs(v) >= 1000 ? 0 : 2 }).format(v);
const amt = (v) => v === null || v === undefined ? '—'
  : new Intl.NumberFormat('en-US', { maximumFractionDigits: Math.abs(v) >= 100 ? 2 : Math.abs(v) >= 1 ? 4 : 6 }).format(v);
const pct = (v, d = 2) => v === null || v === undefined ? '—' : `${(v * 100).toFixed(d)}%`;
const signCls = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
const signed = (s, v) => (v > 0 ? `+${s}` : s);

function statusPill(s) {
  const cls = s === 'Open' ? 'open' : s === 'Closed' ? 'closed' : s.startsWith('Check') ? 'bad' : 'warn';
  return `<span class="pill ${cls}"><span class="dot"></span>${esc(s)}</span>`;
}

// ---------- charts ----------
const charts = [];
function destroyCharts() { while (charts.length) charts.pop().destroy(); }
const seriesColors = () => [1, 2, 3, 4, 5, 6, 7, 8].map((i) => cssVar(`--s${i}`));

function baseOptions(extra = {}) {
  const ink2 = cssVar('--ink-2'), muted = cssVar('--muted'), grid = cssVar('--grid');
  return {
    responsive: true, maintainAspectRatio: false, animation: { duration: 250 },
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { labels: { color: ink2, boxWidth: 10, boxHeight: 10, useBorderRadius: true, borderRadius: 3 } },
      tooltip: { backgroundColor: cssVar('--surface'), titleColor: cssVar('--ink'), bodyColor: ink2, borderColor: cssVar('--border'), borderWidth: 1, padding: 10, boxPadding: 4, usePointStyle: true },
    },
    scales: {
      x: { ticks: { color: muted, maxRotation: 0, autoSkipPadding: 16 }, grid: { display: false }, border: { color: cssVar('--axis') } },
      y: { ticks: { color: muted, callback: (v) => usd(v, true) }, grid: { color: grid }, border: { display: false } },
    },
    ...extra,
  };
}
function chart(canvas, config) {
  const c = new Chart(canvas, config);
  charts.push(c);
  return c;
}

// Diverging blue (gain) ↔ gray ↔ red (loss) for returns and P/L.
function mix(a, b, t) {
  const p = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [p(a), p(b)];
  return `rgb(${x.map((v, i) => Math.round(v + (y[i] - v) * t)).join(',')})`;
}
function divergingColor(v, max) {
  const t = Math.min(1, Math.abs(v) / (max || 1));
  return { bg: mix(cssVar('--div-mid'), v >= 0 ? cssVar('--div-pos') : cssVar('--div-neg'), t), ink: t > 0.55 ? '#fff' : cssVar('--ink') };
}

// ---------- state ----------
let me = null; // the signed-in account: { id, username, role, mustChangePassword }
let meta = { chains: [], strategies: [], currencies: [], wallets: [], protocols: [] };
const filters = { wallet: '', currency: '', status: '' };
let matrixMetric = 'ret';
let matrixCols = 'venue'; // 'venue' | 'chain'
let allocBy = 'byChain';
async function loadMeta() {
  meta = await api('GET', '/api/meta');
  if (meta.portfolio && meta.portfolio.id !== currentPortfolio) setPortfolioId(meta.portfolio.id);
  renderPortfolioSwitch();
}
function setPortfolioId(id) {
  currentPortfolio = id;
  try { localStorage.setItem('portfolio', String(id)); } catch {}
}

// ---------- portfolios ----------
function renderPortfolioSwitch() {
  const sel = $('#portfolioSel');
  if (!sel || !meta.portfolios) return;
  sel.innerHTML = meta.portfolios.map((p) => `<option value="${p.id}" ${p.id === currentPortfolio ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
  sel.title = meta.portfolios.map((p) => `${p.name}: ${p.wallets} wallet(s), ${p.positions} position(s)`).join('\n');
}
async function switchPortfolio(id) {
  setPortfolioId(id);
  filters.wallet = ''; // a wallet filter from another portfolio wouldn't apply
  closeDrawer();
  await loadMeta();
  toast(`Switched to “${meta.portfolio?.name}”`);
  rerender();
}
function openPortfolioManager() {
  const rows = meta.portfolios.map((p) => `<tr><td><strong>${esc(p.name)}</strong>${p.id === currentPortfolio ? ' <span class="tag accent">active</span>' : ''}<span class="sub">${p.wallets} wallet(s) · ${p.positions} position(s)</span></td>
    <td class="num"><div class="actions" style="justify-content:flex-end">${p.id === currentPortfolio ? '' : `<button class="btn sm" data-open-pf="${p.id}">Open</button>`}<button class="btn sm" data-rename-pf="${p.id}">Rename</button>
    <button class="btn sm danger" data-del-pf="${p.id}" ${p.wallets || p.positions || meta.portfolios.length === 1 ? `disabled title="${meta.portfolios.length === 1 ? 'You need at least one portfolio' : 'Only empty portfolios can be deleted'}"` : ''}>Delete</button></div></td></tr>`).join('');
  openModal(`<div class="modal-body"><h2>Portfolios</h2><p>Each portfolio has its own wallets, positions and totals.</p>
      <table><tbody>${rows}</tbody></table>
      <div class="form" style="margin-top:14px"><label class="full">New portfolio<input name="name" placeholder="e.g. Long-term holdings" maxlength="60"></label></div></div>
    <div class="modal-foot"><button class="btn" data-cancel>Close</button><button class="btn primary" type="submit">Create portfolio</button></div>`,
  async (f) => {
    if (!f.name.trim()) throw new Error('Enter a name for the new portfolio');
    const p = await api('POST', '/api/portfolios', { name: f.name });
    await switchPortfolio(p.id);
  });
  const form = modal.querySelector('form');
  $$('[data-open-pf]', form).forEach((b) => (b.onclick = guard(async () => { modal.close(); await switchPortfolio(Number(b.dataset.openPf)); })));
  $$('[data-rename-pf]', form).forEach((b) => (b.onclick = guard(async () => {
    const p = meta.portfolios.find((x) => x.id === Number(b.dataset.renamePf));
    const name = prompt('Rename portfolio', p.name);
    if (!name || name === p.name) return;
    await api('PUT', `/api/portfolios/${p.id}`, { name });
    modal.close(); await loadMeta(); toast('Renamed'); rerender();
  })));
  $$('[data-del-pf]', form).forEach((b) => (b.onclick = guard(async () => {
    const p = meta.portfolios.find((x) => x.id === Number(b.dataset.delPf));
    if (!confirm(`Delete the empty portfolio “${p.name}”?`)) return;
    await api('DELETE', `/api/portfolios/${p.id}`);
    modal.close(); await loadMeta(); toast('Portfolio deleted'); rerender();
  })));
}

// ---------- router ----------
const routes = { dashboard: renderDashboard, positions: renderPositions, wallets: renderWallets, prices: renderPrices, guide: renderGuide, admin: renderAdmin };
async function route() {
  if (!me) { if (!leaving) renderSignedOut(); return; }
  let name = (location.hash.replace('#/', '') || 'dashboard').split('?')[0];
  if (name === 'admin' && me.role !== 'admin') name = 'dashboard';
  $$('.nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === name));
  $('#sidebar').classList.remove('open');
  $('#menuBtn').setAttribute('aria-expanded', 'false');
  destroyCharts();
  try { await loadMeta(); await (routes[name] || renderDashboard)(); } catch (e) { view.innerHTML = `<div class="card empty"><h2>Something went wrong</h2><p>${esc(e.message)}</p></div>`; }
}
window.addEventListener('hashchange', route);
const rerender = () => route();

// ---------- dashboard ----------
function filterBar() {
  const w = meta.wallets.map((x) => `<option value="${x.id}" ${filters.wallet == x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
  const c = meta.currencies.map((x) => `<option ${filters.currency === x ? 'selected' : ''}>${esc(x)}</option>`).join('');
  const seg = [['', 'All'], ['open', 'Open'], ['closed', 'Closed']].map(([v, l]) => `<button data-status="${v}" class="${filters.status === v ? 'on' : ''}">${l}</button>`).join('');
  return `<div class="filters">
    <label>Wallet <select id="fWallet"><option value="">All wallets</option>${w}<option value="none" ${filters.wallet === 'none' ? 'selected' : ''}>Unassigned</option></select></label>
    <label>Currency <select id="fCurrency"><option value="">All (in USD)</option>${c}</select></label>
    <div class="segmented" id="fStatus">${seg}</div>
  </div>`;
}
function bindFilters() {
  $('#fWallet').onchange = (e) => { filters.wallet = e.target.value; rerender(); };
  $('#fCurrency').onchange = (e) => { filters.currency = e.target.value; rerender(); };
  $$('#fStatus button').forEach((b) => (b.onclick = () => { filters.status = b.dataset.status; rerender(); }));
}

async function renderDashboard() {
  await loadMeta();
  const d = await api('GET', `/api/dashboard?${new URLSearchParams(filters)}`);
  const k = d.kpis;
  const head = `<div class="page-head"><div><div class="eyebrow">Overview</div><h1>Portfolio dashboard</h1><p>All figures in USD at your current prices. Per-currency totals are in the table below.</p></div></div>`;

  if (!k.positions) {
    view.innerHTML = head + filterBar() + `<div class="card empty"><h2>No positions yet</h2><p>Add your first DeFi position to see performance, charts and the matrix here.</p>
      <div class="actions" style="justify-content:center;margin-top:14px"><button class="btn primary" id="emptyNew">+ New position</button></div></div>`;
    bindFilters();
    $('#emptyNew').onclick = () => openPositionForm();
    return;
  }

  const warn = [];
  if (k.unpriced) warn.push(`${k.unpriced} position(s) have no USD price and are left out of USD totals — <a href="#/prices">set prices</a>.`);
  if (k.incomplete) warn.push(`${k.incomplete} position(s) are incomplete and excluded from results — see <a href="#/positions">Positions</a>.`);

  view.innerHTML = head + filterBar() + (warn.length ? `<div class="banner"><span>⚠</span><div>${warn.join('<br>')}</div></div>` : '') + `
  <section class="grid kpis">
    ${kpi('Open position value', usd(k.valueOpenUsd), `${usd(k.investedOpenUsd)} deposited`, true)}
    ${kpi('Total profit / loss', `<span class="${signCls(k.pnlUsd)}">${signed(usd(k.pnlUsd), k.pnlUsd)}</span>`, `Open ${usd(k.pnlOpenUsd)} · Closed ${usd(k.pnlClosedUsd)}`)}
    ${kpi('Total return', `<span class="${signCls(k.totalReturn)}">${pct(k.totalReturn)}</span>`, `on ${usd(k.depositedUsd)} total deposits`)}
    ${kpi('Annualized (simple, weighted)', pct(k.weightedApr), 'Deposit-weighted, positions held 30+ days')}
    ${kpi('Positions', `${k.open} <span class="muted" style="font-size:15px">open</span> · ${k.closed} <span class="muted" style="font-size:15px">closed</span>`, k.incomplete ? `${k.incomplete} incomplete` : `${k.positions} total`)}
    ${kpi('Withdrawn + rewards', usd(k.withdrawalsUsd + k.rewardsUsd), `${usd(k.withdrawalsUsd)} withdrawn · ${usd(k.rewardsUsd)} rewards`)}
  </section>

  <section class="grid cols-3-2" style="margin-bottom:16px">
    <div class="card"><div class="card-head"><div><h2>Portfolio value vs. deposits</h2><p>Open positions over time, valued at current prices</p></div></div><div class="chart-box"><canvas id="cValue"></canvas></div></div>
    <div class="card"><div class="card-head"><div><h2>Cumulative profit / loss</h2><p>Open + closed, incl. withdrawals and rewards</p></div></div><div class="chart-box"><canvas id="cPnl"></canvas></div></div>
  </section>

  <section class="grid cols-2" style="margin-bottom:16px">
    <div class="card"><div class="card-head"><div><h2>Return by strategy</h2><p>Total return on deposits, per strategy type</p></div></div><div class="chart-box sm"><canvas id="cStrategy"></canvas></div></div>
    <div class="card"><div class="card-head"><div><h2>Allocation</h2><p>Current value of open positions</p></div>
      <div class="segmented" id="allocSeg">${[['byChain', 'Chain'], ['byProtocol', 'Protocol'], ['byWallet', 'Wallet'], ['byStrategy', 'Strategy']].map(([v, l]) => `<button data-v="${v}" class="${allocBy === v ? 'on' : ''}">${l}</button>`).join('')}</div></div>
      <div class="chart-box sm"><canvas id="cAlloc"></canvas></div></div>
  </section>

  <section class="card" style="margin-bottom:16px" id="matrixCard"></section>

  <section class="card" style="margin-bottom:16px">
    <div class="card-head"><div><h2>Performance matrix</h2><p>Every position: actual vs. your own target annual return (set per position; blank = none)</p></div></div>
    <div class="table-wrap">${performanceTable(d.positions)}</div>
  </section>

  <section class="card">
    <div class="card-head"><div><h2>By currency</h2><p>Native amounts — the spreadsheet's Overview sheet, one row per currency</p></div></div>
    <div class="table-wrap">${currencyTable(d.currencySummary)}</div>
  </section>`;

  bindFilters();
  $$('#allocSeg button').forEach((b) => (b.onclick = () => { allocBy = b.dataset.v; $$('#allocSeg button').forEach((x) => x.classList.toggle('on', x === b)); drawAlloc(d); }));
  $$('tr[data-id]').forEach((tr) => (tr.onclick = () => openDrawer(Number(tr.dataset.id))));

  const [c1, c2] = seriesColors();
  const labels = d.series.map((p) => p.date);
  chart($('#cValue'), {
    type: 'line',
    data: { labels, datasets: [
      { label: 'Value', data: d.series.map((p) => p.value), borderColor: c1, backgroundColor: c1, borderWidth: 2, pointRadius: 0, pointHoverRadius: 5, cubicInterpolationMode: 'monotone' },
      { label: 'Deposited', data: d.series.map((p) => p.invested), borderColor: c2, backgroundColor: c2, borderWidth: 2, borderDash: [5, 4], pointRadius: 0, pointHoverRadius: 5, stepped: 'before' },
    ] },
    options: baseOptions({ plugins: { ...baseOptions().plugins, tooltip: { ...baseOptions().plugins.tooltip, callbacks: { label: (c) => ` ${c.dataset.label}: ${usd(c.parsed.y)}` } } } }),
  });
  const pnlColor = cssVar(k.pnlUsd >= 0 ? '--div-pos' : '--div-neg');
  chart($('#cPnl'), {
    type: 'line',
    data: { labels, datasets: [{ label: 'Cumulative P/L', data: d.series.map((p) => p.pnl), borderColor: pnlColor, backgroundColor: pnlColor + '22', fill: 'origin', borderWidth: 2, pointRadius: 0, pointHoverRadius: 5, cubicInterpolationMode: 'monotone' }] },
    options: baseOptions({ plugins: { ...baseOptions().plugins, legend: { display: false }, tooltip: { ...baseOptions().plugins.tooltip, callbacks: { label: (c) => ` P/L: ${usd(c.parsed.y)}` } } } }),
  });

  const strat = d.byStrategy.filter((s) => s.ret !== null);
  chart($('#cStrategy'), {
    type: 'bar',
    data: { labels: strat.map((s) => s.name), datasets: [{ label: 'Total return', data: strat.map((s) => s.ret * 100), backgroundColor: strat.map((s) => cssVar(s.ret >= 0 ? '--div-pos' : '--div-neg')), borderRadius: 4, borderSkipped: 'start', barThickness: 18 }] },
    options: baseOptions({
      indexAxis: 'y',
      interaction: { mode: 'nearest', axis: 'y', intersect: false },
      plugins: { ...baseOptions().plugins, legend: { display: false }, tooltip: { ...baseOptions().plugins.tooltip, callbacks: { label: (c) => { const s = strat[c.dataIndex]; return [` Return: ${pct(s.ret)}`, ` P/L: ${usd(s.pnl)}`, ` Deposited: ${usd(s.deposit)}`, ` Positions: ${s.count}`]; } } } },
      scales: { x: { ticks: { color: cssVar('--muted'), callback: (v) => `${v}%` }, grid: { color: cssVar('--grid') }, border: { display: false } }, y: { ticks: { color: cssVar('--ink-2') }, grid: { display: false }, border: { color: cssVar('--axis') } } },
    }),
  });
  drawAlloc(d);
  drawMatrix(d);
}

function kpi(label, value, sub, hero = false) {
  return `<div class="card kpi${hero ? ' hero' : ''}"><div class="label">${label}</div><div class="value">${value}</div><div class="sub">${sub}</div></div>`;
}

let allocChart = null;
function drawAlloc(d) {
  if (allocChart) { allocChart.destroy(); charts.splice(charts.indexOf(allocChart), 1); }
  let groups = d[allocBy].filter((g) => g.value > 0).sort((a, b) => b.value - a.value);
  if (groups.length > 8) { // fold the tail into "Other" rather than generating a 9th hue
    const rest = groups.slice(7);
    groups = [...groups.slice(0, 7), { name: 'Other', value: rest.reduce((s, g) => s + g.value, 0) }];
  }
  const total = groups.reduce((s, g) => s + g.value, 0);
  allocChart = chart($('#cAlloc'), {
    type: 'doughnut',
    data: { labels: groups.map((g) => g.name), datasets: [{ data: groups.map((g) => g.value), backgroundColor: seriesColors(), borderColor: cssVar('--surface'), borderWidth: 2, hoverOffset: 6 }] },
    options: { responsive: true, maintainAspectRatio: false, cutout: '62%',
      plugins: { legend: { position: 'right', labels: { color: cssVar('--ink-2'), boxWidth: 10, boxHeight: 10, useBorderRadius: true, borderRadius: 3,
        generateLabels: (c) => c.data.labels.map((l, i) => ({ text: `${l}  ${total ? Math.round((c.data.datasets[0].data[i] / total) * 100) : 0}%`, fillStyle: c.data.datasets[0].backgroundColor[i], strokeStyle: 'transparent', fontColor: cssVar('--ink-2'), index: i })) } },
        tooltip: { ...baseOptions().plugins.tooltip, callbacks: { label: (c) => ` ${usd(c.parsed)} (${pct(c.parsed / total, 1)})` } } } },
  });
  if (!groups.length) $('#cAlloc').parentElement.insertAdjacentHTML('beforeend', '<p class="muted" style="position:absolute;inset:45% 0;text-align:center">No open value</p>');
}

function drawMatrix(d) {
  const M = matrixCols === 'venue' ? d.matrixByVenue : d.matrix;
  const colName = matrixCols === 'venue' ? 'protocol / venue' : 'chain';
  const strategies = Object.keys(M);
  const chains = [...new Set(strategies.flatMap((s) => Object.keys(M[s])))];
  const sumRow = (s) => Object.values(M[s]).reduce((t, c) => ({ deposit: t.deposit + c.deposit, pnl: t.pnl + c.pnl, value: t.value + c.value, count: t.count + c.count }), { deposit: 0, pnl: 0, value: 0, count: 0 });
  const ret = (c) => (c.deposit ? c.pnl / c.deposit : null);
  const val = (c) => (matrixMetric === 'ret' ? ret(c) : matrixMetric === 'pnl' ? c.pnl : c.value);
  const cells = strategies.flatMap((s) => chains.map((ch) => M[s][ch]).filter(Boolean));
  const max = Math.max(...cells.map((c) => Math.abs(val(c) ?? 0)), 1e-9);
  const fmt = (v) => (v === null ? '—' : matrixMetric === 'ret' ? pct(v, 1) : usd(v, true));
  const seqColor = (v) => { const t = Math.min(1, v / max); return { bg: mix(cssVar('--div-mid'), cssVar('--div-pos'), t), ink: t > 0.55 ? '#fff' : cssVar('--ink') }; };
  const color = (v) => (v === null ? { bg: cssVar('--div-mid'), ink: cssVar('--ink') } : matrixMetric === 'value' ? seqColor(v) : divergingColor(v, max));
  const cell = (s, ch, c) => {
    if (!c) return '<td class="cell empty">·</td>';
    const v = val(c), col = color(v);
    return `<td class="cell" style="background:${col.bg};color:${col.ink}" title="${esc(s)} · ${esc(ch)}: P/L ${usd(c.pnl)}${c.deposit ? `, return ${pct(ret(c))}, deposited ${usd(c.deposit)}` : ''}, value ${usd(c.value)}">${fmt(v)}<span class="n">${c.count} pos · ${usd(c.deposit, true)}</span></td>`;
  };
  const body = strategies.map((s) => {
    const t = sumRow(s);
    const tv = val(t);
    return `<tr><th class="row">${esc(s)}</th>${chains.map((ch) => cell(s, ch, M[s][ch])).join('')}
      <td class="cell total"><strong class="${matrixMetric === 'value' ? '' : signCls(tv)}">${fmt(tv)}</strong><span class="n">${t.count} pos</span></td></tr>`;
  }).join('');
  const all = strategies.map(sumRow).reduce((t, c) => ({ deposit: t.deposit + c.deposit, pnl: t.pnl + c.pnl, value: t.value + c.value }), { deposit: 0, pnl: 0, value: 0 });
  const gradient = matrixMetric === 'value'
    ? `linear-gradient(90deg, ${cssVar('--div-mid')}, ${cssVar('--div-pos')})`
    : `linear-gradient(90deg, ${cssVar('--div-neg')}, ${cssVar('--div-mid')}, ${cssVar('--div-pos')})`;
  const scale = matrixMetric === 'value' ? `<span>$0</span><span class="bar" style="background:${gradient}"></span><span>${fmt(max)}</span>`
    : `<span>${fmt(-max)}</span><span class="bar" style="background:${gradient}"></span><span>${fmt(max)}</span>`;
  $('#matrixCard').innerHTML = `<div class="card-head"><div><h2>Strategy × ${colName} matrix</h2><p>Where your returns come from. Hover a cell for details.</p></div>
    <div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap"><div class="scale">${scale}</div>
    <div class="segmented" id="mCols">${[['venue', 'By venue'], ['chain', 'By chain']].map(([v, l]) => `<button data-v="${v}" class="${matrixCols === v ? 'on' : ''}">${l}</button>`).join('')}</div>
    <div class="segmented" id="mSeg">${[['ret', 'Return'], ['pnl', 'P/L'], ['value', 'Value']].map(([v, l]) => `<button data-v="${v}" class="${matrixMetric === v ? 'on' : ''}">${l}</button>`).join('')}</div></div></div>
    ${strategies.length ? `<div class="table-wrap"><table class="heat"><thead><tr><th></th>${chains.map((c) => `<th style="text-align:center">${esc(c)}</th>`).join('')}<th style="text-align:center">Total</th></tr></thead><tbody>${body}
      <tr class="grand"><th class="row">All strategies</th>${chains.map(() => '<td></td>').join('')}<td class="cell total"><strong class="${matrixMetric === 'value' ? '' : signCls(val(all))}">${fmt(val(all))}</strong><span class="n">matches the Total profit / loss tile</span></td></tr>
      </tbody></table></div>` : '<p class="muted">No priced, complete positions to show.</p>'}`;
  $$('#mSeg button').forEach((b) => (b.onclick = () => { matrixMetric = b.dataset.v; drawMatrix(d); }));
  $$('#mCols button').forEach((b) => (b.onclick = () => { matrixCols = b.dataset.v; drawMatrix(d); }));
}

function returnBar(v, max) {
  if (v === null) return '—';
  const w = Math.min(50, (Math.abs(v) / (max || 1)) * 50);
  const col = cssVar(v >= 0 ? '--div-pos' : '--div-neg');
  const style = v >= 0 ? `left:50%;width:${w}%` : `right:50%;width:${w}%`;
  return `<div class="rbar"><span class="${signCls(v)}">${pct(v)}</span><span class="track"><span class="mid"></span><span class="fill" style="${style};background:${col}"></span></span></div>`;
}

// Target = the user's own "target annual return" on the position (never defaulted). vs. target needs both a
// target and 30+ days of history (MIN_DAYS_FOR_ANNUALIZED on the server).
const targetValue = (r) => (r.expected_return === null || r.expected_return === undefined ? '<span class="muted" title="No target set. Add one with Edit → Target annual return.">Not set</span>' : pct(r.expected_return));
function vsTargetCell(m) {
  const t = m.target || { status: 'none' };
  if (t.status === 'none') return '<span class="muted" title="No target set for this position">—</span>';
  if (t.status === 'too-early') return `<span class="muted" title="Compared after 30 days: annualizing ${m.duration ?? 0} day(s) of P/L would exaggerate it">after 30 d</span>`;
  return `<span class="${signCls(t.gap)}" title="Simple annualized return ${pct(m.annualized)} − your target ${pct(t.target)}">${signed(pct(t.gap), t.gap)}</span>`;
}
const annualizedNote = (m) => (m.annualized !== null && !m.annualizedReliable ? `<span class="sub" title="Held under 30 days: annualizing this short a period exaggerates it">under 30 days</span>` : '');

function performanceTable(rows) {
  // Scale the bars on positions with a meaningful annual figure, so one 2-day outlier doesn't flatten the rest.
  const max = Math.max(...rows.filter((r) => r.metrics.annualizedReliable).map((r) => Math.abs(r.metrics.annualized ?? 0)), 1e-9);
  const maxT = Math.max(...rows.map((r) => Math.abs(r.metrics.totalReturn ?? 0)), 1e-9);
  return `<table><thead><tr><th>Position</th><th>Status</th><th class="num">Deposit</th><th class="num">Value</th><th class="num">P/L</th><th class="num">Total return</th><th class="num">Annualized</th><th class="num" title="Your own target, set on each position (Edit → Target annual return). Never filled in by the app.">Your target</th><th class="num" title="Annualized (simple) − your target, once a position has 30+ days">vs. target</th><th class="num">Days</th></tr></thead><tbody>
  ${rows.map((r) => {
    const m = r.metrics;
    return `<tr class="click ${m.status === 'Closed' ? 'closed' : ''}" data-id="${r.id}">
      <td class="name-col"><strong>${esc(r.protocol || r.strategy || 'Untitled')}</strong><span class="sub">${esc([r.strategy, r.chain, r.wallet].filter(Boolean).join(' · '))}</span></td>
      <td>${statusPill(m.status)}</td>
      <td class="num">${amt(m.capital ?? r.deposit)} <span class="muted">${esc(r.currency || '')}</span></td>
      <td class="num">${amt(m.currentValue)}</td>
      <td class="num ${signCls(m.pnl)}">${m.pnl === null ? '—' : signed(amt(m.pnl), m.pnl)}<span class="sub">${m.pnlUsd !== null ? usd(m.pnlUsd) : ''}</span></td>
      <td class="num">${returnBar(m.totalReturn, maxT)}</td>
      <td class="num">${returnBar(m.annualized, max)}${annualizedNote(m)}</td>
      <td class="num">${targetValue(r)}</td>
      <td class="num">${vsTargetCell(m)}</td>
      <td class="num">${m.duration ?? '—'}</td></tr>`;
  }).join('')}</tbody></table>`;
}

function currencyTable(rows) {
  return `<table><thead><tr><th>Currency</th><th class="num">Positions</th><th class="num">Open</th><th class="num">Closed</th><th class="num">Incomplete</th><th class="num">Deposit</th><th class="num">Open value</th><th class="num">Open P/L</th><th class="num">Closed P/L</th><th class="num">Total P/L</th><th class="num">Withdrawals</th><th class="num">USD price</th><th class="num">Total P/L (USD)</th></tr></thead><tbody>
  ${rows.map((r) => `<tr><td><strong>${esc(r.currency)}</strong></td><td class="num">${r.total}</td><td class="num">${r.open}</td><td class="num">${r.closed}</td><td class="num">${r.incomplete}</td>
    <td class="num">${amt(r.deposit)}</td><td class="num">${amt(r.openValue)}</td><td class="num ${signCls(r.openPnl)}">${amt(r.openPnl)}</td><td class="num ${signCls(r.closedPnl)}">${amt(r.closedPnl)}</td>
    <td class="num ${signCls(r.totalPnl)}"><strong>${amt(r.totalPnl)}</strong></td><td class="num">${amt(r.withdrawals)}</td><td class="num">${r.usdPrice ? usd(r.usdPrice) : '<a href="#/prices">set</a>'}</td><td class="num ${signCls(r.totalPnlUsd)}">${usd(r.totalPnlUsd)}</td></tr>`).join('')}
  </tbody></table>`;
}

// ---------- positions ----------
let posSearch = '';
async function renderPositions() {
  await loadMeta();
  const rows = await api('GET', '/api/positions');
  view.innerHTML = `<div class="page-head"><div><h1>Positions</h1><p>Your journal of DeFi strategies — the spreadsheet's Strategies sheet. Click a row to update it.</p></div>
    <div class="actions"><input id="pSearch" placeholder="Search protocol, chain, wallet…" value="${esc(posSearch)}" style="width:240px"><a class="btn" href="/api/export.csv">Export CSV</a></div></div>
    <div class="card">${rows.length ? `<div class="table-wrap"><table id="pTable"><thead><tr><th>Wallet</th><th>Strategy</th><th>Protocol</th><th>Chain</th><th>Entry</th><th>Valued</th><th class="num">Deposit</th><th class="num">Current value</th><th class="num">Withdrawn</th><th class="num">Rewards</th><th class="num">Fees</th><th class="num">P/L</th><th class="num">Return</th><th class="num">Annualized</th><th class="num" title="Your own target, set on each position (Edit → Target annual return)">Your target</th><th class="num" title="Annualized − your target, once a position has 30+ days">vs. target</th><th>Status</th></tr></thead><tbody>
    ${rows.map((r) => { const m = r.metrics; return `<tr class="click ${m.status === 'Closed' ? 'closed' : ''}" data-id="${r.id}" data-q="${esc([r.wallet, r.strategy, r.protocol, r.chain, r.currency, r.comments].join(' ').toLowerCase())}">
      <td>${esc(r.wallet || '—')}</td><td>${esc(r.strategy || '—')}</td><td><strong>${esc(r.protocol || '—')}</strong></td><td>${esc(r.chain || '—')}</td>
      <td class="num">${esc(r.entry_date || '—')}</td><td class="num">${esc(r.closed ? r.exit_date : m.valuationDate || '—')}</td>
      <td class="num">${amt(m.capital ?? r.deposit)} <span class="muted">${esc(r.currency || '')}</span>${m.added ? `<span class="sub">incl. ${amt(m.added)} added</span>` : ''}</td><td class="num">${amt(m.currentValue)}</td>
      <td class="num">${m.withdrawals ? amt(m.withdrawals) : '—'}</td><td class="num">${m.rewards ? amt(m.rewards) : '—'}</td><td class="num">${m.fees ? amt(m.fees) : '—'}</td>
      <td class="num ${signCls(m.pnl)}">${m.pnl === null ? '—' : signed(amt(m.pnl), m.pnl)}</td><td class="num ${signCls(m.totalReturn)}">${pct(m.totalReturn)}</td><td class="num ${signCls(m.annualized)}">${pct(m.annualized)}${annualizedNote(m)}</td>
      <td class="num">${targetValue(r)}</td><td class="num">${vsTargetCell(m)}</td>
      <td>${statusPill(m.status)}</td></tr>`; }).join('')}
    </tbody></table></div>` : `<div class="empty"><h2>No positions yet</h2><p>Start with “+ New position”.</p></div>`}</div>`;
  $$('#pTable tbody tr').forEach((tr) => (tr.onclick = () => openDrawer(Number(tr.dataset.id))));
  const s = $('#pSearch');
  const apply = () => { posSearch = s.value; const q = s.value.toLowerCase(); $$('#pTable tbody tr').forEach((tr) => tr.classList.toggle('hidden', !tr.dataset.q.includes(q))); };
  s.oninput = apply; apply();
}

// ---------- modal & forms ----------
const modal = $('#modal');
function openModal(html, onSubmit) {
  modal.oncancel = null; // a forced dialog (new password) blocks Esc; others don't
  delete modal.dataset.kind;
  modal.innerHTML = `<form method="dialog">${html}</form>`;
  const form = modal.querySelector('form');
  // Cancel must not be a submit button, or Enter in a field would trigger it instead of Save.
  form.querySelectorAll('[data-cancel]').forEach((b) => { b.type = 'button'; b.onclick = () => modal.close(); });
  form.onsubmit = guard(async (e) => {
    e.preventDefault();
    const btn = form.querySelector('[type=submit]');
    btn.disabled = true;
    try { await onSubmit(Object.fromEntries(new FormData(form)), form); modal.close(); } finally { btn.disabled = false; }
  });
  modal.showModal();
  (form.querySelector('[autofocus]') || form.querySelector('input:not([type=hidden]), select'))?.focus();
}
const opts = (list, sel) => list.map((x) => `<option ${x === sel ? 'selected' : ''}>${esc(x)}</option>`).join('');

function openPositionForm(p = null, prefill = {}) {
  const v = { ...(p || {}), ...prefill };
  const edit = !!p;
  const walletOpts = meta.wallets.map((w) => `<option value="${w.id}" ${v.wallet_id == w.id ? 'selected' : ''}>${esc(w.name)}</option>`).join('');
  openModal(`<div class="modal-body"><h2>${edit ? 'Edit position' : 'New position'}</h2>
    <p>${edit ? 'Change the position details. Use the position’s actions to record valuations, withdrawals, rewards or fees.' : 'One row per wallet and deposit. Record all amounts in the position’s currency.'}</p>
    <div class="form">
      <label>Wallet<select name="wallet_id"><option value="">— Unassigned —</option>${walletOpts}</select></label>
      <label>Strategy *<select name="strategy" required><option value=""></option>${opts(meta.strategies, v.strategy)}</select></label>
      <label>Protocol / platform<input name="protocol" list="dlProtocols" value="${esc(v.protocol)}" placeholder="e.g. Aave V3"></label>
      <label>Chain *<input name="chain" list="dlChains" value="${esc(v.chain)}" required placeholder="e.g. Arbitrum"></label>
      <label>Currency *<input name="currency" list="dlCurrencies" value="${esc(v.currency)}" required placeholder="e.g. USDC"></label>
      <label>Target annual return (optional) <span class="hint">your own goal, as a simple APR in %, e.g. 8. Leave blank for no target. The app never sets one for you.</span><input name="expected_return" type="number" step="any" value="${v.expected_return != null ? +(v.expected_return * 100).toFixed(6) : ''}"></label>
      <label>Entry date *<input name="entry_date" type="date" value="${esc(v.entry_date || today())}" required></label>
      <label>Deposit *<input name="deposit" type="number" step="any" min="0" value="${v.deposit ?? ''}" required></label>
      ${edit ? '' : `<label>Current value <span class="hint">what the platform shows now</span><input name="current_value" type="number" step="any" min="0" value="${v.current_value ?? ''}" placeholder="defaults to deposit"></label>
      <label>Valuation date<input name="valuation_date" type="date" value="${today()}"></label>`}
      <label class="full">Comments<textarea name="comments" rows="2">${esc(v.comments)}</textarea></label>
    </div>
    <datalist id="dlChains">${opts(meta.chains)}</datalist><datalist id="dlCurrencies">${opts(meta.currencies)}</datalist><datalist id="dlProtocols">${opts(meta.protocols)}</datalist>
    </div><div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary" type="submit">${edit ? 'Save' : 'Add position'}</button></div>`,
  async (f) => {
    const body = { ...f, expected_return: f.expected_return === '' ? null : Number(f.expected_return) / 100 };
    if (!edit && body.current_value === '') body.current_value = body.deposit;
    if (edit) { await api('PUT', `/api/positions/${p.id}`, body); toast('Position saved'); openDrawer(p.id); }
    else { const r = await api('POST', '/api/positions', body); toast('Position added'); openDrawer(r.id); }
    rerender();
  });
}

const EVENT_LABELS = {
  valuation: ['Update value', 'Enter the actual remaining value the platform shows now. Withdrawals recorded before this date are treated as already reflected in it.'],
  withdrawal: ['Record withdrawal', 'Money taken out of the position. Deposit and profit stay unchanged; current value goes down.'],
  reward: ['Add a reward payment', 'Rewards received separately — only if not already in the position value or a withdrawal. Convert other tokens to this position’s currency first.'],
  deposit: ['Add capital', 'Money or tokens added to this position after it started (a top-up). Raises the amount invested, not the profit.'],
  fee: ['Record fee', 'Costs not already deducted from the position value, withdrawals or rewards (e.g. gas, bridge fees).'],
};
// Rewards: either the platform's total-to-date (replaces the total) or one payment (adds to it).
function openRewardForm(p) {
  const cur = esc(p.currency || '');
  const now = p.metrics.rewards || 0;
  openModal(`<div class="modal-body"><h2>Rewards</h2><p>Rewards to date on this position: <strong>${amt(now)} ${cur}</strong>. Fees are recorded separately with <em>Fee</em>.</p>
    <div class="mode-choice">
      <label><input type="radio" name="mode" value="total" checked><div><b>Update total rewards to date</b><span>Enter the total the platform shows now. It <u>replaces</u> the current total: ${amt(now)} → your number.</span></div></label>
      <label><input type="radio" name="mode" value="payment"><div><b>Add one reward payment</b><span>A single payment you received. It is <u>added</u> to the current total.</span></div></label>
    </div>
    <div class="form">
      <label>Date<input name="date" type="date" value="${today()}" required></label>
      <label><span data-amount-label>Total rewards to date (${cur})</span><input name="amount" type="number" step="any" min="0" required autofocus></label>
      <label class="full">Note<input name="note" placeholder="optional, e.g. claimed on the platform"></label>
      <p class="full muted" data-preview style="margin:0;font-size:12px"></p></div></div>
    <div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary" type="submit">Save</button></div>`,
  async (f) => {
    const type = f.mode === 'total' ? 'reward_total' : 'reward';
    await api('POST', `/api/positions/${p.id}/events`, { type, date: f.date, amount: f.amount, note: f.note });
    toast(type === 'reward_total' ? `Rewards to date set to ${amt(Number(f.amount))} ${p.currency || ''}` : 'Reward payment added');
    openDrawer(p.id); rerender();
  });
  const form = modal.querySelector('form');
  const preview = () => {
    const mode = form.mode.value, v = Number(form.amount.value);
    $('[data-amount-label]', form).textContent = mode === 'total' ? `Total rewards to date (${p.currency || ''})` : `Payment amount (${p.currency || ''})`;
    $('[data-preview]', form).textContent = form.amount.value === '' ? '' : `After saving, rewards to date will be ${amt(mode === 'total' ? v : now + v)} ${p.currency || ''}.${mode === 'total' && v < now ? ' (Lower than now: that is fine if you are correcting the total.)' : ''}`;
  };
  form.addEventListener('input', preview); form.addEventListener('change', preview);
}

// Correct an entry in place. The server keeps the previous values, so it can be undone.
const EVENT_NAMES = { valuation: 'value update', withdrawal: 'withdrawal', reward: 'reward payment', reward_total: 'rewards to date', fee: 'fee', deposit: 'capital in' };
function openEditEventForm(p, e) {
  const cur = esc(p.currency || '');
  const rewardFamily = e.type === 'reward' || e.type === 'reward_total';
  openModal(`<div class="modal-body"><h2>Correct this entry (${EVENT_NAMES[e.type] || e.type})</h2>
    <p>Currently <strong>${amt(e.amount)} ${cur}</strong> on ${esc(e.date)}. Your change replaces it everywhere (P/L, returns, charts), and the old value is kept in the correction history so you can undo it.</p>
    <div class="form">
      ${rewardFamily ? `<label class="full">Recorded as<select name="type">
        <option value="reward_total" ${e.type === 'reward_total' ? 'selected' : ''}>Total rewards to date (replaces the total)</option>
        <option value="reward" ${e.type === 'reward' ? 'selected' : ''}>One reward payment (adds to the total)</option></select></label>` : ''}
      <label>Date<input name="date" type="date" value="${esc(e.date)}" required></label>
      <label>Amount (${cur})<input name="amount" type="number" step="any" min="0" value="${e.amount}" required autofocus></label>
      <label class="full">Note<input name="note" value="${esc(e.note || '')}"></label>
      <label class="full">Reason for the correction <span class="hint">optional, e.g. “typo: 977 → 77”</span><input name="reason"></label></div></div>
    <div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary" type="submit">Save correction</button></div>`,
  async (f) => {
    const r = await api('PUT', `/api/events/${e.id}`, { ...(f.type ? { type: f.type } : {}), date: f.date, amount: f.amount, note: f.note, reason: f.reason });
    toast(r.changed ? 'Corrected. Previous value kept in history' : 'Nothing changed');
    openDrawer(p.id); rerender();
  });
}

function revisionsCard(p, revs) {
  if (!revs?.length) return '';
  const cur = esc(p.currency || '');
  const show = (x) => (x ? `${esc(EVENT_NAMES[x.type] || x.type)} ${amt(x.amount)} ${cur} · ${esc(x.date)}` : '—');
  return `<div class="card" style="margin-top:14px"><div class="card-head"><div><h2>Correction history</h2><p>Every edit, deletion and restore, newest first. Restore puts an entry back the way it was before that change.</p></div></div>
    <table><tbody>${revs.map((r) => `<tr><td class="num" style="text-align:left;white-space:nowrap">${esc(r.changed_at.slice(0, 16))}</td>
      <td><span class="tag ${r.action === 'delete' ? '' : 'accent'}">${r.action === 'update' ? 'corrected' : r.action === 'delete' ? 'deleted' : 'restored'}</span>
      <span class="sub">${r.action === 'restore' ? `back to ${show(r.after)}` : `${show(r.before)} → ${r.action === 'delete' ? 'removed' : show(r.after)}`}${r.reason ? ` · “${esc(r.reason)}”` : ''}</span></td>
      <td class="num">${r.before && r.action !== 'restore' ? `<button class="btn sm" data-restore="${r.id}">Restore</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`;
}

function openEventForm(p, type) {
  const [title, hint] = EVENT_LABELS[type];
  openModal(`<div class="modal-body"><h2>${title}</h2><p>${hint}</p><div class="form">
    <label>Date<input name="date" type="date" value="${today()}" required></label>
    <label>Amount (${esc(p.currency || '')})<input name="amount" type="number" step="any" min="0" required autofocus></label>
    <label class="full">Note<input name="note" placeholder="optional"></label></div></div>
    <div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary" type="submit">Save</button></div>`,
  async (f) => { await api('POST', `/api/positions/${p.id}/events`, { ...f, type }); toast('Saved'); openDrawer(p.id); rerender(); });
}
function openCloseForm(p) {
  openModal(`<div class="modal-body"><h2>Close position</h2><p>Enter the final exit proceeds (what you received when exiting). Earlier partial withdrawals stay as recorded.</p><div class="form">
    <label>Exit date<input name="exit_date" type="date" value="${today()}" required></label>
    <label>Exit value (${esc(p.currency || '')})<input name="exit_value" type="number" step="any" min="0" required></label></div></div>
    <div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary" type="submit">Close position</button></div>`,
  async (f) => { await api('POST', `/api/positions/${p.id}/close`, f); toast('Position closed'); openDrawer(p.id); rerender(); });
}
function confirmModal(title, text, label, fn) {
  openModal(`<div class="modal-body"><h2>${esc(title)}</h2><p>${esc(text)}</p></div><div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary" type="submit">${esc(label)}</button></div>`, fn);
}

// ---------- position drawer ----------
const drawer = $('#drawer');
const panel = $('.drawer-panel', drawer);
let drawerChart = null;
function closeDrawer() { drawer.classList.remove('open'); drawer.setAttribute('aria-hidden', 'true'); drawerChart?.destroy(); drawerChart = null; }
drawer.addEventListener('click', (e) => { if (e.target === drawer) closeDrawer(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.open) closeDrawer(); });

async function openDrawer(id) {
  const [rows, series, revs] = await Promise.all([api('GET', '/api/positions'), api('GET', `/api/positions/${id}/series`), api('GET', `/api/positions/${id}/revisions`).catch(() => [])]);
  const p = rows.find((r) => r.id === id);
  if (!p) return closeDrawer();
  const m = p.metrics;
  const cur = esc(p.currency || '');
  const evs = [...p.events].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id));
  panel.innerHTML = `<div class="drawer-head"><div><div class="muted" style="font-size:12px">${esc([p.wallet || 'Unassigned', p.chain].join(' · '))}</div>
      <h1 id="drawerTitle">${esc(p.protocol || p.strategy || 'Position')}</h1><div style="margin-top:6px;display:flex;gap:6px;align-items:center">${statusPill(m.status)} <span class="tag">${esc(p.strategy || '')}</span></div></div>
      <button class="icon-btn" id="dClose" aria-label="Close">✕</button></div>
    <div class="actions" style="margin-bottom:14px">
      ${p.closed ? '<button class="btn sm" data-act="reopen">Reopen</button>' : `<button class="btn sm primary" data-act="valuation">Update value</button><button class="btn sm" data-act="withdrawal">Withdrawal</button><button class="btn sm" data-act="rewards" title="Update total rewards to date, or add one payment">Rewards</button><button class="btn sm" data-act="fee">Fee</button><button class="btn sm" data-act="deposit">Add capital</button><button class="btn sm" data-act="close">Close position</button>`}
      <button class="btn sm" data-act="edit">Edit</button><button class="btn sm danger" data-act="delete">Delete</button></div>
    <div class="metric-grid" style="margin-bottom:14px">
      <div><div class="label">Deposit${m.added ? ' (incl. capital added)' : ''}</div><div class="v">${amt(m.capital ?? p.deposit)} ${cur}</div></div>
      <div><div class="label">${p.closed ? 'Exit value' : 'Current value'}</div><div class="v">${amt(m.currentValue)} ${cur}</div></div>
      <div><div class="label">Profit / loss</div><div class="v ${signCls(m.pnl)}">${m.pnl === null ? '—' : signed(amt(m.pnl), m.pnl)} ${cur}</div></div>
      <div><div class="label">Total return</div><div class="v ${signCls(m.totalReturn)}">${pct(m.totalReturn)}</div></div>
      <div><div class="label">Annualized (simple)</div><div class="v ${signCls(m.annualized)}">${pct(m.annualized)}${annualizedNote(m)}</div></div>
      <div><div class="label" title="Your own target on this position (Edit → Target annual return)">Your target → vs. target</div><div class="v" style="font-size:14px">${targetValue(p)} → ${vsTargetCell(m)}</div></div>
      <div><div class="label">Withdrawn</div><div class="v">${amt(m.withdrawals)}</div></div>
      <div><div class="label">Rewards to date · fees</div><div class="v" style="font-size:14px">${amt(m.rewards)} · −${amt(m.fees)}</div></div>
      <div><div class="label">Duration</div><div class="v">${m.duration ?? '—'} days</div></div>
      <div><div class="label">P/L in USD</div><div class="v ${signCls(m.pnlUsd)}">${usd(m.pnlUsd)}</div></div>
      <div><div class="label">USD price</div><div class="v">${m.usdPrice ? usd(m.usdPrice) : '—'}</div></div>
      <div><div class="label">Entry → ${p.closed ? 'exit' : 'valued'}</div><div class="v" style="font-size:13px">${esc(p.entry_date || '—')} → ${esc((p.closed ? p.exit_date : m.valuationDate) || '—')}</div></div>
    </div>
    <div class="card" style="margin-bottom:14px"><div class="card-head"><h2>Value history (${cur})</h2></div><div class="chart-box sm"><canvas id="dChart"></canvas></div></div>
    ${p.comments ? `<div class="card" style="margin-bottom:14px"><h3>Comments</h3><p class="ink2" style="margin:6px 0 0;white-space:pre-wrap">${esc(p.comments)}</p></div>` : ''}
    <div class="card"><div class="card-head"><h2>Activity</h2></div>
      ${evs.length ? `<table><tbody>${evs.map((e) => `<tr><td class="num" style="text-align:left">${esc(e.date)}</td><td><span class="tag">${esc(EVENT_NAMES[e.type] || e.type)}</span>${e.corrected ? ' <span class="tag accent" title="This entry was corrected; see Correction history">corrected</span>' : ''}<span class="sub">${esc(e.note || '')}</span></td><td class="num">${e.type === 'withdrawal' || e.type === 'fee' ? '−' : e.type === 'deposit' ? '+' : e.type === 'reward_total' ? '= ' : ''}${amt(e.amount)} ${cur}</td><td style="width:1%;white-space:nowrap"><button class="btn sm" data-edit="${e.id}" aria-label="Correct entry" title="Correct this entry">✎</button> <button class="btn sm danger" data-del="${e.id}" aria-label="Delete entry">✕</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted">No activity yet.</p>'}</div>
    ${revisionsCard(p, revs)}`;

  $('#dClose').onclick = closeDrawer;
  $$('[data-act]', panel).forEach((b) => (b.onclick = guard(async () => {
    const a = b.dataset.act;
    if (a === 'rewards') return openRewardForm(p);
    if (EVENT_LABELS[a]) return openEventForm(p, a);
    if (a === 'close') return openCloseForm(p);
    if (a === 'edit') return openPositionForm(p);
    if (a === 'reopen') { await api('POST', `/api/positions/${p.id}/reopen`); toast('Reopened'); openDrawer(p.id); return rerender(); }
    if (a === 'delete') return confirmModal('Delete position?', 'This removes the position and all of its activity. This cannot be undone.', 'Delete', async () => { await api('DELETE', `/api/positions/${p.id}`); closeDrawer(); toast('Deleted'); rerender(); });
  })));
  $$('[data-edit]', panel).forEach((b) => (b.onclick = () => openEditEventForm(p, p.events.find((e) => e.id === Number(b.dataset.edit)))));
  $$('[data-del]', panel).forEach((b) => (b.onclick = () => {
    const e = p.events.find((x) => x.id === Number(b.dataset.del));
    openModal(`<div class="modal-body"><h2>Delete this ${esc(EVENT_NAMES[e.type] || e.type)}?</h2><p>${amt(e.amount)} ${esc(p.currency || '')} on ${esc(e.date)}. It's kept in the correction history, so you can restore it. To fix a wrong amount, use ✎ instead.</p>
      <div class="form"><label class="full">Reason <span class="hint">optional</span><input name="reason"></label></div></div>
      <div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary" type="submit">Delete entry</button></div>`,
    async (f) => { await api('DELETE', `/api/events/${e.id}?reason=${encodeURIComponent(f.reason || '')}`); toast('Deleted. Restorable from Correction history'); openDrawer(p.id); rerender(); });
  }));
  $$('[data-restore]', panel).forEach((b) => (b.onclick = guard(async () => { await api('POST', `/api/revisions/${b.dataset.restore}/restore`); toast('Restored'); openDrawer(p.id); rerender(); })));

  drawer.classList.add('open');
  drawer.setAttribute('aria-hidden', 'false');
  drawerChart?.destroy();
  const [c1, c2, c3] = seriesColors();
  drawerChart = new Chart($('#dChart'), {
    type: 'line',
    data: { labels: series.map((s) => s.date), datasets: [
      { label: 'Value', data: series.map((s) => s.value), borderColor: c1, backgroundColor: c1, borderWidth: 2, pointRadius: 4, pointHoverRadius: 6, cubicInterpolationMode: 'monotone' },
      ...(series.some((s) => s.withdrawals) || m.rewards || m.fees
        ? [{ label: 'Total incl. withdrawn & rewards', data: series.map((s) => (s.pnl === null ? null : s.pnl + p.deposit)), borderColor: c3, backgroundColor: c3, borderWidth: 2, pointRadius: 3, pointHoverRadius: 6, cubicInterpolationMode: 'monotone' }] : []),
      { label: 'Deposit', data: series.map(() => p.deposit), borderColor: c2, backgroundColor: c2, borderWidth: 2, borderDash: [5, 4], pointRadius: 0 },
    ] },
    options: baseOptions({ scales: { ...baseOptions().scales, y: { ...baseOptions().scales.y, ticks: { color: cssVar('--muted'), callback: (v) => amt(v) } } },
      plugins: { ...baseOptions().plugins, tooltip: { ...baseOptions().plugins.tooltip, callbacks: { label: (c) => ` ${c.dataset.label}: ${amt(c.parsed.y)} ${p.currency || ''}` } } } }),
  });
}

// ---------- wallets ----------
// Wallets are labels for grouping positions. Nothing is read from them: the address is only for reference.
async function renderWallets() {
  await loadMeta();
  const wallets = await api('GET', '/api/wallets');
  view.innerHTML = `<div class="page-head"><div><div class="eyebrow">Portfolio</div><h1>Wallets in “${esc(meta.portfolio?.name || '')}”</h1><p>Wallets group your positions, so you can filter the dashboard by wallet. Add a name and, if you like, the address for reference. Nothing is read from a wallet: every position and value is entered by you.</p></div>
    <div class="actions"><button class="btn primary" id="addWallet">+ Add wallet</button></div></div>
  <section class="stack">${wallets.length ? wallets.map(walletCard).join('') : '<div class="card empty"><h2>No wallets yet</h2><p>Add one, then pick it when you create or edit a position.</p></div>'}</section>`;
  $('#addWallet').onclick = () => openWalletForm(rerender);
  for (const w of wallets) bindWalletCard(w);
}

function openWalletForm(onDone) {
  openModal(`<div class="modal-body"><h2>Add wallet</h2><p>Give it a name you’ll recognize. The address is optional and only shown for reference.</p><div class="form">
      <label class="full">Name<input name="name" required placeholder="e.g. Main Ledger"></label>
      <label class="full">Address <span class="hint">optional · EVM 0x… or Solana</span><input name="address" placeholder="0x…" autocomplete="off" spellcheck="false"></label></div></div>
      <div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary" type="submit">Add wallet</button></div>`,
  async (f) => {
    const w = await api('POST', '/api/wallets', { name: f.name, address: f.address });
    toast(`Wallet “${w.name}” added`);
    onDone?.(w);
  });
}

function walletCard(w) {
  return `<div class="card wallet-card" id="w${w.id}">
    <div class="card-head"><div><h2>${esc(w.name)} <span class="tag">${w.kind === 'evm' ? 'EVM' : w.kind === 'solana' ? 'Solana' : 'Manual'}</span></h2>
      <div class="addr">${esc(w.address || 'No address')}</div>
      <p>${w.positions} position(s)</p></div>
      <div class="actions">
        ${w.kind === 'evm' ? `<a class="btn sm" href="https://debank.com/profile/${esc(w.address)}" target="_blank" rel="noopener">DeBank ↗</a><a class="btn sm" href="https://app.zerion.io/${esc(w.address)}/overview" target="_blank" rel="noopener">Zerion ↗</a>` : ''}
        ${w.kind === 'solana' ? `<a class="btn sm" href="https://solscan.io/account/${esc(w.address)}" target="_blank" rel="noopener">Solscan ↗</a>` : ''}
        <button class="btn sm" data-rename>Edit</button><button class="btn sm danger" data-remove>Remove</button></div></div></div>`;
}

function bindWalletCard(w) {
  const el = $(`#w${w.id}`);
  $('[data-rename]', el).onclick = () => openModal(`<div class="modal-body"><h2>Edit wallet</h2><div class="form">
      <label class="full">Name<input name="name" value="${esc(w.name)}" required></label></div></div>
      <div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary" type="submit">Save</button></div>`,
  async (f) => { await api('PUT', `/api/wallets/${w.id}`, { name: f.name }); rerender(); });
  $('[data-remove]', el).onclick = () => confirmModal('Remove wallet?', `Positions assigned to “${w.name}” are kept and become unassigned.`, 'Remove', async () => { await api('DELETE', `/api/wallets/${w.id}`); rerender(); });
}

// ---------- prices ----------
async function renderPrices() {
  const prices = await api('GET', '/api/prices');
  view.innerHTML = `<div class="page-head"><div><h1>Currencies & USD prices</h1><p>Used to convert each position’s profit into USD. Refresh from CoinGecko or type a price manually — stablecoins use their market quote, not an assumed $1.</p></div>
    <div class="actions"><button class="btn" id="addCur">+ Add currency</button><button class="btn primary" id="refresh">Refresh from CoinGecko</button></div></div>
    <div class="card"><div class="table-wrap"><table><thead><tr><th>Currency</th><th class="num">USD price / unit</th><th>Price date</th><th>CoinGecko id</th><th></th></tr></thead><tbody>
    ${prices.map((p) => `<tr data-sym="${esc(p.symbol)}"><td><strong>${esc(p.symbol)}</strong></td>
      <td class="num"><input type="number" step="any" min="0" name="usd_price" value="${p.usd_price ?? ''}" style="width:140px;text-align:right" ${p.symbol === 'USD' ? 'disabled' : ''}></td>
      <td><input type="date" name="price_date" value="${esc(p.price_date || '')}" ${p.symbol === 'USD' ? 'disabled' : ''}></td>
      <td><input name="coingecko_id" value="${esc(p.coingecko_id || '')}" placeholder="manual only" style="width:210px" ${p.symbol === 'USD' ? 'disabled' : ''}></td>
      <td class="num">${p.symbol === 'USD' ? '' : '<button class="btn sm danger" data-rm>Remove</button>'}</td></tr>`).join('')}
    </tbody></table></div></div>`;
  $$('tr[data-sym] input').forEach((inp) => (inp.onchange = guard(async () => {
    const tr = inp.closest('tr');
    const body = Object.fromEntries($$('input', tr).map((i) => [i.name, i.value]));
    if (inp.name === 'usd_price') body.price_date = today();
    await api('PUT', `/api/prices/${encodeURIComponent(tr.dataset.sym)}`, body);
    $('input[name=price_date]', tr).value = body.price_date;
    toast(`${tr.dataset.sym} saved`);
  })));
  $$('[data-rm]').forEach((b) => (b.onclick = guard(async () => { await api('DELETE', `/api/prices/${encodeURIComponent(b.closest('tr').dataset.sym)}`); rerender(); })));
  $('#refresh').onclick = guard(async (e) => {
    e.target.disabled = true; e.target.textContent = 'Refreshing…';
    try { const r = await api('POST', '/api/prices/refresh'); toast(`Updated ${r.updated} of ${r.total} prices`); rerender(); }
    finally { e.target.disabled = false; e.target.textContent = 'Refresh from CoinGecko'; }
  });
  $('#addCur').onclick = () => openModal(`<div class="modal-body"><h2>Add currency</h2><p>Use the exact label you use on positions (ETH and Ethereum are different labels).</p><div class="form">
    <label>Symbol<input name="symbol" required placeholder="e.g. PENDLE"></label><label>CoinGecko id <span class="hint">optional</span><input name="coingecko_id" placeholder="e.g. pendle"></label></div></div>
    <div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary" type="submit">Add</button></div>`,
  async (f) => { await api('POST', '/api/prices', f); rerender(); });
}

// ---------- guide ----------
function renderGuide() {
  const prices = meta.priceRefreshHours
    ? `The one thing fetched automatically is market prices from CoinGecko (every ${meta.priceRefreshHours} hours, or with <em>Refresh from CoinGecko</em> on the <a href="#/prices">Prices</a> page)`
    : `The one thing fetched from outside is market prices from CoinGecko, only when you click <em>Refresh from CoinGecko</em> on the <a href="#/prices">Prices</a> page`;
  view.innerHTML = `<div class="guide"><div class="page-head"><div><h1>Guide</h1><p>How to use the app and where its numbers come from.</p></div></div>
  <div class="card">
  <h2 style="margin-top:0">Getting started</h2>
  <ol>
    <li><strong>Your account</strong>: only you can see your portfolios and positions. Change your password or sign out at the bottom of the sidebar.</li>
    <li><strong>Pick a portfolio</strong> (sidebar switcher). Each portfolio has its own wallets, positions and totals.</li>
    <li><strong>Wallets</strong> (optional): add the wallets you use on the <a href="#/wallets">Wallets</a> page, so you can group and filter positions by wallet.</li>
    <li><strong>Add a position</strong> with <em>+ New position</em>: strategy, protocol, chain, currency, entry date and deposit.</li>
    <li><strong>Keep it current</strong>: open the position and use <em>Update value</em> whenever you check the platform. Record withdrawals, rewards, fees and capital added as they happen.</li>
  </ol>

  <h2>Everything is entered by you</h2>
  <p>The app doesn’t connect to wallets, exchanges or portfolio trackers, and never reads a wallet address. A position only changes when you record something on it. ${prices}, used to convert each position’s currency into USD.</p>
  <p>Positions tracked by earlier versions of the app keep all their history. Their older entries keep the note they were saved with (e.g. “Zerion sync”, “Lighter history”); from now on you update them like any other position.</p>

  <h2>Portfolios</h2>
  <p>Use the <em>Portfolio</em> switcher in the sidebar to create, name and switch portfolios. Each one is fully separate: its own wallets, positions and totals. Market prices are the only thing shared.</p>

  <h2>Positions</h2>
  <ul>
    <li>Record everything in the position’s currency (all in USDC, or all in ETH). Each <em>Update value</em> becomes a point on the charts.</li>
    <li><strong>Money added later</strong> to a position is recorded as <em>capital in</em>: it raises the amount invested, never the profit.</li>
    <li><strong>Money moving between your positions</strong> is never profit: record it as a withdrawal on one and as capital added on the other.</li>
  </ul>
  <h2>How profit is calculated</h2>
  <ul>
    <li><strong>Profit / loss</strong> = current (or exit) value + withdrawals + rewards − fees − money invested (deposit + capital added). A withdrawal alone never changes profit.</li>
    <li><strong>Current value</strong> = the latest value, minus withdrawals and plus capital added after it.</li>
    <li><strong>Total return</strong> = P/L ÷ money invested. <strong>Annualized</strong> = total return × 365 ÷ days held (a simple rate: not APY or XIRR).</li>
    <li><strong>Duration</strong> = exit date (or latest value date) − entry date.</li>
    <li><strong>USD</strong>: positions held in a token are converted at its current price from the Prices page. Charts also use today’s price for past dates, so they show performance in token terms at today’s rate.</li>
  </ul>
  <h2>Pool fees</h2>
  <ul>
    <li><strong>Uncollected fees</strong> are still in the pool, so they’re already part of the pool value you enter.</li>
    <li><strong>Collected fees</strong> leave the pool and land in your wallet. Add them with <em>Rewards</em>: profit = value + withdrawals + rewards − fees − deposit.</li>
  </ul>
  <h2>Rewards and corrections</h2>
  <p><em>Rewards</em> offers two clearly labelled choices: <strong>Update total rewards to date</strong> (replaces the total: 112 → 120 shows 120) or <strong>Add one reward payment</strong> (adds to it). Fees stay separate. To fix a wrong entry (e.g. 977 instead of 77), use ✎ in Activity. The correction applies everywhere, and the old value is kept in <em>Correction history</em> with a Restore button.</p>
  <h2>Your target</h2>
  <p>“Your target” is the optional <em>Target annual return</em> you enter on a position (a simple APR). The app never fills it in. “vs. target” is the simple annualized return minus your target, shown once a position has 30+ days. Annualizing a few days of P/L would exaggerate it.</p>
  <h2>Closing positions</h2>
  <p><em>Close position</em> asks for the exit date and final proceeds; earlier partial withdrawals remain. <em>Reopen</em> clears the exit date; add a fresh value afterwards.</p>
  <h2>Status</h2>
  <p><strong>Complete inputs</strong> (strategy, chain, currency, entry date, deposit missing) · <strong>Enter position value</strong> · <strong>Check withdrawals</strong> (value would go negative) · <strong>Check dates</strong> (valuation or exit before entry) · <strong>Open</strong> · <strong>Closed</strong>. Only Open and Closed positions count in results.</p>
  <h2>Backup</h2>
  <p>Your tracker is stored in its own database, separate from every other account. <a href="/api/export">Download a JSON backup</a> · <a href="/api/export.csv">Export positions as CSV</a> (columns match the Strategies sheet) · <label style="display:inline"><a href="#" id="importLink">Restore from backup…</a><input type="file" id="importFile" accept=".json" class="hidden"></label></p>
  </div></div>`;
  $('#importLink').onclick = (e) => { e.preventDefault(); $('#importFile').click(); };
  $('#importFile').onchange = guard(async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const data = JSON.parse(await file.text());
    confirmModal('Restore backup?', `This replaces all current data with ${data.positions?.length ?? 0} position(s) from ${file.name}.`, 'Replace data', async () => { const r = await api('POST', '/api/import', data); toast(`Restored ${r.positions} positions`); location.hash = '#/dashboard'; });
  });
}

// ---------- account: sign in, sign up, password ----------
let leaving = false;
// The session ended (signed out elsewhere, expired, or disabled): start over at the sign-in screen.
function signedOut() { if (leaving) return; leaving = true; location.reload(); }
async function signOut() {
  me = null; // stops the page from loading data on its way to the sign-in screen
  leaving = true;
  await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
  try { localStorage.removeItem('portfolio'); } catch {}
  location.hash = '';
  location.reload();
}

// ---------- signed out: landing page, sign-in and sign-up ----------
// #/ (or no hash) is the public landing page; #/signin and #/signup are the forms. Any tracker route (#/admin,
// #/positions…) opened while signed out shows the sign-in form and opens that page after signing in.
let signupOpen = true;
const signedOutRoute = () => (location.hash.replace(/^#\/?/, '') || '').split('?')[0];
function renderSignedOut() {
  const name = signedOutRoute();
  if (name === 'signup') return renderAuth(signupOpen ? 'signup' : 'signin');
  if (name === 'signin' || routes[name]) return renderAuth('signin');
  renderLanding();
}

const lpIcon = (paths) => `<svg viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
const LP_FEATURES = [
  ['<path d="M5 4h11l3 3v13H5z"/><path d="M8.5 10h7M8.5 13.5h7M8.5 17h4"/>', 'Every position in one journal',
    'Deposits, value updates, withdrawals, rewards, fees and closing, each as a dated entry. One row per position, on any chain and in any strategy.'],
  ['<path d="M4 19h16"/><path d="m5 15 4.5-4.5 3.5 3L19 7"/><path d="M15 7h4v4"/>', 'Returns you can trust',
    'Profit and loss, total return and simple annualized yield for every position, compared with your own target return.'],
  ['<rect x="3.5" y="4" width="17" height="16" rx="2"/><path d="M3.5 10h17M10 10v10"/>', 'Dashboard and charts',
    'Value over time, a strategy × chain matrix, and totals in USD plus each currency in its own units.'],
  ['<path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H18v4"/><rect x="4" y="7" width="16" height="12" rx="2"/><path d="M16 13h.01"/>', 'Separate portfolios',
    'Keep personal and fund money apart. Each portfolio has its own wallets, positions and totals.'],
  ['<circle cx="12" cy="12" r="8.5"/><path d="M14.8 9.2c-.5-.9-1.6-1.4-2.8-1.4-1.6 0-2.8.8-2.8 2.1 0 3 5.6 1.6 5.6 4.3 0 1.3-1.2 2.1-2.8 2.1-1.3 0-2.4-.6-2.9-1.5M12 6v1.8M12 16.2V18"/>', 'Live USD prices',
    'ETH, SOL, EUR and the other currencies you use are priced from CoinGecko automatically. You can also set a price by hand.'],
  ['<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3"/><path d="M4.5 4.5v4h4"/><path d="M12 8.5V12l2.5 2"/>', 'Corrections with history',
    'Fix any entry in place. Every edit and deletion is kept in the history and can be undone.'],
];
const LP_STEPS = [
  ['Create your account', 'Pick a username and a password. No email address, no wallet, no API keys.',
    'Get your account', 'The operator sets it up and gives you a one-time password. You choose your own when you first sign in.'],
  ['Add your positions', 'Enter the deposit, date, currency, chain, strategy and wallet for each position.'],
  ['Update when you check', 'Record the current value, rewards and withdrawals. The dashboard does the math.'],
];
const LP_PRIVACY = [
  'A separate database for every account. No other account can reach yours.',
  'Nothing connects to your wallet or exchange. The tracker never reads a balance or signs anything.',
  'The operator of this service sees usage counts, such as how many positions you have, but never your amounts.',
  'Passwords are stored as one-way hashes, and repeated wrong passwords are blocked.',
  'Download your whole tracker as JSON or CSV at any time.',
];
const LP_FAQ = [
  ['Do I need to connect a wallet?', 'No. You enter every position yourself. Wallets are only labels, with an optional address kept for your reference.'],
  ['Who can see my positions?', 'Only you. The operator can see that your account exists and how much it is used, never the positions or amounts in it.'],
  ['How are returns calculated?', 'Profit and loss = current value + withdrawals + rewards − fees − deposit. Total return = profit ÷ deposit. Annualized = total return × 365 ÷ days held.'],
  ['What if I forget my password?', 'There is no email reset. Ask the operator of this service: you get a one-time password and choose a new one when you sign in.'],
  ['Can I take my data with me?', 'Yes. Download a JSON backup or a CSV of all positions and entries from the Guide page at any time.'],
];

// Example dashboard for the landing page. Illustrative numbers only.
function lpPreview() {
  const pts = [44.1, 44.6, 45.9, 45.2, 46.8, 47.9, 47.1, 48.8, 50.2, 49.6, 51.3, 52.9];
  const w = 520, h = 150, min = 43, max = 54;
  const xy = pts.map((v, i) => [Math.round((i / (pts.length - 1)) * w), Math.round(h - ((v - min) / (max - min)) * h)]);
  const line = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x} ${y}`).join(' ');
  const rows = [['ETH / USDC liquidity', 'Arbitrum', 'LP', '+18.4%'], ['SOL staking', 'Solana', 'Staking', '+7.1%'], ['USDC lending', 'Base', 'Lending', '+5.3%']];
  return `<div class="lp-window" aria-label="Example dashboard with illustrative numbers">
    <div class="lp-window-bar"><span></span><span></span><span></span><em>Dashboard · example data</em></div>
    <div class="lp-window-body">
      <div class="lp-kpis">
        <div class="lp-kpi hero"><div class="label">Current value</div><div class="value">$52,914</div><div class="sub">across 3 open positions</div></div>
        <div class="lp-kpi"><div class="label">Profit / loss</div><div class="value pos">+$4,664</div><div class="sub">+9.7% total return</div></div>
        <div class="lp-kpi"><div class="label">Annualized</div><div class="value">14.2%</div><div class="sub">target 12%</div></div>
      </div>
      <div class="lp-chart"><div class="label">Portfolio value, last 12 months</div>
        <svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
          <defs><linearGradient id="lpFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="lp-stop-a"/><stop offset="1" class="lp-stop-b"/></linearGradient></defs>
          <path class="lp-area" d="${line} L${w} ${h} L0 ${h} Z"/><path class="lp-line" d="${line}"/>
        </svg></div>
      <div class="lp-rows">${rows.map(([n, c, s, r]) => `<div class="lp-row"><span class="lp-row-name">${n}</span><span class="tag">${c}</span><span class="tag accent">${s}</span><span class="pos num">${r}</span></div>`).join('')}</div>
    </div></div>`;
}

function renderLanding() {
  me = null;
  document.body.classList.add('signed-out', 'landing');
  const join = signupOpen
    ? '<a class="btn primary" href="#/signup">Create your account</a><a class="btn" href="#/signin">Sign in</a>'
    : '<a class="btn primary" href="#/signin">Sign in</a>';
  view.innerHTML = `<div class="lp">
    <header class="lp-nav">
      <a class="lp-brand" href="#/"><img src="/logo.png" alt="" width="36" height="36"><span class="brand-text"><span class="brand-name">BitBlock</span><span class="brand-sub"><b>DeFi Tracker</b></span></span></a>
      <nav class="lp-links" aria-label="Page sections"><button data-goto="lpFeatures">Features</button><button data-goto="lpSteps">How it works</button><button data-goto="lpPrivacy">Privacy</button><button data-goto="lpFaq">FAQ</button></nav>
      <div class="lp-nav-actions">
        <button class="icon-btn" id="lpTheme" aria-label="Switch light / dark"><svg viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z"/></svg></button>
        <a class="btn ghost" href="#/signin">Sign in</a>${signupOpen ? '<a class="btn primary" href="#/signup">Create account</a>' : ''}
      </div>
    </header>

    <section class="lp-hero">
      <div class="lp-hero-text">
        <span class="lp-eyebrow">DeFi position journal</span>
        <h1>Know what every DeFi position <span class="lp-accent">really earns</span>.</h1>
        <p class="lp-lead">Log deposits, value updates, rewards, fees and withdrawals as they happen. BitBlock works out profit, total return and annualized yield for each position and across your whole portfolio.</p>
        <div class="lp-cta">${join}</div>
        ${signupOpen ? '' : '<p class="lp-invite">New accounts are by invitation. Ask the operator of this service for one.</p>'}
        <ul class="lp-checks"><li>No wallet connection</li><li>No exchange API keys</li><li>Private to your account</li></ul>
      </div>
      ${lpPreview()}
    </section>

    <section class="lp-section" id="lpFeatures">
      <div class="lp-head"><span class="lp-eyebrow">Features</span><h2>Everything the spreadsheet did, without the spreadsheet</h2>
        <p>The same position journal and formulas as the BitBlock DeFi strategy tracker, with charts and live prices added.</p></div>
      <div class="lp-grid">${LP_FEATURES.map(([icon, t, d]) => `<div class="lp-card"><span class="lp-icon">${lpIcon(icon)}</span><h3>${t}</h3><p>${d}</p></div>`).join('')}</div>
      <div class="lp-formula"><span><b>P/L</b> = value + withdrawals + rewards − fees − deposit</span><span><b>Total return</b> = P/L ÷ deposit</span><span><b>Annualized</b> = total return × 365 ÷ days</span></div>
    </section>

    <section class="lp-section" id="lpSteps">
      <div class="lp-head"><span class="lp-eyebrow">How it works</span><h2>Three steps, then just keep it up to date</h2></div>
      <ol class="lp-steps">${LP_STEPS.map(([t, d, tInvite, dInvite]) => (signupOpen || !tInvite ? [t, d] : [tInvite, dInvite])).map(([t, d], i) => `<li><span class="lp-step-n">${i + 1}</span><h3>${t}</h3><p>${d}</p></li>`).join('')}</ol>
    </section>

    <section class="lp-section lp-privacy" id="lpPrivacy">
      <div class="lp-head"><span class="lp-eyebrow">Privacy</span><h2>Your numbers stay yours</h2>
        <p>Every account gets its own tracker. Nobody else, including other customers, can open it.</p></div>
      <ul class="lp-list">${LP_PRIVACY.map((t) => `<li>${lpIcon('<path d="m5 12.5 4.5 4.5L19 7.5"/>')}<span>${t}</span></li>`).join('')}</ul>
    </section>

    <section class="lp-section" id="lpFaq">
      <div class="lp-head"><span class="lp-eyebrow">FAQ</span><h2>Questions</h2></div>
      <div class="lp-faq">${LP_FAQ.map(([q, a]) => `<details><summary>${q}</summary><p>${a}</p></details>`).join('')}</div>
    </section>

    <section class="lp-band">
      <h2>${signupOpen ? 'Start your tracker' : 'Already have an account?'}</h2>
      <p>${signupOpen ? 'A username and a password is all it takes.' : 'Sign in to open your tracker.'}</p>
      <div class="lp-cta">${join}</div>
    </section>

    <footer class="lp-foot">
      <span>© ${new Date().getFullYear()} BitBlock Finance · DeFi Tracker</span>
      <span>Not financial advice. The tracker shows the numbers you enter.</span>
    </footer>
  </div>`;
  $$('[data-goto]').forEach((b) => (b.onclick = () => document.getElementById(b.dataset.goto)?.scrollIntoView({ behavior: 'smooth', block: 'start' })));
  $('#lpTheme').onclick = toggleTheme;
  window.scrollTo(0, 0);
}

function renderAuth(mode = 'signin') {
  me = null;
  document.body.classList.add('signed-out');
  document.body.classList.remove('landing');
  const signup = mode === 'signup' && signupOpen;
  const forAdmin = signedOutRoute() === 'admin';
  view.innerHTML = `<div class="auth">
    <a class="auth-brand" href="#/"><img src="/logo.png" alt="" width="44" height="44"><span class="brand-text"><span class="brand-name">BitBlock</span><span class="brand-sub"><b>DeFi Tracker</b></span></span></a>
    <div class="card">
      ${signupOpen ? `<div class="segmented" id="authMode"><button type="button" data-mode="signin" class="${signup ? '' : 'on'}">Sign in</button><button type="button" data-mode="signup" class="${signup ? 'on' : ''}">Create account</button></div>` : ''}
      <h1>${signup ? 'Create your account' : forAdmin ? 'Sign in to the Admin page' : 'Sign in'}</h1>
      <p class="intro">${signup ? 'Your own private tracker: only you can see your portfolios and positions.' : forAdmin ? 'Use the owner account. The Admin page opens after you sign in.' : 'Welcome back. Sign in to your tracker.'}</p>
      <p class="error hidden" id="authError" role="alert"></p>
      <form class="form" id="authForm">
        <label class="full">Username${signup ? ' <span class="hint">3–32 characters: lowercase letters, digits, . _ -</span>' : ''}
          <input name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required maxlength="32"></label>
        <label class="full">Password${signup ? ' <span class="hint">at least 10 characters</span>' : ''}
          <input name="password" type="password" autocomplete="${signup ? 'new-password' : 'current-password'}" required ${signup ? 'minlength="10"' : ''}></label>
        ${signup ? '<label class="full">Repeat password<input name="password2" type="password" autocomplete="new-password" required></label>' : ''}
        <button class="btn primary block full" type="submit">${signup ? 'Create account' : 'Sign in'}</button>
      </form>
      <p class="foot">${signup ? 'Your username can’t be changed later.' : 'Forgot your password? Ask the owner to reset it.'}</p>
    </div>
    <a class="auth-back" href="#/">← Back to the home page</a></div>`;
  // Switching between the two forms keeps the address in step, unless it points at a tracker page to open next.
  $$('#authMode button').forEach((b) => (b.onclick = () => {
    if (['signin', 'signup'].includes(signedOutRoute())) history.replaceState(null, '', `#/${b.dataset.mode}`);
    renderAuth(b.dataset.mode);
  }));
  const form = $('#authForm');
  const fail = (msg) => { $('#authError').textContent = msg; $('#authError').classList.remove('hidden'); };
  form.querySelector('input').focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    if (signup && f.password !== f.password2) return fail('The two passwords don’t match.');
    const btn = form.querySelector('[type=submit]');
    btn.disabled = true;
    try {
      const res = await fetch(signup ? '/api/auth/signup' : '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: f.username, password: f.password }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      try { localStorage.removeItem('portfolio'); } catch {}
      leaving = true;
      if (!routes[signedOutRoute()]) location.hash = '#/dashboard'; // otherwise open the page that was asked for
      location.reload();
    } catch (err) { fail(err.message); btn.disabled = false; }
  };
}

function renderAccount() {
  document.body.classList.remove('signed-out');
  $('#account').classList.remove('hidden');
  $('#accountInitial').textContent = me.username[0];
  $('#accountName').textContent = me.username;
  $('#accountRole').textContent = me.role === 'admin' ? 'Owner · admin' : 'Signed in';
  $('#adminNav').classList.toggle('hidden', me.role !== 'admin');
}

// Change your password. `forced`: the account has a temporary password from the admin, and nothing else
// works until it is replaced.
function openPasswordForm(forced = false) {
  if (modal.open && modal.dataset.kind === 'password') return;
  if (modal.open) modal.close();
  openModal(`<div class="modal-body"><h2>${forced ? 'Choose your own password' : 'Change password'}</h2>
      <p>${forced ? 'Your account has a temporary password from the owner. Choose your own to continue.' : 'Your other devices will be signed out.'}</p>
      <div class="form">
        <input name="username" value="${esc(me?.username || '')}" autocomplete="username" class="hidden" readonly tabindex="-1">
        <label class="full">${forced ? 'Temporary password' : 'Current password'}<input name="current" type="password" autocomplete="current-password" required></label>
        <label class="full">New password <span class="hint">at least 10 characters</span><input name="next" type="password" autocomplete="new-password" minlength="10" required></label>
        <label class="full">Repeat new password<input name="next2" type="password" autocomplete="new-password" required></label></div></div>
    <div class="modal-foot">${forced ? '<button type="button" class="btn" data-signout>Sign out</button>' : '<button class="btn" data-cancel>Cancel</button>'}<button class="btn primary" type="submit">Save password</button></div>`,
  async (f) => {
    if (f.next !== f.next2) throw new Error('The two new passwords don’t match.');
    await api('POST', '/api/auth/password', { current: f.current, next: f.next });
    if (forced) { leaving = true; location.reload(); return; }
    toast('Password changed. Your other devices were signed out.');
  });
  modal.dataset.kind = 'password';
  if (forced) {
    modal.oncancel = (e) => e.preventDefault();
    $('[data-signout]', modal).onclick = signOut;
  }
}

// ---------- admin: the owner's back office ----------
// Accounts, sign-in activity and usage counts. Customers' positions and amounts are never shown here.
const ACTIVITY_LABELS = { signin: 'Signed in', failed: 'Failed sign-in', signup: 'Signed up', signout: 'Signed out', password_changed: 'Changed password',
  created: 'Account created', password_reset: 'Password reset', disabled: 'Account disabled', enabled: 'Account enabled', signed_out: 'Signed out everywhere', deleted: 'Account deleted' };
const utc = (s) => (s ? new Date(`${s.replace(' ', 'T')}Z`) : null);
const when = (s) => utc(s)?.toLocaleString() ?? '';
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
const bytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round((n || 0) / 1024))} KB`);
function device(ua) {
  if (!ua) return '—';
  const b = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /curl|node|python|axios|Go-http/i.test(ua) ? 'Script' : 'Browser';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${b} · ${os}` : b;
}
let insightBy = 'strategies';

async function renderAdmin() {
  const d = await api('GET', '/api/admin/overview');
  const k = d.kpis;
  view.innerHTML = `<div class="page-head"><div><div class="eyebrow">Owner</div><h1>Admin</h1><p>Accounts, sign-ins and usage. You see how much each customer uses the tracker, never their positions or amounts.</p></div>
    <div class="actions"><div class="segmented" id="signupSeg" title="Whether anyone can create an account from the sign-in page">
      <button data-v="open" class="${d.settings.signupOpen ? 'on' : ''}">Sign-ups open</button><button data-v="closed" class="${d.settings.signupOpen ? '' : 'on'}">Invite only</button></div>
      <button class="btn primary" id="addAccount">+ Add account</button></div></div>
  <section class="grid kpis">
    ${kpi('Customers', k.customers, `${k.disabled ? `${k.disabled} disabled · ` : ''}${k.admins} admin account${k.admins === 1 ? '' : 's'}`, true)}
    ${kpi('Active, last 7 days', k.active7d, `${k.active30d} in the last 30 days`)}
    ${kpi('New accounts, 30 days', k.new30d, 'sign-ups and accounts you added')}
    ${kpi('Sign-ins, 30 days', k.signins30d, `<span class="${k.failed24h ? 'neg' : ''}">${k.failed24h} failed in the last 24 h</span>`)}
    ${kpi('Positions tracked', k.positions, `${k.openPositions} open · ${k.wallets} wallets · ${k.entries} entries`)}
    ${kpi('Storage', bytes(k.storageBytes), 'all trackers together')}
  </section>
  <section class="grid cols-3-2" style="margin-bottom:16px">
    <div class="card"><div class="card-head"><div><h2>Sign-ins and sign-ups</h2><p>Per day, last 30 days</p></div></div><div class="chart-box sm"><canvas id="cLogins"></canvas></div></div>
    <div class="card"><div class="card-head"><div><h2>What customers track</h2><p>Ranked by how many accounts use it</p></div>
      <div class="segmented" id="insightSeg">${[['strategies', 'Strategies'], ['chains', 'Chains'], ['protocols', 'Protocols'], ['currencies', 'Currencies']].map(([v, l]) => `<button data-v="${v}" class="${insightBy === v ? 'on' : ''}">${l}</button>`).join('')}</div></div>
      <div class="table-wrap" id="insightTable">${insightTable(d.insights[insightBy])}</div></div>
  </section>
  <section class="card" style="margin-bottom:16px"><div class="card-head"><div><h2>Accounts</h2><p>${d.customers.length} account(s). Passwords are never shown or stored readably; a reset gives the customer a one-time password.</p></div></div>
    <div class="table-wrap">${accountsTable(d.customers)}</div></section>
  <section class="card"><div class="card-head"><div><h2>Recent activity</h2><p>Sign-ins and account changes, newest first. Kept for ${d.activityRetentionDays} days.</p></div></div>
    <div class="table-wrap">${activityTable(d.activity)}</div></section>`;

  const [c1, c2, , , , , , c8] = seriesColors();
  const base = baseOptions();
  chart($('#cLogins'), { type: 'bar', data: { labels: d.daily.map((x) => x.date.slice(5)), datasets: [
    { label: 'Sign-ins', data: d.daily.map((x) => x.signin), backgroundColor: c2, borderRadius: 3 },
    { label: 'Sign-ups', data: d.daily.map((x) => x.signup), backgroundColor: c1, borderRadius: 3 },
    { label: 'Failed', data: d.daily.map((x) => x.failed), backgroundColor: c8, borderRadius: 3 },
  ] }, options: baseOptions({ scales: { x: base.scales.x, y: { ...base.scales.y, ticks: { color: cssVar('--muted'), precision: 0, callback: (v) => v } } } }) });

  $$('#signupSeg button').forEach((b) => (b.onclick = guard(async () => {
    await api('PUT', '/api/admin/settings', { signupOpen: b.dataset.v === 'open' });
    toast(b.dataset.v === 'open' ? 'Anyone can now create an account' : 'Only you can add accounts now');
    rerender();
  })));
  $$('#insightSeg button').forEach((b) => (b.onclick = () => {
    insightBy = b.dataset.v;
    $$('#insightSeg button').forEach((x) => x.classList.toggle('on', x === b));
    $('#insightTable').innerHTML = insightTable(d.insights[insightBy]);
  }));
  $('#addAccount').onclick = () => openModal(`<div class="modal-body"><h2>Add account</h2><p>You get a one-time password to send them; they choose their own when they first sign in.</p><div class="form">
      <label class="full">Username <span class="hint">3–32 characters: lowercase letters, digits, . _ -</span><input name="username" required maxlength="32" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
      <label class="full">Role<select name="role"><option value="customer">Customer: their own tracker</option><option value="admin">Admin: their own tracker and this back office</option></select></label></div></div>
    <div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary" type="submit">Create account</button></div>`,
  async (f) => {
    const r = await api('POST', '/api/admin/customers', { username: f.username, role: f.role });
    setTimeout(() => showTempPassword(r.user.username, r.temporaryPassword, `Account “${r.user.username}” is ready.`));
  });
  for (const c of d.customers) bindAccountRow(c);
}

function insightTable(rows) {
  if (!rows.length) return '<div class="empty"><p>Nothing tracked yet.</p></div>';
  return `<table><thead><tr><th>Name</th><th class="num">Accounts</th><th class="num">Positions</th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td>${esc(r.name)}</td><td class="num">${r.customers}</td><td class="num">${r.positions}</td></tr>`).join('')}</tbody></table>`;
}

function accountsTable(list) {
  return `<table class="admin-table"><thead><tr><th>Account</th><th>Last sign-in</th><th>Last active</th><th class="num">Sign-ins</th><th class="num">Portfolios</th><th class="num">Positions</th><th class="num">Wallets</th><th class="num">Entries</th><th class="num">Data</th><th></th></tr></thead><tbody>
  ${list.map((c) => {
    const self = c.id === me.id;
    const u = c.usage;
    const tags = [c.role === 'admin' ? '<span class="tag accent">admin</span>' : '', self ? '<span class="tag">you</span>' : '',
      c.status === 'disabled' ? '<span class="tag bad">disabled</span>' : '', c.mustChangePassword ? '<span class="tag warn">temporary password</span>' : ''].filter(Boolean).join(' ');
    const origin = c.createdBy === 'signup' ? 'signed up' : c.createdBy === 'admin' ? 'added by admin' : 'owner account';
    return `<tr data-id="${c.id}"><td class="wrap"><strong>${esc(c.username)}</strong> ${tags}<span class="sub">Joined ${esc(utc(c.createdAt)?.toLocaleDateString() ?? '')} · ${origin}</span></td>
      <td title="${esc(when(c.lastLoginAt))}">${ago(c.lastLoginAt)}<span class="sub" title="${esc(c.lastUserAgent || '')}">${esc(c.lastIp || '')}${c.lastUserAgent ? ` · ${esc(device(c.lastUserAgent))}` : ''}</span></td>
      <td title="${esc(when(c.lastSeenAt))}">${ago(c.lastSeenAt)}<span class="sub">${c.activeSessions} active session${c.activeSessions === 1 ? '' : 's'}</span></td>
      <td class="num">${c.logins}${c.failedLogins30d ? `<span class="sub neg">${c.failedLogins30d} failed (30 d)</span>` : ''}</td>
      <td class="num">${u?.portfolios ?? '—'}</td>
      <td class="num">${u ? `${u.positions}<span class="sub">${u.open} open · ${u.closed} closed</span>` : '—'}</td>
      <td class="num">${u?.wallets ?? '—'}</td>
      <td class="num">${u?.entries ?? '—'}</td>
      <td class="num">${u ? bytes(u.sizeBytes) : '—'}</td>
      <td><div class="row-actions">${self ? '<span class="muted" style="font-size:12px">Use the sidebar to change your password</span>' : `<button class="btn sm" data-act="reset">Reset password</button>
        <button class="btn sm" data-act="signout" ${c.activeSessions ? '' : 'disabled'}>Sign out</button>
        <button class="btn sm" data-act="${c.status === 'disabled' ? 'enable' : 'disable'}">${c.status === 'disabled' ? 'Enable' : 'Disable'}</button>
        <button class="btn sm danger" data-act="delete">Delete</button>`}</div></td></tr>`;
  }).join('')}</tbody></table>`;
}

function activityTable(rows) {
  if (!rows.length) return '<div class="empty"><p>No activity yet.</p></div>';
  return `<table class="admin-table"><thead><tr><th>When</th><th>Account</th><th>Event</th><th>IP address</th><th>Device</th></tr></thead><tbody>
    ${rows.map((r) => `<tr><td title="${esc(when(r.at))}">${ago(r.at)}</td><td>${esc(r.username)}</td>
      <td><span class="${r.kind === 'failed' ? 'neg' : ''}">${esc(ACTIVITY_LABELS[r.kind] || r.kind)}</span>${r.by_user ? `<span class="sub">by ${esc(r.by_user)}</span>` : ''}</td>
      <td>${esc(r.ip || '—')}</td><td title="${esc(r.user_agent || '')}">${esc(device(r.user_agent))}</td></tr>`).join('')}</tbody></table>`;
}

function bindAccountRow(c) {
  const row = $(`tr[data-id="${c.id}"]`);
  const act = (name, fn) => { const b = $(`[data-act="${name}"]`, row); if (b) b.onclick = guard(fn); };
  const url = `/api/admin/customers/${c.id}`;
  act('reset', () => confirmModal('Reset password?', `${c.username} gets a new one-time password and is signed out everywhere. Their tracker isn’t changed.`, 'Reset password', async () => {
    const r = await api('POST', `${url}/reset-password`);
    setTimeout(() => showTempPassword(c.username, r.temporaryPassword, `New one-time password for “${c.username}”.`));
  }));
  act('signout', async () => { const r = await api('POST', `${url}/sign-out`); toast(`Signed ${c.username} out of ${r.sessions} session(s)`); rerender(); });
  act('disable', () => confirmModal('Disable account?', `${c.username} is signed out and can’t sign in until you enable the account again. Their data is kept.`, 'Disable', async () => { await api('POST', `${url}/disable`); toast('Account disabled'); rerender(); }));
  act('enable', async () => { await api('POST', `${url}/enable`); toast('Account enabled'); rerender(); });
  act('delete', () => openModal(`<div class="modal-body"><h2>Delete “${esc(c.username)}”?</h2>
      <p>This deletes the account and its whole tracker${c.usage ? ` (${c.usage.portfolios} portfolio(s), ${c.usage.positions} position(s))` : ''}. It can’t be undone. Ask them to download a backup first if they might want their data.</p>
      <div class="form"><label class="full">Type the username to confirm<input name="confirm" autocomplete="off" autocapitalize="none" spellcheck="false" required></label></div></div>
    <div class="modal-foot"><button class="btn" data-cancel>Cancel</button><button class="btn primary danger-fill" type="submit">Delete for good</button></div>`,
  async (f) => { await api('DELETE', url, { confirm: f.confirm.trim() }); toast(`Deleted ${c.username}`); rerender(); }));
}

function showTempPassword(username, password, intro) {
  openModal(`<div class="modal-body"><h2>One-time password</h2><p>${esc(intro)}</p>
      <div class="secret"><code>${esc(password)}</code><button type="button" class="btn sm" data-copy>Copy</button></div>
      <p class="muted" style="margin:12px 0 0;font-size:12px">Shown only now. Send it to ${esc(username)} privately. At their next sign-in (username “${esc(username)}”) they must choose their own password.</p></div>
    <div class="modal-foot"><button class="btn primary" type="submit">Done</button></div>`,
  async () => rerender());
  $('[data-copy]', modal).onclick = guard(async () => { await navigator.clipboard.writeText(password); toast('Copied'); });
}

// ---------- boot ----------
$('#newPositionBtn').onclick = guard(async () => { await loadMeta(); openPositionForm(); });

$('#portfolioSel').onchange = guard(async (e) => switchPortfolio(Number(e.target.value)));
$('#portfolioManage').onclick = guard(async () => { await loadMeta(); openPortfolioManager(); });
// Dark navy is the brand default; light is opt-in.
const isLight = () => document.documentElement.dataset.theme === 'light';
const syncThemeLabel = () => { $('#themeToggle span').textContent = isLight() ? 'Dark mode' : 'Light mode'; };
function toggleTheme() {
  document.documentElement.dataset.theme = isLight() ? 'dark' : 'light';
  try { localStorage.setItem('theme', document.documentElement.dataset.theme); } catch {}
  syncThemeLabel();
  if (me) rerender(); // charts pick up the new colours; the signed-out pages are plain CSS
}
$('#themeToggle').onclick = toggleTheme;
syncThemeLabel();
$('#menuBtn').onclick = () => {
  const open = $('#sidebar').classList.toggle('open');
  $('#menuBtn').setAttribute('aria-expanded', String(open));
};
$('#signOutBtn').onclick = signOut;
$('#changePasswordBtn').onclick = () => openPasswordForm(false);
Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;

// Start: show the sign-in screen, or the signed-in account's tracker.
(async () => {
  let s;
  try { s = await fetch('/api/auth/me').then((r) => r.json()); }
  catch { view.innerHTML = '<div class="card empty"><h2>Can’t reach the server</h2><p>Check your connection and reload the page.</p></div>'; return; }
  signupOpen = s.signupOpen;
  if (!s.user) return renderSignedOut();
  me = s.user;
  renderAccount();
  if (me.mustChangePassword) return openPasswordForm(true);
  route();
})();
