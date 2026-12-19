'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MATH_PATH = path.join(__dirname, '..', 'tools', 'plinko_math.js');
const STORE_PATH = path.join(__dirname, '..', 'tools', 'plinko_store.js');
const mathSource = fs.readFileSync(MATH_PATH, 'utf8');
const dwellSource = fs.readFileSync(path.join(__dirname, '..', 'tools', 'plinko_dwell.js'), 'utf8');
const storeSource = fs.readFileSync(STORE_PATH, 'utf8');

function loadBundle() {
  const code = '"use strict";\n(function () {\n' + mathSource + '\n' + dwellSource + '\n' + storeSource +
    '\nreturn { math: plinkoMath, dwell: plinkoDwell, store: plinkoStore };\n})()';
  return vm.runInThisContext(code, { filename: 'plinko_bundle.js' });
}

function loadStoreAlone() {
  const code = '"use strict";\n(function () {\n' + storeSource +
    '\nreturn plinkoStore;\n})()';
  return vm.runInThisContext(code, { filename: 'plinko_store.js' });
}

function loadIsolatedBundle() {
  const context = vm.createContext({ console: console });
  const math = vm.runInContext('"use strict";\n' + mathSource + '\n;plinkoMath;', context, {
    filename: 'plinko_math.js'
  });
  const store = vm.runInContext('"use strict";\n' + storeSource + '\n;plinkoStore;', context, {
    filename: 'plinko_store.js'
  });
  return { store: store, math: math };
}

function makeStorage() {
  const map = new Map();
  return {
    getItem: function (key) { return map.has(key) ? map.get(key) : null; },
    setItem: function (key, value) { map.set(key, String(value)); },
    removeItem: function (key) { map.delete(key); },
    dump: function () {
      const out = {};
      for (const [k, v] of map.entries()) out[k] = v;
      return out;
    },
    keys: function () { return Array.from(map.keys()); }
  };
}

function makeQuotaStorage(maxChars) {
  const map = new Map();
  return {
    getItem: function (key) { return map.has(key) ? map.get(key) : null; },
    setItem: function (key, value) {
      const text = String(value);
      if (text.length > maxChars) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      map.set(key, text);
    },
    removeItem: function (key) { map.delete(key); },
    dump: function () {
      const out = {};
      for (const [k, v] of map.entries()) out[k] = v;
      return out;
    }
  };
}

function makeClock(start) {
  let t = start || 1700000000000;
  const fn = function () { return t; };
  fn.now = function () { return t; };
  fn.advance = function (ms) { t += ms; return t; };
  fn.set = function (v) { t = v; return t; };
  return fn;
}

function close(a, b, tol) {
  const eps = tol === undefined ? 1e-9 : tol;
  return Math.abs(a - b) <= eps;
}

function multiplierOf(math, rows, risk, slot) {
  return math.board(rows, risk).multipliers[slot];
}

function slotBelow(math, rows, risk) {
  const m = math.board(rows, risk).multipliers;
  for (let s = 0; s < m.length; s++) if (m[s] < 1) return s;
  throw new Error('no below-1x slot');
}

function slotAtLeastOne(math, rows, risk) {
  const m = math.board(rows, risk).multipliers;
  for (let s = 0; s < m.length; s++) if (m[s] >= 1) return s;
  throw new Error('no >=1x slot');
}

function referenceLifetime(math, rows, risk, slots) {
  const mults = math.board(rows, risk).multipliers;
  const out = {
    count: 0,
    sumModeledMult: 0,
    sumPublishedMult: 0,
    slotCounts: new Array(rows + 1).fill(0),
    maxLossStreak: 0,
    endLossStreak: 0,
    maxDrawdownUnits: 0,
    peakNetUnits: 0,
    endNetUnits: 0
  };
  for (const slot of slots) {
    const m = mults[slot];
    out.count += 1;
    out.sumModeledMult += m;
    out.sumPublishedMult += Number((m * 0.999).toFixed(8));
    out.slotCounts[slot] += 1;
    out.endNetUnits += m - 1;
    if (out.endNetUnits > out.peakNetUnits) out.peakNetUnits = out.endNetUnits;
    const dd = out.peakNetUnits - out.endNetUnits;
    if (dd > out.maxDrawdownUnits) out.maxDrawdownUnits = dd;
    if (m < 1) {
      out.endLossStreak += 1;
      if (out.endLossStreak > out.maxLossStreak) out.maxLossStreak = out.endLossStreak;
    } else {
      out.endLossStreak = 0;
    }
  }
  return out;
}

function assertLifetimeMatches(actual, expected, tol) {
  assert.equal(actual.count, expected.count);
  assert.ok(close(actual.sumModeledMult, expected.sumModeledMult, tol === undefined ? 1e-9 : tol));
  assert.ok(close(actual.sumPublishedMult, expected.sumPublishedMult, tol === undefined ? 1e-9 : tol));
  assert.deepEqual(actual.slotCounts, expected.slotCounts);
  assert.equal(actual.maxLossStreak, expected.maxLossStreak);
  assert.equal(actual.endLossStreak, expected.endLossStreak);
  assert.ok(close(actual.maxDrawdownUnits, expected.maxDrawdownUnits, tol === undefined ? 1e-9 : tol));
  assert.ok(close(actual.peakNetUnits, expected.peakNetUnits, tol === undefined ? 1e-9 : tol));
  assert.ok(close(actual.endNetUnits, expected.endNetUnits, tol === undefined ? 1e-9 : tol));
}

test('module loads in strict vm with 27 boards and key/currency conventions', () => {
  const isolated = loadIsolatedBundle();
  const isoStore = isolated.store;
  assert.equal(isoStore.allBoardKeys().length, 27);
  const isoState = JSON.parse(JSON.stringify(isoStore.getState()));
  assert.equal(Object.keys(isoState.boards).length, 27);
  assert.equal(isoState.boards['12:medium'].rows, 12);
});

test('module loads with expected 27-board keys, sanitizers, and board conventions', () => {
  const { store } = loadBundle();
  const keys = store.allBoardKeys();
  assert.equal(keys.length, 27);
  assert.equal(keys[0], '8:low');
  assert.equal(keys[1], '8:medium');
  assert.equal(keys[2], '8:high');
  assert.equal(keys[26], '16:high');
  assert.deepEqual(store.parseBoardKey('12:medium'), { rows: 12, risk: 'medium' });
  assert.deepEqual(store.parseBoardKey('16:high'), { rows: 16, risk: 'high' });
  assert.equal(store.parseBoardKey('7:low'), null);
  assert.equal(store.parseBoardKey('12:extreme'), null);
  assert.equal(store.boardKey(15, 'low'), '15:low');

  assert.equal(store.normalizeCurrency(101), 'BTC');
  assert.equal(store.normalizeCurrency(105), 'USDT');
  assert.equal(store.normalizeCurrency(109), 'SOL');
  assert.equal(store.normalizeCurrency(118), 'DOT');
  assert.equal(store.normalizeCurrency('109'), 'SOL');
  assert.equal(store.normalizeCurrency(' sol '), 'SOL');
  assert.equal(store.normalizeCurrency('usdt'), 'USDT');
  assert.equal(store.normalizeCurrency('abc123'), 'ABC123');
  assert.equal(store.normalizeCurrency('has space'), null);
  assert.equal(store.normalizeCurrency('bad!'), null);
  assert.equal(store.normalizeCurrency(999), null);
  assert.equal(store.normalizeCurrency(null), null);

  const state = store.getState();
  assert.equal(state.version, 2);
  assert.equal(Object.keys(state.boards).length, 27);
  for (const key of keys) {
    const b = state.boards[key];
    const parsed = store.parseBoardKey(key);
    assert.equal(b.key, key);
    assert.equal(b.rows, parsed.rows);
    assert.equal(b.risk, parsed.risk);
    assert.equal(b.totalDrops, 0);
    assert.equal(b.drops.length, 0);
    assert.equal(b.archive.count, 0);
    assert.equal(b.archive.slotCounts.length, parsed.rows + 1);
    assert.equal(b.archive.maxLossStreak, 0);
    assert.equal(b.archive.maxDrawdownUnits, 0);
    assert.equal(b.archive.byCurrency && typeof b.archive.byCurrency, 'object');
  }
  assert.equal(store.getHealthStatus(), 'listening');
});

test('all 27 boards maintain independent histories with free switching and no cross-contamination', () => {
  const { store, math } = loadBundle();
  const clock = makeClock(1700000000000);
  const s = store.create({ storage: makeStorage(), now: clock });
  const below12m = slotBelow(math, 12, 'medium');
  const above12m = slotAtLeastOne(math, 12, 'medium');
  const below16h = slotBelow(math, 16, 'high');
  const above16h = slotAtLeastOne(math, 16, 'high');
  const below12h = slotBelow(math, 12, 'high');
  const above8l = slotAtLeastOne(math, 8, 'low');
  const below8l = slotBelow(math, 8, 'low');

  const plans = {
    '12:medium': [below12m, below12m, below12m, above12m, below12m, above12m, above12m],
    '16:high': [above16h, below16h, below16h, below16h, below16h],
    '12:high': [below12h, below12h, above12m],
    '8:low': [below8l, above8l, above8l]
  };

  // Interleave drops across boards and switch the active board repeatedly.
  const sequence = [
    ['12:medium', 0], ['16:high', 0], ['12:high', 0], ['8:low', 0],
    ['12:medium', 1], ['16:high', 1], ['12:medium', 2], ['8:low', 1],
    ['12:high', 1], ['16:high', 2], ['12:medium', 3], ['8:low', 2],
    ['16:high', 3], ['12:medium', 4], ['12:high', 2], ['16:high', 4],
    ['12:medium', 5], ['12:medium', 6]
  ];
  for (let i = 0; i < sequence.length; i++) {
    const [key, idx] = sequence[i];
    const parsed = s.parseBoardKey(key);
    if (i % 3 === 0) s.setActiveBoard(parsed.rows, parsed.risk, 'manual');
    const slot = plans[key][idx];
    const res = s.recordDrop({
      slot: slot, rows: parsed.rows, risk: parsed.risk,
      roundId: 'r-' + i, attr: 'verified', ts: clock.now()
    });
    assert.equal(res.accepted, true);
    assert.equal(res.boardKey, key);
  }

  for (const key of Object.keys(plans)) {
    const parsed = s.parseBoardKey(key);
    const board = s.getBoard(key);
    assert.equal(board.totalDrops, plans[key].length);
    assert.equal(board.drops.length, plans[key].length);
    assertLifetimeMatches(board.lifetime, referenceLifetime(math, parsed.rows, parsed.risk, plans[key]));
  }
  // Untouched boards remain empty.
  for (const key of s.allBoardKeys()) {
    if (Object.prototype.hasOwnProperty.call(plans, key)) continue;
    assert.equal(s.getBoard(key).totalDrops, 0);
    assert.equal(s.getBoard(key).drops.length, 0);
  }
  // Switching active board preserves every history.
  s.setActiveBoard(16, 'high', 'auto');
  assert.equal(s.getActiveBoard().key, '16:high');
  assert.equal(s.getActiveBoard().source, 'auto');
  assert.equal(s.getBoard('12:medium').totalDrops, plans['12:medium'].length);
  assert.equal(s.getBoard('8:low').totalDrops, plans['8:low'].length);
  assert.equal(s.getActiveBoard().key, '16:high');
});

