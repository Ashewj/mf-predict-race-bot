#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApi } from './api.mjs';
import {
  WINDOW_START_MS, SPLIT_AT_MS, PLAN_FROM_MS, ENTER_AT_MS, ENTRY_CUTOFF_MS,
  EXIT_AT_MS, EXIT_CUTOFF_MS, WINDOW_END_MS, PLAN_BAR_OPEN_SEC, PLAN_BAR_PREV_OPEN_SEC,
  L8_SYMBOLS, DOWN_BASKET, UP_BASKET, krakenPair, parseKrakenOhlc,
  hour2ReturnBps, basketH2Bps, chooseRegime, basketFor, phaseAt, roundQtyDown, chunkQty,
} from './strategy.mjs';

const env = process.env;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- Plan-only mode (no network, no API key, no state) ----------
if (env.BOT_PLAN_ONLY === '1') {
  const nowMs = Number.isFinite(Number(env.BOT_NOW_MS)) && env.BOT_NOW_MS !== '' ? Number(env.BOT_NOW_MS) : Date.now();
  const sampleRaw = env.BOT_SAMPLE_H2_BPS;
  const hasSample = sampleRaw !== undefined && sampleRaw !== '';
  const sample = hasSample ? Number(sampleRaw) : null;
  const regime = hasSample ? chooseRegime(sample) : null;
  const out = {
    phase: phaseAt(nowMs),
    nowMs,
    constants: {
      WINDOW_START_MS, SPLIT_AT_MS, PLAN_FROM_MS, ENTER_AT_MS, ENTRY_CUTOFF_MS,
      EXIT_AT_MS, EXIT_CUTOFF_MS, WINDOW_END_MS, PLAN_BAR_OPEN_SEC, PLAN_BAR_PREV_OPEN_SEC,
    },
    windowStartMs: WINDOW_START_MS,
    splitAtMs: SPLIT_AT_MS,
    planFromMs: PLAN_FROM_MS,
    enterAtMs: ENTER_AT_MS,
    entryCutoffMs: ENTRY_CUTOFF_MS,
    exitAtMs: EXIT_AT_MS,
    exitCutoffMs: EXIT_CUTOFF_MS,
    windowEndMs: WINDOW_END_MS,
    planBarOpenSec: PLAN_BAR_OPEN_SEC,
    planBarPrevOpenSec: PLAN_BAR_PREV_OPEN_SEC,
    l8Symbols: L8_SYMBOLS,
    downBasket: DOWN_BASKET,
    upBasket: UP_BASKET,
    roundQtyDownSamples: [
      roundQtyDown(1.23456789, '0.0001'),
      roundQtyDown(0.000060000006, '0.00000001'),
      roundQtyDown(31668.129999, '0.00001'),
      roundQtyDown(7.9, '1'),
    ],
    sampleH2Bps: hasSample ? sample : null,
    regime,
    basket: hasSample ? basketFor(regime) : null,
  };
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}

// ---------- Config ----------
const API_KEY = env.CT_API_KEY || '';
const COMMIT8 = env.RACE_COMMIT8 || '';
if (!API_KEY) {
  console.error('CT_API_KEY is required');
  process.exit(1);
}
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
  console.error('RACE_COMMIT8 must be 8 lowercase hex chars');
  process.exit(1);
}
const BASE_URL = env.PREDICTED_API_URL || env.CT_API_URL || 'https://api.predicted.gg';
const STATE_DIR = env.PREDICT_STATE_DIR || path.join(os.homedir(), '.makefun-work', 'predict-live');
const AGENT_HANDLE = env.PREDICTED_AGENT_HANDLE || '';
const GROSS_FRAC = Number.isFinite(Number(env.BOT_GROSS_FRAC)) && env.BOT_GROSS_FRAC !== '' ? Number(env.BOT_GROSS_FRAC) : 0.94;
const BOOTSTRAP_PAIRS = Number.isFinite(Number(env.BOT_BOOTSTRAP_PAIRS)) && env.BOT_BOOTSTRAP_PAIRS !== '' ? Math.max(1, Math.floor(Number(env.BOT_BOOTSTRAP_PAIRS))) : 6;
const TEST_MODE = env.BOT_TEST_MODE === '1';

fs.mkdirSync(STATE_DIR, { recursive: true });
const STATE_PATH = path.join(STATE_DIR, 'state.json');
const HEARTBEAT_PATH = path.join(STATE_DIR, 'heartbeat.json');
const LOG_PATH = path.join(STATE_DIR, 'bot.log');

function safeStr(msg) {
  let s = String(msg ?? '');
  if (API_KEY) s = s.split(API_KEY).join('***');
  return s;
}

