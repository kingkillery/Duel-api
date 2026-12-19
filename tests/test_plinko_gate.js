'use strict';

// Independent single-look calibration: node --test tests/test_plinko_gate.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../tools/plinko_math.js'), 'utf8');
const math = vm.runInNewContext(source + '\n;plinkoMath;', {});
const windows = [10, 25, 50, 100, 250];

// Lattices independently recovered from public decimal payout_tables (see
// test_plinko_oracle.js for the derivation). Each row lists low, medium, high.
const ratios = {
  8: [[56, 21, 11, 10, 5], [130, 30, 13, 7, 4], [290, 40, 15, 3, 2]],
  9: [[56, 20, 16, 10, 7], [180, 40, 17, 9, 5], [215, 35, 10, 3, 1]],
  10: [[89, 30, 14, 11, 10, 5], [110, 25, 10, 7, 3, 2], [760, 100, 30, 9, 3, 2]],
  11: [[84, 30, 19, 13, 10, 7], [240, 60, 30, 18, 7, 5], [600, 70, 26, 7, 2, 1]],
  12: [[100, 30, 16, 14, 11, 10, 5], [330, 110, 40, 20, 11, 6, 3], [1700, 240, 81, 20, 7, 2, 2]],
  13: [[81, 40, 30, 19, 12, 9, 7], [430, 130, 60, 30, 13, 7, 4], [1300, 185, 55, 20, 5, 1, 1]],
  14: [[71, 40, 19, 14, 13, 11, 10, 5], [580, 150, 70, 40, 19, 10, 5, 2], [4200, 560, 180, 50, 19, 3, 2, 2]],
  15: [[150, 80, 30, 20, 15, 11, 10, 7], [880, 180, 110, 50, 30, 13, 5, 3], [6200, 830, 270, 80, 30, 5, 2, 2]],
  16: [[160, 90, 20, 14, 14, 12, 11, 10, 5], [1100, 410, 100, 50, 30, 15, 10, 5, 3], [5000, 650, 130, 45, 20, 10, 1, 1, 1]]
};

function board(rows, risk) {
  const half = ratios[rows][['low', 'medium', 'high'].indexOf(risk)];
  const weights = Array.from({length: rows + 1}, (_, i) => half[Math.min(i, rows - i)]);
  let paths = [1n];
  for (let i = 0; i < rows; i++) paths = [1n, ...paths.slice(1).map((x, j) => x + paths[j]), 1n];
  const mean = weights.reduce((s, w, i) => s + w * Number(paths[i]), 0) / 2 ** rows;
  const min = Math.min(...weights);
  const nextSlot = weights.lastIndexOf(Math.min(...weights.filter(w => w > min)));
  return {rows, risk, weights, mean, paths, min, nextSlot, center: Math.floor(rows / 2), key: rows + ':' + risk};
}
const boards = Object.keys(ratios).flatMap(r => ['low', 'medium', 'high'].map(k => board(Number(r), k)));
const repeats = (n, slot) => Array(n).fill(slot);
const looks = n => windows.filter(w => n >= w).length;
const severity = p => p <= 1e-4 ? 'extreme' : p <= 1e-3 ? 'rare' : p <= 1e-2 ? 'watch' : 'normal';

function close(actual, expected, label) {
  if (!Number.isFinite(actual) || !Number.isFinite(expected) || Math.abs(actual - expected) > 2e-12 * expected) {
    assert.fail(label + ': ' + actual + ' vs ' + expected);
  }
}

function counts(b, slots) {
  const frequencies = b.weights.map(() => 0);
  slots.forEach(slot => frequencies[slot]++);
  return frequencies;
}

function tail(b, slots) {
  return math.tailFromCounts(b.rows, b.risk, Object.freeze(counts(b, slots)));
}