test('archive compaction preserves exact lifetime sums, slot counts, streaks, drawdowns and currency totals', () => {
  const { store, math } = loadBundle();
  const clock = makeClock(1700001000000);
  const storage = makeStorage();
  const s = store.create({
    storage: storage,
    now: clock,
    maxDropsMemory: 5,
    maxDropsPersisted: 3
  });
  const rows = 12;
  const risk = 'medium';
  const key = '12:medium';
  const below = slotBelow(math, rows, risk);
  const above = slotAtLeastOne(math, rows, risk);
  const slots = [];
  for (let i = 0; i < 23; i++) {
    slots.push(i % 4 === 0 ? above : (i % 7 === 0 ? above : below));
  }
  const verified = [];
  for (let i = 0; i < slots.length; i++) {
    const isPriced = i % 3 !== 1;
    const ev = {
      slot: slots[i], rows: rows, risk: risk,
      roundId: 'arch-' + i, attr: 'verified', ts: clock.now() + i
    };
    if (isPriced) {
      ev.stake = 1 + (i % 5) * 0.25;
      ev.payout = ev.stake * (i % 2 === 0 ? 0 : 1.5);
      ev.cur = 'SOL';
      verified.push({ stake: ev.stake, payout: ev.payout });
    }
    const res = s.recordDrop(ev);
    assert.equal(res.accepted, true);
  }
  const board = s.getBoard(key);
  assert.equal(board.totalDrops, 23);
  assert.equal(board.drops.length, 5);
  assert.equal(board.archive.count, 18);
  const expected = referenceLifetime(math, rows, risk, slots);
  assertLifetimeMatches(board.lifetime, expected);
  assert.deepEqual(board.lifetime.slotCounts, expected.slotCounts);

  // Currency totals folded into archive remain exact.
  const byCur = board.lifetime.byCurrency.SOL;
  let expWagered = 0, expReturned = 0, expMaxStake = 0;
  for (const v of verified) {
    expWagered += v.stake;
    expReturned += v.payout;
    expMaxStake = Math.max(expMaxStake, v.stake);
  }
  assert.ok(close(byCur.wagered, expWagered, 1e-12));
  assert.ok(close(byCur.returned, expReturned, 1e-12));
  assert.ok(close(byCur.net, expReturned - expWagered, 1e-12));
  assert.equal(byCur.pricedDrops, verified.length);
  assert.ok(close(byCur.maxStake, expMaxStake, 1e-12));
  assert.equal(byCur.stakeCount, verified.length);

  // Persisted copy is capped further and folds cleanly into archive.
  const raw = storage.getItem('duel_plinko_observatory_v2');
  const persisted = JSON.parse(raw);
  assert.equal(persisted.boards[key].drops.length, 3);
  assert.equal(persisted.boards[key].archive.count, 20);
  assert.equal(persisted.boards[key].totalDrops, 23);

  // Reload preserves exact lifetime rollups and bankroll totals.
  const s2 = store.create({
    storage: storage,
    now: clock,
    maxDropsMemory: 5,
    maxDropsPersisted: 3
  });
  const reloaded = s2.getBoard(key);
  assert.equal(reloaded.totalDrops, 23);
  assert.equal(reloaded.drops.length, 3);
  assert.equal(reloaded.archive.count, 20);
  assertLifetimeMatches(reloaded.lifetime, expected);
  assert.ok(close(reloaded.lifetime.byCurrency.SOL.wagered, expWagered, 1e-12));
  assert.equal(reloaded.lifetime.byCurrency.SOL.pricedDrops, verified.length);
  assert.equal(s2.getBankroll('SOL').sessionPricedDrops, verified.length);
  assert.equal(s2.getBankroll('SOL').lifetimePricedDrops, verified.length);
});

test('roundId deduplication prevents double-counting across repeats, boards, and ring eviction', () => {
  const { store, math } = loadBundle();
  const clock = makeClock(1700002000000);
  const s = store.create({ storage: makeStorage(), now: clock });
  const slot = slotBelow(math, 12, 'medium');
  const base = {
    slot: slot, rows: 12, risk: 'medium', attr: 'verified',
    stake: 1, payout: 0, cur: 'SOL'
  };

  const r1 = s.recordDrop({ ...base, roundId: 'round-1' });
  assert.equal(r1.accepted, true);
  assert.equal(r1.drop.id, 'round-1');
  assert.equal(r1.drop.seq, 1);
  const r2 = s.recordDrop({ ...base, roundId: 'round-1' });
  assert.equal(r2.accepted, false);
  assert.equal(r2.duplicate, true);
  assert.equal(r2.drop, null);
  assert.equal(s.getBoard('12:medium').totalDrops, 1);
  assert.equal(s.getBoard('12:medium').drops.length, 1);
  assert.equal(s.getBankroll('SOL').sessionPricedDrops, 1);
  assert.equal(s.getHealth().duplicateCount, 1);

  // Duplicate round id on a different board is still rejected.
  const r3 = s.recordDrop({ slot: 0, rows: 16, risk: 'high', roundId: 'round-1', attr: 'verified' });
  assert.equal(r3.duplicate, true);
  assert.equal(s.getBoard('16:high').totalDrops, 0);

  // Invalid round ids are dropped rather than persisted (never accepted as dedup keys).
  const r4 = s.recordDrop({ ...base, roundId: 'Bearer secret token' });
  assert.equal(r4.accepted, true);
  assert.equal(r4.drop.id, null);

  // Ring buffer bounded in memory and persistence keeps only recent ids.
  const small = store.create({
    storage: makeStorage(),
    now: clock,
    maxSeenMemory: 3,
    maxSeenPersisted: 2
  });
  for (const id of ['a', 'b', 'c', 'd']) {
    const res = small.recordDrop({ ...base, roundId: id });
    assert.equal(res.accepted, true);
  }
  assert.equal(small.getState().seenRoundIds.length, 3);
  assert.deepEqual(small.getState().seenRoundIds, ['b', 'c', 'd']);
  // Even after ID ring eviction, a retained observation blocks a replay.
  assert.equal(small.recordDrop({ ...base, roundId: 'a' }).duplicate, true);
  assert.equal(small.recordDrop({ ...base, roundId: 'd' }).duplicate, true);
});

test('multi-currency ledgers stay strictly segregated and never mix units', () => {
  const { store, math } = loadBundle();
  const clock = makeClock(1700003000000);
  const s = store.create({ storage: makeStorage(), now: clock });
  const below = slotBelow(math, 12, 'medium');
  const above = slotAtLeastOne(math, 12, 'medium');

  s.recordBalanceSnapshot('SOL', 10, 'api-balance');
  s.recordBalanceSnapshot('USDT', 500, 'api-balance');
  s.recordBalanceSnapshot('BTC', 0.5, 'api-balance');

  s.recordDrop({
    slot: above, rows: 12, risk: 'medium', roundId: 'cur-sol-1',
    stake: 0.5, payout: 1.2, cur: 'SOL', attr: 'verified'
  });
  // Numeric balance_type id 105 maps to USDT.
  s.recordDrop({
    slot: below, rows: 12, risk: 'medium', roundId: 'cur-usdt-1',
    stake: 100, payout: 0, balance_type: 105, attr: 'verified'
  });
  s.recordDrop({
    slot: below, rows: 16, risk: 'high', roundId: 'cur-btc-1',
    stake: 0.01, payout: 0, cur: 'BTC', attr: 'verified'
  });
  // Unpriced SOL drop does not fabricate monetary P&L.
  s.recordDrop({
    slot: below, rows: 12, risk: 'medium', roundId: 'cur-sol-unpriced',
    cur: 'SOL', attr: 'verified'
  });

  const sol = s.getBankroll('SOL');
  const usdt = s.getBankroll('USDT');
  const btc = s.getBankroll('BTC');
  assert.deepEqual(s.getCurrencies().sort(), ['BTC', 'SOL', 'USDT']);

  assert.equal(sol.sessionWagered, 0.5);
  assert.equal(sol.sessionReturned, 1.2);
  assert.ok(close(sol.sessionRealizedNet, 0.7, 1e-12));
  assert.equal(sol.sessionPricedDrops, 1);
  assert.equal(sol.sessionUnpricedDrops, 1);
  assert.equal(sol.avgStake, 0.5);
  assert.equal(sol.maxStake, 0.5);
  assert.deepEqual(sol.exposureByBoard['12:medium'], {
    wagered: 0.5, returned: 1.2, net: 0.7, drops: 2, pricedDrops: 1
  });

  assert.equal(usdt.sessionWagered, 100);
  assert.equal(usdt.sessionReturned, 0);
  assert.equal(usdt.sessionRealizedNet, -100);
  assert.equal(usdt.sessionPricedDrops, 1);
  assert.equal(usdt.sessionUnpricedDrops, 0);

  assert.equal(btc.sessionWagered, 0.01);
  assert.equal(btc.sessionRealizedNet, -0.01);
  assert.equal(btc.exposureByBoard['16:high'].drops, 1);
  // No currency ledger combines other currency numbers.
  assert.equal('BTC' in sol.exposureByBoard, false);
  assert.equal(sol.lifetimeWagered, 0.5);
  assert.equal(usdt.lifetimeWagered, 100);
  assert.equal(btc.lifetimeWagered, 0.01);

  const session = s.getCurrentSession();
  assert.equal(session.dropCount, 4);
  assert.deepEqual(session.boardsTouched.sort(), ['12:medium', '16:high']);
  assert.ok(close(session.byCurrency.SOL.wagered, 0.5, 1e-12));
  assert.equal(session.byCurrency.USDT.pricedDrops, 1);
});

