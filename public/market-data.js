// market-data.js - Cotizaciones de acciones/ETFs y tipos de cambio.
//
// Fuente: endpoint publico "chart" de Yahoo Finance (sin API key).
// Como los navegadores pueden bloquearlo por CORS, se intenta directo y, si
// falla, a traves de proxies CORS publicos. Si todo falla, la app sigue
// funcionando con el ultimo precio guardado en cache o un precio manual.
//
// Los precios pueden tener ~15 min de retraso segun la bolsa (igual que en
// la mayoria de los tableros gratuitos).

const CACHE_KEY = 'finanzas:market:v1';
const MANUAL_KEY = 'finanzas:manual-prices:v1';
const FRESH_MS = 60 * 1000; // no volver a pedir un ticker mas de 1 vez por minuto

// Yahoo no permite llamadas directas desde el navegador (CORS), asi que se
// consulta a traves de intermediarios publicos. Se prueban TODOS a la vez y
// gana el primero que responda; asi un proxy caido o lento no frena la app.
// (Para algo 100 % estable, lo ideal es una Cloud Function propia.)
const ROUTES = [
  url => `https://allorigins.hexlet.app/raw?url=${encodeURIComponent(url)}`,
  url => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`,
  url => `https://corsproxy.io/?url=${encodeURIComponent(url)}`,
  url => url
];

export const TICKER_REGEX = /^[A-Z0-9][A-Z0-9.\-^=]{0,14}$/;

export function normalizeTicker(raw) {
  return String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
}

/** Moneda mas probable segun el sufijo del ticker (se corrige con la cotizacion real). */
export function guessCurrency(ticker) {
  if (/\.MX$/.test(ticker)) return 'MXN';
  if (/\.(DE|PA|MI|AS|MC|F)$/.test(ticker)) return 'EUR';
  if (/\.L$/.test(ticker)) return 'GBP';
  return 'USD';
}

// ------------------------------------------------------------
// Cache (localStorage, con try/catch: puede no estar disponible)
// ------------------------------------------------------------

function readStore(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeStore(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch { /* sin cache: no es critico */ }
}

export function getCache() {
  const c = readStore(CACHE_KEY, null);
  return c && typeof c === 'object' ? { quotes: c.quotes || {}, fx: c.fx || {}, updatedAt: c.updatedAt || 0 } : { quotes: {}, fx: {}, updatedAt: 0 };
}

export function getManualPrices() {
  return readStore(MANUAL_KEY, {});
}

export function setManualPrice(ticker, price) {
  const m = getManualPrices();
  if (price == null || !(price > 0)) delete m[ticker];
  else m[ticker] = price;
  writeStore(MANUAL_KEY, m);
}

// ------------------------------------------------------------
// Descarga
// ------------------------------------------------------------

async function fetchWithTimeout(url, ms = 9000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    // Yahoo responde 404 con un JSON que explica el error (ej. simbolo inexistente):
    // lo devolvemos para que el llamador distinga "no existe" de "no hay red".
    let body = null;
    try { body = await res.json(); } catch { /* sin JSON */ }
    if (body?.chart?.error) return body;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (body == null) throw new Error('Respuesta invalida');
    return body;
  } finally {
    clearTimeout(timer);
  }
}

