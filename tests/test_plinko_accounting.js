'use strict';

// Independent acceptance: node --test tests/test_plinko_accounting.js
// Each synthetic event has an immutable economic meaning in integer atoms.
// Never use an observed multiplier, a production converter, or a stored total
// to compute the answer. Only ratios and averages may use floating point.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const code = ['math', 'store', 'observe'].map(name =>
  fs.readFileSync(path.join(__dirname, '..', 'tools', `plinko_${name}.js`), 'utf8'));
const bundle = new vm.Script(`'use strict';\n${code.join('\n')}\n({plinkoStore, plinkoMath, observePlinko})`);
const UNIT = 10n ** 18n;
const boards = Array.from({length: 9}, (_, i) => i + 8).flatMap(rows =>
  ['low', 'medium', 'high'].map(risk => ({rows, risk, key: `${rows}:${risk}`})));
const currencies = ['SOL', 'BTC', 'ETH', 'USDC'];

function disk() {
  const memory = new Map();
  return {
    quota: Infinity, refusals: 0,
    getItem(key) { return memory.get(key) ?? null; },
    removeItem(key) { memory.delete(key); },
    setItem(key, text) {
      if (text.length > this.quota) {
        this.refusals++;
        throw Object.assign(new Error('synthetic quota'), {name: 'QuotaExceededError'});
      }
      memory.set(key, String(text));
    }
  };
}

function boot(storage = disk(), config = {}, window = {}) {
  // Fresh JS realm on restart. No real network, browser, filesystem or Web Storage in this context.
  const {plinkoStore, plinkoMath: math, observePlinko} = bundle.runInNewContext({window, URL});
  let tick = 1800000000000;
  const store = plinkoStore.create({math, storage, now: () => ++tick, ...config});
  return {store, math, observePlinko, storage, key: plinkoStore.STORAGE_KEY};
}

function decimal(a) {
  if (a < 0n) return '-' + decimal(-a);
  const digits = String(a).padStart(19, '0');
  return `${digits.slice(0, -18)}.${digits.slice(-18)}`.replace(/0+$/, '').replace(/\.$/, '');
}