test('reconciliation, unresolved discrepancies, manual adjustments and pure Plinko P&L', () => {
  const { store, math } = loadBundle();
  const clock = makeClock(1700004000000);
  const s = store.create({ storage: makeStorage(), now: clock });
  const below = slotBelow(math, 12, 'medium');
  const above = slotAtLeastOne(math, 12, 'medium');

  assert.deepEqual(s.reconcileCurrency('SOL'), {
    status: 'unverified', expectedBalance: null, observedBalance: null, discrepancy: null
  });

  const snap1 = s.recordBalanceSnapshot('SOL', 10, 'api-balance');
  assert.equal(snap1.currentBalance, 10);
  assert.equal(snap1.externalAdjustment, null);
  assert.deepEqual(snap1.reconciliation, {
    status: 'reconciled', expectedBalance: 10, observedBalance: 10, discrepancy: 0
  });
  let sol = s.getBankroll('SOL');
  assert.equal(sol.startingBalance, 10);
  assert.equal(sol.startingBalanceSource, 'api-balance');
  assert.equal(sol.currentBalance, 10);
  assert.equal(sol.currentBalanceSource, 'api-balance');
  assert.equal(sol.peakBalance, 10);
  assert.equal(sol.currentBankrollDrawdown, 0);
  assert.equal(sol.maxBankrollDrawdown, 0);
  assert.equal(sol.bankrollChangePct, 0);

  // Verified +1 SOL Plinko win (stake 1, payout 2).
  const drop = s.recordDrop({
    slot: above, rows: 12, risk: 'medium', roundId: 'rec-1',
    stake: 1, payout: 2, cur: 'SOL', attr: 'verified'
  });
  assert.equal(drop.accepted, true);
  sol = s.getBankroll('SOL');
  assert.equal(sol.sessionRealizedNet, 1);
  // No snapshot was supplied after the drop. There is nothing to compare.
  let rec = s.reconcileCurrency('SOL');
  assert.equal(rec.status, 'unverified');
  assert.equal(rec.expectedBalance, 11);
  assert.equal(rec.observedBalance, null);
  assert.equal(rec.discrepancy, null);

  // Snapshot matches expected Plinko balance: no external adjustment.
  const snap2 = s.recordBalanceSnapshot('SOL', 11, 'api-balance');
  assert.equal(snap2.externalAdjustment, null);
  assert.equal(snap2.reconciliation.status, 'reconciled');
  assert.equal(s.getBankroll('SOL').externalAdjustments.length, 0);

  // A discrepancy is not an adjustment.
  const snap3 = s.recordBalanceSnapshot('SOL', 14, 'api-balance');
  assert.equal(snap3.externalAdjustment, null);
  assert.equal(snap3.reconciliation.discrepancy, 3);
  assert.equal(snap3.reconciliation.status, 'discrepancy');
  sol = s.getBankroll('SOL');
  assert.equal(sol.sessionRealizedNet, 1);
  assert.equal(sol.lifetimeRealizedNet, 1);
  assert.equal(sol.externalAdjustments.length, 0);
  assert.equal(sol.peakBalance, 14);
  assert.equal(sol.bankrollChangePct, 40);

  // Classify the deposit. A later withdrawal changes expected, not observed.
  s.recordExternalAdjustment('SOL', 3, 'deposit');
  assert.equal(s.reconcileCurrency('SOL').status, 'reconciled');
  const adj = s.recordExternalAdjustment('SOL', -2, 'withdrawal', 'cash out');
  assert.equal(adj.kind, 'withdrawal');
  assert.equal(adj.delta, -2);
  sol = s.getBankroll('SOL');
  assert.equal(sol.currentBalance, 14);
  rec = s.reconcileCurrency('SOL');
  assert.equal(rec.status, 'discrepancy');
  assert.equal(rec.expectedBalance, 12);
  assert.equal(rec.observedBalance, 14);

  // Taxed balance +1 above expected using a tagged deposit context.
  const snap4 = s.recordBalanceSnapshot('BTC', 100, 'api-balance');
  assert.equal(snap4.reconciliation.status, 'reconciled');
  const snap5 = s.recordBalanceSnapshot('BTC', 105, 'api-balance', {
    kind: 'deposit', note: 'manual deposit', token: 'ignored'
  });
  assert.equal(snap5.externalAdjustment.kind, 'deposit');
  assert.equal(snap5.externalAdjustment.delta, 5);
  assert.equal(s.getBankroll('BTC').reconciliation.status, 'reconciled');

  // Operator starting balance is explicitly operator-declared and never confirmed current.
  const start = s.setOperatorStartingBalance('USDT', 100);
  assert.equal(start.startingBalance, 100);
  assert.equal(start.startingBalanceSource, 'operator-declared');
  assert.equal(start.currentBalance, null);
  assert.equal(start.currentBalanceSource, 'unverified');
  assert.equal(start.bankrollChangePct, null);
  assert.equal(s.reconcileCurrency('USDT').status, 'unverified');

  // Operator-declared snapshot does not auto-log unexplained adjustments.
  s.recordBalanceSnapshot('USDT', 100, 'operator-declared');
  s.recordDrop({
    slot: below, rows: 12, risk: 'medium', roundId: 'rec-usdt-1',
    stake: 10, payout: 0, cur: 'USDT', attr: 'verified'
  });
  s.recordBalanceSnapshot('USDT', 85, 'operator-declared');
  const usdtRec = s.reconcileCurrency('USDT');
  assert.equal(usdtRec.status, 'discrepancy');
  assert.equal(usdtRec.discrepancy, -5);
  assert.equal(s.getBankroll('USDT').externalAdjustments.length, 0);
});

test('non-blocking bankroll warnings report approaching and exceeded limits', () => {
  const { store, math } = loadBundle();
  const clock = makeClock(1700005000000);
  const s = store.create({ storage: makeStorage(), now: clock });
  const below = slotBelow(math, 12, 'medium');
  s.recordBalanceSnapshot('SOL', 1000, 'api-balance');
  const limits = s.setBankrollLimits('SOL', {
    sessionLossLimit: 100,
    drawdownLimit: 50,
    drawdownPctLimit: 5,
    approachRatio: 0.75
  });
  assert.deepEqual(limits, {
    sessionLossLimit: 100,
    drawdownLimit: 50,
    drawdownPctLimit: 5,
    approachRatio: 0.75
  });

  const r1 = s.recordDrop({
    slot: below, rows: 12, risk: 'medium', roundId: 'warn-1',
    stake: 80, payout: 0, cur: 'SOL', balAfter: 920, attr: 'verified'
  });
  assert.equal(r1.accepted, true);
  assert.equal(r1.drop.balAfter, 920);
  const byMetric1 = {};
  for (const w of r1.warnings) byMetric1[w.metric] = w;
  assert.equal(byMetric1.sessionLoss.severity, 'approaching');
  assert.equal(byMetric1.sessionLoss.current, 80);
  assert.equal(byMetric1.sessionLoss.limit, 100);
  assert.ok(byMetric1.sessionLoss.pct >= 75);
  assert.equal(byMetric1.drawdown.severity, 'exceeded');
  assert.equal(byMetric1.drawdown.current, 80);
  assert.equal(byMetric1.drawdown.limit, 50);
  assert.equal(byMetric1.drawdownPct.severity, 'exceeded');
  assert.ok(close(byMetric1.drawdownPct.current, 8, 1e-9));

  // Further loss exceeds session loss limit but is still recorded (non-blocking).
  const r2 = s.recordDrop({
    slot: below, rows: 12, risk: 'medium', roundId: 'warn-2',
    stake: 30, payout: 0, cur: 'SOL', balAfter: 890, attr: 'verified'
  });
  assert.equal(r2.accepted, true);
  assert.equal(r2.drop.seq, 2);
  const w2 = s.evaluateWarnings('SOL');
  const sessionWarning = w2.find(function (w) { return w.metric === 'sessionLoss'; });
  assert.equal(sessionWarning.severity, 'exceeded');
  assert.equal(sessionWarning.current, 110);
  assert.equal(sessionWarning.limit, 100);
  assert.ok(sessionWarning.pct >= 100);
  const sol = s.getBankroll('SOL');
  assert.equal(sol.currentBalance, 890);
  assert.equal(sol.currentBankrollDrawdown, 110);
  assert.equal(sol.maxBankrollDrawdown, 110);
  assert.equal(sol.reconciliation.status, 'reconciled');
  assert.deepEqual(s.evaluateWarnings('BTC'), []);
});

test('unknown balances remain null/unverified and are never estimated as confirmed', () => {
  const clock = makeClock(1700006000000);
  const { store, math } = loadBundle();
  const s = store.create({ storage: makeStorage(), now: clock });
  const below = slotBelow(math, 12, 'medium');
  s.recordDrop({
    slot: below, rows: 12, risk: 'medium', roundId: 'unknown-1', cur: 'SOL', attr: 'verified'
  });
  let sol = s.getBankroll('SOL');
  assert.equal(sol.startingBalance, null);
  assert.equal(sol.startingBalanceSource, 'unverified');
  assert.equal(sol.currentBalance, null);
  assert.equal(sol.currentBalanceSource, 'unverified');
  assert.equal(sol.peakBalance, null);
  assert.equal(sol.currentBankrollDrawdown, null);
  assert.equal(sol.maxBankrollDrawdown, null);
  assert.equal(sol.bankrollChangePct, null);
  assert.equal(sol.sessionUnpricedDrops, 1);
  assert.equal(sol.reconciliation.status, 'unverified');
  assert.deepEqual(sol.warnings, []);

  s.recordBalanceSnapshot('SOL', 50, 'unverified');
  sol = s.getBankroll('SOL');
  assert.equal(sol.currentBalance, null);
  assert.equal(sol.currentBalanceSource, 'unverified');
  assert.equal(sol.startingBalance, null);
  assert.equal(sol.bankrollChangePct, null);
  assert.equal(sol.reconciliation.status, 'unverified');

  s.setOperatorStartingBalance('SOL', 50);
  sol = s.getBankroll('SOL');
  assert.equal(sol.startingBalance, 50);
  assert.equal(sol.startingBalanceSource, 'operator-declared');
  assert.equal(sol.currentBalanceSource, 'unverified');
  assert.equal(sol.reconciliation.status, 'unverified');
  assert.equal(s.getBankroll('DOGE'), null);
});

