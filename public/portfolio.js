// portfolio.js - Calculos puros del portafolio de inversiones (sin DOM, sin Firebase).
//
// Convenciones:
//  - Una "operacion" (trade) tiene: ticker, side ('buy'|'sell'), date (YYYY-MM-DD),
//    shares, price (en la moneda de cotizacion), fees (en la moneda de cotizacion),
//    currency, fxRate (MXN por 1 unidad de la moneda de cotizacion; 1 si ya es MXN).
//  - Metodo de costo: promedio ponderado.
//  - Todos los resultados de valuacion estan en MXN (numeros con decimales, no centavos).

const EPS = 1e-9;
const FLAT_THRESHOLD = 0.0005; // +-0.05 % se considera "sin cambio"

export function roundShares(n) {
  return Math.round(n * 1e8) / 1e8;
}

/** Ordena operaciones por fecha; a igual fecha, compras antes que ventas. */
export function sortTrades(trades) {
  return [...trades].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    if (a.side !== b.side) return a.side === 'buy' ? -1 : 1;
    const ta = a.createdAt?.seconds ?? 0;
    const tb = b.createdAt?.seconds ?? 0;
    return ta - tb;
  });
}

function newPos(trade) {
  return {
    ticker: trade.ticker,
    name: trade.name || trade.ticker,
    currency: trade.currency || 'MXN',
    shares: 0,
    costNative: 0,
    costMXN: 0,
    realizedMXN: 0,
    lastFx: trade.fxRate || 1
  };
}

/** Aplica una operacion a una posicion (muta `pos`). */
function applyTrade(pos, t) {
  const shares = Number(t.shares) || 0;
  const price = Number(t.price) || 0;
  const fees = Number(t.fees) || 0;
  const fx = Number(t.fxRate) || 1;
  pos.lastFx = fx;
  if (t.name) pos.name = t.name;
  if (t.currency) pos.currency = t.currency;

  if (t.side === 'buy') {
    const costNative = price * shares + fees;
    pos.costNative += costNative;
    pos.costMXN += costNative * fx;
    pos.shares = roundShares(pos.shares + shares);
  } else {
    const held = pos.shares;
    const sold = Math.min(shares, held);
    const avgMXN = held > EPS ? pos.costMXN / held : 0;
    const avgNative = held > EPS ? pos.costNative / held : 0;
    const proceedsMXN = (price * shares - fees) * fx;
    pos.realizedMXN += proceedsMXN - avgMXN * sold;
    pos.costMXN -= avgMXN * sold;
    pos.costNative -= avgNative * sold;
    pos.shares = roundShares(held - shares);
    if (pos.shares <= EPS) {
      pos.shares = 0;
      pos.costMXN = 0;
      pos.costNative = 0;
    }
  }
}

/**
 * Reproduce las operaciones hasta `upToDate` (inclusive) y devuelve
 * Map<ticker, posicion>.
 */
export function replay(trades, upToDate = null) {
  const map = new Map();
  for (const t of sortTrades(trades)) {
    if (upToDate && t.date > upToDate) continue;
    if (!map.has(t.ticker)) map.set(t.ticker, newPos(t));
    applyTrade(map.get(t.ticker), t);
  }
  return map;
}

/**
 * Devuelve un mensaje de error si el conjunto de operaciones deja alguna
 * posicion en negativo (vender mas de lo que se tiene en ese momento), o null.
 */
export function validateTrades(trades) {
  const held = new Map();
  for (const t of sortTrades(trades)) {
    const cur = held.get(t.ticker) || 0;
    const next = roundShares(cur + (t.side === 'buy' ? t.shares : -t.shares));
    if (next < -EPS) {
      return `No puedes vender ${t.shares} de ${t.ticker} el ${t.date}: solo tendrias ${cur} acciones en esa fecha.`;
    }
    held.set(t.ticker, next);
  }
  return null;
}

// ------------------------------------------------------------
// Series historicas y cotizaciones
// ------------------------------------------------------------

/** Cierre en `date` con relleno hacia adelante. history = [[YYYY-MM-DD, close], ...] ordenado. */
export function closeOn(history, date) {
  if (!history || history.length === 0) return null;
  let lo = 0, hi = history.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (history[mid][0] <= date) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans === -1 ? history[0][1] : history[ans][1];
}

/**
 * Cierre vigente en `date` (ultimo dia habil igual o anterior) como [fecha, cierre].
 * Devuelve null si `date` es anterior al inicio del historial disponible.
 */
export function closePointOn(history, date) {
  if (!history || history.length === 0 || date < history[0][0]) return null;
  let lo = 0, hi = history.length - 1, ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (history[mid][0] <= date) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return history[ans];
}

function fxAt(currency, date, fx, fallback) {
  if (!currency || currency === 'MXN') return 1;
  const f = fx?.[currency];
  if (f) {
    const c = closeOn(f.h, date);
    if (c) return c;
    if (f.rate) return f.rate;
  }
  return fallback || 1;
}

