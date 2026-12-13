// investments.js - Modulo de Inversiones: portafolio tipo bróker.
//
// Colecciones de Firestore (bajo users/{uid}/):
//   stockTrades  - cada compra/venta de una accion o ETF
//   transactions - (opcional) un movimiento 'investment_buy' / 'investment_sell'
//                  que descuenta/abona la cuenta elegida; se enlaza con tradeKey.
//
// Los precios y montos de las operaciones se guardan como numeros normales en
// la moneda de cotizacion (no en centavos), porque los precios de acciones
// necesitan mas decimales. Los movimientos de cuenta si van en centavos MXN,
// como el resto de la app.

import { createDoc, readDocs, updateDocById, deleteDocById } from './firestore.js';
import { formatMXN, formatDate, showToast, validateAmount, validateDate, todayISO, notifyDataChanged, generateId } from './utils.js';
import { getAccounts } from './accounts.js';
import { computeSnapshot, validateTrades, periodAnalysis, valueSeries, sortTrades, closePointOn, PERIODS } from './portfolio.js';
import {
  getCache, getManualPrices, setManualPrice, getQuote, getFx, refreshAll,
  normalizeTicker, TICKER_REGEX, guessCurrency
} from './market-data.js';

const COLLECTION = 'stockTrades';
const BROKERS = 'brokers';
const NO_BROKER = '__none';
const AUTO_REFRESH_MS = 60 * 1000;

const state = {
  uid: null,
  trades: [],
  accounts: [],
  brokers: [],
  brokerFilter: '',   // '' = todos, NO_BROKER = sin broker, o el nombre del broker
  period: '1M',
  refreshing: false,
  lastRefresh: 0,
  timer: null,
  lookupToken: 0,
  defaultsToken: 0,
  priceDirty: false,   // el usuario escribio el precio a mano
  fxDirty: false,      // el usuario escribio el tipo de cambio a mano
  charts: {}
};

// ------------------------------------------------------------
// Formato
// ------------------------------------------------------------

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const fmt = v => formatMXN(Math.round(v * 100));
const fmtSigned = v => `${v > 0 ? '+' : v < 0 ? '-' : ''}${formatMXN(Math.abs(Math.round(v * 100)))}`;
const pctFmt = new Intl.NumberFormat('es-MX', { style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: 'exceptZero' });
const fmtPct = v => (v == null || Number.isNaN(v) ? '—' : pctFmt.format(v));

function fmtNative(v, currency) {
  try {
    return new Intl.NumberFormat('es-MX', {
      style: 'currency', currency: currency || 'MXN',
      minimumFractionDigits: 2, maximumFractionDigits: Math.abs(v) < 1 ? 4 : 2
    }).format(v);
  } catch {
    return `${v.toFixed(2)} ${currency || ''}`;
  }
}

/** YYYY-MM-DD -> DD/MM/AAAA (compacto para tablas) */
function shortDate(iso) {
  const [y, m, d] = String(iso || '').split('-');
  return y && m && d ? `${d}/${m}/${y}` : '';
}

function fmtShares(n) {
  return new Intl.NumberFormat('es-MX', { maximumFractionDigits: 8 }).format(n);
}

function tone(v) {
  return v > 0 ? 'text-success' : v < 0 ? 'text-danger' : 'text-muted';
}

const SIGNAL = {
  up: { icon: '▲', short: 'Al alza', long: 'Vamos al alza', badge: 'badge-success' },
  down: { icon: '▼', short: 'A la baja', long: 'Vamos a la baja', badge: 'badge-danger' },
  flat: { icon: '■', short: 'Sin cambio', long: 'Sin cambio', badge: 'badge-default' }
};

function signalBadge(sig) {
  const s = SIGNAL[sig] || SIGNAL.flat;
  return `<span class="badge ${s.badge}">${s.icon} ${s.short}</span>`;
}