test('health lifecycle, gaps, malformed drops, duplicates, and out-of-order tracking', () => {
  const { store, math } = loadBundle();
  const clock = makeClock(1700007000000);
  const s = store.create({ storage: makeStorage(), now: clock });
  const below = slotBelow(math, 12, 'medium');
  assert.equal(s.getHealthStatus(), 'listening');

  s.recordDrop({ slot: below, rows: 12, risk: 'medium', roundId: 'h1', attr: 'verified', ts: clock.now() });
  assert.equal(s.getHealthStatus(), 'live');
  clock.advance(61000);
  assert.equal(s.getHealthStatus(), 'idle');
  clock.advance(61000);
  assert.equal(s.getHealthStatus(), 'stalled');

  const gap = s.recordGap('missing result', '12:medium');
  assert.equal(gap.gapsTotal, 1);
  assert.equal(s.getHealthStatus(), 'gap-detected');
  assert.equal(s.getBoard('12:medium').gaps, 1);
  assert.equal(s.getCurrentSession().gaps, 1);

  s.recordDrop({ slot: below, rows: 12, risk: 'medium', roundId: 'h2', attr: 'verified', ts: clock.now() });
  assert.equal(s.getHealthStatus(), 'live');

  const malformed = s.recordDrop({ slot: 99, rows: 12, risk: 'medium', roundId: 'bad-slot' });
  assert.equal(malformed.accepted, false);
  assert.equal(malformed.malformed, true);
  assert.equal(s.getHealth().malformedCount, 1);
  assert.equal(s.getHealth().gapsTotal, 2);
  assert.equal(s.getBoard('12:medium').totalDrops, 2);

  const malformed2 = s.recordDrop({ slot: 1, rows: 40, risk: 'medium' });
  assert.equal(malformed2.malformed, true);
  assert.equal(s.getHealth().malformedCount, 2);

  // Out-of-order timestamp is accepted but counted.
  s.recordDrop({ slot: below, rows: 12, risk: 'medium', roundId: 'h3', attr: 'verified', ts: clock.now() + 5000 });
  s.recordDrop({ slot: below, rows: 12, risk: 'medium', roundId: 'h4', attr: 'verified', ts: clock.now() + 1000 });
  assert.equal(s.getHealth().outOfOrderCount, 1);

  // Duplicate.
  s.recordDrop({ slot: below, rows: 12, risk: 'medium', roundId: 'h4', attr: 'verified', ts: clock.now() });
  assert.equal(s.getHealth().duplicateCount, 1);

  assert.equal(s.setConnected(false), 'disconnected');
  assert.equal(s.setConnected(true), 'live');
});

test('persistence round-trip across simulated reload preserves state and continues sequences', () => {
  const { store, math } = loadBundle();
  const clock = makeClock(1700008000000);
  const storage = makeStorage();
  const s1 = store.create({ storage: storage, now: clock });
  const below = slotBelow(math, 12, 'medium');
  const above = slotAtLeastOne(math, 12, 'medium');

  s1.recordBalanceSnapshot('SOL', 100, 'api-balance');
  const d1 = s1.recordDrop({
    slot: below, rows: 12, risk: 'medium', roundId: 'p-1',
    stake: 1, payout: 0, cur: 'SOL', balAfter: 99, attr: 'verified',
    classification: { level: 'watch', windowSize: 50, pRaw: 0.005, pAdjusted: 0.025, observedRtp: 0.9, netUnits: -2 }
  });
  assert.equal(d1.approved, undefined);
  s1.recordDrop({
    slot: above, rows: 16, risk: 'high', roundId: 'p-2',
    stake: 2, payout: 5, cur: 'SOL', balAfter: 102, attr: 'partial'
  });
  s1.setBankrollLimits('SOL', { sessionLossLimit: 25, drawdownLimit: 20, drawdownPctLimit: 10 });
  s1.recordGap('stalled clone', '16:high');
  s1.setActiveBoard(16, 'high', 'auto');
  s1.startNewSession();
  s1.recordDrop({
    slot: slotBelow(math, 16, 'high'), rows: 16, risk: 'high', roundId: 'p-3',
    stake: 1, payout: 0, cur: 'SOL', balAfter: 101, attr: 'verified'
  });

  const before = s1.getState();
  const s2 = store.create({ storage: storage, now: clock });
  const after = s2.getState();
  assert.deepEqual(after, before);
  assert.equal(s2.getActiveBoard().key, '16:high');
  assert.equal(s2.getSessions().length, 1);
  assert.equal(s2.getSessions()[0].dropCount, 2);
  assert.equal(s2.getCurrentSession().dropCount, 1);
  assert.equal(s2.getBankroll('SOL').currentBalance, 101);
  assert.equal(s2.getBoard('12:medium').totalDrops, 1);
  assert.equal(s2.getBoard('16:high').totalDrops, 2);

  // Continue recording after reload: per-board seq continues monotonically.
  const next = s2.recordDrop({
    slot: slotBelow(math, 16, 'high'), rows: 16, risk: 'high', roundId: 'p-4',
    attr: 'verified'
  });
  assert.equal(next.accepted, true);
  assert.equal(next.drop.seq, 3);
  assert.equal(s2.getBoard('16:high').totalDrops, 3);

  // Fresh default singleton in vm (no localStorage) falls back to memory safely.
  const { store: bare } = loadBundle();
  const mem = bare.create({ now: clock });
  assert.equal(mem.recordDrop({ slot: 1, rows: 12, risk: 'medium', attr: 'manual' }).accepted, true);
});

test('quota-exceeded storage gracefully compacts oldest drops while preserving exact rollups', () => {
  const { store, math } = loadBundle();
  const clock = makeClock(1700009000000);
  const baseStorage = makeStorage();
  const probe = store.create({ storage: baseStorage, now: clock, maxDropsMemory: 60, maxDropsPersisted: 60 });
  const freshExportLen = probe.exportJson().length;
  const quotaLimit = freshExportLen + 2500;
  const quotaStorage = makeQuotaStorage(quotaLimit);
  const s = store.create({
    storage: quotaStorage,
    now: clock,
    maxDropsMemory: 60,
    maxDropsPersisted: 60
  });
  const rows = 8;
  const risk = 'low';
  const key = '8:low';
  const below = slotBelow(math, rows, risk);
  const above = slotAtLeastOne(math, rows, risk);
  const slots = [];
  for (let i = 0; i < 30; i++) {
    const slot = i % 3 === 0 ? above : below;
    slots.push(slot);
    const res = s.recordDrop({
      slot: slot, rows: rows, risk: risk, roundId: 'quota-' + i,
      stake: 1, payout: i % 3 === 0 ? 3 : 0, cur: 'SOL', attr: 'verified'
    });
    assert.equal(res.accepted, true);
  }
  // Storage was compacted rather than throwing.
  const raw = quotaStorage.getItem('duel_plinko_observatory_v2');
  assert.ok(typeof raw === 'string' && raw.length <= quotaLimit);
  const persisted = JSON.parse(raw);
  const persistedBoard = persisted.boards[key];
  assert.equal(persistedBoard.totalDrops, 30);
  assert.equal(persistedBoard.archive.count + persistedBoard.drops.length, 30);
  assert.ok(persistedBoard.archive.count > 0);
  assert.ok(persistedBoard.drops.length < 30);

  const live = s.getBoard(key);
  assert.equal(live.totalDrops, 30);
  assert.equal(live.drops.length, 30, 'quota should compact the saved copy, not discard live detail');
  const expected = referenceLifetime(math, rows, risk, slots);
  assertLifetimeMatches(live.lifetime, expected);

  const reloaded = store.create({
    storage: quotaStorage,
    now: clock,
    maxDropsMemory: 60,
    maxDropsPersisted: 60
  });
  const rb = reloaded.getBoard(key);
  assert.equal(rb.totalDrops, 30);
  assertLifetimeMatches(rb.lifetime, expected);
});