function fxNow(currency, fx, fallback) {
  if (!currency || currency === 'MXN') return 1;
  return fx?.[currency]?.rate || fallback || 1;
}

export function signalOf(pct) {
  if (pct == null || Number.isNaN(pct)) return 'flat';
  if (pct > FLAT_THRESHOLD) return 'up';
  if (pct < -FLAT_THRESHOLD) return 'down';
  return 'flat';
}

// ------------------------------------------------------------
// Snapshot actual
// ------------------------------------------------------------

/**
 * @param trades   operaciones
 * @param quotes   { [ticker]: { price, prevClose, currency, name, h } }
 * @param fx       { [currency]: { rate, h } }
 * @param manual   { [ticker]: price } precios manuales (solo si no hay cotizacion)
 */
export function computeSnapshot(trades, quotes = {}, fx = {}, manual = {}) {
  const positions = replay(trades);
  let investedMXN = 0, valueMXN = 0, realizedMXN = 0, dayChangeMXN = 0, prevValueMXN = 0;
  const holdings = [];

  for (const pos of positions.values()) {
    realizedMXN += pos.realizedMXN;
    if (pos.shares <= EPS) continue;

    const q = quotes[pos.ticker];
    const lastTrade = [...trades].filter(t => t.ticker === pos.ticker).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
    let price, prevClose, priceSource;
    if (q && q.price) {
      price = q.price; prevClose = q.prevClose || q.price; priceSource = 'market';
    } else if (manual[pos.ticker]) {
      price = manual[pos.ticker]; prevClose = price; priceSource = 'manual';
    } else {
      price = lastTrade ? lastTrade.price : 0; prevClose = price; priceSource = 'last-trade';
    }

    const currency = q?.currency || pos.currency;
    const rate = fxNow(currency, fx, pos.lastFx);
    const valueNative = pos.shares * price;
    const vMXN = valueNative * rate;
    const unrealizedMXN = vMXN - pos.costMXN;
    const unrealizedPct = pos.costMXN > EPS ? unrealizedMXN / pos.costMXN : 0;
    const avgCostNative = pos.costNative / pos.shares;
    const dayMXN = pos.shares * (price - prevClose) * rate;

    investedMXN += pos.costMXN;
    valueMXN += vMXN;
    dayChangeMXN += dayMXN;
    prevValueMXN += pos.shares * prevClose * rate;

    holdings.push({
      ticker: pos.ticker,
      name: pos.name,
      currency,
      shares: pos.shares,
      avgCostNative,
      costMXN: pos.costMXN,
      price,
      prevClose,
      priceSource,
      fxRate: rate,
      valueNative,
      valueMXN: vMXN,
      unrealizedMXN,
      unrealizedPct,
      priceChangePct: avgCostNative > 0 ? price / avgCostNative - 1 : 0,
      dayChangeMXN: dayMXN,
      dayChangePct: prevClose > 0 ? price / prevClose - 1 : 0,
      realizedMXN: pos.realizedMXN,
      signal: signalOf(unrealizedPct)
    });
  }

  for (const h of holdings) h.weight = valueMXN > 0 ? h.valueMXN / valueMXN : 0;
  holdings.sort((a, b) => b.valueMXN - a.valueMXN);

  const unrealizedMXN = valueMXN - investedMXN;
  const unrealizedPct = investedMXN > EPS ? unrealizedMXN / investedMXN : 0;

  return {
    holdings,
    totals: {
      investedMXN,
      valueMXN,
      unrealizedMXN,
      unrealizedPct,
      realizedMXN,
      totalReturnMXN: unrealizedMXN + realizedMXN,
      dayChangeMXN,
      dayChangePct: prevValueMXN > EPS ? dayChangeMXN / prevValueMXN : 0,
      signal: signalOf(unrealizedPct),
      hasHoldings: holdings.length > 0
    }
  };
}

// ------------------------------------------------------------
// Analisis por periodo
// ------------------------------------------------------------

export const PERIODS = [
  { key: '1D', label: '1D' },
  { key: '1W', label: '1S' },
  { key: '1M', label: '1M' },
  { key: '3M', label: '3M' },
  { key: '6M', label: '6M' },
  { key: 'YTD', label: 'YTD' },
  { key: '1Y', label: '1A' }
];

function isoMinusDays(iso, days) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - days);
  return dt.toISOString().slice(0, 10);
}

/** Fecha de inicio del periodo (el cierre de ese dia es la base de comparacion). */
export function periodStart(key, endDate, allDates) {
  switch (key) {
    case '1D': return allDates.length >= 2 ? allDates[allDates.length - 2] : endDate;
    case '1W': return isoMinusDays(endDate, 7);
    case '1M': return isoMinusDays(endDate, 30);
    case '3M': return isoMinusDays(endDate, 91);
    case '6M': return isoMinusDays(endDate, 182);
    case 'YTD': return `${Number(endDate.slice(0, 4)) - 1}-12-31`;
    case '1Y':
    default: return isoMinusDays(endDate, 365);
  }
}