// Enumerate weighted paths with a finite excess over the all-minimum sequence.
// Coefficients in this forward convolution are exact integer counts. Keep sums
// through the observation, not through a moving per-step fair/average cutoff.
function reference(b, slots) {
  const n = slots.length;
  const total = slots.reduce((s, i) => s + b.weights[i], 0);
  const excess = total - n * b.min;
  const levels = new Map();
  b.weights.forEach((w, i) => {
    if (w - b.min <= excess) levels.set(w - b.min, (levels.get(w - b.min) || 0n) + b.paths[i]);
  });
  let coefficients = [1n];
  for (let j = 0; j < n; j++) {
    const next = Array(excess + 1).fill(0n);
    for (const [i, ways] of levels) {
      for (let k = 0; k < coefficients.length && k + i <= excess; k++) next[k + i] += ways * coefficients[k];
    }
    coefficients = next;
  }
  const num = coefficients.reduce((s, x) => s + x, 0n);
  const shift = Math.max(0, num.toString(2).length - 60);
  const p = Number(num >> BigInt(shift)) * 2 ** (shift - n * b.rows);
  assert.ok(p > 0 && p <= 1);
  return {p, total};
}

function classify(local, session, lifetime, options) {
  const before = JSON.stringify([local, session, lifetime]);
  const got = math.classifyObservatory(local, session, lifetime, options);
  assert.notEqual(got, local);
  assert.equal(JSON.stringify([local, session, lifetime]), before);
  return got;
}

function checkGate(c, raw, sessionP, lifetimeP, comparisons, where) {
  const localAdjusted = Math.min(1, raw * comparisons);
  const overallP = Math.max(sessionP, lifetimeP);
  const combined = Math.min(1, 27 * Math.max(localAdjusted, overallP));
  close(c.pRaw, raw, where + ' raw');
  close(c.localAdjusted, localAdjusted, where + ' rolling');
  close(c.sessionP, sessionP, where + ' session');
  close(c.lifetimeP, lifetimeP, where + ' lifetime');
  close(c.overallP, overallP, where + ' overall');
  close(c.pEffective, combined, where + ' effective');
  close(c.pAdjusted, combined, where + ' adjusted');
  assert.equal(c.level, severity(combined), where);
}

test('all 135 rolling looks: compare integer convolution, counts and full-history gate paths', t => {
  const seen = new Set();
  for (const b of boards) {
    for (const size of windows) {
      const slots = [b.nextSlot, ...repeats(size - 1, b.center)];
      const session = size === 250 ? slots : [b.center, ...slots];
      const lifetime = size === 250 ? slots : [b.nextSlot, ...session];
      const count = looks(lifetime.length);
      const localP = reference(b, slots).p;
      const sessionP = reference(b, session).p;
      const lifetimeP = reference(b, lifetime).p;
      const where = b.key + '/' + size;
      const local = math.analyzeWindow(b.rows, b.risk, slots, {targetN: size});
      const sessionTail = tail(b, session);
      const lifetimeTail = tail(b, lifetime);
      assert.equal(sessionTail.n, session.length, where);
      assert.equal(sessionTail.boardKey, b.key, where);
      assert.equal(sessionTail.exactTail, true, where);
      close(lifetimeTail.lowerTailP, lifetimeP, where);
      const options = {activeComparisons: count, rareThreshold: 0.001};
      const fromCounts = classify(local, sessionTail, lifetimeTail, options);
      checkGate(fromCounts, localP, sessionP, lifetimeP, count, where);
      const all = math.analyzeAllWindows(b.rows, b.risk, session, lifetime);
      const rows = all.windows;
      const fromStats = classify(rows[size], rows.session, rows.lifetime, {activeComparisons: all.activeComparisons});
      checkGate(fromStats, localP, sessionP, lifetimeP, count, where);
      seen.add(fromStats.level);
    }
  }
  assert.deepEqual([...seen].sort(), ['extreme', 'normal', 'rare', 'watch']);
  t.diagnostic('27 boards × 5 sizes × 2 gate paths');
});

test('an inclusive custom cutoff applies after the 27-board and rolling adjustments', () => {
  const b = board(8, 'low');
  const slots = [b.nextSlot, ...repeats(9, b.center)];
  const local = math.analyzeWindow(8, 'low', slots, {targetN: 10});
  const full = tail(b, slots);
  const cutoff = 27 * reference(b, slots).p;
  close(27 * local.lowerTailP, cutoff, '8:low equality witness');
  for (const [factor, expected] of [[0.09, 'normal'], [0.99, 'watch'], [1, 'rare'], [11, 'extreme']]) {
    const c = classify(local, full, full, {activeComparisons: 1, rareThreshold: factor * 27 * local.lowerTailP});
    assert.equal(c.level, expected);
    close(c.pAdjusted, cutoff, 'unchanged combined probability');
  }
});

