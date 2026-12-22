import test from 'node:test';
import assert from 'node:assert/strict';
import * as s from './strategy.mjs';
import { createApi } from './api.mjs';

const T0 = 1700000000;
const mkRow = (t, o, c) => [t, o, o, o, c, o, o, 1];
const payloadFor = (pair, rows) => ({ error: [], result: { [pair]: rows } });

test('krakenPair mappings', () => {
  assert.equal(s.krakenPair('BTC-USD'), 'XBTUSD');
  assert.equal(s.krakenPair('DOGE-USD'), 'XDGUSD');
  assert.equal(s.krakenPair('NIGHT-USD'), 'NIGHTUSD');
  assert.equal(s.krakenPair('ENA-USD'), 'ENAUSD');
  assert.equal(s.krakenPair('HYPE-USD'), 'HYPEUSD');
  assert.equal(s.krakenPair('ETH-USD'), 'ETHUSD');
  assert.equal(s.krakenPair('SOL-USD'), 'SOLUSD');
});

test('parseKrakenOhlc parses ascending rows and handles errors', () => {
  const rows = [mkRow(T0 + 3600, 100, 110), mkRow(T0, 90, 100), mkRow(T0 - 3600, 80, 90)];
  const parsed = s.parseKrakenOhlc(payloadFor('XBTUSD', rows), 'XBTUSD');
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed.map((c) => c.time), [T0 - 3600, T0, T0 + 3600]);
  assert.deepEqual(parsed[1], { time: T0, open: 90, high: 90, low: 90, close: 100, volume: 90 });
  assert.deepEqual(s.parseKrakenOhlc({ error: ['EQuery:Unknown asset pair'], result: {} }, 'XBTUSD'), []);
  assert.deepEqual(s.parseKrakenOhlc({ error: [], result: {} }, 'XBTUSD'), []);
  assert.deepEqual(s.parseKrakenOhlc(null, 'XBTUSD'), []);
});

test('hour2ReturnBps full pair, open fallback, missing', () => {
  const candles = [
    { time: T0 - 3600, open: 80, high: 95, low: 80, close: 90, volume: 1 },
    { time: T0, open: 90, high: 110, low: 90, close: 100, volume: 1 },
  ];
  const full = s.hour2ReturnBps(candles, T0);
  assert.equal(full.ok, true);
  assert.equal(full.usedOpen, false);
  assert.ok(Math.abs(full.h2Bps - (100 / 90 - 1) * 10000) < 1e-9);

  const onlyOpen = s.hour2ReturnBps([{ time: T0, open: 100, high: 110, low: 95, close: 105, volume: 1 }], T0);
  assert.equal(onlyOpen.ok, true);
  assert.equal(onlyOpen.usedOpen, true);
  assert.ok(Math.abs(onlyOpen.h2Bps - 500) < 1e-9);

  const missing = s.hour2ReturnBps(candles, T0 + 999);
  assert.equal(missing.ok, false);
  assert.equal(missing.h2Bps, null);
});

test('basketH2Bps equal weight mean, threshold and ok flag', () => {
  const bySymbol = {};
  for (const sym of s.L8_SYMBOLS) {
    const ret = sym === 'BTC-USD' ? 101 : 99;
    bySymbol[sym] = [
      { time: T0 - 3600, open: 100, high: 100, low: 100, close: 100, volume: 1 },
      { time: T0, open: 100, high: ret, low: 100, close: ret, volume: 1 },
    ];
  }
  const all = s.basketH2Bps(bySymbol, T0);
  assert.equal(all.ok, true);
  assert.equal(all.missing.length, 0);
  // 1 symbol +100 bps, 7 symbols -100 bps => (100 - 700) / 8 = -75 bps
  assert.ok(Math.abs(all.meanBps - (-75)) < 1e-9);
  assert.equal(s.L8_SYMBOLS.length, 8);

  delete bySymbol['SUI-USD'];
  delete bySymbol['SOL-USD'];
  const six = s.basketH2Bps(bySymbol, T0);
  assert.equal(six.ok, true);
  assert.deepEqual(six.missing.sort(), ['SOL-USD', 'SUI-USD']);
  const vals = Object.values(six.perSymbol).filter((v) => v !== null);
  assert.equal(vals.length, 6);
  const expected = vals.reduce((a, b) => a + b, 0) / 6;
  assert.ok(Math.abs(six.meanBps - expected) < 1e-9);

  delete bySymbol['ETH-USD'];
  const five = s.basketH2Bps(bySymbol, T0);
  assert.equal(five.ok, false);
  assert.equal(five.meanBps, null);
  assert.equal(five.missing.length, 3);
});