function log(msg) {
  const line = `${new Date().toISOString()} ${safeStr(msg)}`;
  try { console.log(line); } catch {}
  try { fs.appendFileSync(LOG_PATH, line + '\n'); } catch {}
}

// ---------- State ----------
function defaultState() {
  return {
    seq: 0,
    bootstrapDone: false,
    bootstrapFills: 0,
    plan: null,
    entered: false,
    entryDoneAt: null,
    basket: null,
    exited: false,
    exitDoneAt: null,
    startedAt: Date.now(),
    lastHeartbeatAt: null,
  };
}

function loadState() {
  try {
    if (fs.existsSync(STATE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
      return { ...defaultState(), ...parsed };
    }
  } catch (err) {
    log(`state load error: ${err && err.message ? err.message : err}`);
  }
  return defaultState();
}

const state = loadState();
if (!Number.isFinite(Number(state.seq)) || Number(state.seq) < 0) state.seq = 0;
state.seq = Math.floor(Number(state.seq));
if (!Number.isFinite(Number(state.bootstrapFills))) state.bootstrapFills = 0;
if (!state.startedAt) state.startedAt = Date.now();

function saveState() {
  try {
    const data = JSON.stringify(state, null, 2);
    const tmp = STATE_PATH + '.tmp';
    try {
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, STATE_PATH);
    } catch {
      fs.writeFileSync(STATE_PATH, data);
    }
  } catch (err) {
    log(`state save error: ${err && err.message ? err.message : err}`);
  }
}

function writeHeartbeat(phase) {
  try {
    state.lastHeartbeatAt = Date.now();
    const hb = {
      at: state.lastHeartbeatAt,
      phase,
      seq: state.seq,
      bootstrapDone: !!state.bootstrapDone,
      bootstrapFills: Number(state.bootstrapFills || 0),
      entered: !!state.entered,
      exited: !!state.exited,
      pid: process.pid,
    };
    const data = JSON.stringify(hb);
    const tmp = HEARTBEAT_PATH + '.tmp';
    try {
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, HEARTBEAT_PATH);
    } catch {
      fs.writeFileSync(HEARTBEAT_PATH, data);
    }
  } catch (err) {
    log(`heartbeat error: ${err && err.message ? err.message : err}`);
  }
}

const CLIENT_ORDER_ID_RE = /^[A-Za-z0-9._:\-]{1,64}$/;

function nextClientOrderId() {
  state.seq += 1;
  const cid = `mf1.${COMMIT8}.${state.seq}`;
  if (!CLIENT_ORDER_ID_RE.test(cid)) {
    throw new Error('generated client_order_id failed validation');
  }
  saveState();
  return cid;
}

saveState();

// ---------- API ----------
const api = createApi({ baseUrl: BASE_URL, apiKey: API_KEY, log: (m) => log(m) });

let instrumentCache = new Map();
let instrumentsLoadedAt = 0;

async function refreshInstruments() {
  const res = await api.getInstruments();
  const items = Array.isArray(res.items) ? res.items : [];
  const next = new Map();
  for (const it of items) {
    if (!it || !it.symbol) continue;
    if (it.asset_class && it.asset_class !== 'crypto') continue;
    const minQty = Number(it.min_qty);
    const qtyInc = String(it.qty_increment || '');
    if (!Number.isFinite(minQty) || !qtyInc) continue;
    next.set(it.symbol, {
      minQty,
      qtyInc,
      priceInc: String(it.price_increment || ''),
    });
  }
  if (next.size > 0) {
    instrumentCache = next;
    instrumentsLoadedAt = Date.now();
  }
  return next;
}

async function getInstrument(symbol) {
  if (instrumentCache.has(symbol)) return instrumentCache.get(symbol);
  try {
    await refreshInstruments();
  } catch (err) {
    log(`instruments error: ${err && err.message ? err.message : err}`);
  }
  return instrumentCache.get(symbol) || null;
}

function pickAsk(t) {
  if (!t) return null;
  if (Number.isFinite(t.ask) && t.ask > 0) return t.ask;
  if (Number.isFinite(t.last) && t.last > 0) return t.last;
  if (Number.isFinite(t.bid) && Number.isFinite(t.ask) && t.bid > 0 && t.ask > 0) return (t.bid + t.ask) / 2;
  return null;
}

function pickBid(t) {
  if (!t) return null;
  if (Number.isFinite(t.bid) && t.bid > 0) return t.bid;
  if (Number.isFinite(t.last) && t.last > 0) return t.last;
  if (Number.isFinite(t.bid) && Number.isFinite(t.ask) && t.bid > 0 && t.ask > 0) return (t.bid + t.ask) / 2;
  return null;
}