test('12 medium: session and lifetime can each withhold a local extreme without multiplying dependent p-values', () => {
  const b = board(12, 'medium');
  const centers = repeats(50, b.center);
  const edgeThenCenters = [0, ...centers];
  const local = math.analyzeWindow(12, 'medium', centers, {targetN: 50});
  const p = reference(b, centers).p;
  const veto = reference(b, edgeThenCenters).p;
  assert.ok(27 * 3 * p < 1e-4 && veto > 0.01);
  for (const [session, lifetime, s, l] of [
    [centers, centers, p, p],
    [edgeThenCenters, edgeThenCenters, veto, veto],
    [centers, edgeThenCenters, p, veto],
    [edgeThenCenters, [...centers, ...edgeThenCenters], veto, reference(b, [...centers, ...edgeThenCenters]).p]
  ]) {
    const c = classify(local, tail(b, session), tail(b, lifetime), {activeComparisons: looks(lifetime.length)});
    checkGate(c, p, s, l, looks(lifetime.length), '12:medium');
    assert.equal(c.alertWithheld, session !== centers || lifetime !== centers);
  }
  const reset = classify(local, tail(b, centers.slice(1)), tail(b, centers), {activeComparisons: 3});
  assert.equal(reset.level, 'insufficient_data');
  assert.equal(reset.pAdjusted, null);
});

// A trial Chernoff tilt using the *integer* excess distribution, not the
// implementation's optimizer. For every 0 < q <= 1, Markov's inequality
// gives P(E <= e) <= (E[q^(W-min)])^n / q^e.
function trialUpperBound(b, n, excess) {
  let bound = 1;
  for (let power = 0.125; power <= 16; power *= 2) {
    const moment = b.weights.reduce((s, w, i) => s + Number(b.paths[i]) * 2 ** (-power * (w - b.min)), 0);
    const candidate = 2 ** (n * (Math.log2(moment) - b.rows) + power * excess);
    bound = Math.min(bound, candidate);
  }
  return bound;
}

test('251 drops: long upper bounds enclose discrete truth and sharpen variance-only bounds on every board', () => {
  for (const b of boards) {
    const n = 251;
    let previous = 0;
    for (const extras of [0, 1, 8]) {
      const slots = [...repeats(extras, b.nextSlot), ...repeats(n - extras, b.center)];
      const {p, total} = reference(b, slots);
      const stats = tail(b, slots);
      const {lower, upper} = stats.lowerTailPBounds;
      assert.ok(lower >= 0 && lower <= p * (1 + 2e-12), b.key);
      assert.ok(upper >= p * (1 - 2e-12) && upper <= 1, b.key + ': ' + upper + ' does not cover ' + p);
      assert.ok(upper >= previous, b.key);
      previous = upper;
      const trial = trialUpperBound(b, n, total - n * b.min);
      assert.ok(upper <= trial * 1.01, b.key + ': ' + upper + ' vs trial tilt ' + trial);
      const localSlots = slots.slice(-50);
      const local = math.analyzeWindow(b.rows, b.risk, localSlots, {targetN: 50});
      const c = classify(local, stats, stats, {activeComparisons: 5});
      checkGate(c, reference(b, localSlots).p, upper, upper, 5, b.key);
    }
    const many = b.weights.map((_, i) => i === b.center ? 1000000 : 0);
    const u = math.tailFromCounts(b.rows, b.risk, many).lowerTailPBounds.upper;
    assert.ok(u > 0 && u < 1e-6, b.key + ': a finite all-center sequence cannot be impossible');
  }
});