function money(actual, expected, label) {
  // Compare the *serialized* number, including JS's exponent form for tiny numbers.
  assert.ok(typeof actual === 'number' || typeof actual === 'string', `${label}: missing amount`);
  const parts = /^(-?\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(String(actual));
  assert.ok(parts, `${label}: invalid amount ${actual}`);
  const fraction = parts[2] || '';
  const places = 18 + Number(parts[3] || 0) - fraction.length;
  assert.ok(places >= 0 && places <= 100, `${label}: invalid precision ${actual}`);
  const atoms = BigInt(parts[1] + fraction) * 10n ** BigInt(places);
  assert.equal(atoms, expected, `${label}: wanted ${decimal(expected)}, got ${actual}`);
}

function ratio(actual, expected, label) {
  assert.ok(actual != null && Number.isFinite(Number(actual)) &&
    Math.abs(Number(actual) - expected) <= 1e-12 * Math.abs(expected),
  `${label}: wanted ~${expected}, got ${actual}`);
}

function fixture(i, board, session) {
  const {key, rows, risk} = board;
  const cur = currencies[i % currencies.length];
  const stake = i % 7 === 0 ? 1n : BigInt(i % 31 + 1) * UNIT + BigInt(i * 13 + 1);
  const payout = i % 5 === 0 ? 0n : BigInt(i % 47) * UNIT + BigInt(i * 7 + 3);
  const mode = i % 13;
  const input = {id: `r${i}`, rows, risk, slot: (i * 17 + session) % (rows + 1), cur,
    stake: decimal(stake), payout: decimal(payout), mult: 900};
  // Deliberately contradict the model multiplier. Some plausible pairs are explicitly invalid.
  if (mode === 0) input.verifiedMoney = false;
  if (mode === 1) delete input.payout;
  if (mode === 2) delete input.stake;
  return {key, cur, stake, payout, session, priced: mode >= 3, input};
}

function reference(events) {
  let wagered = 0n, returned = 0n, max = 0n, peak = 0n, maxDD = 0n, priced = 0;
  for (const e of events) {
    if (!e.priced) continue;
    priced++;
    wagered += e.stake;
    returned += e.payout;
    if (max < e.stake) max = e.stake;
    const net = returned - wagered;
    if (peak < net) peak = net;
    if (maxDD < peak - net) maxDD = peak - net;
  }
  return {wagered, returned, net: returned - wagered, max, peak, maxDD, dd: peak - returned + wagered, priced};
}

function checkSum(entry, ref, label, countKey = 'pricedDrops') {
  assert.ok(entry, `${label}: missing currency subtotal`);
  assert.equal(entry[countKey], ref.priced, label);
  for (const field of ['wagered', 'returned', 'net']) money(entry[field], ref[field], `${label} ${field}`);
}

function checkMap(map, events, label, stats = false) {
  const priced = events.filter(e => e.priced);
  const present = [...new Set(priced.map(e => e.cur))].sort();
  assert.deepEqual(Object.keys(map).sort(), present, label);
  for (const cur of present) {
    const ref = reference(priced.filter(e => e.cur === cur));
    checkSum(map[cur], ref, `${label} ${cur}`, stats ? 'pricedCount' : 'pricedDrops');
    if (stats) ratio(map[cur].rtp, Number(ref.returned) / Number(ref.wagered), `${label} ${cur} RTP`);
  }
}

function checkLedger(store, all, session) {
  const current = all.filter(e => e.session === session);
  assert.equal(store.getCurrentSession().dropCount, current.length);
  checkMap(store.getCurrentSession().byCurrency, current, 'current session');
  const history = store.getSessions();
  assert.equal(history.length, session);
  history.forEach((item, i) => {
    const closed = all.filter(e => e.session === i);
    assert.equal(item.dropCount, closed.length);
    checkMap(item.byCurrency, closed, `closed session ${i}`);
  });
  assert.deepEqual(Array.from(store.getCurrencies()).sort(), [...new Set(all.map(e => e.cur))].sort());
  for (const cur of store.getCurrencies()) {
    const row = store.getBankroll(cur);
    assert.equal(row.startingBalance, null);
    assert.equal(row.currentBalance, null);
    assert.equal(row.peakBalance, null);
    assert.equal(row.reconciliation.status, 'unverified');
    const entries = current.filter(e => e.cur === cur);
    for (const scope of ['session', 'lifetime']) {
      const sample = scope === 'session' ? entries : all.filter(e => e.cur === cur);
      const ref = reference(sample);
      const label = `${cur} ${scope}`;
      assert.equal(row[scope + 'PricedDrops'], ref.priced, label);
      assert.equal(row[scope + 'UnpricedDrops'], sample.length - ref.priced, label);
      money(row[scope + 'Wagered'], ref.wagered, `${label} stake`);
      money(row[scope + 'Returned'], ref.returned, `${label} payout`);
      money(row[scope + 'RealizedNet'], ref.net, `${label} P&L`);
      money(scope === 'session' ? row.maxStake : row.lifetimeMaxStake, ref.max, `${label} max`);
      const avg = scope === 'session' ? row.avgStake : row.lifetimeAvgStake;
      if (ref.priced) ratio(avg, Number(ref.wagered) / Number(UNIT) / ref.priced, `${label} average`);
      else assert.equal(avg, null);
      if (scope === 'session') {
        money(row.sessionPeakRealizedNet, ref.peak, `${label} peak`);
        money(row.sessionRealizedDrawdown, ref.dd, `${label} DD`);
        money(row.sessionMaxRealizedDrawdown, ref.maxDD, `${label} max DD`);
      }
    }
    const touched = [...new Set(entries.map(e => e.key))].sort();
    assert.deepEqual(Object.keys(row.exposureByBoard).sort(), touched);
    for (const key of touched) {
      const sample = entries.filter(e => e.key === key);
      assert.equal(row.exposureByBoard[key].drops, sample.length);
      checkSum(row.exposureByBoard[key], reference(sample), `${cur} exposure ${key}`);
    }
  }
}

function checkWindow(stats, events, label) {
  const priced = events.filter(e => e.priced).length;
  assert.equal(stats.n, events.length, label);
  assert.equal(stats.pricedCount, priced, label);
  assert.equal(stats.unpricedCount, events.length - priced, label);
  ratio(stats.verifiedCoverage, events.length ? priced / events.length : 0, `${label} coverage`);
  checkMap(stats.actualRtpByCurrency, events, label, true);
  if (Object.keys(stats.actualRtpByCurrency).length !== 1) {
    assert.equal(stats.actualRtp, null, `${label}: blended currencies or invented RTP`);
    assert.equal(stats.actualRtpCurrency, null);
  }
}

function checkBoards({store, math}, all, session) {
  for (const {key, rows, risk} of boards) {
    const b = store.getBoard(key);
    const events = all.filter(e => e.key === key);
    const current = events.filter(e => e.session === session);
    assert.equal(b.totalDrops, events.length, key);
    const boundary = events.length - b.drops.length;
    assert.equal(b.archive.count, boundary, key);
    const archived = events.slice(0, boundary);
    const recent = events.slice(boundary);
    const foldedCurrent = archived.filter(e => e.session === session);
    assert.equal(b.sessionArchive.count, foldedCurrent.length, `${key} folded session`);
    checkMap(b.archive.byCurrency, archived, `${key} folded lifetime`);
    checkMap(b.sessionArchive.byCurrency, foldedCurrent, `${key} folded session`);
    checkMap(b.lifetime.byCurrency, events, `${key} lifetime`);
    b.drops.forEach((d, i) => {
      assert.equal(d.id, recent[i].input.id);
      assert.equal(d.verifiedMoney, recent[i].priced, `${key} ${d.id}`);
      if (recent[i].priced) {
        money(d.stake, recent[i].stake, `${key} ${d.id} stake`);
        money(d.payout, recent[i].payout, `${key} ${d.id} payout`);
      }
    });
    const id = store.getCurrentSession().id;
    const retainedSession = b.drops.filter(d => d.sessionId === id);
    const {windows} = math.analyzeAllWindows(rows, risk, retainedSession, b.drops, b.archive,
      {sessionRollup: b.sessionArchive});
    checkWindow(windows.lifetime, events, `${key} lifetime`);
    checkWindow(windows.session, current, `${key} session`);
    for (const n of [10, 25, 50, 100, 250]) checkWindow(windows[n], recent.slice(-n), `${key} last ${n}`);
  }
}

test('all seven monetary windows on every board before compaction, including 250-drop windows', () => {
  const {math} = boot();
  for (const board of boards) {
    const sample = Array.from({length: 311}, (_, i) => fixture(i, board, i < 43 ? 0 : 1));
    const drops = sample.map(e => e.input);
    const {windows} = math.analyzeAllWindows(board.rows, board.risk, drops.slice(43), drops);
    checkWindow(windows.lifetime, sample, `${board.key} lifetime`);
    checkWindow(windows.session, sample.slice(43), `${board.key} session`);
    for (const n of [10, 25, 50, 100, 250]) checkWindow(windows[n], sample.slice(-n), `${board.key} last ${n}`);
  }
});

function append(store, events, count, session, board) {
  for (let j = 0; j < count; j++) {
    const i = events.length;
    const e = fixture(i, board || boards[i % boards.length], session);
    const result = store.recordDrop({...e.input});
    assert.equal(result.accepted, true, `${e.key} ${i}`);
    assert.equal(result.drop.verifiedMoney, e.priced, `${e.key} ${i} pricing`);
    events.push(e);
    if (i % 127 === 0) {
      const replay = store.recordDrop({...e.input, rows: 16, risk: 'high', payout: 12345, balAfter: 777});
      assert.equal(replay.duplicate, true);
      assert.equal(replay.accepted, false);
    }
  }
}

test('100 mixed-board drops: exact reference after full persistence, reboot and replacement import', () => {
  const env = boot();
  const events = [];
  append(env.store, events, 100, 0);
  assert.equal(env.store.getLastPersistError(), null);
  const after = boot(env.storage);
  const copied = boot();
  copied.store.importJson(after.store.exportJson(), 'replace');
  for (const context of [after, copied]) {
    assert.equal(context.store.recordDrop(events[0].input).duplicate, true);
    checkLedger(context.store, events, 0);
    checkBoards(context, events, 0);
  }
});

test('10,522 drops on all 27 boards: three sessions, partial folds, memory and disk tail compaction', () => {
  const events = [];
  const source = boot(disk(), {autoPersist: false, maxDropsMemory: 41});
  for (const [session, count] of [100, 69 * 27, 317 * 27].entries()) {
    if (session) source.store.startNewSession();
    append(source.store, events, count, session);
    checkLedger(source.store, events, session);
  }
  assert.equal(events.length, 10522);
  assert.ok(source.store.listBoards().every(b => b.retainedDrops === 41 && b.archivedDrops > 0));
  checkBoards(source, events, 2);
  const copy = boot(disk(), {maxDropsPersisted: 17});
  copy.store.importJson(source.store.exportJson(), 'replace');
  assert.equal(copy.store.getLastPersistError(), null);
  const restarted = boot(copy.storage);
  assert.ok(restarted.store.listBoards().every(b => b.retainedDrops === 17));
  checkLedger(restarted.store, events, 2);
  checkBoards(restarted, events, 2);
  restarted.store.startNewSession();
  append(restarted.store, events, 30, 3);
  const next = boot(copy.storage);
  checkLedger(next.store, events, 3);
  checkBoards(next, events, 3);
});

test('quota shrinks a two-session tail, then fails entirely: last persisted state and in-memory recovery stay exact', () => {
  const env = boot(disk(), {maxDropsPersisted: 96});
  const {storage, key, store} = env;
  const events = [];
  append(store, events, 32, 0, boards[0]);
  store.startNewSession();
  append(store, events, 60, 1, boards[0]);
  storage.quota = storage.getItem(key).length - 4096;
  append(store, events, 1, 1, boards[0]);
  assert.ok(storage.refusals > 0);
  assert.equal(store.getLastPersistError(), null);
  const restored = boot(storage);
  assert.ok(restored.store.getBoard(boards[0].key).sessionArchive.count > 0);
  checkLedger(restored.store, events, 1);
  checkBoards(restored, events, 1);
  const lastGood = storage.getItem(key);
  storage.quota = 1;
  append(store, events, 1, 1, boards[0]);
  assert.ok(store.getLastPersistError());
  assert.equal(storage.getItem(key), lastGood);
  checkLedger(boot(storage).store, events.slice(0, -1), 1);
  checkLedger(store, events, 1);
  storage.quota = Infinity;
  append(store, events, 1, 1, boards[0]);
  const recovered = boot(storage);
  assert.equal(recovered.store.recordDrop(events[0].input).duplicate, true);
  checkLedger(recovered.store, events, 1);
  checkBoards(recovered, events, 1);
});

function drop(store, id, fields = {}) {
  const result = store.recordDrop({id, rows: 12, risk: 'medium', slot: 6,
    stake: 1, payout: 0, cur: 'SOL', ...fields});
  assert.equal(result.accepted, true, id);
  return result;
}

test('false flags, partial data and missing currency cannot become priced via persistence or import', () => {
  const env = boot();
  const bad = [
    {verifiedMoney: false, payout: 99, balAfter: 123}, {payout: null, mult: 999, profit: 19},
    {stake: null, payout: 50}, {stake: -1}, {payout: -1}, {cur: null, payout: 11},
    {payout: '0.0000000000000000001'}, {stake: '0.1000000000000000001'}
  ];
  bad.forEach((fields, i) => assert.equal(drop(env.store, `bad${i}`, fields).drop.verifiedMoney, false));
  const replica = boot();
  replica.store.importJson(env.store.exportJson(), 'replace');
  for (const {store, math} of [env, boot(env.storage), boot(replica.storage)]) {
    const b = store.getBoard('12:medium');
    assert.equal(b.totalDrops, bad.length);
    assert.ok(b.drops.every(d => d.verifiedMoney === false));
    assert.equal(store.getBankroll('SOL').lifetimePricedDrops, 0);
    assert.equal(store.getBankroll('SOL').currentBalance, null);
    const stats = math.analyzeWindow(12, 'medium', b.drops);
    assert.equal(stats.actualRtp, null);
    assert.equal(stats.pricedCount, 0);
    assert.equal(stats.unpricedCount, bad.length);
    assert.deepEqual(Object.keys(stats.actualRtpByCurrency), []);
  }
});

test('same retained ID after tiny dedup ring eviction cannot book money twice, even on a different board', () => {
  const config = {maxSeenMemory: 2, maxSeenPersisted: 2};
  const env = boot(disk(), config);
  for (const id of ['first', 'second', 'third']) drop(env.store, id);
  for (const {store} of [env, boot(env.storage, config)]) {
    const result = store.recordDrop({id: 'first', rows: 8, risk: 'high', slot: 2,
      stake: 0.5, payout: 500, cur: 'BTC', balAfter: 999});
    assert.equal(result.duplicate, true);
    assert.equal(result.accepted, false);
    assert.equal(store.getBankroll('BTC'), null);
    assert.equal(store.getCurrentSession().dropCount, 3);
  }
});

test('first post-drop balance is not an opening snapshot, even after restart or import', () => {
  const env = boot();
  drop(env.store, 'unpriced', {payout: null});
  drop(env.store, 'gain', {stake: 1, payout: 8, balAfter: 3});
  const copy = boot();
  copy.store.importJson(env.store.exportJson(), 'replace');
  for (const {store} of [env, boot(env.storage), copy]) {
    const row = store.getBankroll('SOL');
    money(row.currentBalance, 3n * UNIT, 'reported post-drop balance');
    assert.equal(row.startingBalance, null);
    assert.equal(row.startingBalanceSource, 'unverified');
    assert.equal(row.bankrollChangePct, null);
    assert.notEqual(row.reconciliation.status, 'reconciled');
  }
});

test('a gap invalidates the last observed balance; a new session cannot silently reuse it as opening', () => {
  const env = boot();
  env.store.recordBalanceSnapshot('SOL', 10, 'api-balance');
  drop(env.store, 'first', {balAfter: 9});
  env.store.recordGap('missing result', '12:medium');
  const {store} = boot(env.storage);
  const row = store.getBankroll('SOL');
  assert.equal(row.currentBalance, null);
  assert.equal(row.currentBalanceSource, 'unverified');
  assert.notEqual(row.reconciliation.status, 'reconciled');
  store.startNewSession();
  assert.equal(store.getBankroll('SOL').startingBalance, null);
  money(store.getBankroll('SOL').lifetimeRealizedNet, -UNIT, 'pre-gap history');
});

test('operator adjustment or unsnapshotted drop cannot manufacture a current API balance', () => {
  const {store} = boot();
  store.recordBalanceSnapshot('SOL', 10, 'api-balance');
  store.recordExternalAdjustment('SOL', 5, 'deposit');
  drop(store, 'loss');
  const row = store.getBankroll('SOL');
  if (row.currentBalanceSource === 'api-balance') money(row.currentBalance, 10n * UNIT, 'last observation');
  assert.notEqual(row.reconciliation.status, 'reconciled');
  money(row.sessionRealizedNet, -UNIT, 'realized loss');
  const snap = store.recordBalanceSnapshot('SOL', 14, 'api-balance');
  assert.equal(snap.externalAdjustment, null);
  assert.equal(snap.reconciliation.status, 'reconciled');
});

test('an unexplained one-atom difference stays a discrepancy, not an invented adjustment or Plinko P&L', () => {
  for (const context of [undefined, {kind: 'unexplained'}]) {
    const env = boot();
    env.store.recordBalanceSnapshot('SOL', 10, 'api-balance');
    drop(env.store, 'loss', {balAfter: 9});
    const observed = 9n * UNIT - 1n;
    const snapshot = env.store.recordBalanceSnapshot('SOL', decimal(observed), 'api-balance', context);
    for (const result of [snapshot.reconciliation, boot(env.storage).store.reconcileCurrency('SOL')]) {
      assert.equal(result.status, 'discrepancy');
      money(result.expectedBalance, 9n * UNIT, 'unadjusted expectation');
      money(result.observedBalance, observed, 'exact observation');
      money(result.discrepancy, -1n, 'unexplained change');
    }
    money(env.store.getBankroll('SOL').sessionRealizedNet, -UNIT, 'only realized loss');
  }
});

test('sub-atom rounding is not permitted: external flows, reconciliation and peak-to-trough DD survive trim', () => {
  const env = boot(disk(), {maxExternalAdjustments: 2});
  const {store} = env;
  let balance = 100n * UNIT + 1n;
  store.recordBalanceSnapshot('SOL', decimal(balance), 'api-balance');
  const initial = balance;
  let peak = initial, maxDD = 0n;
  for (const [kind, delta] of [['deposit', 3n * UNIT + 3n], ['bonus', 1n],
    ['withdrawal', -2n * UNIT - 5n], ['withdrawal', -1n], ['deposit', UNIT + 1n]]) {
    balance += delta;
    if (balance > peak) peak = balance;
    if (peak - balance > maxDD) maxDD = peak - balance;
    const snap = store.recordBalanceSnapshot('SOL', decimal(balance), 'api-balance', {kind});
    assert.equal(snap.externalAdjustment?.kind, kind);
    money(snap.externalAdjustment.delta, delta, kind);
    assert.equal(snap.reconciliation.status, 'reconciled');
    money(snap.reconciliation.discrepancy, 0n, 'reconciled variance');
  }
  const restored = boot(env.storage, {maxExternalAdjustments: 2}).store;
  const snap = restored.recordBalanceSnapshot('SOL', decimal(balance), 'api-balance');
  assert.equal(snap.externalAdjustment, null, 'replaying one balance must not recreate trimmed adjustments');
  money(snap.reconciliation.expectedBalance, balance, 'reconciled after restart');
  balance -= 1n;
  drop(restored, 'atomic', {stake: 1e-18, payout: 0, balAfter: decimal(balance)});
  const row = restored.getBankroll('SOL');
  money(row.sessionRealizedNet, -1n, 'external flows are not realized');
  money(row.currentBalance, balance, 'current');
  money(row.peakBalance, peak, 'peak');
  money(row.currentBankrollDrawdown, peak - balance, 'bankroll DD');
  money(row.maxBankrollDrawdown, maxDD, 'max bankroll DD');
  ratio(row.bankrollChangePct, 100 * Number(balance - initial) / Number(initial), 'bankroll change');
  assert.equal(row.reconciliation.status, 'reconciled');
});

test('approach and breach are exact to one atom; warnings persist, clear, and never prevent acceptance', () => {
  const env = boot();
  const {store} = env;
  store.recordBalanceSnapshot('SOL', 100, 'api-balance');
  store.setBankrollLimits('SOL', {sessionLossLimit: 4, drawdownLimit: 4, drawdownPctLimit: 4, approachRatio: 0.75});
  let previous = 0n;
  for (const [loss, severity] of [[3n * UNIT - 1n, null], [3n * UNIT, 'approaching'],
    [4n * UNIT - 1n, 'approaching'], [4n * UNIT, 'exceeded'], [4n * UNIT + 1n, 'exceeded']]) {
    const result = drop(store, 'loss' + loss, {stake: decimal(loss - previous), balAfter: decimal(100n * UNIT - loss)});
    previous = loss;
    for (const warnings of [result.warnings, boot(env.storage).store.evaluateWarnings('SOL')]) {
      assert.deepEqual(Array.from(warnings, w => w.metric).sort(), severity ? ['drawdown', 'drawdownPct', 'sessionLoss'] : []);
      assert.ok(warnings.every(w => w.severity === severity && w.currency === 'SOL'));
    }
    assert.equal(store.evaluateWarnings('BTC').length, 0);
  }
  const win = drop(store, 'recovery', {stake: 1, payout: decimal(UNIT + previous), balAfter: 100});
  assert.equal(win.warnings.length, 0);
  assert.equal(store.getCurrentSession().dropCount, 6);
  money(store.getBankroll('SOL').sessionMaxRealizedDrawdown, previous, 'retained max DD');
});

test('board-only reset keeps global P&L and valid exposure without reintroducing removed board history', () => {
  const env = boot(disk(), {maxDropsMemory: 4, maxDropsPersisted: 3});
  const events = [];
  append(env.store, events, 17, 0, boards[0]);
  append(env.store, events, 13, 0, boards[1]);
  assert.equal(env.store.resetBoard(boards[0].key), true);
  append(env.store, events, 7, 0, boards[0]);
  const copy = boot();
  copy.store.importJson(env.store.exportJson(), 'replace');
  for (const context of [boot(env.storage), copy]) {
    checkLedger(context.store, events, 0);
    checkBoards(context, events.slice(17), 0);
  }
});

test('closed-session history cannot claim profit inconsistent with its own stake and payout', () => {
  const env = boot();
  drop(env.store, 'closed-loss');
  env.store.startNewSession();
  drop(env.store, 'current-gain', {payout: 5});
  const doc = JSON.parse(env.store.exportJson());
  doc.sessions[0].byCurrency.SOL.net = 999;
  const target = boot().store;
  assert.throws(() => target.importJson(JSON.stringify(doc), 'replace'));
  assert.equal(target.getSessions().length, 0);
});

const corruptions = {
  'duplicate retained round': p => { p.boards['12:medium'].drops[1].id = p.boards['12:medium'].drops[0].id; },
  'negated pricing flag': p => { p.boards['12:medium'].drops[0].verifiedMoney = false; },
  'ledger payout and net': p => { p.bankroll.SOL.lifetimeReturned = 1000; p.bankroll.SOL.lifetimeRealizedNet = 997; },
  'session subtotal': p => { p.currentSession.byCurrency.SOL.returned = 123; },
  'exposure subtotal': p => { p.bankroll.SOL.exposureByBoard['12:medium'].wagered = 123; },
  'current-session archived payout and net': p => {
    const a = p.boards['12:medium'].sessionArchive.byCurrency.SOL;
    a.returned = 9;
    a.net = 8;
  },
  'archived payout and net': p => {
    const a = p.boards['12:medium'].archive.byCurrency.SOL;
    a.returned = 108;
    a.net = 107;
  }
};
for (const [name, change] of Object.entries(corruptions)) {
  test(`contradictory ${name} fails closed on replace and cannot become history on restart`, () => {
    const env = boot(disk(), {maxDropsMemory: 2, maxDropsPersisted: 2});
    for (const id of ['one', 'two', 'three']) drop(env.store, id, {payout: 8});
    const doc = JSON.parse(env.store.exportJson());
    const target = boot().store;
    target.importJson(JSON.stringify(doc), 'replace');
    money(target.getBankroll('SOL').lifetimeRealizedNet, 21n * UNIT, 'positive import control');
    drop(target, 'sentinel');
    change(doc);
    assert.throws(() => target.importJson(JSON.stringify(doc), 'replace'));
    assert.equal(target.getCurrentSession().dropCount, 4);
    money(target.getBankroll('SOL').lifetimeRealizedNet, 20n * UNIT, 'atomic rejection');
    const saved = JSON.parse(env.storage.getItem(env.key));
    change(saved);
    env.storage.setItem(env.key, JSON.stringify(saved));
    const restarted = boot(env.storage).store;
    assert.equal(restarted.getCurrentSession().dropCount, 0);
    assert.equal(restarted.getBankroll('SOL'), null);
  });
}

async function projectWire(bodies) {
  let calls = 0;
  const window = {
    location: {href: 'https://duel.com/plinko'},
    async fetch(url) {
      const body = bodies[calls++];
      return {status: 200, url, clone: () => ({json: async () => JSON.parse(body), text: async () => body})};
    }
  };
  const env = boot(disk(), {}, window);
  const observed = [];
  let gaps = 0;
  const stop = env.observePlinko(d => observed.push(d), () => gaps++, () => true,
    {extended: true, storeDedup: true});
  try {
    for (const body of bodies) {
      await window.fetch('https://duel.com/api/v2/games/plinko/bet', {method: 'POST'});
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(observed.length + gaps, calls, `response ${calls}`);
    }
    assert.equal(calls, bodies.length);
    assert.equal(stop.getStats().pendingCount, 0);
  } finally { stop(); }
  assert.equal(gaps, 0, 'financial ambiguity should not cost a valid slot');
  assert.equal(observed.length, bodies.length);
  return {env, observed};
}

function response(data, i) {
  return JSON.stringify({success: true, data: {id: `wire${i}`, rows: 12, risk_level: 2,
    final_slot: 6, currency: 109, ...data}});
}

test('raw JSON number precision loss cannot silently turn a one-atom loss into break-even', async () => {
  const text = response({stake: '1.000000000000000001', payout: 1}, 0)
    .replace('"1.000000000000000001"', '1.000000000000000001');
  const tooFine = text.replace('wire0', 'wire1').replace('1.000000000000000001', '1.0000000000000000001');
  const {observed: [valid, invalid]} = await projectWire([text, tooFine]);
  assert.equal(valid.verifiedMoney, true);
  money(valid.stake, UNIT + 1n, 'numeric JSON stake');
  money(valid.payout, UNIT, 'numeric JSON payout');
  assert.equal(invalid.verifiedMoney, false);
});

test('only balance_after on the result may supply an observed bankroll', async () => {
  const {observed} = await projectWire([
    {stake: 1, payout: 0, new_balance: '100'},
    {stake: 1, payout: 0, balance_after: '99.000000000000000001'}
  ].map(response));
  assert.equal(observed[0].balAfter, null);
  money(observed[1].balAfter, 99n * UNIT + 1n, 'wire balance');
});

test('offline observer to ledger to math: explicit pairs only, conflicting atoms and aliases fail closed', async () => {
  const {env, observed} = await projectWire([
    {amount_currency: '0.000000000000000001', amount_won: '0'},
    {stake: '3.000000000000000001', payout: '4.000000000000000003', balance: '999'},
    {amount_currency: 2, win_amount: 19}, {amount_currency: 2, profit: 3},
    {amount_currency: 2, payout_multiplier: 20}, {amount_coins: 2, amount_won: 100},
    {amount_currency: '1.000000000000000001', amount_won: '2', stake: 1, payout: 2},
    {amount_currency: 1, amount_won: '2.000000000000000001', stake: 1, payout: 2}
  ].map(response));
  assert.equal(observed[1].balAfter, null);
  money(observed[0].stake, 1n, 'observer atom');
  money(observed[0].payout, 0n, 'observer zero');
  assert.deepEqual(observed.filter(d => d.verifiedMoney).map(d => d.roundId), ['wire0', 'wire1']);
  for (const d of observed) assert.equal(env.store.recordDrop(d).accepted, true);
  const {store, math} = boot(env.storage);
  const row = store.getBankroll('SOL');
  assert.equal(row.currentBalance, null, 'balance alias is not an explicit after-balance');
  assert.equal(row.lifetimePricedDrops, 2);
  money(row.lifetimeWagered, 3n * UNIT + 2n, 'wire stake');
  money(row.lifetimeReturned, 4n * UNIT + 3n, 'wire payout');
  money(row.lifetimeRealizedNet, UNIT + 1n, 'wire realized');
  const stats = math.analyzeWindow(12, 'medium', store.getBoard('12:medium').drops, {currency: 'SOL'});
  assert.equal(stats.actualRtpCurrency, 'SOL');
  assert.equal(stats.pricedCount, 2);
  money(stats.actualRtpByCurrency.SOL.net, UNIT + 1n, 'wire window net');
  ratio(stats.actualRtp, 4 / 3, 'wire RTP, not the center-slot model');
});