test('export/import supports replace, idempotent merge, disjoint merge, and atomic invalid rejection', () => {
  const { store, math } = loadBundle();
  const clock = makeClock(1700010000000);
  const storage1 = makeStorage();
  const s1 = store.create({ storage: storage1, now: clock });
  const below = slotBelow(math, 12, 'medium');
  const above = slotAtLeastOne(math, 12, 'medium');
  s1.recordBalanceSnapshot('SOL', 100, 'api-balance');
  s1.recordDrop({
    slot: below, rows: 12, risk: 'medium', roundId: 'imp-1',
    stake: 1, payout: 0, cur: 'SOL', balAfter: 99, attr: 'verified'
  });
  s1.recordDrop({
    slot: above, rows: 12, risk: 'medium', roundId: 'imp-2',
    stake: 1, payout: 2, cur: 'SOL', balAfter: 100, attr: 'verified',
    classification: { level: 'rare', windowSize: 25, pRaw: 0.0004, pAdjusted: 0.002, observedRtp: 1.1, netUnits: 0.5 }
  });
  s1.setBankrollLimits('SOL', { sessionLossLimit: 50, drawdownLimit: 40, drawdownPctLimit: 10 });
  s1.setActiveBoard(16, 'high', 'manual');
  s1.startNewSession();
  s1.recordDrop({
    slot: slotAtLeastOne(math, 16, 'high'), rows: 16, risk: 'high', roundId: 'imp-3',
    stake: 0.5, payout: 1.5, cur: 'SOL', attr: 'verified'
  });

  const exported = s1.exportJson();
  const parsed = JSON.parse(exported);
  assert.equal(parsed.version, 2);
  assert.equal(parsed.metadata.schemaVersion, 2);
  assert.equal(parsed.metadata.boardCount, 27);
  assert.equal(parsed.metadata.totalDrops, 3);
  assert.equal(parsed.metadata.currencyCount, 1);
  assert.ok(parsed.metadata.exportedAt > 0);

  // Replace into a fresh store.
  const storage2 = makeStorage();
  const s2 = store.create({ storage: storage2, now: clock });
  const rep = s2.importJson(exported, 'replace');
  assert.equal(rep.imported, true);
  assert.equal(rep.mode, 'replace');
  assert.equal(rep.totalDrops, 3);
  assert.deepEqual(s2.getBoard('12:medium').lifetime, s1.getBoard('12:medium').lifetime);
  assert.deepEqual(s2.getBoard('12:medium').anomalies, s1.getBoard('12:medium').anomalies);
  assert.equal(s2.getBoard('16:high').totalDrops, 1);
  assert.equal(s2.getActiveBoard().key, '16:high');
  assert.equal(s2.getBankroll('SOL').sessionRealizedNet, s1.getBankroll('SOL').sessionRealizedNet);
  assert.deepEqual(s2.getBankroll('SOL').limits, s1.getBankroll('SOL').limits);
  assert.equal(s2.getSessions().length, 1);

  // Merge is idempotent when histories overlap.
  const s3 = store.create({ storage: makeStorage(), now: clock });
  const m1 = s3.importJson(exported, 'merge');
  assert.equal(m1.imported, true);
  assert.equal(m1.mode, 'merge');
  assert.equal(m1.totalDrops, 3);
  const stateAfterFirst = s3.getState();
  const m2 = s3.importJson(exported, 'merge');
  assert.equal(m2.dropsAdded, 0);
  assert.equal(m2.totalDrops, 3);
  const stateAfterSecond = s3.getState();
  assert.deepEqual(stateAfterSecond.boards['12:medium'].drops, stateAfterFirst.boards['12:medium'].drops);
  assert.equal(stateAfterSecond.boards['12:medium'].totalDrops, 2);
  assert.equal(stateAfterSecond.bankroll.SOL.lifetimeWagered, stateAfterFirst.bankroll.SOL.lifetimeWagered);
  assert.equal(stateAfterSecond.bankroll.SOL.sessionPricedDrops, stateAfterFirst.bankroll.SOL.sessionPricedDrops);

  // Merge disjoint store: only new roundIds are appended.
  const s4 = store.create({ storage: makeStorage(), now: clock });
  s4.recordDrop({
    slot: below, rows: 12, risk: 'medium', roundId: 'imp-1',
    stake: 1, payout: 0, cur: 'SOL', attr: 'verified'
  });
  s4.recordDrop({
    slot: below, rows: 12, risk: 'medium', roundId: 'imp-new',
    stake: 1, payout: 1, cur: 'SOL', attr: 'verified'
  });
  const exported4 = s4.exportJson();
  const conflict = JSON.parse(exported4);
  conflict.boards['12:medium'].drops[0].slot = above;
  assert.throws(() => s3.importJson(JSON.stringify(conflict), 'merge'), /Slot history contradicts/);
  conflict.boards['12:medium'].slotLog = String.fromCharCode(65+above) + conflict.boards['12:medium'].slotLog.slice(1);
  assert.throws(() => s3.importJson(JSON.stringify(conflict), 'merge'), /Conflicting round ID/);
  assert.deepEqual(s3.getState(), stateAfterSecond);
  const beforeDrops = s3.getBoard('12:medium').totalDrops;
  const beforeLedger = s3.getBankroll('SOL');
  const m3 = s3.importJson(exported4, 'merge');
  assert.equal(m3.dropsAdded, 1);
  assert.equal(s3.getBoard('12:medium').totalDrops, beforeDrops + 1);
  const ids = s3.getBoard('12:medium').drops.map(function (d) { return d.id; });
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.includes('imp-new'));
  // Only the newly added drop's monetary effect is applied (duplicate imp-1 is ignored).
  const afterLedger = s3.getBankroll('SOL');
  assert.equal(afterLedger.lifetimePricedDrops, beforeLedger.lifetimePricedDrops + 1);
  assert.equal(afterLedger.lifetimeWagered, beforeLedger.lifetimeWagered + 1);
  assert.equal(afterLedger.lifetimeReturned, beforeLedger.lifetimeReturned + 1);
  assert.ok(close(afterLedger.lifetimeRealizedNet, beforeLedger.lifetimeRealizedNet, 1e-12));
  const copy3 = store.create({storage: makeStorage(), now: clock});
  copy3.importJson(s3.exportJson(),'replace');
  assert.deepEqual(copy3.getBankroll('SOL'), afterLedger);

  // Invalid imports fail atomically without corrupting state or storage.
  const snapshotBefore = s2.getState();
  const storageBefore = storage2.getItem('duel_plinko_observatory_v2');
  const badInputs = [
    '{not json',
    JSON.stringify({ version: 1, boards: {} }),
    JSON.stringify({ version: 2, boards: { bogus: {} } }),
    JSON.stringify({
      ...parsed,
      boards: {
        ...parsed.boards,
        '12:medium': {
          ...parsed.boards['12:medium'],
          drops: [{ ...parsed.boards['12:medium'].drops[0], slot: 99 }]
        }
      }
    }),
    JSON.stringify({
      ...parsed,
      boards: {
        ...parsed.boards,
        '12:medium': {
          ...parsed.boards['12:medium'],
          archive: { slotCounts: 'nope' }
        }
      }
    }),
    JSON.stringify({ ...parsed, bankroll: { SOL: { lifetimeWagered: 'lots' } } })
  ];
  for (const bad of badInputs) {
    assert.throws(function () { s2.importJson(bad, 'replace'); }, function (err) {
      return err && err.name === 'PlinkoStoreError' && err.code === 'INVALID_IMPORT';
    });
    assert.deepEqual(s2.getState(), snapshotBefore);
    assert.equal(storage2.getItem('duel_plinko_observatory_v2'), storageBefore);
  }
  assert.throws(function () { s2.importJson(exported, 'bogus-mode'); }, /INVALID|Unsupported/i);
  assert.deepEqual(s2.getState(), snapshotBefore);
});

test('resetBoard affects only one board; new session archives and resets session fields; deleteAll wipes', () => {
  const { store, math } = loadBundle();
  const clock = makeClock(1700011000000);
  const storage = makeStorage();
  const s = store.create({ storage: storage, now: clock, maxSessions: 3 });
  const below = slotBelow(math, 12, 'medium');
  const above = slotAtLeastOne(math, 12, 'medium');
  s.recordBalanceSnapshot('SOL', 100, 'api-balance');
  s.recordDrop({
    slot: below, rows: 12, risk: 'medium', roundId: 'rs-1',
    stake: 5, payout: 0, cur: 'SOL', attr: 'verified'
  });
  s.recordDrop({
    slot: above, rows: 16, risk: 'high', roundId: 'rs-2',
    stake: 2, payout: 4, cur: 'SOL', attr: 'verified'
  });
  s.startNewSession();
  s.recordDrop({
    slot: below, rows: 12, risk: 'medium', roundId: 'rs-3',
    stake: 1, payout: 0, cur: 'SOL', attr: 'verified'
  });

  // Reset one board only.
  assert.equal(s.resetBoard('12:medium'), true);
  assert.equal(s.getBoard('12:medium').totalDrops, 0);
  assert.equal(s.getBoard('12:medium').drops.length, 0);
  assert.equal(s.getBoard('12:medium').archive.count, 0);
  assert.equal(s.getBoard('16:high').totalDrops, 1);
  assert.equal(s.getBankroll('SOL').lifetimePricedDrops, 3);
  assert.equal(s.resetBoard('99:low'), false);

  clientCheckSessionAssertions(s, clock);

  // Sessions bound at maxSessions.
  for (let i = 0; i < 5; i++) s.startNewSession();
  assert.equal(s.getSessions().length, 3);
  assert.equal(store.create({}).getOptions().maxSessions, 100);

  // deleteAll wipes state and removes the persisted key.
  assert.ok(storage.getItem('duel_plinko_observatory_v2'));
  s.deleteAll();
  const wiped = s.getState();
  assert.equal(wiped.sessions.length, 0);
  assert.equal(wiped.currentSession.dropCount, 0);
  assert.equal(Object.keys(wiped.bankroll).length, 0);
  for (const key of s.allBoardKeys()) {
    assert.equal(wiped.boards[key].totalDrops, 0);
    assert.equal(wiped.boards[key].drops.length, 0);
    assert.equal(wiped.boards[key].archive.count, 0);
  }
  assert.equal(storage.getItem('duel_plinko_observatory_v2'), null);
});

function clientCheckSessionAssertions(s, clock) {
  const current = s.getCurrentSession();
  assert.equal(current.dropCount, 1);
  assert.deepEqual(current.boardsTouched, ['12:medium']);
  assert.equal(s.getSessions().length, 1);
  const archived = s.getSessions()[0];
  assert.equal(archived.dropCount, 2);
  assert.deepEqual(archived.boardsTouched.sort(), ['12:medium', '16:high']);
  assert.ok(archived.endedAt >= archived.startedAt);
  assert.notEqual(archived.id, current.id);
  // Lifetime counters preserved across sessions while session counters reset.
  const sol = s.getBankroll('SOL');
  assert.equal(sol.lifetimePricedDrops, 3);
  assert.equal(sol.sessionPricedDrops, 1);
  assert.equal(sol.lifetimeRealizedNet, -5 + 2 + -1);
  assert.equal(sol.sessionRealizedNet, -1);
  assert.equal(sol.startingBalance, null);
  assert.equal(sol.startingBalanceSource, 'unverified');
  assert.equal(sol.currentBalance, null);
}