/** Valor de mercado y P/L por ticker en una fecha. */
function stateValues(trades, quotes, fx, date) {
  const positions = replay(trades, date);
  const out = new Map();
  let value = 0, cost = 0, realized = 0;
  for (const pos of positions.values()) {
    realized += pos.realizedMXN;
    let v = 0;
    if (pos.shares > EPS) {
      const q = quotes[pos.ticker];
      const close = q?.h?.length ? closeOn(q.h, date) : q?.price;
      const px = close ?? pos.costNative / pos.shares;
      v = pos.shares * px * fxAt(q?.currency || pos.currency, date, fx, pos.lastFx);
    }
    out.set(pos.ticker, { value: v, cost: pos.costMXN, realized: pos.realizedMXN, shares: pos.shares });
    value += v;
    cost += pos.costMXN;
  }
  return { byTicker: out, value, cost, realized };
}

/**
 * Serie diaria del valor del portafolio y del capital invertido.
 * Devuelve [{ d, value, cost }]
 */
export function valueSeries(trades, quotes, fx, startDate, endDate) {
  if (trades.length === 0) return [];
  const tickers = new Set(trades.map(t => t.ticker));
  const dateSet = new Set();
  for (const tk of tickers) {
    for (const [d] of quotes[tk]?.h || []) {
      if (d >= startDate && d <= endDate) dateSet.add(d);
    }
  }
  const dates = [...dateSet].sort();
  const sorted = sortTrades(trades);
  const positions = new Map();
  let ti = 0;
  const series = [];

  for (const d of dates) {
    while (ti < sorted.length && sorted[ti].date <= d) {
      const t = sorted[ti++];
      if (!positions.has(t.ticker)) positions.set(t.ticker, newPos(t));
      applyTrade(positions.get(t.ticker), t);
    }
    let value = 0, cost = 0;
    for (const pos of positions.values()) {
      if (pos.shares <= EPS) continue;
      const q = quotes[pos.ticker];
      const close = closeOn(q?.h, d) ?? q?.price ?? pos.costNative / pos.shares;
      value += pos.shares * close * fxAt(q?.currency || pos.currency, d, fx, pos.lastFx);
      cost += pos.costMXN;
    }
    series.push({ d, value, cost });
  }
  return series;
}

/**
 * Cuanto afecto el movimiento de precios a tu inversion en un periodo.
 * Impacto = cambio en (valor - costo) + ganancia realizada en el periodo.
 */
export function periodAnalysis(trades, quotes, fx, key) {
  const tickers = [...new Set(trades.map(t => t.ticker))];
  const allDates = [...new Set(tickers.flatMap(tk => (quotes[tk]?.h || []).map(p => p[0])))].sort();
  if (allDates.length === 0) return null;

  const endDate = allDates[allDates.length - 1];
  const startDate = periodStart(key, endDate, allDates);

  const s0 = stateValues(trades, quotes, fx, startDate);
  const s1 = stateValues(trades, quotes, fx, endDate);

  const rows = [];
  let impact = 0;
  for (const tk of tickers) {
    const a = s0.byTicker.get(tk) || { value: 0, cost: 0, realized: 0, shares: 0 };
    const b = s1.byTicker.get(tk) || { value: 0, cost: 0, realized: 0, shares: 0 };
    if (a.shares <= EPS && b.shares <= EPS && Math.abs(b.realized - a.realized) < EPS) continue;
    const eff = (b.value - b.cost) - (a.value - a.cost) + (b.realized - a.realized);
    const q = quotes[tk];
    const p0 = closeOn(q?.h, startDate);
    const p1 = closeOn(q?.h, endDate);
    rows.push({
      ticker: tk,
      name: q?.name || tk,
      priceChangePct: p0 && p1 ? p1 / p0 - 1 : null,
      effectMXN: eff,
      signal: signalOf(eff === 0 ? 0 : eff / Math.max(Math.abs(a.value), Math.abs(b.cost), 1))
    });
    impact += eff;
  }
  rows.sort((x, y) => Math.abs(y.effectMXN) - Math.abs(x.effectMXN));

  const base = s0.value + Math.max(0, s1.cost - s0.cost);
  const pct = base > EPS ? impact / base : null;

  return {
    key, startDate, endDate,
    valueStart: s0.value, valueEnd: s1.value,
    costStart: s0.cost, costEnd: s1.cost,
    impactMXN: impact,
    impactPct: pct,
    signal: signalOf(pct == null ? (impact > 0 ? 1 : impact < 0 ? -1 : 0) : pct),
    rows
  };
}