/** Descarga el JSON del grafico de Yahoo consultando todas las rutas en paralelo. */
export async function fetchChartJSON(symbol, range = '1y') {
  const target = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d&includePrePost=false`;

  const attempt = async route => {
    const json = await fetchWithTimeout(route(target), 12000);
    if (json?.chart?.error) {
      // El simbolo no existe: es una respuesta valida, no una falla de red
      const e = new Error(json.chart.error.description || 'Simbolo no encontrado');
      e.code = 'NOT_FOUND';
      throw e;
    }
    if (!json?.chart?.result?.[0]) throw new Error('Respuesta vacia');
    return json;
  };

  // Gana la primera ruta que devuelve datos; "no existe" tambien corta la espera.
  return new Promise((resolve, reject) => {
    let pending = ROUTES.length;
    let lastErr;
    let done = false;
    for (const route of ROUTES) {
      attempt(route).then(json => {
        if (!done) { done = true; resolve(json); }
      }).catch(err => {
        if (done) return;
        if (err.code === 'NOT_FOUND') { done = true; reject(err); return; }
        lastErr = err;
        if (--pending === 0) { done = true; reject(lastErr || new Error('No se pudo obtener la cotizacion')); }
      });
    }
  });
}

function isoDate(epochSeconds, gmtoffset = 0) {
  return new Date((epochSeconds + gmtoffset) * 1000).toISOString().slice(0, 10);
}

/**
 * Convierte la respuesta de Yahoo a nuestro formato:
 * { ticker, name, currency, price, prevClose, time, h: [[YYYY-MM-DD, close], ...] }
 */
export function normalizeChart(json, ticker) {
  const r = json?.chart?.result?.[0];
  if (!r || !r.meta) throw new Error('Respuesta de cotizacion invalida');
  const meta = r.meta;
  const ts = r.timestamp || [];
  const closes = r.indicators?.quote?.[0]?.close || [];
  const off = meta.gmtoffset || 0;

  // Yahoo cotiza algunas bolsas (ej. Londres) en centavos: GBp -> GBP
  let currency = meta.currency || 'USD';
  let scale = 1;
  if (currency === 'GBp' || currency === 'GBX') { currency = 'GBP'; scale = 0.01; }

  const byDate = new Map();
  for (let i = 0; i < ts.length; i++) {
    const c = closes[i];
    if (c == null || !Number.isFinite(c)) continue;
    byDate.set(isoDate(ts[i], off), c * scale);
  }
  let h = [...byDate.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));

  let price = meta.regularMarketPrice != null ? meta.regularMarketPrice * scale : null;
  if (price == null && h.length) price = h[h.length - 1][1];
  if (price == null) throw new Error('Sin precio disponible');

  // La ultima barra del dia refleja el precio actual
  if (meta.regularMarketTime) {
    const lastDate = isoDate(meta.regularMarketTime, off);
    if (h.length && h[h.length - 1][0] === lastDate) h[h.length - 1] = [lastDate, price];
    else if (!h.length || lastDate > h[h.length - 1][0]) h.push([lastDate, price]);
  }

  const prevClose = h.length >= 2 ? h[h.length - 2][1] : (meta.chartPreviousClose != null ? meta.chartPreviousClose * scale : price);

  return {
    ticker,
    name: meta.longName || meta.shortName || ticker,
    currency,
    price,
    prevClose,
    time: meta.regularMarketTime || null,
    h
  };
}

// ------------------------------------------------------------
// API publica
// ------------------------------------------------------------

/** Cotizacion de un ticker (usa cache si es reciente). Lanza error si no se encuentra. */
export async function getQuote(ticker, { force = false } = {}) {
  const cache = getCache();
  const hit = cache.quotes[ticker];
  if (!force && hit && Date.now() - hit.fetchedAt < FRESH_MS) return hit;

  const json = await fetchChartJSON(ticker);
  const q = { ...normalizeChart(json, ticker), fetchedAt: Date.now() };
  const fresh = getCache();
  fresh.quotes[ticker] = q;
  fresh.updatedAt = Date.now();
  writeStore(CACHE_KEY, fresh);
  return q;
}

/** Tipo de cambio <MONEDA>/MXN. */
export async function getFx(currency, { force = false } = {}) {
  if (!currency || currency === 'MXN') return { rate: 1, h: [] };
  const cache = getCache();
  const hit = cache.fx[currency];
  if (!force && hit && Date.now() - hit.fetchedAt < FRESH_MS) return hit;

  const json = await fetchChartJSON(`${currency}MXN=X`);
  const n = normalizeChart(json, `${currency}MXN=X`);
  const f = { rate: n.price, h: n.h, fetchedAt: Date.now() };
  const fresh = getCache();
  fresh.fx[currency] = f;
  fresh.updatedAt = Date.now();
  writeStore(CACHE_KEY, fresh);
  return f;
}

/**
 * Actualiza varios tickers y monedas en paralelo.
 * @returns {{ ok: string[], failed: string[] }}
 */
export async function refreshAll(tickers, currencies, { force = false } = {}) {
  const ok = [];
  const failed = [];
  const jobs = [
    ...tickers.map(t => getQuote(t, { force }).then(() => ok.push(t)).catch(() => failed.push(t))),
    ...currencies.filter(c => c && c !== 'MXN').map(c => getFx(c, { force }).then(() => ok.push(`${c}/MXN`)).catch(() => failed.push(`${c}/MXN`)))
  ];
  await Promise.all(jobs);
  return { ok, failed };
}