test('legacy v1 DOM snapshot migrates live observations without fabricating missing drops', () => {
  const { store, math } = loadBundle();
  const clock = makeClock(1700012000000);
  const s = store.create({ storage: makeStorage(), now: clock });
  const windowCounts = new Array(13).fill(0);
  windowCounts[4] = 10;
  windowCounts[5] = 15;
  windowCounts[6] = 25;
  const snapshot = {
    rows: 12,
    risk: 'medium',
    threshold: 0.001,
    drops: 120,
    recent: [4, 5, 6, 5, 4],
    windowCounts: windowCounts,
    alerts: [
      { drop: 100, level: 'rare', p: 0.0004, threshold: 0.001 },
      { drop: 112, level: 'watch', p: 0.004, threshold: 0.001, ts: 1699999999000 }
    ],
    token: 'legacy-secret-token',
    cookie: 'legacy-cookie',
    email: 'legacy@example.com'
  };
  const result = s.migrateFromLegacyDom(snapshot);
  assert.equal(result.migrated, true);
  assert.equal(result.boardKey, '12:medium');
  assert.equal(result.dropsImported, 5);
  assert.equal(result.legacyDrops, 120);
  assert.equal(result.archivedPreWindow, 115);
  assert.equal(result.alertsImported, 2);
  assert.equal(result.attribution, 'migrated');

  const board = s.getBoard('12:medium');
  assert.equal(board.totalDrops, 120);
  assert.equal(board.drops.length, 5);
  assert.equal(board.clockLog, '', 'no times inferred from untimed DOM rows');
  assert.deepEqual(board.drops.map(function (d) { return d.slot; }), [4, 5, 6, 5, 4]);
  assert.deepEqual(board.drops.map(function (d) { return d.seq; }), [116, 117, 118, 119, 120]);
  assert.ok(board.drops.every(function (d) { return d.attr === 'migrated'; }));
  assert.ok(board.drops.every(function (d) { return d.verifiedMoney === false; }));
  assert.equal(board.archive.count, 115);
  assert.deepEqual(board.archive.slotCounts, new Array(13).fill(0));
  assert.equal(board.archive.sumModeledMult, 0);
  assert.equal(board.attribution, 'migrated');
  assert.ok(board.migratedFromV1);
  assert.equal(board.migratedFromV1.legacyDrops, 120);
  assert.equal(board.migratedFromV1.recentCount, 5);
  assert.equal(board.migratedFromV1.preWindowUnobserved, 115);
  assert.equal(board.migratedFromV1.threshold, 0.001);
  assert.deepEqual(board.migratedFromV1.windowCounts, windowCounts);
  assert.equal(board.migratedFromV1.alertsCount, 2);

  // Lifetime modeled sums cover only observed visible drops (no fabricated history).
  const expectedVisible = referenceLifetime(math, 12, 'medium', [4, 5, 6, 5, 4]);
  assert.equal(board.lifetime.count, 120);
  assert.ok(close(board.lifetime.sumModeledMult, expectedVisible.sumModeledMult, 1e-12));
  assert.deepEqual(board.lifetime.slotCounts, expectedVisible.slotCounts);

  // Alerts preserved as imported anomalies.
  assert.equal(board.anomalies.length, 2);
  const levels = board.anomalies.map(function (a) { return a.level; }).sort();
  assert.deepEqual(levels, ['rare', 'watch']);
  const rare = board.anomalies.find(function (a) { return a.level === 'rare'; });
  assert.equal(rare.dropSeq, 100);
  assert.equal(rare.pRaw, 0.0004);
  assert.equal(rare.boardKey, '12:medium');

  // Migration is not counted as current-session live drops and re-running does not double count.
  assert.equal(s.getCurrentSession().dropCount, 0);
  const again = s.migrateFromLegacyDom(snapshot);
  assert.equal(again.migrated, false);
  assert.equal(again.reason, 'board-already-populated');
  assert.equal(s.getBoard('12:medium').totalDrops, 120);

  // Subsequent live observation continues sequence cleanly.
  const next = s.recordDrop({
    slot: 5, rows: 12, risk: 'medium', roundId: 'after-mig', attr: 'verified'
  });
  assert.equal(next.accepted, true);
  assert.equal(next.drop.seq, 121);
  assert.equal(s.getBoard('12:medium').totalDrops, 121);

  // Chip-text recent parsing and invalid snapshot handling.
  const s2 = store.create({ storage: makeStorage(), now: clock });
  const r2 = s2.migrateFromLegacyDom({
    rows: 8, risk: 'low', drops: 60,
    recent: ['#60 S5', '#59 S6', 'Slot: 3', { slot: 4 }]
  });
  assert.equal(r2.migrated, true);
  assert.equal(r2.dropsImported, 4);
  assert.deepEqual(s2.getBoard('8:low').drops.map(function (d) { return d.slot; }), [5, 6, 3, 4]);
  assert.equal(s2.migrateFromLegacyDom(null).migrated, false);
  assert.equal(s2.migrateFromLegacyDom({ rows: 99, risk: 'low' }).migrated, false);
});

test('privacy sanitizer strips secrets from state, storage, export, notes, and imports', () => {
  const { store, math } = loadBundle();
  const clock = makeClock(1700013000000);
  const storage = makeStorage();
  const s = store.create({ storage: storage, now: clock });
  const slot = slotBelow(math, 12, 'medium');

  s.recordDrop({
    slot: slot, rows: 12, risk: 'medium', roundId: 'safe-round-1',
    stake: 1, payout: 2, cur: 'SOL', attr: 'verified',
    token: 'SECRET_TOKEN_VALUE',
    cookie: 'SESSION_COOKIE_VALUE',
    authorization: 'Bearer SECRET_BEARER',
    server_seed: 'SEED_VALUE_XYZ',
    client_seed: 'CLIENT_SEED_ABC',
    email: 'user@example.com',
    user_id: 'UID-12345',
    password: 'PASSWORD_VALUE',
    headers: { cookie: 'SESSION_COOKIE_VALUE', authorization: 'Bearer SECRET_BEARER' },
    account: { id: 'UID-12345', email: 'user@example.com', balance: 999 },
    rawUrl: 'https://duel.com/api/v2/user?token=abc',
    rawRequest: { body: 'SECRET_TOKEN_VALUE' }
  });

  s.recordBalanceSnapshot('SOL', 10, 'api-balance', {
    token: 'SECRET_TOKEN_VALUE',
    cookie: 'SESSION_COOKIE_VALUE',
    email: 'user@example.com',
    note: 'contact user@example.com or https://duel.com/acct?token=abc token=SECRET_TOKEN_VALUE'
  });
  s.recordExternalAdjustment('SOL', 1, 'bonus', 'Bearer SECRET_BEARER for user@example.com');

  // Legacy migration snapshot with extra secret fields and alert payloads.
  const s2 = store.create({ storage: makeStorage(), now: clock });
  s2.migrateFromLegacyDom({
    rows: 12, risk: 'medium', drops: 60, recent: [1, 2],
    alerts: [{
      drop: 55, level: 'watch', p: 0.004,
      token: 'SECRET_TOKEN_VALUE', cookie: 'SESSION_COOKIE_VALUE',
      email: 'user@example.com', headers: { authorization: 'Bearer SECRET_BEARER' }
    }],
    authorization: 'Bearer SECRET_BEARER'
  });

  // Import containing unknown secret-like keys strips them.
  const exportForImport = JSON.parse(s.exportJson());
  exportForImport.token = 'SECRET_TOKEN_VALUE';
  exportForImport.cookie = 'SESSION_COOKIE_VALUE';
  exportForImport.boards['12:medium'].drops[0].server_seed = 'SEED_VALUE_XYZ';
  exportForImport.boards['12:medium'].drops[0].email = 'user@example.com';
  exportForImport.bankroll.SOL.authorization = 'Bearer SECRET_BEARER';
  exportForImport.bankroll.SOL.user_id = 'UID-12345';
  const s3 = store.create({ storage: makeStorage(), now: clock });
  s3.importJson(JSON.stringify(exportForImport), 'replace');

  const forbiddenValues = [
    'SECRET_TOKEN_VALUE', 'SESSION_COOKIE_VALUE', 'SECRET_BEARER',
    'SEED_VALUE_XYZ', 'CLIENT_SEED_ABC', 'UID-12345', 'user@example.com',
    'PASSWORD_VALUE', 'https://duel.com/api/v2/user?token=abc', 'rawRequest'
  ];
  const forbiddenKeys = [
    '"token"', '"cookie"', '"authorization"', '"server_seed"',
    '"email"', '"user_id"', '"headers"', '"account"', '"password"', '"rawUrl"'
  ];
  const storageRaw = storage.getItem('duel_plinko_observatory_v2');
  const exportRaw = s.exportJson();
  const stateRaw = JSON.stringify(s.getState());
  const bankrollRaw = JSON.stringify(s.getBankroll('SOL'));
  const legacyStateRaw = JSON.stringify(s2.getState());
  const importStateRaw = JSON.stringify(s3.getState());
  const importExportRaw = s3.exportJson();
  for (const text of [storageRaw, exportRaw, stateRaw, bankrollRaw, legacyStateRaw, importStateRaw, importExportRaw]) {
    for (const secret of forbiddenValues) assert.equal(text.includes(secret), false, 'leaked value: ' + secret);
    for (const key of forbiddenKeys) assert.equal(text.includes(key), false, 'leaked key: ' + key);
  }
  // The safe allowlisted fields still work.
  assert.equal(s.getBoard('12:medium').drops[0].id, 'safe-round-1');
  assert.equal(s.getBoard('12:medium').drops[0].verifiedMoney, true);
  assert.ok(s.getBankroll('SOL').externalAdjustments[0].note.includes('[redacted'));
  assert.equal(s2.getBoard('12:medium').anomalies.length, 1);
  assert.equal(s3.getBoard('12:medium').drops.length, 1);
});