test('long near-mean high skew veto: use a proven bound, not an unvalidated point estimate', () => {
  const b = board(16, 'high');
  // Sum weight 1196 in 251 drops: 105 × 10 and 146 × 1. Historical
  // saddlepoint estimate was ~0.974 for this ~0.603 discrete probability.
  const slots = [...repeats(105, 5), ...repeats(146, 8)];
  const stats = tail(b, slots);
  const exact = reference(b, slots);
  assert.equal(exact.total, 1196);
  assert.ok(0.60 < exact.p && exact.p < 0.61);
  assert.ok(stats.lowerTailPBounds.upper >= exact.p);
  const local = math.analyzeWindow(16, 'high', slots.slice(-100), {targetN: 100});
  const c = classify(local, stats, stats, {activeComparisons: 5});
  checkGate(c, reference(b, slots.slice(-100)).p, stats.lowerTailPBounds.upper, stats.lowerTailPBounds.upper, 5, b.key);
  assert.equal(c.alertWithheld, true);
});

test('above-mean archived prefix blocks a new all-center session; full and folded paths agree', () => {
  const b = board(12, 'medium');
  const previous = repeats(20, 0);
  const session = repeats(300, b.center);
  const lifetime = [...previous, ...session];
  const archive = {count: previous.length, slotCounts: counts(b, previous), byCurrency: {}};
  const folded = math.analyzeAllWindows(12, 'medium', session, session, archive).windows;
  const local = folded[50];
  const a = classify(local, folded.session, folded.lifetime, {activeComparisons: 5});
  const c = classify(local, tail(b, session), tail(b, lifetime), {activeComparisons: 5});
  for (const gate of [a, c]) {
    assert.equal(gate.lifetimeP, 1);
    assert.equal(gate.overallP, 1);
    assert.equal(gate.pAdjusted, 1);
    assert.equal(gate.level, 'normal');
    assert.equal(gate.alertWithheld, true);
  }
});

test('missing, malformed or inconsistent evidence cannot open the gate', () => {
  const b = board(12, 'medium');
  const local = math.analyzeWindow(12, 'medium', repeats(50, b.center), {targetN: 50});
  const session = tail(b, repeats(60, b.center));
  const lifetime = tail(b, repeats(75, b.center));
  const wrongBoard = tail(board(12, 'high'), repeats(60, b.center));
  const cases = [
    [null, session, lifetime], [local, null, lifetime], [local, session, undefined],
    [local, wrongBoard, lifetime], [local, session, {...lifetime, boardKey: '12:low'}],
    [local, lifetime, session], [local, tail(b, repeats(49, b.center)), lifetime],
    [{...local, complete: false}, session, lifetime],
    [{...local, n: 49}, session, lifetime], [{...local, targetN: 17}, session, lifetime],
    [{...local, targetN: null}, session, lifetime],
    [{...local, n: 51}, session, lifetime],
    [local, {...session, lowerTailP: 0.1}, lifetime],
    [local, {...session, n: NaN}, lifetime], [local, session, {...lifetime, n: 75.5}],
    [local, {...session, lowerTailP: -1}, lifetime], [local, session, {...lifetime, lowerTailP: NaN}],
    [local, {n: 60, boardKey: b.key, estimatedP: 1e-20}, lifetime],
    [local, session, {n: 251, boardKey: b.key, exactTail: false, lowerTailP: 1e-20}],
    [local, session, {n: 251, boardKey: b.key, exactTail: false, lowerTailPBounds: {lower: 0.1, upper: 1e-12}}]
  ];
  for (const [i, evidence] of cases.entries()) {
    const c = classify(...evidence, {activeComparisons: 3});
    assert.equal(c.level, 'insufficient_data', 'case ' + i);
    assert.equal(c.pAdjusted, null, 'case ' + i);
  }
});

test('bad slot histograms are rejected, rather than silently rounded into evidence', () => {
  assert.equal(typeof math.tailFromCounts, 'function');
  const valid = counts(board(12, 'medium'), repeats(50, 6));
  for (const invalid of [null, [], valid.slice(1), [...valid, 0], ...[-1, 0.5, '1', NaN, Infinity, 2 ** 53].map(x => [x, ...valid.slice(1)])]) {
    assert.throws(() => math.tailFromCounts(12, 'medium', invalid));
  }
});