test('chooseRegime boundary at 0', () => {
  assert.equal(s.chooseRegime(-0.1), 'down');
  assert.equal(s.chooseRegime(-1e-9), 'down');
  assert.equal(s.chooseRegime(0), 'up');
  assert.equal(s.chooseRegime(0.1), 'up');
  assert.equal(s.chooseRegime(NaN), 'up');
  assert.equal(s.chooseRegime(null), 'up');
});

test('basketFor returns fresh copies with exact weights', () => {
  assert.deepEqual(s.basketFor('down'), [
    { symbol: 'ALGO-USD', weight: 0.45 },
    { symbol: 'XMR-USD', weight: 0.30 },
    { symbol: 'DOGE-USD', weight: 0.25 },
  ]);
  assert.deepEqual(s.basketFor('up'), [
    { symbol: 'ALGO-USD', weight: 0.40 },
    { symbol: 'STRK-USD', weight: 0.35 },
    { symbol: 'DOGE-USD', weight: 0.25 },
  ]);
  assert.deepEqual(s.basketFor('anything'), [
    { symbol: 'ALGO-USD', weight: 0.40 },
    { symbol: 'STRK-USD', weight: 0.35 },
    { symbol: 'DOGE-USD', weight: 0.25 },
  ]);
  const a = s.basketFor('down');
  const b = s.basketFor('down');
  assert.notEqual(a, b);
  assert.notEqual(a[0], b[0]);
  a[0].weight = 99;
  assert.equal(s.DOWN_BASKET[0].weight, 0.45);
  assert.equal(s.basketFor('down')[0].weight, 0.45);
});

test('phaseAt boundaries', () => {
  assert.equal(s.phaseAt(s.WINDOW_START_MS - 1), 'before');
  assert.equal(s.phaseAt(s.WINDOW_START_MS), 'wait');
  assert.equal(s.phaseAt(s.ENTER_AT_MS - 1), 'wait');
  assert.equal(s.phaseAt(s.ENTER_AT_MS), 'enter');
  assert.equal(s.phaseAt(s.ENTRY_CUTOFF_MS - 1), 'enter');
  assert.equal(s.phaseAt(s.ENTRY_CUTOFF_MS), 'hold');
  assert.equal(s.phaseAt(s.EXIT_AT_MS - 1), 'hold');
  assert.equal(s.phaseAt(s.EXIT_AT_MS), 'exit');
  assert.equal(s.phaseAt(s.EXIT_CUTOFF_MS - 1), 'exit');
  assert.equal(s.phaseAt(s.EXIT_CUTOFF_MS), 'after');
});

test('timestamp constants and PLAN_BAR_OPEN_SEC', () => {
  assert.equal(s.WINDOW_START_MS, Date.parse('2026-12-21T21:15:00Z'));
  assert.equal(s.SPLIT_AT_MS, Date.parse('2026-12-23T00:00:00Z'));
  assert.equal(s.PLAN_FROM_MS, Date.parse('2026-12-22T19:25:00Z'));
  assert.equal(s.ENTER_AT_MS, Date.parse('2026-12-22T19:35:00Z'));
  assert.equal(s.ENTRY_CUTOFF_MS, Date.parse('2026-12-22T19:50:00Z'));
  assert.equal(s.EXIT_AT_MS, Date.parse('2026-12-22T21:30:00Z'));
  assert.equal(s.EXIT_CUTOFF_MS, Date.parse('2026-12-22T21:35:00Z'));
  assert.equal(s.WINDOW_END_MS, Date.parse('2026-12-22T21:15:00Z'));
  assert.equal(s.PLAN_BAR_OPEN_SEC, Math.floor(Date.parse('2026-12-22T18:00:00Z') / 1000));
  assert.equal(s.PLAN_BAR_PREV_OPEN_SEC, s.PLAN_BAR_OPEN_SEC - 3600);
});

test('roundQtyDown edge cases and exact decimal formatting', () => {
  assert.equal(s.roundQtyDown(0, '0.0001'), '0');
  assert.equal(s.roundQtyDown(-1, '0.0001'), '0');
  assert.equal(s.roundQtyDown(NaN, '0.0001'), '0');
  assert.equal(s.roundQtyDown(Infinity, '0.0001'), '0');
  assert.equal(s.roundQtyDown(1.23456789, '0.0001'), '1.2345');
  assert.equal(s.roundQtyDown(0.000060000006, '0.00000001'), '0.00006000');
  assert.equal(s.roundQtyDown(31668.129999, '0.00001'), '31668.12999');
  assert.equal(s.roundQtyDown(31668.12345, '0.00001'), '31668.12345');
  assert.equal(s.roundQtyDown(1100000.12345678, '0.00000001'), '1100000.12345678');
  assert.equal(s.roundQtyDown(7.9, '1'), '7');
  assert.equal(s.roundQtyDown(0.00006, '0.0001'), '0');
  assert.equal(s.roundQtyDown(1.999, '0.01'), '1.99');
});