test('anomaly crossings are deduplicated by transition and track subsequent +10/+25/+50 performance', () => {
  const { store, math } = loadBundle();
  const clock = makeClock(1700014000000);
  const s = store.create({ storage: makeStorage(), now: clock, maxAnomalies: 100 });
  const rows = 12;
  const risk = 'medium';
  const key = '12:medium';
  const mults = math.board(rows, risk).multipliers;
  const below = slotBelow(math, rows, risk);
  const above = slotAtLeastOne(math, rows, risk);
  const slots = [below];
  for (let i = 1; i < 51; i++) slots.push(i % 5 === 0 ? above : below);

  // First drop enters watch.
  const d1 = s.recordDrop({
    slot: slots[0], rows: rows, risk: risk, roundId: 'an-1', attr: 'verified',
    classification: {
      level: 'watch', windowSize: 50, pRaw: 0.008, pAdjusted: 0.04,
      observedRtp: 0.7, netUnits: -15, assumptions: 'retrospective synthetic'
    }
  });
  assert.equal(d1.newAnomalies.length, 1);
  const firstId = d1.newAnomalies[0].id;
  assert.equal(d1.newAnomalies[0].level, 'watch');
  assert.equal(d1.newAnomalies[0].dropSeq, 1);
  assert.equal(d1.newAnomalies[0].boardKey, key);
  assert.equal(d1.newAnomalies[0].subsequent.count, 0);

  // Repeating same level does not spam anomalies.
  const d2 = s.recordDrop({
    slot: slots[1], rows: rows, risk: risk, roundId: 'an-2', attr: 'verified',
    classification: { level: 'watch', windowSize: 50, pRaw: 0.009 }
  });
  assert.equal(d2.newAnomalies.length, 0);
  assert.equal(s.getBoard(key).lastLevel['50'], 'watch');

  // Returning to normal then escalating creates a new crossing.
  const d3 = s.recordDrop({
    slot: slots[2], rows: rows, risk: risk, roundId: 'an-3', attr: 'verified',
    classification: { level: 'normal', windowSize: 50, pRaw: 0.4 }
  });
  assert.equal(d3.newAnomalies.length, 0);
  assert.equal(s.getBoard(key).lastLevel['50'], 'normal');
  const d4 = s.recordDrop({
    slot: slots[3], rows: rows, risk: risk, roundId: 'an-4', attr: 'verified',
    classification: { level: 'rare', windowSize: 50, pRaw: 0.0005, pAdjusted: 0.0025 }
  });
  assert.equal(d4.newAnomalies.length, 1);
  assert.equal(d4.newAnomalies[0].level, 'rare');
  assert.notEqual(d4.newAnomalies[0].id, firstId);

  // Record remaining drops through total 51.
  for (let i = 4; i < 51; i++) {
    const res = s.recordDrop({
      slot: slots[i], rows: rows, risk: risk, roundId: 'an-' + (i + 1), attr: 'verified'
    });
    assert.equal(res.accepted, true);
  }
  const board = s.getBoard(key);
  const anomaly = board.anomalies.find(function (a) { return a.id === firstId; });
  assert.ok(anomaly);
  assert.equal(anomaly.subsequent.count, 50);
  const sumRange = function (startIdx, count) {
    let sum = 0;
    for (let i = startIdx; i < startIdx + count; i++) sum += mults[slots[i]];
    return sum;
  };
  const sum10 = sumRange(1, 10);
  const sum25 = sumRange(1, 25);
  const sum50 = sumRange(1, 50);
  assert.ok(close(anomaly.subsequent.after10.rtp, sum10 / 10, 1e-12));
  assert.ok(close(anomaly.subsequent.after10.netUnits, sum10 - 10, 1e-12));
  assert.equal(anomaly.subsequent.after10.drops, 10);
  assert.ok(close(anomaly.subsequent.after25.rtp, sum25 / 25, 1e-12));
  assert.ok(close(anomaly.subsequent.after25.netUnits, sum25 - 25, 1e-12));
  assert.ok(close(anomaly.subsequent.after50.rtp, sum50 / 50, 1e-12));
  assert.ok(close(anomaly.subsequent.after50.netUnits, sum50 - 50, 1e-12));

  // Anomaly retention cap is bounded and newest-first.
  const bounded = store.create({ storage: makeStorage(), now: clock, maxAnomalies: 2 });
  const levels = ['watch', 'normal', 'rare', 'normal', 'extreme'];
  for (let i = 0; i < levels.length; i++) {
    bounded.recordDrop({
      slot: below, rows: rows, risk: risk, roundId: 'cap-an-' + i, attr: 'verified',
      classification: { level: levels[i], windowSize: 50, pRaw: 0.005 }
    });
  }
  const b = bounded.getBoard(key);
  assert.equal(b.anomalies.length, 2);
  assert.equal(b.anomalies[0].level, 'extreme');
  assert.equal(b.anomalies[1].level, 'rare');
});

test('works without supplied math library and honors injected math override', () => {
  const { math } = loadBundle();
  const storeAlone = loadStoreAlone();
  const clock = makeClock(1700015000000);
  const s = storeAlone.create({ storage: makeStorage(), now: clock });
  const rows = 14;
  const risk = 'high';
  const slots = [2, 5, 7, 9, 12];
  for (let i = 0; i < slots.length; i++) {
    s.recordDrop({ slot: slots[i], rows: rows, risk: risk, attr: 'manual' });
  }
  const expectedFallback = referenceLifetime(math, rows, risk, slots);
  assertLifetimeMatches(s.getBoard('14:high').lifetime, expectedFallback, 1e-12);

  // Injected math override is used for modeled multipliers.
  const customMath = {
    board: function (r, rk) {
      return { rows: r, risk: rk, multipliers: new Array(r + 1).fill(1.25) };
    }
  };
  const custom = storeAlone.create({ storage: makeStorage(), now: clock, math: customMath });
  custom.recordDrop({ slot: 3, rows: 8, risk: 'low', attr: 'manual' });
  const customBoard = custom.getBoard('8:low');
  assert.ok(close(customBoard.lifetime.sumModeledMult, 1.25, 1e-12));
  assert.ok(close(customBoard.lifetime.sumPublishedMult, 1.25 * 0.999, 1e-12));
  assert.ok(close(customBoard.lifetime.endNetUnits, 0.25, 1e-12));
  assert.equal(customBoard.lifetime.maxLossStreak, 0);

  // Default singleton configure swaps storage and math cleanly.
  const storage = makeStorage();
  storeAlone.configure({ storage: storage, now: clock });
  const res = storeAlone.recordDrop({ slot: 3, rows: 8, risk: 'low', roundId: 'singleton-1', attr: 'verified' });
  assert.equal(res.accepted, true);
  const saved = JSON.parse(storage.getItem('duel_plinko_observatory_v2'));
  assert.equal(saved.version, 2);
  assert.equal(saved.boards['8:low'].totalDrops, 1);
});

test('drop record uses allowlisted fields and marks verifiedMoney only with complete monetary data', () => {
  const { store, math } = loadBundle();
  const clock = makeClock(1700016000000);
  const s = store.create({ storage: makeStorage(), now: clock });
  const slot = slotBelow(math, 12, 'medium');
  const extra = {
    slot: slot, rows: 12, risk: 'medium', roundId: 'drop-shape-1',
    ts: 1700016000123, stake: 0.25, payout: 0.5, mult: 2,
    currency: 109, balAfter: 1.75, attribution: 'verified',
    junk: 'should-not-persist', secret: 'no'
  };
  const res = s.recordDrop(extra);
  assert.equal(res.accepted, true);
  const drop = res.drop;
  assert.deepEqual(Object.keys(drop).sort(), [
    'attr', 'balAfter', 'cur', 'id', 'mult', 'payout', 'risk', 'rows',
    'seq', 'sessionId', 'slot', 'stake', 'ts', 'verifiedMoney'
  ]);
  assert.equal(drop.id, 'drop-shape-1');
  assert.equal(drop.cur, 'SOL');
  assert.equal(drop.stake, 0.25);
  assert.equal(drop.payout, 0.5);
  assert.equal(drop.mult, 2);
  assert.equal(drop.balAfter, 1.75);
  assert.equal(drop.verifiedMoney, true);
  assert.equal(drop.attr, 'verified');
  assert.equal(drop.ts, 1700016000123);
  assert.equal('junk' in drop, false);
  assert.equal('secret' in drop, false);

  // Incomplete money is stored but NOT marked verified.
  const partial = s.recordDrop({
    slot: slot, rows: 12, risk: 'medium', roundId: 'drop-shape-2',
    stake: 1, cur: 'SOL', attr: 'partial'
  });
  assert.equal(partial.drop.verifiedMoney, false);
  assert.equal(partial.drop.payout, null);
  assert.equal(s.getBankroll('SOL').sessionPricedDrops, 1);
  assert.equal(s.getBankroll('SOL').sessionUnpricedDrops, 1);

  // Negative / non-finite monetary values become null rather than corrupting state.
  const bad = s.recordDrop({
    slot: slot, rows: 12, risk: 'medium', roundId: 'drop-shape-3',
    stake: -5, payout: Infinity, mult: NaN, cur: 'SOL', attr: 'manual'
  });
  assert.equal(bad.accepted, true);
  assert.equal(bad.drop.stake, null);
  assert.equal(bad.drop.payout, null);
  assert.equal(bad.drop.mult, null);
  assert.equal(bad.drop.verifiedMoney, false);

  // Exact decimal strings are also valid wire amounts.
  const str = s.recordDrop({
    slot: slot, rows: 12, risk: 'medium', roundId: 'drop-shape-4',
    stake: '2', payout: '3', cur: 'SOL'
  });
  assert.equal(str.drop.verifiedMoney, true);
  assert.equal(str.drop.stake, 2);
  assert.equal(str.drop.payout, 3);
});

