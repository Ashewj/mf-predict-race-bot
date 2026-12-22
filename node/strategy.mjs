// Pure strategy module: no imports, no I/O, no clocks, no randomness.

export const WINDOW_START_MS = Date.parse('2026-12-21T21:15:00Z');
export const SPLIT_AT_MS = Date.parse('2026-12-23T00:00:00Z');
export const PLAN_FROM_MS = Date.parse('2026-12-22T19:25:00Z');
export const ENTER_AT_MS = Date.parse('2026-12-22T19:35:00Z');
export const ENTRY_CUTOFF_MS = Date.parse('2026-12-22T19:50:00Z');
export const EXIT_AT_MS = Date.parse('2026-12-22T21:30:00Z');
export const EXIT_CUTOFF_MS = Date.parse('2026-12-22T21:35:00Z');
export const WINDOW_END_MS = Date.parse('2026-12-22T21:15:00Z');
export const PLAN_BAR_OPEN_SEC = Math.floor(Date.parse('2026-12-22T18:00:00Z') / 1000);
export const PLAN_BAR_PREV_OPEN_SEC = PLAN_BAR_OPEN_SEC - 3600;

export const L8_SYMBOLS = [
  'BTC-USD', 'ETH-USD', 'XRP-USD', 'LINK-USD',
  'DOGE-USD', 'HYPE-USD', 'SOL-USD', 'SUI-USD',
];

export const DOWN_BASKET = [
  { symbol: 'ALGO-USD', weight: 0.45 },
  { symbol: 'XMR-USD', weight: 0.30 },
  { symbol: 'DOGE-USD', weight: 0.25 },
];

export const UP_BASKET = [
  { symbol: 'ALGO-USD', weight: 0.40 },
  { symbol: 'STRK-USD', weight: 0.35 },
  { symbol: 'DOGE-USD', weight: 0.25 },
];

export function krakenPair(symbol) {
  if (symbol === 'BTC-USD') return 'XBTUSD';
  if (symbol === 'DOGE-USD') return 'XDGUSD';
  if (typeof symbol === 'string' && symbol.endsWith('-USD')) {
    return symbol.slice(0, -4) + 'USD';
  }
  return String(symbol).replace('-', '');
}

export function parseKrakenOhlc(payload, pair) {
  if (!payload || typeof payload !== 'object' || !payload.result || typeof payload.result !== 'object') {
    return [];
  }
  const result = payload.result;
  let key = pair;
  if (!Array.isArray(result[key])) {
    key = Object.keys(result).find((k) => k !== 'last' && Array.isArray(result[k]));
    if (!key) return [];
  }
  const rows = result[key];
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 7) continue;
    const time = Number(r[0]);
    const open = Number(r[1]);
    const high = Number(r[2]);
    const low = Number(r[3]);
    const close = Number(r[4]);
    const volume = Number(r[6]);
    if (![time, open, high, low, close, volume].every(Number.isFinite)) continue;
    out.push({ time, open, high, low, close, volume });
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

export function hour2ReturnBps(candles, openTimeSec) {
  const list = Array.isArray(candles) ? candles : [];
  const target = Number(openTimeSec);
  const cur = list.find((c) => c && Number(c.time) === target);
  if (!cur) return { h2Bps: null, ok: false, usedOpen: false };
  const prev = list.find((c) => c && Number(c.time) === target - 3600);
  let h2Bps = null;
  let usedOpen = false;
  if (prev && Number.isFinite(Number(prev.close)) && Number(prev.close) > 0) {
    h2Bps = (Number(cur.close) / Number(prev.close) - 1) * 10000;
  } else if (Number.isFinite(Number(cur.open)) && Number(cur.open) > 0) {
    h2Bps = (Number(cur.close) / Number(cur.open) - 1) * 10000;
    usedOpen = true;
  }
  if (!Number.isFinite(h2Bps)) return { h2Bps: null, ok: false, usedOpen };
  return { h2Bps, ok: true, usedOpen };
}