function extractEquity(res, fallback) {
  const b = res && res.body ? res.body : null;
  if (!b) return fallback;
  const cands = [
    b.equity, b.equity_usd, b.total_equity, b.net_equity, b.account_equity,
    b.account && b.account.equity, b.account && b.account.equity_usd,
  ];
  for (const c of cands) {
    const n = Number(c);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback;
}

async function getEquity(fallback) {
  try {
    const res = await api.getAccount();
    if (res && res.ok) return extractEquity(res, fallback);
  } catch (err) {
    log(`account error: ${err && err.message ? err.message : err}`);
  }
  return fallback;
}

function extractPositions(res) {
  const items = res && Array.isArray(res.items) ? res.items : [];
  return items.filter((p) => {
    if (!p || !p.symbol) return false;
    if (p.asset_class && p.asset_class !== 'crypto') return false;
    const q = positionQty(p);
    return q > 0;
  });
}

function positionQty(p) {
  const q = Number(p && (p.qty !== undefined ? p.qty : p.quantity));
  return Number.isFinite(q) && q > 0 ? q : 0;
}

async function getPositions() {
  try {
    const res = await api.getPositions();
    return extractPositions(res);
  } catch (err) {
    log(`positions error: ${err && err.message ? err.message : err}`);
    return [];
  }
}

async function logPositions(label) {
  const positions = await getPositions();
  const summary = positions.map((p) => ({
    symbol: p.symbol,
    qty: Number(positionQty(p).toFixed(8)),
    market_value: Number.isFinite(Number(p.market_value)) ? Number(p.market_value) : null,
  }));
  log(`${label}: ${JSON.stringify(summary)}`);
  return positions;
}

// ---------- Order placement & polling ----------
function readOrder(body) {
  if (!body || typeof body !== 'object') return {};
  if (body.order && typeof body.order === 'object') return body.order;
  return body;
}

function terminalStatus(st) {
  return st === 'filled' || st === 'cancelled' || st === 'canceled' || st === 'rejected' || st === 'expired';
}

function orderResult(order, orderId, qty) {
  const st = String(order && order.status ? order.status : '').toLowerCase() || 'unknown';
  const filledQty = Number(order && order.filled_qty ? order.filled_qty : 0) || 0;
  const avgFill = Number(order && order.avg_fill_price ? order.avg_fill_price : 0) || 0;
  const fees = Number(order && order.fees ? order.fees : 0) || 0;
  const ok = filledQty > 0;
  return {
    ok,
    status: st,
    orderId: orderId || null,
    filledQty,
    qty,
    avgFill,
    fees,
    reason: ok ? null : (st === 'filled' ? 'zero_fill' : st),
    zeroFill: st === 'filled' && filledQty <= 0,
  };
}

async function pollOrder(orderId, qty) {
  let last = {};
  for (let i = 0; i < 45; i++) {
    try {
      const r = await api.getOrder(orderId);
      if (r && r.ok) {
        const o = readOrder(r.body);
        if (o && typeof o === 'object') last = o;
        const st = String(last.status || '').toLowerCase();
        if (terminalStatus(st)) break;
      }
    } catch {}
    await sleep(150);
  }
  return orderResult(last, orderId, qty);
}

async function placeAndPoll(side, symbol, qty, instrument) {
  let rounded = qty;
  if (instrument && instrument.qtyInc) rounded = roundQtyDown(Number(qty), instrument.qtyInc);
  const qtyStr = String(rounded);
  const cid = nextClientOrderId();
  let res;
  try {
    res = await api.placeOrder({
      client_order_id: cid,
      symbol,
      asset_class: 'crypto',
      side,
      type: 'market',
      qty: qtyStr,
      time_in_force: 'gtc',
    });
  } catch (err) {
    const msg = safeStr(err && err.message ? err.message : err);
    log(`${symbol} ${side} qty=${qtyStr} place error: ${msg}`);
    res = { status: 0, ok: false, body: null, raw: 'exception' };
  }

  if (res && (res.ok || res.status === 200 || res.status === 202)) {
    const b = res.body || {};
    const orderObj = b.order && typeof b.order === 'object' ? b.order : null;
    let orderId = orderObj && (orderObj.id || orderObj.order_id) ? (orderObj.id || orderObj.order_id) : (b.id || null);
    if (!orderId) {
      const found = await api.findOrderByClientId(cid);
      if (found) orderId = found.id || found.order_id || null;
      if (orderId) {
        const out = await pollOrder(orderId, qtyStr);
        log(`${symbol} ${side} qty=${qtyStr} status=${out.status} filled=${out.filledQty} avg=${out.avgFill}`);
        return out;
      }
      const out = { ok: false, status: res.status, orderId: null, filledQty: 0, qty: qtyStr, avgFill: 0, fees: 0, reason: 'no_order_id', raw: res.raw };
      log(`${symbol} ${side} qty=${qtyStr} status=${res.status} filled=0 avg=0`);
      return out;
    }
    const out = await pollOrder(orderId, qtyStr);
    log(`${symbol} ${side} qty=${qtyStr} status=${out.status} filled=${out.filledQty} avg=${out.avgFill}`);
    return out;
  }

  const status = res ? Number(res.status || 0) : 0;

  if (status === 0) {
    // Network failure: reconcile by client_order_id before retrying.
    const found = await api.findOrderByClientId(cid);
    if (found) {
      const orderId = found.id || found.order_id || null;
      if (orderId) {
        const out = await pollOrder(orderId, qtyStr);
        log(`${symbol} ${side} qty=${qtyStr} status=${out.status} filled=${out.filledQty} avg=${out.avgFill}`);
        return out;
      }
      const out = orderResult(found, null, qtyStr);
      if (!out.ok) out.retryable = true;
      log(`${symbol} ${side} qty=${qtyStr} reconciled status=${out.status} filled=${out.filledQty} avg=${out.avgFill}`);
      return out;
    }
    log(`${symbol} ${side} qty=${qtyStr} network_error (not found)`);
    return { ok: false, retryable: true, status: 0, orderId: null, filledQty: 0, qty: qtyStr, avgFill: 0, fees: 0, reason: 'network_error', raw: res ? res.raw : '' };
  }

  if (status === 422) {
    const b = res.body || {};
    let reason = b.reason
      ?? (b.error && typeof b.error === 'object' ? b.error.reason : (typeof b.error === 'string' ? b.error : null))
      ?? (b.order_refused && typeof b.order_refused === 'object' ? b.order_refused.reason : null)
      ?? 'rejected';
    reason = String(reason);
    let maxQty = b.details && b.details.max_qty;
    if (maxQty === undefined || maxQty === null) {
      maxQty = b.error && b.error.details && b.error.details.max_qty;
    }
    if (maxQty === undefined || maxQty === null) {
      maxQty = b.order_refused && b.order_refused.details && b.order_refused.details.max_qty;
    }
    if (maxQty !== undefined && maxQty !== null && !Number.isFinite(Number(maxQty))) maxQty = null;
    if (maxQty !== undefined && maxQty !== null) maxQty = Number(maxQty);
    log(`${symbol} ${side} qty=${qtyStr} status=422 rejected reason=${reason}${maxQty ? ` maxQty=${maxQty}` : ''}`);
    return {
      rejected: true,
      ok: false,
      status: 422,
      orderId: null,
      filledQty: 0,
      qty: qtyStr,
      avgFill: 0,
      fees: 0,
      reason,
      maxQty: maxQty === undefined ? null : maxQty,
      raw: res.raw,
    };
  }

  if (status === 409) {
    log(`${symbol} ${side} qty=${qtyStr} status=409 idempotency_conflict`);
    return { ok: false, retryable: true, status: 409, orderId: null, filledQty: 0, qty: qtyStr, avgFill: 0, fees: 0, reason: 'idempotency_conflict', raw: res.raw };
  }

  if (status === 429 || status >= 500) {
    log(`${symbol} ${side} qty=${qtyStr} status=${status} retryable`);
    return { ok: false, retryable: true, status, orderId: null, filledQty: 0, qty: qtyStr, avgFill: 0, fees: 0, reason: `http_${status}`, raw: res ? res.raw : '' };
  }

  log(`${symbol} ${side} qty=${qtyStr} status=${status} failed`);
  return { ok: false, retryable: false, rejected: true, status, orderId: null, filledQty: 0, qty: qtyStr, avgFill: 0, fees: 0, reason: `http_${status}`, raw: res ? res.raw : '' };
}

// ---------- Entry ----------
async function enterBasket(basket, { grossUsd, equityUsd, deadlineMs }) {
  const results = {};
  const positions = await getPositions();
  let eq = Number.isFinite(Number(equityUsd)) && Number(equityUsd) > 0 ? Number(equityUsd) : 0;

  for (const entry of basket) {
    const symbol = entry.symbol;
    const weight = Number(entry.weight);
    const inst = await getInstrument(symbol);
    const symResult = { symbol, weight, targetUsd: grossUsd * weight, requestedUsd: 0, filledQty: 0, filledUsd: 0, status: 'pending' };
    results[symbol] = symResult;
    if (!inst) {
      log(`enter ${symbol}: missing instrument metadata, skipping`);
      symResult.status = 'no_instrument';
      continue;
    }

    let existingVal = 0;
    const pos = positions.find((p) => p.symbol === symbol && positionQty(p) > 0);
    if (pos) {
      if (Number.isFinite(Number(pos.market_value)) && Number(pos.market_value) > 0) {
        existingVal = Number(pos.market_value);
      } else {
        const t0 = await api.krakenTicker(symbol);
        const px = pickAsk(t0);
        if (px) existingVal = positionQty(pos) * px;
      }
    }
    let remainingUsd = grossUsd * weight - existingVal;
    symResult.requestedUsd = remainingUsd;
    if (remainingUsd <= 0) {
      log(`enter ${symbol}: already at/above target (existing=${existingVal.toFixed(2)}), skipping`);
      symResult.status = 'already_target';
      continue;
    }

    let frac = 0.23;
    let failures = 0;
    let zeroFills = 0;
    let capRetries = 0;
    let overrideQty = null;

    while (Date.now() < deadlineMs) {
      const ticker = await api.krakenTicker(symbol);
      const ask = pickAsk(ticker);
      if (!ask || !(ask > 0)) {
        await sleep(1000);
        continue;
      }
      if (remainingUsd < Math.max(3, inst.minQty * ask * 1.05)) break;

      let curQty;
      if (overrideQty) {
        curQty = overrideQty;
        overrideQty = null;
      } else {
        const eqNow = await getEquity(eq);
        if (eqNow > 0) eq = eqNow;
        const byRem = roundQtyDown(remainingUsd / ask, inst.qtyInc);
        const byChunk = chunkQty(eq, ask, inst.qtyInc, frac);
        curQty = Number(byRem) <= Number(byChunk) ? byRem : byChunk;
      }
      if (!(Number(curQty) >= inst.minQty)) break;

      const res = await placeAndPoll('buy', symbol, curQty, inst);

      if (res.reason === 'zero_fill' || (res.status === 'filled' && !(res.filledQty > 0))) {
        zeroFills += 1;
        if (zeroFills >= 12) { symResult.status = 'zero_fill_limit'; break; }
        await sleep(350);
        continue;
      }

      if (res.rejected && res.reason === 'volume_cap' && res.maxQty && capRetries < 6) {
        const capped = roundQtyDown(Number(res.maxQty) * 0.82, inst.qtyInc);
        if (Number(capped) >= inst.minQty) {
          overrideQty = capped;
          capRetries += 1;
          failures = 0;
          continue;
        }
        await sleep(1000);
        failures += 1;
      } else if (res.rejected && res.reason === 'size_cap') {
        frac = 0.18;
        await sleep(1000);
        failures += 1;
      } else if (res.ok && res.filledQty > 0) {
        failures = 0;
        zeroFills = 0;
        capRetries = 0;
        const fillPx = res.avgFill > 0 ? res.avgFill : ask;
        const notional = res.filledQty * fillPx;
        remainingUsd -= notional;
        symResult.filledQty += res.filledQty;
        symResult.filledUsd += notional;
        symResult.status = 'filled';
        await sleep(120);
        continue;
      } else if (res.retryable) {
        await sleep(1000);
        failures += 1;
      } else {
        // rejected or other failure
        await sleep(1000);
        failures += 1;
      }

      if (failures >= 6) {
        symResult.status = 'max_failures';
        break;
      }
    }
    if (symResult.filledQty > 0 && symResult.status !== 'max_failures' && symResult.status !== 'zero_fill_limit') {
      symResult.status = remainingUsd < Math.max(3, inst.minQty) ? 'done' : symResult.status;
    }
    log(`enter ${symbol}: filledQty=${symResult.filledQty} filledUsd=${symResult.filledUsd.toFixed(2)} status=${symResult.status} remainingUsd=${remainingUsd.toFixed(2)}`);
  }

  saveState();
  await logPositions('entry position summary');
  return results;
}

// ---------- Bootstrap ----------
async function runBootstrap(force = false) {
  if (state.bootstrapDone && !force) return;
  const symbol = 'BTC-USD';
  const inst = await getInstrument(symbol);
  if (!inst) throw new Error('bootstrap: BTC-USD instrument metadata missing');
  const qty = roundQtyDown(inst.minQty * 1.0000001, inst.qtyInc);
  if (!(Number(qty) >= inst.minQty)) {
    log(`bootstrap: computed qty ${qty} below min ${inst.minQty}, skipping`);
    state.bootstrapDone = true;
    saveState();
    return;
  }
  if (force) {
    state.bootstrapDone = false;
    saveState();
  }
  log(`bootstrap: starting target=12 qty=${qty} maxPairs=${BOOTSTRAP_PAIRS} alreadyFills=${state.bootstrapFills}`);

  let pairsAttempted = 0;
  while (Number(state.bootstrapFills || 0) < 12 && pairsAttempted < BOOTSTRAP_PAIRS) {
    pairsAttempted += 1;
    let roundOk = false;
    for (let attempt = 0; attempt < 3 && !roundOk; attempt++) {
      if (attempt > 0) {
        log(`bootstrap: retrying roundtrip ${pairsAttempted} attempt ${attempt + 1}`);
        await sleep(1000);
      }
      const buy = await placeAndPoll('buy', symbol, qty, inst);
      if (buy.ok && buy.filledQty > 0) {
        state.bootstrapFills = Number(state.bootstrapFills || 0) + 1;
        saveState();
        const sellQty = roundQtyDown(buy.filledQty, inst.qtyInc);
        if (Number(sellQty) < inst.minQty) {
          log(`bootstrap: sell qty ${sellQty} below min, treating dust as done`);
          roundOk = true;
          break;
        }
        const sell = await placeAndPoll('sell', symbol, sellQty, inst);
        if (sell.ok && sell.filledQty > 0) {
          state.bootstrapFills = Number(state.bootstrapFills || 0) + 1;
          saveState();
          roundOk = true;
        } else {
          // Try to sell the remainder on next attempt? log and let retry handle.
          log(`bootstrap: sell failed status=${sell.status} reason=${sell.reason}`);
        }
      } else {
        log(`bootstrap: buy failed status=${buy.status} reason=${buy.reason}`);
      }
    }
    if (!roundOk) log(`bootstrap: roundtrip ${pairsAttempted} incomplete after retries`);
    if (Number(state.bootstrapFills || 0) >= 12) break;
  }
  state.bootstrapDone = true;
  saveState();
  await logPositions('bootstrap position summary');
  log(`bootstrap: done fills=${state.bootstrapFills} pairsAttempted=${pairsAttempted}`);
}

// ---------- Exit ----------
async function exitAll(symbolsFilter, deadlineMs) {
  const filter = Array.isArray(symbolsFilter) ? symbolsFilter : null;
  let remaining = [];
  let done = false;

  while (Date.now() < deadlineMs) {
    const positions = await getPositions();
    const considered = positions.filter((p) => {
      const sym = p.symbol;
      if (filter && !filter.includes(sym)) return false;
      return positionQty(p) > 0;
    });
    const significant = [];
    const work = [];
    for (const p of considered) {
      const inst = await getInstrument(p.symbol);
      if (!inst) { significant.push(p); continue; }
      const rounded = roundQtyDown(positionQty(p), inst.qtyInc);
      if (Number(rounded) >= inst.minQty) {
        significant.push(p);
        work.push({ p, inst });
      }
    }
    if (significant.length === 0) {
      remaining = [];
      done = true;
      break;
    }
    if (work.length === 0) {
      remaining = significant;
      break;
    }

    for (const { p, inst } of work) {
      if (Date.now() >= deadlineMs) break;
      const symbol = p.symbol;
      let posQty = positionQty(p);
      let sellQtyInitial = roundQtyDown(posQty, inst.qtyInc);
      if (Number(sellQtyInitial) < inst.minQty) continue;

      let failures = 0;
      let zeroFills = 0;
      let capRetries = 0;
      let frac = 0.23;
      let overrideQty = null;
      let eq = await getEquity(0);

      while (Date.now() < deadlineMs) {
        const ticker = await api.krakenTicker(symbol);
        const bid = pickBid(ticker);
        if (!bid || !(bid > 0)) {
          await sleep(1000);
          continue;
        }
        // Re-read current position quantity each pass for safety.
        const freshPositions = await getPositions();
        const fresh = freshPositions.find((x) => x.symbol === symbol);
        if (!fresh) break;
        posQty = positionQty(fresh);
        const sellable = roundQtyDown(posQty, inst.qtyInc);
        if (Number(sellable) < inst.minQty) break;

        let curQty;
        if (overrideQty) {
          curQty = overrideQty;
          overrideQty = null;
        } else {
          const eqNow = await getEquity(eq);
          if (eqNow > 0) eq = eqNow;
          const chunk = chunkQty(eq, bid, inst.qtyInc, frac);
          curQty = Number(sellable) <= Number(chunk) ? sellable : chunk;
        }
        if (!(Number(curQty) >= inst.minQty)) break;
        if (Number(curQty) > Number(sellable)) curQty = sellable;

        const res = await placeAndPoll('sell', symbol, curQty, inst);

        if (res.reason === 'zero_fill' || (res.status === 'filled' && !(res.filledQty > 0))) {
          zeroFills += 1;
          if (zeroFills >= 12) break;
          await sleep(350);
          continue;
        }

        if (res.rejected && res.reason === 'volume_cap' && res.maxQty && capRetries < 6) {
          const capped = roundQtyDown(Number(res.maxQty) * 0.82, inst.qtyInc);
          if (Number(capped) >= inst.minQty) {
            overrideQty = capped;
            capRetries += 1;
            failures = 0;
            continue;
          }
          await sleep(1000);
          failures += 1;
        } else if (res.rejected && res.reason === 'size_cap') {
          frac = Math.max(0.05, frac * 0.75);
          await sleep(1000);
          failures += 1;
        } else if (res.ok && res.filledQty > 0) {
          failures = 0;
          zeroFills = 0;
          capRetries = 0;
          await sleep(120);
          break; // refresh position and re-evaluate
        } else if (res.retryable) {
          await sleep(1000);
          failures += 1;
        } else {
          await sleep(1000);
          failures += 1;
        }
        if (failures >= 6) break;
      }
    }
    await sleep(250);
  }

  const finalPositions = await getPositions();
  const finalConsidered = finalPositions.filter((p) => {
    if (filter && !filter.includes(p.symbol)) return false;
    return positionQty(p) > 0;
  });
  remaining = [];
  for (const p of finalConsidered) {
    const inst = await getInstrument(p.symbol);
    if (!inst) { remaining.push(p); continue; }
    const rounded = roundQtyDown(positionQty(p), inst.qtyInc);
    if (Number(rounded) >= inst.minQty) remaining.push(p);
  }
  if (remaining.length === 0) done = true;
  const summary = finalConsidered.map((p) => ({ symbol: p.symbol, qty: positionQty(p) }));
  log(`exit summary remaining=${JSON.stringify(summary)} significant=${remaining.length} done=${done}`);
  return { done, remaining };
}

// ---------- Plan computation ----------
async function computePlan() {
  let result;
  while (true) {
    const bySymbol = {};
    for (const sym of L8_SYMBOLS) {
      bySymbol[sym] = await api.krakenOhlc1h(sym);
    }
    result = basketH2Bps(bySymbol, PLAN_BAR_OPEN_SEC);
    if (result.ok) break;
    if (Date.now() > ENTER_AT_MS + 90000) break;
    log(`plan: insufficient L8 data missing=${result.missing.join(',')}, retrying in 2500ms`);
    await sleep(2500);
  }
  let plan;
  if (result.ok && Number.isFinite(result.meanBps)) {
    const regime = chooseRegime(result.meanBps);
    plan = {
      at: Date.now(),
      t2: PLAN_BAR_OPEN_SEC,
      meanBps: result.meanBps,
      perSymbol: result.perSymbol,
      regime,
      basket: basketFor(regime),
      ok: true,
      fallback: false,
    };
  } else {
    plan = {
      at: Date.now(),
      t2: PLAN_BAR_OPEN_SEC,
      meanBps: null,
      perSymbol: result.perSymbol,
      regime: 'up',
      basket: basketFor('up'),
      ok: false,
      fallback: true,
    };
  }
  state.plan = plan;
  saveState();
  log(`PLAN ${JSON.stringify(plan)}`);
  return plan;
}

// ---------- Sleep schedule ----------
const FAST_1_START = Date.parse('2026-12-23T02:55:00Z');
const FAST_1_END = Date.parse('2026-12-23T03:10:00Z');
const FAST_2_START = Date.parse('2026-12-23T03:58:00Z');
const FAST_2_END = Date.parse('2026-12-23T04:12:00Z');

function loopSleepMs(now) {
  if (now >= FAST_1_START && now < FAST_1_END) return 2000;
  if (now >= FAST_2_START && now < FAST_2_END) return 2000;
  return 15000;
}

// ---------- Test mode ----------
if (TEST_MODE) {
  (async () => {
    try {
      const action = String(env.BOT_TEST_ACTION || 'enter');
      const grossUsd = Number.isFinite(Number(env.BOT_TEST_GROSS_USD)) && env.BOT_TEST_GROSS_USD !== '' ? Number(env.BOT_TEST_GROSS_USD) : 200;
      let basket = UP_BASKET;
      if (env.BOT_TEST_BASKET_JSON) {
        try {
          const parsed = JSON.parse(env.BOT_TEST_BASKET_JSON);
          if (Array.isArray(parsed) && parsed.length) basket = parsed;
        } catch (err) {
          log(`test: bad BOT_TEST_BASKET_JSON: ${err && err.message ? err.message : err}`);
        }
      }
      const exitSymbols = env.BOT_TEST_EXIT_SYMBOLS ? env.BOT_TEST_EXIT_SYMBOLS.split(',').map((s) => s.trim()).filter(Boolean) : null;
      const skipBootstrap = env.BOT_TEST_SKIP_BOOTSTRAP === '1';
      log(`test: action=${action} grossUsd=${grossUsd} skipBootstrap=${skipBootstrap}`);

      if (action === 'roundtrip') {
        await runBootstrap(true);
      } else {
        if (!skipBootstrap && !state.bootstrapDone) {
          await runBootstrap();
        }
        if (action === 'enter') {
          const equity = await getEquity(grossUsd);
          const eqUse = equity > 0 ? equity : grossUsd;
          const res = await enterBasket(basket, { grossUsd, equityUsd: eqUse, deadlineMs: Date.now() + 150000 });
          log(`test enter result: ${JSON.stringify(res)}`);
        } else if (action === 'exit') {
          const res = await exitAll(exitSymbols, Date.now() + 240000);
          log(`test exit result: ${JSON.stringify({ done: res.done, remainingCount: res.remaining.length })}`);
        } else {
          log(`test: unknown action ${action}`);
        }
      }
      await logPositions('test final positions');
      process.exit(0);
    } catch (err) {
      log(`test error: ${err && err.message ? err.message : err}`);
      process.exit(1);
    }
  })();
}

// ---------- Signals ----------
function shutdown(sig) {
  log(`received ${sig}, exiting`);
  try { saveState(); } catch {}
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// ---------- Main live loop ----------
async function main() {
  log(`bot starting commit8=${COMMIT8} base=${BASE_URL} stateDir=${STATE_DIR} handle=${AGENT_HANDLE ? 'set' : 'unset'} grossFrac=${GROSS_FRAC}`);
  const endMs = WINDOW_END_MS + 60000;
  while (Date.now() < endMs) {
    try {
      const now = Date.now();
      const phase = phaseAt(now);
      writeHeartbeat(phase);

      if (now < ENTER_AT_MS) {
        if (!state.bootstrapDone) {
          try {
            await runBootstrap();
          } catch (err) {
            log(`bootstrap error: ${err && err.message ? err.message : err}`);
          }
        }
        const sl = now >= PLAN_FROM_MS - 60000 ? 2000 : 15000;
        await sleep(sl);
      } else if (now < EXIT_AT_MS) {
        if (!state.entered) {
          if (now < ENTRY_CUTOFF_MS) {
            const plan = await computePlan();
            const equity = await getEquity(0);
            if (equity > 0 && Date.now() < ENTRY_CUTOFF_MS) {
              const grossUsd = equity * GROSS_FRAC;
              log(`entering basket regime=${plan.regime} equity=${equity} grossUsd=${grossUsd.toFixed(2)}`);
              await enterBasket(plan.basket, { grossUsd, equityUsd: equity, deadlineMs: ENTRY_CUTOFF_MS });
              state.entered = true;
              state.entryDoneAt = Date.now();
              state.basket = plan.basket;
              saveState();
              await logPositions('entry done positions');
            } else if (Date.now() >= ENTRY_CUTOFF_MS) {
              log('entry skipped: cutoff passed');
              state.entered = true;
              state.entryDoneAt = Date.now();
              state.basket = plan.basket;
              saveState();
            } else {
              log('entry deferred: equity unavailable');
            }
          } else {
            log('entry skipped: cutoff passed before plan');
            state.entered = true;
            state.entryDoneAt = now;
            saveState();
          }
        }
        await sleep(loopSleepMs(Date.now()));
      } else {
        if (!state.exited) {
          const now2 = Date.now();
          const deadline = Math.max(EXIT_CUTOFF_MS, now2 + 120000);
          log(`exit phase starting deadline=${new Date(deadline).toISOString()}`);
          const exitResult = await exitAll(null, deadline);
          state.exited = true;
          state.exitDoneAt = Date.now();
          state.exitSummary = {
            at: state.exitDoneAt,
            done: !!(exitResult && exitResult.done),
            remainingCount: exitResult && Array.isArray(exitResult.remaining) ? exitResult.remaining.length : null,
          };
          saveState();
          log(`exit summary saved: ${JSON.stringify(state.exitSummary)}`);
          const acct = await api.getAccount();
          log(`final account status=${acct.status} body=${JSON.stringify(acct.body)}`);
          await logPositions('final positions');
        }
        await sleep(loopSleepMs(Date.now()));
      }
    } catch (err) {
      log(`loop error: ${err && err.message ? err.message : err}`);
      await sleep(5000);
    }
  }
  try {
    log('window complete, final snapshot');
    const acct = await api.getAccount();
    log(`window-end account status=${acct.status}`);
    await logPositions('window-end positions');
  } catch (err) {
    log(`window-end snapshot error: ${err && err.message ? err.message : err}`);
  }
  log('bot exiting normally');
  process.exit(0);
}

main();