test('exact monetary amounts and no backsolving opening balances', () => {
  const { store, math } = loadBundle();
  const clock = makeClock(1700017000000);
  const s = store.create({ storage: makeStorage(), now: clock, maxDropsMemory: 2, maxDropsPersisted: 2 });
  const slot = slotBelow(math, 12, 'medium');

  // First post-drop snapshot gives no verified starting balance.
  const d0 = s.recordDrop({
    slot: slot, rows: 12, risk: 'medium', roundId: 'money-0',
    stake: 0.1, payout: 0.3, cur: 'SOL', balAfter: 1.2, attr: 'verified'
  });
  assert.equal(d0.accepted, true);
  let sol = s.getBankroll('SOL');
  assert.ok(close(sol.sessionRealizedNet, 0.2, 1e-12));
  assert.equal(sol.startingBalance, null);
  assert.equal(sol.startingBalanceSource, 'unverified');
  assert.ok(close(sol.currentBalance, 1.2, 1e-12));
  assert.equal(sol.reconciliation.status, 'unverified');
  assert.equal(sol.externalAdjustments.length, 0);

  // Decimal monetary accumulation and archive rollups.
  const drops = [
    { stake: 0.1, payout: 0.2, balAfter: 1.3 },
    { stake: 0.2, payout: 0.0, balAfter: 1.1 },
    { stake: 0.3, payout: 0.7, balAfter: 1.5 }
  ];
  for (let i = 0; i < drops.length; i++) {
    const d = drops[i];
    const res = s.recordDrop({
      slot: slot, rows: 12, risk: 'medium', roundId: 'money-' + (i + 1),
      stake: d.stake, payout: d.payout, cur: 'SOL', balAfter: d.balAfter, attr: 'verified'
    });
    assert.equal(res.accepted, true);
  }
  sol = s.getBankroll('SOL');
  assert.ok(close(sol.sessionWagered, 0.7, 1e-12));
  assert.ok(close(sol.sessionReturned, 1.2, 1e-12));
  assert.ok(close(sol.sessionRealizedNet, 0.5, 1e-12));
  assert.ok(close(sol.currentBalance, 1.5, 1e-12));
  assert.equal(sol.bankrollChangePct, null);
  assert.equal(sol.reconciliation.status, 'unverified');
  assert.equal(sol.externalAdjustments.length, 0);

  const board = s.getBoard('12:medium');
  assert.equal(board.drops.length, 2);
  assert.equal(board.archive.count, 2);
  const byCur = board.lifetime.byCurrency.SOL;
  assert.ok(close(byCur.wagered, 0.7, 1e-12));
  assert.ok(close(byCur.returned, 1.2, 1e-12));
  assert.ok(close(byCur.net, 0.5, 1e-12));
  assert.equal(byCur.pricedDrops, 4);
  assert.ok(close(byCur.maxStake, 0.3, 1e-12));
  assert.ok(close(byCur.stakeSum, 0.7, 1e-12));
  assert.equal(byCur.stakeCount, 4);

  // A lone stake (no payout), lone payout (no stake), or multiplier alone is unpriced.
  const stakeOnly = s.recordDrop({
    slot: slot, rows: 12, risk: 'medium', roundId: 'money-stake-only',
    stake: 5, cur: 'SOL', attr: 'verified'
  });
  assert.equal(stakeOnly.drop.verifiedMoney, false);
  assert.equal(stakeOnly.drop.payout, null);
  const payoutOnly = s.recordDrop({
    slot: slot, rows: 12, risk: 'medium', roundId: 'money-payout-only',
    payout: 7, cur: 'SOL', attr: 'verified'
  });
  assert.equal(payoutOnly.drop.verifiedMoney, false);
  assert.equal(payoutOnly.drop.stake, null);
  const multOnly = s.recordDrop({
    slot: slot, rows: 12, risk: 'medium', roundId: 'money-mult-only',
    stake: 2, mult: 1.5, cur: 'SOL', attr: 'verified'
  });
  assert.equal(multOnly.drop.verifiedMoney, false);
  assert.equal(multOnly.drop.payout, null);
  sol = s.getBankroll('SOL');
  assert.ok(close(sol.sessionWagered, 0.7, 1e-12));
  assert.ok(close(sol.sessionRealizedNet, 0.5, 1e-12));
  assert.equal(sol.sessionUnpricedDrops, 3);

  // Gap after a drop at the same timestamp is still surfaced as gap-detected.
  const s2 = store.create({ storage: makeStorage(), now: clock, maxDropsMemory: 60, maxDropsPersisted: 60 });
  s2.recordDrop({
    slot: slot, rows: 12, risk: 'medium', roundId: 'gap-order-1',
    stake: 1, payout: 0, cur: 'SOL', attr: 'verified'
  });
  s2.recordGap('late result', '12:medium');
  assert.equal(s2.getHealthStatus(), 'gap-detected');
  s2.recordDrop({
    slot: slot, rows: 12, risk: 'medium', roundId: 'gap-order-2',
    stake: 1, payout: 0, cur: 'SOL', attr: 'verified'
  });
  assert.equal(s2.getHealthStatus(), 'live');
});

test('prospective global evidence includes each fold exactly once without committing a duplicate', () => {
  const {store} = loadBundle();
  const config = {storage: makeStorage(), maxDropsMemory: 3, maxDropsPersisted: 2};
  const s = store.create(config);
  const add = (slot,roundId) => s.recordDrop({slot,roundId,rows:8,risk:'low',cur:'SOL',stake:1,payout:0});
  for (let i=0;i<5;i++) add(0,'prior-'+i);
  s.startNewSession();
  for (let i=0;i<6;i++) add(4,'now-'+i);
  const preview = s.previewCounts('8:low',8);
  assert.deepEqual(preview.lifetime,[5,0,0,0,6,0,0,0,1]);
  assert.deepEqual(preview.session,[0,0,0,0,6,0,0,0,1]);
  assert.equal(add(8,'now-4').duplicate,true);
  assert.deepEqual(store.create(config).previewCounts('8:low',8),preview);
  s.resetBoard('8:low');
  add(1,'fresh');
  const copy = store.create(config);
  assert.deepEqual(copy.previewCounts('8:low',1).session,[0,2,0,0,0,0,0,0,0]);
  assert.equal(copy.getBankroll('SOL').sessionRealizedNet,-7);
});

test('missing currency invalidates all old wallet snapshots, gaps withhold complete reconciliation', () => {
  const {store} = loadBundle();
  const s = store.create({storage:makeStorage()});
  for (const cur of ['BTC','SOL']) s.recordBalanceSnapshot(cur,2,'api-balance');
  s.recordDrop({slot:6,rows:12,risk:'medium',stake:1,payout:2});
  for (const cur of ['BTC','SOL']) assert.equal(s.getBankroll(cur).currentBalance,null);
  s.recordGap('missing');
  assert.equal(s.recordBalanceSnapshot('SOL',2,'api-balance').reconciliation.status,'unverified');
});

test('50,000-slot retention preserves order, bounds and board-local hit streaks', () => {
  const {store,dwell} = loadBundle();
  const config = {autoPersist:false, maxDropsMemory:4, maxDropsPersisted:2};
  const s = store.create(config);
  const key = '16:high';
  const add = (slot,extra) => s.recordDrop({rows:16,risk:'high',slot,...extra});
  for (let n=0;n<50007;n++) add(n<9 ? 1 : 8,{ts:(n+1)*1000});
  assert.deepEqual(s.getDrought(key), {logged:50000, hits:2, current:49998, longest:49998,
    start:10, end:50007, breaks:0});
  assert.equal(s.getBoard(key).slotLog,'BB'+'I'.repeat(49998));
  const clock = dwell.stamp(null) + dwell.stamp(1000).repeat(9999);
  assert.equal(s.getBoard(key).clockLog,clock);
  const report = dwell.analyze(16,'high',s.getBoard(key).slotLog,clock);
  assert.equal(report.timed,10000);
  assert.equal(report.current.ageMs,9950000);
  assert.equal(report.current.partial,true);
  assert.equal(s.getBoard(key).drops.length,4);
  assert.equal(s.getBoard(key).totalDrops,50007);
  s.recordDrop({rows:16,risk:'low',slot:1});
  assert.equal(s.getDrought(key).current,49998);
  const restored = store.create(config);
  restored.importJson(s.exportJson(),'replace');
  assert.deepEqual(restored.getDrought(key),s.getDrought(key));
  assert.equal(restored.getBoard(key).clockLog,clock);
  s.resetBoard(key);
  assert.equal(s.getDrought(key).logged,0);
  assert.equal(s.getBoard(key).clockLog,'');
  assert.equal(s.getBoard('16:low').slotLog,'B');
});

test('target buckets, gaps, duplicates, migration and restart do not invent streaks', () => {
  const {store} = loadBundle();
  const config = {storage:makeStorage(), maxDropsMemory:4, maxDropsPersisted:2};
  const s = store.create(config), key='16:high';
  const add = (slot,roundId) => s.recordDrop({rows:16,risk:'high',slot,roundId});
  for(const slot of [1,2,14,15]) {
    add(0); add(16); add(8);
    assert.equal(s.getDrought(key).current,3);
    add(slot);
    assert.equal(s.getDrought(key).current,0);
  }
  add(6,'once'); add(1,'once'); add(6);
  assert.equal(s.getDrought(key).current,2);
  s.recordGap('missed',key);
  assert.equal(s.getDrought(key).current,0);
  add(6); add(6);
  const restored=store.create(config);
  assert.deepEqual(restored.getDrought(key),{logged:20,hits:4,current:2,longest:3,start:1,end:3,breaks:1});
  assert.ok(restored.getBoard(key).slotLog.endsWith('GGgG'));
  const legacy = JSON.parse(restored.exportJson());
  delete legacy.boards[key].slotLog;
  delete legacy.boards[key].slotBreak;
  delete legacy.boards[key].clockLog;
  restored.importJson(JSON.stringify(legacy),'replace');
  assert.equal(restored.getDrought(key).logged,0,'unknown gap positions not reconstructed');
  legacy.boards[key].gaps=0;
  restored.importJson(JSON.stringify(legacy),'replace');
  assert.equal(restored.getBoard(key).slotLog,'GG','only retained slots may be recovered');
});

test('timing excludes missing intervals and rejects contradictory imports atomically', () => {
  const {store,dwell} = loadBundle();
  const s = store.create({autoPersist:false}), key = '16:high';
  const add = (ts,extra={}) => s.recordDrop({rows:16,risk:'high',slot:8,ts,...extra});
  add(1000,{roundId:'unique'});
  add(1444,{roundId:'unique'});
  add(2000);
  add(1500); // Backwards time.
  add(121501); // Idle gap.
  add(121501); // Same time is allowed.
  s.recordGap('missing',key);
  add(121502);
  const clock = [null,1000,null,null,0,null].map(dwell.stamp).join('');
  assert.equal(s.getBoard(key).clockLog,clock);
  assert.equal(s.getBoard(key).slotLog,'IIIIIi');
  const exported = JSON.parse(s.exportJson());
  for (const bad of [null, 'AAAA', '???', '___', dwell.stamp(5), clock+'AAA',
                     'AAA'+dwell.stamp(1), 'AAA'+dwell.stamp(99)+'AAA']) {
    exported.boards[key].clockLog = bad;
    assert.throws(()=>s.importJson(JSON.stringify(exported),'replace'),/clock|Timing history/);
    assert.equal(s.getBoard(key).clockLog,clock);
  }
  delete exported.boards[key].clockLog;
  s.importJson(JSON.stringify(exported),'replace');
  assert.equal(s.getBoard(key).clockLog,'');
});