function relTime(ms) {
  if (!ms) return 'sin actualizar';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 45) return 'hace unos segundos';
  const m = Math.round(s / 60);
  if (m < 60) return `hace ${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `hace ${h} h`;
  return `hace ${Math.round(h / 24)} d`;
}

const $ = id => document.getElementById(id);

// ------------------------------------------------------------
// Datos
// ------------------------------------------------------------

function normalizeTrade(t) {
  return {
    ...t,
    ticker: String(t.ticker || '').toUpperCase(),
    side: t.side === 'sell' ? 'sell' : 'buy',
    shares: Number(t.shares) || 0,
    price: Number(t.price) || 0,
    fees: Number(t.fees) || 0,
    fxRate: Number(t.fxRate) || 1,
    currency: t.currency || 'MXN',
    broker: String(t.broker || '').trim() || null
  };
}

async function loadData() {
  const [trades, accounts, brokers] = await Promise.all([
    readDocs(state.uid, COLLECTION),
    getAccounts(state.uid),
    readDocs(state.uid, BROKERS).catch(() => [])
  ]);
  state.trades = trades.map(normalizeTrade);
  state.accounts = accounts;
  state.brokers = brokers.filter(b => b && String(b.name || '').trim());
}

/** Brokers registrados + los que aparecen en operaciones (p. ej. tras importar un respaldo). */
function brokerNames() {
  const seen = new Map();
  for (const b of state.brokers) seen.set(String(b.name).trim().toLowerCase(), String(b.name).trim());
  for (const t of state.trades) if (t.broker && !seen.has(t.broker.toLowerCase())) seen.set(t.broker.toLowerCase(), t.broker);
  return [...seen.values()].sort((a, b) => a.localeCompare(b, 'es'));
}

/** Operaciones segun el filtro de broker elegido arriba. */
function viewTrades() {
  const f = state.brokerFilter;
  if (!f) return state.trades;
  if (f === NO_BROKER) return state.trades.filter(t => !t.broker);
  return state.trades.filter(t => t.broker === f);
}

function tradeTotalMXN(t) {
  const gross = t.price * t.shares;
  return (t.side === 'buy' ? gross + t.fees : gross - t.fees) * t.fxRate;
}

function currentSnapshot() {
  const c = getCache();
  return computeSnapshot(viewTrades(), c.quotes, c.fx, getManualPrices());
}

/**
 * Resumen para el dashboard. Usa solo cotizaciones guardadas (sin red),
 * para que el dashboard cargue rapido.
 * @returns {Promise<{valueMXN:number, investedMXN:number, unrealizedMXN:number, unrealizedPct:number, signal:string}|null>}
 */
export async function getPortfolioSummary(uid) {
  const trades = (await readDocs(uid, COLLECTION)).map(normalizeTrade);
  if (trades.length === 0) return null;
  const c = getCache();
  const { totals } = computeSnapshot(trades, c.quotes, c.fx, getManualPrices());
  return totals.hasHoldings ? totals : null;
}

// ------------------------------------------------------------
// Render: resumen
// ------------------------------------------------------------

function renderSummary(snap) {
  const el = $('inv-summary');
  if (!el) return;
  const t = snap.totals;

  if (!t.hasHoldings) {
    el.innerHTML = `
      <div class="card">
        <p class="empty-state">${viewTrades().length === 0
          ? 'Aun no tienes inversiones. Registra tu primera compra en el formulario para ver tu portafolio, tus ganancias y si vas al alza o a la baja.'
          : 'No tienes posiciones abiertas.'}
        ${t.realizedMXN ? `<br><strong class="${tone(t.realizedMXN)}">Ganancia realizada: ${fmtSigned(t.realizedMXN)}</strong>` : ''}</p>
      </div>`;
    return;
  }

  const s = SIGNAL[t.signal];
  const sentence = t.signal === 'flat'
    ? 'Tu portafolio esta igual que tu inversion inicial.'
    : `${s.long}: ${fmtSigned(t.unrealizedMXN)} (${fmtPct(t.unrealizedPct)}) frente a tu inversion inicial de ${fmt(t.investedMXN)}.`;

  const stale = snap.holdings.some(h => h.priceSource !== 'market');

  el.innerHTML = `
    <div class="inv-hero inv-hero-${t.signal}">
      <div class="inv-hero-main">
        <span class="inv-hero-label">Saldo actual de inversiones</span>
        <span class="inv-hero-value">${fmt(t.valueMXN)}</span>
        <span class="inv-hero-signal ${tone(t.unrealizedMXN)}">${s.icon} ${esc(sentence)}</span>
        ${stale ? '<span class="inv-hero-note">Hay posiciones sin cotizacion en vivo: se valuan con el ultimo precio conocido.</span>' : ''}
      </div>
      <div class="inv-hero-side">
        <span class="inv-hero-label">Hoy</span>
        <span class="inv-hero-day ${tone(t.dayChangeMXN)}">${fmtSigned(t.dayChangeMXN)}</span>
        <span class="${tone(t.dayChangeMXN)}">${fmtPct(t.dayChangePct)}</span>
      </div>
    </div>
    <div class="kpi-grid inv-kpis">
      <div class="kpi-card kpi-worth"><div class="kpi-icon">🏦</div><div class="kpi-info">
        <span class="kpi-label">Inversion inicial</span><span class="kpi-value">${fmt(t.investedMXN)}</span></div></div>
      <div class="kpi-card ${t.unrealizedMXN >= 0 ? 'kpi-positive' : 'kpi-negative'}"><div class="kpi-icon">${t.unrealizedMXN >= 0 ? '📈' : '📉'}</div><div class="kpi-info">
        <span class="kpi-label">Ganancia / perdida</span><span class="kpi-value ${tone(t.unrealizedMXN)}">${fmtSigned(t.unrealizedMXN)}</span>
        <span class="kpi-sub ${tone(t.unrealizedMXN)}">${fmtPct(t.unrealizedPct)}</span></div></div>
      <div class="kpi-card ${t.realizedMXN >= 0 ? 'kpi-positive' : 'kpi-negative'}"><div class="kpi-icon">💵</div><div class="kpi-info">
        <span class="kpi-label">Ganancia realizada</span><span class="kpi-value ${tone(t.realizedMXN)}">${fmtSigned(t.realizedMXN)}</span>
        <span class="kpi-sub">De ventas ya hechas</span></div></div>
      <div class="kpi-card ${t.totalReturnMXN >= 0 ? 'kpi-positive' : 'kpi-negative'}"><div class="kpi-icon">🧮</div><div class="kpi-info">
        <span class="kpi-label">Rendimiento total</span><span class="kpi-value ${tone(t.totalReturnMXN)}">${fmtSigned(t.totalReturnMXN)}</span>
        <span class="kpi-sub">Realizada + no realizada</span></div></div>
    </div>`;
}

// ------------------------------------------------------------
// Render: portafolio
// ------------------------------------------------------------

function renderHoldings(snap) {
  const el = $('inv-holdings');
  if (!el) return;
  if (!snap.totals.hasHoldings) {
    el.innerHTML = '<p class="empty-state">No hay posiciones abiertas.</p>';
    return;
  }
  el.innerHTML = `
    <div class="table-responsive">
      <table class="data-table inv-table">
        <thead><tr>
          <th>Activo</th><th class="text-right">Acciones</th><th class="text-right">Costo prom.</th>
          <th class="text-right">Precio</th><th class="text-right">Valor (MXN)</th>
          <th class="text-right">Ganancia / perdida</th><th>Tendencia</th><th></th>
        </tr></thead>
        <tbody>
          ${snap.holdings.map(h => `
            <tr>
              <td><strong>${esc(h.ticker)}</strong><br><span class="text-muted inv-small">${esc(h.name)}</span></td>
              <td class="text-right font-mono">${fmtShares(h.shares)}</td>
              <td class="text-right font-mono">${fmtNative(h.avgCostNative, h.currency)}</td>
              <td class="text-right font-mono">${fmtNative(h.price, h.currency)}<br>
                <span class="inv-small ${tone(h.dayChangePct)}">${fmtPct(h.dayChangePct)} hoy</span>
                ${h.priceSource !== 'market' ? `<br><span class="badge badge-warning" title="No se pudo obtener cotizacion en vivo">${h.priceSource === 'manual' ? 'precio manual' : 'sin cotizacion'}</span>` : ''}
              </td>
              <td class="text-right font-mono">${fmt(h.valueMXN)}<br><span class="text-muted inv-small">${(h.weight * 100).toFixed(1)}% del portafolio</span></td>
              <td class="text-right font-mono ${tone(h.unrealizedMXN)}">${fmtSigned(h.unrealizedMXN)}<br><span class="inv-small">${fmtPct(h.unrealizedPct)}</span></td>
              <td>${signalBadge(h.signal)}</td>
              <td class="inv-actions">
                <button class="btn btn-sm btn-outline" data-inv-action="trade" data-ticker="${esc(h.ticker)}">Operar</button>
                <button class="btn btn-sm btn-outline" data-inv-action="manual" data-ticker="${esc(h.ticker)}" title="Capturar precio manualmente">✎</button>
              </td>
            </tr>`).join('')}
        </tbody>
        <tfoot><tr>
          <td colspan="4"><strong>Total</strong></td>
          <td class="text-right font-mono"><strong>${fmt(snap.totals.valueMXN)}</strong></td>
          <td class="text-right font-mono ${tone(snap.totals.unrealizedMXN)}"><strong>${fmtSigned(snap.totals.unrealizedMXN)}</strong><br><span class="inv-small">${fmtPct(snap.totals.unrealizedPct)}</span></td>
          <td>${signalBadge(snap.totals.signal)}</td><td></td>
        </tr></tfoot>
      </table>
    </div>`;
}

// ------------------------------------------------------------
// Render: analisis por periodo + graficas
// ------------------------------------------------------------

function destroyChart(id) {
  if (state.charts[id]) { state.charts[id].destroy(); delete state.charts[id]; }
}

function renderPeriodButtons() {
  const el = $('inv-period-btns');
  if (!el) return;
  el.innerHTML = PERIODS.map(p =>
    `<button class="dashboard-filter-btn ${p.key === state.period ? 'active' : ''}" data-inv-period="${p.key}">${p.label}</button>`).join('');
}

function renderPeriod() {
  const summaryEl = $('inv-period-summary');
  const impactEl = $('inv-impact');
  if (!summaryEl || !impactEl) return;
  renderPeriodButtons();

  const c = getCache();
  const open = currentSnapshot();
  if (!open.totals.hasHoldings && viewTrades().length === 0) {
    summaryEl.innerHTML = '<p class="empty-state">Registra una compra para ver como se mueve tu inversion.</p>';
    impactEl.innerHTML = '';
    destroyChart('line');
    return;
  }

  const a = periodAnalysis(viewTrades(), c.quotes, c.fx, state.period);
  if (!a) {
    summaryEl.innerHTML = '<p class="empty-state">Sin historial de precios todavia. Pulsa “Actualizar precios” para descargarlo.</p>';
    impactEl.innerHTML = '';
    destroyChart('line');
    return;
  }

  const s = SIGNAL[a.signal];
  const verb = a.impactMXN > 0 ? 'subio' : a.impactMXN < 0 ? 'bajo' : 'no cambio';
  const label = PERIODS.find(p => p.key === state.period)?.label || '';
  summaryEl.innerHTML = `
    <div class="inv-period-box inv-hero-${a.signal}">
      <span class="inv-period-title">${s.icon} ${s.long} en ${esc(label)}</span>
      <span>Del ${esc(formatDate(a.startDate))} al ${esc(formatDate(a.endDate))}, el movimiento del mercado hizo que tu inversion
        <strong class="${tone(a.impactMXN)}">${verb} ${a.impactMXN === 0 ? '' : fmtSigned(a.impactMXN)}${a.impactPct != null ? ` (${fmtPct(a.impactPct)})` : ''}</strong>.</span>
      <span class="text-muted inv-small">Valor al inicio: ${fmt(a.valueStart)} · Valor al cierre: ${fmt(a.valueEnd)}. El efecto incluye precio y tipo de cambio. Lo que compraste o vendiste dentro del periodo mueve el valor del portafolio, pero no cuenta como ganancia ni perdida.</span>
    </div>`;

  impactEl.innerHTML = a.rows.length === 0 ? '' : `
    <div class="table-responsive">
      <table class="data-table inv-table">
        <thead><tr><th>Activo</th><th class="text-right">Cambio del precio</th><th class="text-right">Efecto en tu inversion</th><th>Tendencia</th></tr></thead>
        <tbody>
          ${a.rows.map(r => `
            <tr>
              <td><strong>${esc(r.ticker)}</strong></td>
              <td class="text-right font-mono ${tone(r.priceChangePct)}">${fmtPct(r.priceChangePct)}</td>
              <td class="text-right font-mono ${tone(r.effectMXN)}">${fmtSigned(r.effectMXN)}</td>
              <td>${signalBadge(r.signal)}</td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;

  renderLineChart(a);
}

function renderLineChart(a) {
  const canvas = $('inv-chart-line');
  const Chart = window.Chart;
  destroyChart('line');
  if (!canvas || !Chart) return;
  const c = getCache();
  const series = valueSeries(viewTrades(), c.quotes, c.fx, a.startDate, a.endDate);
  if (series.length < 2) return;

  const up = series[series.length - 1].value - series[series.length - 1].cost >= 0;
  const color = up ? '#10B981' : '#EF4444';
  state.charts.line = new Chart(canvas.getContext('2d'), {
    type: 'line',
    data: {
      labels: series.map(p => p.d.slice(5).replace('-', '/')),
      datasets: [
        { label: 'Valor del portafolio', data: series.map(p => Math.round(p.value * 100) / 100), borderColor: color, backgroundColor: up ? 'rgba(16,185,129,0.10)' : 'rgba(239,68,68,0.10)', fill: true, tension: 0.25, pointRadius: 0, borderWidth: 2 },
        { label: 'Inversion inicial (costo)', data: series.map(p => Math.round(p.cost * 100) / 100), borderColor: '#94A3B8', borderDash: [6, 4], stepped: true, pointRadius: 0, borderWidth: 1.5, fill: false }
      ]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: { tooltip: { callbacks: { label: ctx => `${ctx.dataset.label}: ${fmt(ctx.parsed.y)}` } } },
      scales: {
        x: { ticks: { maxTicksLimit: 8 } },
        y: { beginAtZero: false, ticks: { callback: v => fmt(v) } }
      }
    }
  });
}

function renderAllocation(snap) {
  const canvas = $('inv-chart-alloc');
  const Chart = window.Chart;
  destroyChart('alloc');
  if (!canvas || !Chart || !snap.totals.hasHoldings) return;
  const palette = ['#6366F1', '#8B5CF6', '#EC4899', '#F59E0B', '#10B981', '#3B82F6', '#14B8A6', '#F97316', '#84CC16', '#EF4444'];
  state.charts.alloc = new Chart(canvas.getContext('2d'), {
    type: 'doughnut',
    data: {
      labels: snap.holdings.map(h => h.ticker),
      datasets: [{ data: snap.holdings.map(h => Math.round(h.valueMXN * 100) / 100), backgroundColor: snap.holdings.map((_, i) => palette[i % palette.length]) }]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { position: 'bottom' }, tooltip: { callbacks: { label: ctx => `${ctx.label}: ${fmt(ctx.parsed)}` } } }
    }
  });
}

// ------------------------------------------------------------
// Render: historial
// ------------------------------------------------------------

function renderHistory() {
  const el = $('inv-history');
  if (!el) return;
  if (state.trades.length === 0) {
    el.innerHTML = '<p class="empty-state">No hay operaciones registradas.</p>';
    return;
  }
  if (viewTrades().length === 0) {
    el.innerHTML = '<p class="empty-state">No hay operaciones para este broker.</p>';
    return;
  }
  const accountMap = Object.fromEntries(state.accounts.map(a => [a.id, a.name]));
  const rows = sortTrades(viewTrades()).reverse();
  const names = brokerNames();
  el.innerHTML = `
    <div class="table-responsive">
      <table class="data-table inv-table">
        <thead><tr><th>Fecha</th><th>Operacion</th><th>Activo</th><th class="text-right">Acciones</th>
          <th class="text-right">Precio</th><th class="text-right">Total (MXN)</th><th>Broker</th><th>Cuenta</th><th></th></tr></thead>
        <tbody>
          ${rows.map(t => `
            <tr>
              <td class="inv-nowrap">${esc(shortDate(t.date))}</td>
              <td><span class="badge ${t.side === 'buy' ? 'badge-info' : 'badge-warning'}">${t.side === 'buy' ? 'Compra' : 'Venta'}</span></td>
              <td><strong>${esc(t.ticker)}</strong></td>
              <td class="text-right font-mono">${fmtShares(t.shares)}</td>
              <td class="text-right font-mono">${fmtNative(t.price, t.currency)}${t.currency !== 'MXN' ? `<br><span class="text-muted inv-small">TC ${t.fxRate.toFixed(4)}</span>` : ''}${t.fees ? `<br><span class="text-muted inv-small">com. ${fmtNative(t.fees, t.currency)}</span>` : ''}</td>
              <td class="text-right font-mono">${fmt(tradeTotalMXN(t))}</td>
              <td>
                <select class="inv-acc-select" data-inv-broker="${esc(t.id)}" aria-label="Broker de la operacion">
                  <option value="">Sin broker</option>
                  ${names.map(n => `<option value="${esc(n)}" ${n === t.broker ? 'selected' : ''}>${esc(n)}</option>`).join('')}
                </select>
              </td>
              <td>
                <select class="inv-acc-select" data-inv-assign="${esc(t.id)}" aria-label="Cuenta de la operacion">
                  <option value="">Sin cuenta</option>
                  ${t.accountId && !accountMap[t.accountId] ? '<option value="__missing" selected disabled>Cuenta no disponible</option>' : ''}
                  ${state.accounts.map(a => `<option value="${esc(a.id)}" ${a.id === t.accountId ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
                </select>
              </td>
              <td><button class="btn btn-sm btn-danger" data-inv-action="delete" data-id="${esc(t.id)}">Eliminar</button></td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

function renderStatus() {
  const el = $('inv-updated');
  if (!el) return;
  const updated = getCache().updatedAt;
  el.textContent = state.refreshing ? 'Actualizando precios…' : `Precios: ${relTime(updated)}`;
  const btn = $('inv-refresh-btn');
  if (btn) btn.disabled = state.refreshing;
}

function renderAll() {
  const snap = currentSnapshot();
  renderSummary(snap);
  renderHoldings(snap);
  renderAllocation(snap);
  renderPeriod();
  renderHistory();
  renderStatus();
  renderAccountSelect();
  renderBrokerUI();
}

// ------------------------------------------------------------
// Precios
// ------------------------------------------------------------

export async function refreshPrices({ force = false, silent = false } = {}) {
  if (state.refreshing || !state.uid) return;
  const tickers = [...new Set(state.trades.map(t => t.ticker))];
  if (tickers.length === 0) return;
  const currencies = [...new Set(state.trades.map(t => t.currency))];

  state.refreshing = true;
  renderStatus();
  try {
    const { failed } = await refreshAll(tickers, currencies, { force });
    state.lastRefresh = Date.now();
    renderAll();
    document.dispatchEvent(new CustomEvent('finanzas:quotes-updated'));
    if (failed.length && !silent) {
      showToast(`No se pudo actualizar: ${failed.join(', ')}. Se usa el ultimo precio guardado; puedes capturar uno manual con ✎.`, 'error');
    }
  } finally {
    state.refreshing = false;
    renderStatus();
  }
}

// ------------------------------------------------------------
// Formulario
// ------------------------------------------------------------

function renderBrokerUI() {
  const names = brokerNames();
  const opt = (v, label, sel) => `<option value="${esc(v)}" ${sel ? 'selected' : ''}>${esc(label)}</option>`;

  // Selector del formulario (conserva lo elegido)
  const form = $('inv-broker');
  if (form) {
    const prev = form.value;
    form.innerHTML = opt('', 'Sin broker', false) + names.map(n => opt(n, n, false)).join('') + opt('__new', '+ Agregar broker nuevo...', false);
    form.value = names.includes(prev) ? prev : '';
  }

  // Filtro del portafolio (solo aparece si hay algo que filtrar)
  const filter = $('inv-broker-filter');
  const anyWithout = state.trades.some(t => !t.broker);
  if (state.brokerFilter && state.brokerFilter !== NO_BROKER && !names.includes(state.brokerFilter)) state.brokerFilter = '';
  if (state.brokerFilter === NO_BROKER && !(anyWithout && names.length)) state.brokerFilter = '';
  if (filter) {
    filter.style.display = names.length ? '' : 'none';
    filter.innerHTML = opt('', 'Todos los brokers', false) + names.map(n => opt(n, n, false)).join('') +
      (anyWithout && names.length ? opt(NO_BROKER, 'Sin broker', false) : '');
    filter.value = state.brokerFilter;
  }

  // Lista para administrar
  const list = $('inv-brokers-list');
  if (list) {
    list.innerHTML = names.length === 0
      ? '<span class="text-muted inv-small">Aun no has agregado brokers.</span>'
      : names.map(n => {
          const count = state.trades.filter(t => t.broker === n).length;
          return `<span class="inv-broker-chip"><strong>${esc(n)}</strong><span class="text-muted inv-small">${count} op.</span>
            <button type="button" title="Renombrar" aria-label="Renombrar ${esc(n)}" data-inv-action="broker-rename" data-name="${esc(n)}">✎</button>
            <button type="button" title="Eliminar" aria-label="Eliminar ${esc(n)}" data-inv-action="broker-delete" data-name="${esc(n)}">✕</button></span>`;
        }).join('');
  }
}

function cleanBrokerName(raw) {
  const name = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!name) throw new Error('Escribe el nombre del broker.');
  if (name.length > 40) throw new Error('El nombre del broker es muy largo (maximo 40 caracteres).');
  return name;
}

/** Agrega un broker a tu lista (si ya existe con otra capitalizacion, devuelve el existente). */
async function addBroker(raw) {
  const name = cleanBrokerName(raw);
  const existing = brokerNames().find(n => n.toLowerCase() === name.toLowerCase());
  if (existing) return existing;
  await createDoc(state.uid, BROKERS, { name });
  await loadData();
  renderAll();
  return name;
}

async function renameBroker(oldName) {
  const input = prompt(`Nuevo nombre para "${oldName}":`, oldName);
  if (input === null) return;
  try {
    const name = cleanBrokerName(input);
    if (name === oldName) return;
    if (brokerNames().some(n => n.toLowerCase() === name.toLowerCase() && n.toLowerCase() !== oldName.toLowerCase())) {
      throw new Error(`Ya tienes un broker llamado "${name}".`);
    }
    const listed = state.brokers.filter(b => String(b.name).trim() === oldName);
    if (listed.length) await Promise.all(listed.map(b => updateDocById(state.uid, BROKERS, b.id, { name })));
    else await createDoc(state.uid, BROKERS, { name });
    await Promise.all(state.trades.filter(t => t.broker === oldName).map(t => updateDocById(state.uid, COLLECTION, t.id, { broker: name })));
    if (state.brokerFilter === oldName) state.brokerFilter = name;
    showToast(`Broker renombrado a "${name}"`, 'success');
    await loadData();
    renderAll();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function deleteBroker(name) {
  const used = state.trades.filter(t => t.broker === name);
  const msg = used.length
    ? `¿Eliminar el broker "${name}"?\n\nSus ${used.length} operacion(es) NO se borran: solo se quedan sin broker.`
    : `¿Eliminar el broker "${name}"?`;
  if (!confirm(msg)) return;
  try {
    await Promise.all(used.map(t => updateDocById(state.uid, COLLECTION, t.id, { broker: null })));
    await Promise.all(state.brokers.filter(b => String(b.name).trim() === name).map(b => deleteDocById(state.uid, BROKERS, b.id)));
    if (state.brokerFilter === name) state.brokerFilter = '';
    showToast(`Broker "${name}" eliminado`, 'success');
    await loadData();
    renderAll();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function changeTradeBroker(tradeId, broker) {
  const trade = state.trades.find(t => t.id === tradeId);
  if (!trade || (trade.broker || '') === broker) return;
  try {
    await updateDocById(state.uid, COLLECTION, tradeId, { broker: broker || null });
    showToast(broker ? `Operacion asignada a ${broker}` : 'Broker quitado de la operacion', 'success');
    await loadData();
    renderAll();
  } catch (err) {
    showToast(err.message, 'error');
    renderHistory();
  }
}

async function onFormBrokerChange() {
  const sel = $('inv-broker');
  if (sel.value !== '__new') return;
  const input = prompt('Nombre del broker (por ejemplo GBM+, Actinver, Interactive Brokers):');
  if (input === null || !input.trim()) { sel.value = ''; return; }
  try {
    const name = await addBroker(input);
    $('inv-broker').value = name;
  } catch (err) {
    showToast(err.message, 'error');
    sel.value = '';
  }
}

function renderAccountSelect() {
  const sel = $('inv-account');
  if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = '<option value="">Sin descontar de una cuenta</option>' +
    state.accounts.map(a => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('');
  if (state.accounts.some(a => a.id === prev)) sel.value = prev;
}

function updateCurrencyLabels() {
  const cur = $('inv-currency').value;
  const set = (id, text) => { const el = $(id); if (el) el.textContent = text; };
  set('inv-price-cur', `(${cur})`);
  set('inv-fees-cur', `(${cur})`);
  set('inv-fx-cur', `(MXN por 1 ${cur})`);
}

function updateFxVisibility() {
  updateCurrencyLabels();
  const cur = $('inv-currency').value;
  const group = $('inv-fx-group');
  if (group) group.style.display = cur === 'MXN' ? 'none' : '';
  const fx = $('inv-fx');
  if (cur === 'MXN') { fx.value = '1'; return; }
  const cached = getCache().fx[cur]?.rate;
  if (cached && (!fx.value || fx.value === '1')) fx.value = String(Math.round(cached * 10000) / 10000);
}

function updateTotalPreview() {
  const el = $('inv-total-preview');
  if (!el) return;
  const shares = parseFloat($('inv-shares').value);
  const price = parseFloat($('inv-price').value);
  const fees = parseFloat($('inv-fees').value) || 0;
  const fx = parseFloat($('inv-fx').value) || 1;
  if (!(shares > 0) || !(price > 0)) { el.textContent = ''; return; }
  const side = $('inv-side').value;
  const total = (side === 'buy' ? shares * price + fees : shares * price - fees) * fx;
  el.textContent = `Total estimado: ${fmt(total)}${$('inv-currency').value !== 'MXN' ? ` (${fmtNative(total / fx, $('inv-currency').value)})` : ''}`;
}

function setField(id, value) {
  $(id).value = value == null ? '' : String(Math.round(value * 10000) / 10000);
}

/**
 * Rellena precio y tipo de cambio segun la FECHA de la operacion:
 *  - hoy: precio actual de mercado
 *  - fecha pasada: cierre de ese dia (o del ultimo dia habil anterior)
 *  - sin historial (mas de ~1 año): deja el campo vacio para que lo captures
 * Nunca pisa un valor que el usuario escribio a mano.
 */
async function applyDateDefaults() {
  const ticker = normalizeTicker($('inv-ticker').value);
  const date = $('inv-date').value;
  if (!TICKER_REGEX.test(ticker) || !validateDate(date)) return;

  const token = ++state.defaultsToken;
  let q = getCache().quotes[ticker];
  if (!q) { try { q = await getQuote(ticker); } catch { return; } }
  const cur = $('inv-currency').value;
  let f = null;
  if (cur !== 'MXN') {
    f = getCache().fx[cur];
    if (!f) { try { f = await getFx(cur); } catch { f = null; } }
  }
  if (token !== state.defaultsToken) return;

  const isToday = date >= todayISO();
  const priceHint = $('inv-price-hint');
  const fxHint = $('inv-fx-hint');

  // Precio (solo si la moneda elegida coincide con la de la cotizacion)
  if (state.priceDirty || q.currency !== cur) {
    priceHint.textContent = '';
  } else if (isToday) {
    setField('inv-price', q.price);
    priceHint.textContent = 'Precio actual de mercado.';
  } else {
    const pt = closePointOn(q.h, date);
    if (pt) {
      setField('inv-price', pt[1]);
      priceHint.textContent = `Cierre del ${shortDate(pt[0])}${pt[0] !== date ? ' (ultimo dia habil anterior)' : ''}. Es una referencia: si tu precio real fue distinto, usa el de tu comprobante.`;
    } else {
      $('inv-price').value = '';
      priceHint.textContent = 'No hay historial de esa fecha (solo se guarda cerca de 1 año). Captura el precio de tu comprobante.';
    }
  }

  // Tipo de cambio
  if (cur === 'MXN' || state.fxDirty) {
    fxHint.textContent = '';
  } else if (!f) {
    fxHint.textContent = '';
  } else if (isToday) {
    setField('inv-fx', f.rate);
    fxHint.textContent = 'Tipo de cambio actual.';
  } else {
    const pt = closePointOn(f.h, date);
    if (pt) {
      setField('inv-fx', pt[1]);
      fxHint.textContent = `Tipo de cambio del ${shortDate(pt[0])}${pt[0] !== date ? ' (ultimo dia habil anterior)' : ''}. Ajustalo si tu banco uso otro.`;
    } else {
      $('inv-fx').value = '';
      fxHint.textContent = 'No hay historial de esa fecha. Captura el tipo de cambio de tu comprobante.';
    }
  }
  updateTotalPreview();
}

async function lookupTicker() {
  const input = $('inv-ticker');
  const ticker = normalizeTicker(input.value);
  input.value = ticker;
  const hint = $('inv-ticker-hint');
  if (!ticker) { hint.textContent = ''; return; }
  if (!TICKER_REGEX.test(ticker)) { hint.textContent = 'Ticker invalido.'; return; }

  // Nuevo activo: se vuelven a sugerir precio y tipo de cambio
  state.priceDirty = false;
  state.fxDirty = false;
  const currencySel = $('inv-currency');
  currencySel.value = guessCurrency(ticker);
  updateFxVisibility();

  const token = ++state.lookupToken;
  hint.textContent = 'Consultando precio…';
  try {
    const q = await getQuote(ticker);
    if (token !== state.lookupToken) return;
    currencySel.value = q.currency;
    if (![...currencySel.options].some(o => o.value === q.currency)) {
      currencySel.add(new Option(q.currency, q.currency));
      currencySel.value = q.currency;
    }
    $('inv-fx').value = '';
    try { await getFx(q.currency); } catch { /* se usa el TC capturado */ }
    updateFxVisibility();
    hint.innerHTML = `${esc(q.name)} · precio actual <strong>${esc(fmtNative(q.price, q.currency))}</strong> <a href="#" id="inv-use-price">usar precio actual</a>`;
    await applyDateDefaults();
    const link = $('inv-use-price');
    if (link) link.addEventListener('click', e => {
      e.preventDefault();
      setField('inv-price', q.price);
      state.priceDirty = true;
      $('inv-price-hint').textContent = '';
      updateTotalPreview();
    });
  } catch (err) {
    if (token !== state.lookupToken) return;
    hint.textContent = err.code === 'NOT_FOUND'
      ? 'No encontre ese ticker. Para la BMV agrega .MX (ej. WALMEX.MX).'
      : 'No pude consultar el precio ahora. Captura la moneda y el precio manualmente.';
  }
}

async function submitTrade(e) {
  e.preventDefault();
  const btn = e.target.querySelector('button[type="submit"]');
  const ticker = normalizeTicker($('inv-ticker').value);
  const side = $('inv-side').value === 'sell' ? 'sell' : 'buy';
  const currency = $('inv-currency').value;
  const shares = parseFloat($('inv-shares').value);
  const price = parseFloat($('inv-price').value);
  const fees = parseFloat($('inv-fees').value) || 0;
  const fxRate = currency === 'MXN' ? 1 : parseFloat($('inv-fx').value);
  const date = $('inv-date').value;
  const accountId = $('inv-account').value || null;
  const broker = $('inv-broker').value && $('inv-broker').value !== '__new' ? $('inv-broker').value : null;

  try {
    if (!TICKER_REGEX.test(ticker)) throw new Error('Captura un ticker valido (ej. AAPL, VOO, WALMEX.MX).');
    if (!validateAmount(shares)) throw new Error('La cantidad de acciones debe ser mayor a 0.');
    if (!validateAmount(price)) throw new Error('El precio debe ser mayor a 0.');
    if (fees < 0) throw new Error('La comision no puede ser negativa.');
    if (!validateDate(date)) throw new Error('Fecha invalida.');
    if (date > todayISO()) throw new Error('La fecha no puede ser futura.');
    if (!(fxRate > 0)) throw new Error('Captura el tipo de cambio (MXN por 1 ' + currency + ').');

    const known = state.trades.find(t => t.ticker === ticker);
    if (known && known.currency !== currency) {
      throw new Error(`${ticker} ya esta registrado en ${known.currency}. Usa la misma moneda.`);
    }
    const cachedName = getCache().quotes[ticker]?.name;
    const trade = { ticker, name: cachedName || known?.name || ticker, side, date, shares, price, fees, currency, fxRate, accountId, broker, tradeKey: generateId() };

    const problem = validateTrades([...state.trades, trade]);
    if (problem) throw new Error(problem);

    btn.disabled = true;
    const tradeId = await createDoc(state.uid, COLLECTION, trade);
    if (accountId) {
      try {
        const total = tradeTotalMXN(trade);
        await createDoc(state.uid, 'transactions', {
          type: side === 'buy' ? 'investment_buy' : 'investment_sell',
          accountId,
          amount: Math.round(total * 100),
          date,
          description: `${side === 'buy' ? 'Compra' : 'Venta'} ${fmtShares(shares)} ${ticker} @ ${fmtNative(price, currency)}`,
          tradeKey: trade.tradeKey
        });
      } catch (err) {
        await deleteDocById(state.uid, COLLECTION, tradeId).catch(() => {});
        throw err;
      }
    }

    showToast(`${side === 'buy' ? 'Compra' : 'Venta'} de ${ticker} registrada`, 'success');
    e.target.reset();
    $('inv-date').value = todayISO();
    $('inv-side').value = side;
    renderBrokerUI();
    $('inv-broker').value = broker || '';   // te quedas con el mismo broker para la siguiente captura
    $('inv-ticker-hint').textContent = '';
    $('inv-price-hint').textContent = '';
    $('inv-fx-hint').textContent = '';
    state.priceDirty = false;
    state.fxDirty = false;
    $('inv-total-preview').textContent = '';
    updateFxVisibility();

    await loadData();
    renderAll();
    notifyDataChanged();
    refreshPrices({ silent: true });
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

/**
 * Liga una operacion a una cuenta (o la cambia / la quita) despues de registrarla.
 * Crea el movimiento que descuenta (compra) o abona (venta) el saldo de la cuenta.
 * Orden pensado para no perder datos: primero se crea lo nuevo, luego se actualiza
 * la operacion y al final se borra lo anterior; si algo falla queda un duplicado
 * visible en Movimientos (que se puede borrar), nunca un faltante.
 */
async function assignAccount(tradeId, newAccountId) {
  const trade = state.trades.find(t => t.id === tradeId);
  if (!trade) return;
  newAccountId = newAccountId || null;
  if ((trade.accountId || null) === newAccountId) return;

  const total = tradeTotalMXN(trade);
  const nameOf = id => state.accounts.find(a => a.id === id)?.name || 'la cuenta anterior';
  const what = `${trade.side === 'buy' ? 'compra' : 'venta'} de ${fmtShares(trade.shares)} ${trade.ticker} (${shortDate(trade.date)})`;

  let msg;
  if (newAccountId && trade.accountId) msg = `¿Mover esta ${what} de "${nameOf(trade.accountId)}" a "${nameOf(newAccountId)}"?\n\nSe ajustan los saldos de ambas cuentas por ${fmt(total)}.`;
  else if (newAccountId) msg = `¿Ligar esta ${what} a "${nameOf(newAccountId)}"?\n\n${trade.side === 'buy' ? `Se descontaran ${fmt(total)} de su saldo.` : `Se abonaran ${fmt(total)} a su saldo.`}`;
  else msg = `¿Quitar la cuenta de esta ${what}?\n\nSe revierte el movimiento: ${trade.side === 'buy' ? `se devuelven ${fmt(total)} a` : `se descuentan ${fmt(total)} de`} "${nameOf(trade.accountId)}".`;

  if (!confirm(msg)) { renderHistory(); return; }

  try {
    const tradeKey = trade.tradeKey || generateId();
    const oldTxs = (await readDocs(state.uid, 'transactions')).filter(t => t.tradeKey === tradeKey);

    if (newAccountId) {
      await createDoc(state.uid, 'transactions', {
        type: trade.side === 'buy' ? 'investment_buy' : 'investment_sell',
        accountId: newAccountId,
        amount: Math.round(total * 100),
        date: trade.date,
        description: `${trade.side === 'buy' ? 'Compra' : 'Venta'} ${fmtShares(trade.shares)} ${trade.ticker} @ ${fmtNative(trade.price, trade.currency)}`,
        tradeKey
      });
    }
    await updateDocById(state.uid, COLLECTION, tradeId, { accountId: newAccountId, tradeKey });
    await Promise.all(oldTxs.map(t => deleteDocById(state.uid, 'transactions', t.id)));

    showToast(newAccountId ? `Operacion ligada a "${nameOf(newAccountId)}"` : 'Cuenta quitada de la operacion', 'success');
    await loadData();
    renderAll();
    notifyDataChanged();
  } catch (err) {
    showToast(err.message, 'error');
    renderHistory();
  }
}

async function deleteTrade(id) {
  const trade = state.trades.find(t => t.id === id);
  if (!trade) return;
  const problem = validateTrades(state.trades.filter(t => t.id !== id));
  if (problem) {
    showToast(`No puedes eliminar esta operacion porque otras dependen de ella. ${problem}`, 'error');
    return;
  }
  const linked = trade.accountId
    ? '\n\nTambien se eliminara el movimiento ligado a tu cuenta, asi que su saldo se ajusta.'
    : '';
  if (!confirm(`¿Eliminar esta ${trade.side === 'buy' ? 'compra' : 'venta'} de ${trade.ticker}?${linked}`)) return;

  try {
    await deleteDocById(state.uid, COLLECTION, id);
    if (trade.tradeKey) {
      const txs = await readDocs(state.uid, 'transactions');
      await Promise.all(txs.filter(t => t.tradeKey === trade.tradeKey).map(t => deleteDocById(state.uid, 'transactions', t.id)));
    }
    showToast('Operacion eliminada', 'success');
    await loadData();
    renderAll();
    notifyDataChanged();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function prefillTrade(ticker) {
  const t = state.trades.find(x => x.ticker === ticker);
  $('inv-ticker').value = ticker;
  if (t) {
    $('inv-currency').value = t.currency;
    updateFxVisibility();
  }
  $('inv-price').value = '';
  state.priceDirty = false;
  $('inv-shares').value = '';
  $('inv-form').scrollIntoView({ behavior: 'smooth', block: 'center' });
  lookupTicker();
  $('inv-shares').focus();
}

function promptManualPrice(ticker) {
  const current = getManualPrices()[ticker];
  const raw = prompt(`Precio manual de ${ticker} (en su moneda de cotizacion).\nSe usa solo cuando no hay cotizacion en vivo. Deja vacio para quitarlo.`, current ?? '');
  if (raw === null) return;
  const v = parseFloat(raw);
  setManualPrice(ticker, raw.trim() === '' ? null : v);
  if (raw.trim() !== '' && !(v > 0)) { showToast('Precio invalido', 'error'); return; }
  renderAll();
  notifyDataChanged();
}

// ------------------------------------------------------------
// Inicializacion
// ------------------------------------------------------------

/** Recarga datos y vuelve a dibujar (se llama cuando cambian cuentas/movimientos). */
export async function refreshInvestmentsView(uid) {
  if (!state.uid) return;
  await loadData();
  renderAll();
}

export async function setupInvestmentsSection(uid) {
  const section = $('section-investments');
  if (!section) return;
  state.uid = uid;

  $('inv-date').value = todayISO();
  updateFxVisibility();

  $('inv-form').addEventListener('submit', submitTrade);
  $('inv-ticker').addEventListener('change', lookupTicker);
  $('inv-currency').addEventListener('change', () => {
    $('inv-fx').value = '';
    state.fxDirty = false;
    updateFxVisibility();
    updateTotalPreview();
    applyDateDefaults();
  });
  // Cambiar la fecha vuelve a sugerir el precio/TC de ese dia (si no los capturaste tu)
  $('inv-date').addEventListener('change', applyDateDefaults);
  $('inv-price').addEventListener('input', () => { state.priceDirty = true; $('inv-price-hint').textContent = ''; });
  $('inv-fx').addEventListener('input', () => { state.fxDirty = true; $('inv-fx-hint').textContent = ''; });
  ['inv-shares', 'inv-price', 'inv-fees', 'inv-fx', 'inv-side'].forEach(id => $(id).addEventListener('input', updateTotalPreview));
  $('inv-refresh-btn').addEventListener('click', () => refreshPrices({ force: true }));

  // Delegacion de eventos para botones generados dinamicamente
  section.addEventListener('click', e => {
    const periodBtn = e.target.closest('[data-inv-period]');
    if (periodBtn) {
      state.period = periodBtn.dataset.invPeriod;
      renderPeriod();
      return;
    }
    const btn = e.target.closest('[data-inv-action]');
    if (!btn) return;
    const { invAction, ticker, id } = btn.dataset;
    if (invAction === 'delete') deleteTrade(id);
    else if (invAction === 'trade') prefillTrade(ticker);
    else if (invAction === 'manual') promptManualPrice(ticker);
    else if (invAction === 'broker-add') {
      const input = $('inv-broker-new');
      addBroker(input.value).then(() => { input.value = ''; showToast('Broker agregado', 'success'); }).catch(err => showToast(err.message, 'error'));
    }
    else if (invAction === 'broker-rename') renameBroker(btn.dataset.name);
    else if (invAction === 'broker-delete') deleteBroker(btn.dataset.name);
  });

  // Cambiar la cuenta de una operacion desde el historial
  section.addEventListener('change', e => {
    const sel = e.target.closest('[data-inv-assign]');
    if (sel) { assignAccount(sel.dataset.invAssign, sel.value); return; }
    const bsel = e.target.closest('[data-inv-broker]');
    if (bsel) { changeTradeBroker(bsel.dataset.invBroker, bsel.value); return; }
    if (e.target.id === 'inv-broker') onFormBrokerChange();
  });
  // Ver el portafolio completo o solo el de un broker (esta lista vive en el encabezado)
  $('inv-broker-filter').addEventListener('change', e => {
    state.brokerFilter = e.target.value;
    renderAll();
  });
  $('inv-broker-new').addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    section.querySelector('[data-inv-action="broker-add"]').click();
  });

  // Actualizar al entrar a la seccion si los precios estan viejos
  document.addEventListener('finanzas:navigate', e => {
    if (e.detail === 'investments' && Date.now() - state.lastRefresh > AUTO_REFRESH_MS) refreshPrices({ silent: true });
  });

  // Auto-actualizacion mientras la seccion esta visible
  clearInterval(state.timer);
  state.timer = setInterval(() => {
    if (document.hidden || !section.classList.contains('active')) return;
    if (Date.now() - state.lastRefresh >= AUTO_REFRESH_MS) refreshPrices({ silent: true });
    else renderStatus();
  }, 15 * 1000);

  await loadData();
  renderAll();
  refreshPrices({ silent: true });
}