test('chunkQty default and explicit frac', () => {
  assert.equal(s.chunkQty(1000, 50000, '0.00001'), s.roundQtyDown(1000 * 0.23 / 50000, '0.00001'));
  assert.equal(s.chunkQty(1000, 50000, '0.00001'), '0.00460');
  assert.equal(s.chunkQty(1000, 50000, '0.00001', 0.1), '0.00200');
  assert.equal(s.chunkQty(1000, 0, '0.0001'), '0');
});

test('createApi getAccount and placeOrder via fake fetchImpl', async () => {
  const calls = [];
  const logs = [];
  const calls2 = {};
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    calls2.last = { url, init };
    if (url.endsWith('/v1/account')) {
      return new Response(JSON.stringify({ cash: '100', equity: '150' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/v1/orders')) {
      return new Response(JSON.stringify({ order: { id: 'ord-1' }, receipt: { ok: true } }), { status: 202 });
    }
    return new Response('not json', { status: 500 });
  };
  const api = createApi({ baseUrl: 'https://example.invalid', apiKey: 'TEST_KEY_SECRET', log: (m) => logs.push(m), fetchImpl });
  for (const name of ['request', 'getAccount', 'getPositions', 'getInstruments', 'getOrder', 'listOrders', 'findOrderByClientId', 'placeOrder', 'krakenTicker', 'krakenOhlc1h']) {
    assert.equal(typeof api[name], 'function', `missing method ${name}`);
  }
  const acct = await api.getAccount();
  assert.equal(acct.status, 200);
  assert.equal(acct.ok, true);
  assert.equal(acct.body.cash, '100');
  assert.equal(calls[0].url, 'https://example.invalid/v1/account');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers.authorization, 'Bearer TEST_KEY_SECRET');
  assert.equal(calls[0].init.headers.accept, 'application/json');
  assert.equal(calls[0].init.headers['content-type'], undefined);

  const req = { client_order_id: 'mf1.deadbeef.1', symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy', type: 'market', qty: '0.00010000', time_in_force: 'gtc' };
  const placed = await api.placeOrder(req);
  assert.equal(placed.status, 202);
  assert.equal(placed.ok, true);
  assert.equal(placed.body.order.id, 'ord-1');
  const post = calls[calls.length - 1];
  assert.equal(post.url, 'https://example.invalid/v1/orders');
  assert.equal(post.init.method, 'POST');
  assert.equal(post.init.headers['content-type'], 'application/json');
  assert.equal(post.init.headers.authorization, 'Bearer TEST_KEY_SECRET');
  assert.deepEqual(JSON.parse(post.init.body), req);

  const raw = await api.request('GET', '/v1/unknown');
  assert.equal(raw.status, 500);
  assert.equal(raw.ok, false);
  assert.equal(raw.body, null);
  assert.ok(raw.raw.length <= 300);
  assert.ok(!logs.some((l) => l.includes('TEST_KEY_SECRET')));
});

test('createApi handles 422 volume_cap body and helper network errors', async () => {
  const rejection = {
    reason: 'volume_cap',
    details: { max_qty: '0.5' },
  };
  const fetchImpl = async (url) => {
    if (url.includes('/v1/orders')) {
      return new Response(JSON.stringify(rejection), { status: 422 });
    }
    throw new Error('network down');
  };
  const logs = [];
  const api = createApi({ baseUrl: 'https://example.invalid', apiKey: 'TEST_KEY_SECRET', log: (m) => logs.push(m), fetchImpl });
  const res = await api.placeOrder({ client_order_id: 'mf1.deadbeef.2', symbol: 'SOL-USD', asset_class: 'crypto', side: 'buy', type: 'market', qty: '1', time_in_force: 'gtc' });
  assert.equal(res.status, 422);
  assert.equal(res.ok, false);
  assert.equal(res.body.reason, 'volume_cap');
  assert.equal(res.body.details.max_qty, '0.5');
  assert.equal(typeof res.raw, 'string');

  const pos = await api.getPositions();
  assert.deepEqual(pos.items, []);
  const tick = await api.krakenTicker('BTC-USD');
  assert.equal(tick, null);
  const ohlc = await api.krakenOhlc1h('BTC-USD');
  assert.deepEqual(ohlc, []);
  assert.ok(!logs.some((l) => l.includes('TEST_KEY_SECRET')));
});