export function basketH2Bps(bySymbol, openTimeSec) {
  const perSymbol = {};
  const missing = [];
  const valid = [];
  for (const sym of L8_SYMBOLS) {
    const candles = bySymbol && Array.isArray(bySymbol[sym]) ? bySymbol[sym] : [];
    const r = hour2ReturnBps(candles, openTimeSec);
    if (r.ok && Number.isFinite(r.h2Bps)) {
      perSymbol[sym] = r.h2Bps;
      valid.push(r.h2Bps);
    } else {
      perSymbol[sym] = null;
      missing.push(sym);
    }
  }
  const ok = valid.length >= 6;
  const meanBps = ok ? valid.reduce((a, b) => a + b, 0) / valid.length : null;
  return { meanBps, perSymbol, missing, ok };
}

export function chooseRegime(meanBps) {
  return typeof meanBps === 'number' && Number.isFinite(meanBps) && meanBps < 0 ? 'down' : 'up';
}

export function basketFor(regime) {
  const src = regime === 'down' ? DOWN_BASKET : UP_BASKET;
  return src.map((x) => ({ symbol: x.symbol, weight: x.weight }));
}

export function phaseAt(nowMs) {
  const t = Number(nowMs);
  if (t < WINDOW_START_MS) return 'before';
  if (t < ENTER_AT_MS) return 'wait';
  if (t < ENTRY_CUTOFF_MS) return 'enter';
  if (t < EXIT_AT_MS) return 'hold';
  if (t < EXIT_CUTOFF_MS) return 'exit';
  return 'after';
}

function plainString(x) {
  let s = String(x);
  const m = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(s);
  if (!m) return s;
  const sign = m[1];
  const intPart = m[2];
  const fracPart = m[3] || '';
  const exp = parseInt(m[4], 10);
  const digits = intPart + fracPart;
  const pointPos = intPart.length + exp;
  let out;
  if (pointPos <= 0) {
    out = '0.' + '0'.repeat(-pointPos) + digits;
  } else if (pointPos >= digits.length) {
    out = digits + '0'.repeat(pointPos - digits.length);
  } else {
    out = digits.slice(0, pointPos) + '.' + digits.slice(pointPos);
  }
  return sign + out;
}

function incrementDecimals(inc) {
  const s = String(inc).trim();
  const idx = s.indexOf('.');
  if (idx < 0) return 0;
  const frac = s.slice(idx + 1).replace(/[^0-9]/g, '');
  return frac.length;
}

function scaledIntFromDecimal(str, decimals) {
  const neg = str.startsWith('-');
  let s = neg ? str.slice(1) : str;
  if (s.startsWith('+')) s = s.slice(1);
  const parts = s.split('.');
  const intPart = (parts[0] || '0').replace(/[^0-9]/g, '') || '0';
  let fracPart = (parts[1] || '').replace(/[^0-9]/g, '');
  if (fracPart.length > decimals) fracPart = fracPart.slice(0, decimals);
  else fracPart = fracPart.padEnd(decimals, '0');
  const digits = (intPart + fracPart).replace(/^0+(?=\d)/, '') || '0';
  const val = BigInt(digits);
  return neg ? -val : val;
}

function formatScaled(value, decimals) {
  if (value <= 0n) return '0';
  let s = value.toString();
  if (decimals === 0) return s;
  if (s.length <= decimals) s = '0'.repeat(decimals - s.length + 1) + s;
  return s.slice(0, -decimals) + '.' + s.slice(-decimals);
}

export function roundQtyDown(qty, increment) {
  const q = typeof qty === 'number' ? qty : Number(qty);
  if (!Number.isFinite(q) || q <= 0) return '0';
  if (increment === undefined || increment === null) return '0';
  const dec = incrementDecimals(increment);
  const incScaled = scaledIntFromDecimal(String(increment), dec);
  if (incScaled <= 0n) return '0';
  const qStr = plainString(q);
  let qScaled = scaledIntFromDecimal(qStr, dec);
  if (qScaled <= 0n) return '0';
  const rounded = (qScaled / incScaled) * incScaled;
  if (rounded <= 0n) return '0';
  return formatScaled(rounded, dec);
}

export function chunkQty(equityUsd, price, increment, frac = 0.23) {
  return roundQtyDown((Number(equityUsd) * Number(frac)) / Number(price), increment);
}
