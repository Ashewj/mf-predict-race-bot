import { krakenPair, parseKrakenOhlc } from './strategy.mjs';

const TIMEOUT_MS = 15000;

function shortText(s, max = 240) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '...' : t;
}

function timeoutSignal(ms) {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(ms);
    }
  } catch {}
  return undefined;
}

export function createApi({ baseUrl, apiKey, log, fetchImpl } = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const doFetch = fetchImpl || globalThis.fetch;
  const logger = typeof log === 'function' ? log : () => {};

  function safeLog(msg) {
    let m = shortText(msg);
    if (apiKey) m = m.split(String(apiKey)).join('***');
    try { logger(m); } catch {}
  }

  function stripSecret(s) {
    let out = String(s ?? '');
    if (apiKey) out = out.split(String(apiKey)).join('***');
    return out;
  }

  async function request(method, pathName, body, opts = {}) {
    const m = String(method || 'GET').toUpperCase();
    const url = /^https?:\/\//i.test(pathName) ? pathName : base + pathName;
    const headers = { accept: 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const hasBody = body !== undefined && body !== null;
    if (hasBody) headers['content-type'] = 'application/json';
    const init = { method: m, headers };
    if (hasBody) init.body = typeof body === 'string' ? body : JSON.stringify(body);
    const signal = opts.signal || timeoutSignal(opts.timeoutMs || TIMEOUT_MS);
    if (signal) init.signal = signal;
    if (typeof doFetch !== 'function') {
      return { status: 0, ok: false, body: null, raw: 'no_fetch_available' };
    }
    try {
      const res = await doFetch(url, init);
      let text = '';
      try { text = await res.text(); } catch {}
      let parsed = null;
      if (text) {
        try { parsed = JSON.parse(text); } catch { parsed = null; }
      }
      const status = Number(res.status || 0);
      return {
        status,
        ok: !!res.ok && status >= 200 && status < 300,
        body: parsed,
        raw: shortText(stripSecret(text), 300),
      };
    } catch (err) {
      const msg = shortText(stripSecret(err && err.message ? err.message : err));
      safeLog(`${m} ${pathName} error: ${msg}`);
      return { status: 0, ok: false, body: null, raw: `error: ${msg}` };
    }
  }

  async function getAccount() {
    return request('GET', '/v1/account');
  }

  async function getPositions() {
    const res = await request('GET', '/v1/positions');
    const items = res.body && Array.isArray(res.body.items) ? res.body.items : [];
    return { ...res, items };
  }

  async function getInstruments() {
    const res = await request('GET', '/v1/instruments?asset_class=crypto&limit=100');
    const items = res.body && Array.isArray(res.body.items) ? res.body.items : [];
    return { ...res, items };
  }

  async function getOrder(id) {
    return request('GET', `/v1/orders/${encodeURIComponent(String(id))}`);
  }

  async function listOrders(limit = 50) {
    const lim = Number.isFinite(Number(limit)) ? Math.max(1, Math.floor(Number(limit))) : 50;
    const res = await request('GET', `/v1/orders?limit=${lim}`);
    let items = [];
    if (res.body && Array.isArray(res.body.items)) items = res.body.items;
    else if (res.body && Array.isArray(res.body.orders)) items = res.body.orders;
    else if (Array.isArray(res.body)) items = res.body;
    return { ...res, items };
  }

  async function findOrderByClientId(cid) {
    try {
      const res = await listOrders(50);
      const items = Array.isArray(res.items) ? res.items : [];
      const found = items.find((it) => it && it.client_order_id === cid);
      return found || null;
    } catch (err) {
      safeLog(`findOrderByClientId error: ${err && err.message ? err.message : err}`);
      return null;
    }
  }

  async function placeOrder(orderRequest) {
    const payload = { ...(orderRequest || {}), asset_class: 'crypto' };
    return request('POST', '/v1/orders', payload);
  }

  async function krakenTicker(symbol) {
    try {
      const pair = krakenPair(symbol);
      const url = `https://api.kraken.com/0/public/Ticker?pair=${encodeURIComponent(pair)}`;
      if (typeof doFetch !== 'function') return null;
      const init = { method: 'GET', headers: { accept: 'application/json' } };
      const signal = timeoutSignal(TIMEOUT_MS);
      if (signal) init.signal = signal;
      const res = await doFetch(url, init);
      if (!res || !res.ok) {
        safeLog(`krakenTicker ${pair} http ${res ? res.status : 0}`);
        return null;
      }
      const body = await res.json();
      if (!body || !body.result || typeof body.result !== 'object') return null;
      const key = Object.keys(body.result)[0];
      if (!key) return null;
      const row = body.result[key];
      if (!row) return null;
      const bid = Number(Array.isArray(row.b) ? row.b[0] : NaN);
      const ask = Number(Array.isArray(row.a) ? row.a[0] : NaN);
      const last = Number(Array.isArray(row.c) ? row.c[0] : NaN);
      if (![bid, ask, last].every(Number.isFinite)) return null;
      return { bid, ask, last };
    } catch (err) {
      safeLog(`krakenTicker ${symbol} error: ${err && err.message ? err.message : err}`);
      return null;
    }
  }

  async function krakenOhlc1h(symbol) {
    try {
      const pair = krakenPair(symbol);
      const url = `https://api.kraken.com/0/public/OHLC?pair=${encodeURIComponent(pair)}&interval=60`;
      if (typeof doFetch !== 'function') return [];
      const init = { method: 'GET', headers: { accept: 'application/json' } };
      const signal = timeoutSignal(TIMEOUT_MS);
      if (signal) init.signal = signal;
      const res = await doFetch(url, init);
      if (!res || !res.ok) {
        safeLog(`krakenOhlc1h ${pair} http ${res ? res.status : 0}`);
        return [];
      }
      const body = await res.json();
      return parseKrakenOhlc(body, pair);
    } catch (err) {
      safeLog(`krakenOhlc1h ${symbol} error: ${err && err.message ? err.message : err}`);
      return [];
    }
  }

  return {
    request,
    getAccount,
    getPositions,
    getInstruments,
    getOrder,
    listOrders,
    findOrderByClientId,
    placeOrder,
    krakenTicker,
    krakenOhlc1h,
  };
}
