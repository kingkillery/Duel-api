'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');

const SOURCE_PATH = path.join(__dirname, '..', 'tools', 'plinko_math.js');
const CONFIG_PATH = path.join(__dirname, '..', '.cache', 'plinko-config.json');
const source = fs.readFileSync(SOURCE_PATH, 'utf8');

function loadMath() {
  const context = vm.createContext({});
  return vm.runInContext('"use strict";\n' + source + '\n;plinkoMath;', context, {
    filename: 'plinko_math.js'
  });
}

const math = loadMath();

function close(a, b, tol) {
  return Math.abs(a - b) <= tol;
}

function binomialBig(n, k) {
  let value = 1n;
  for (let i = 1; i <= k; i++) {
    value = (value * BigInt(n - k + i)) / BigInt(i);
  }
  return value;
}

function allMinSlots(rows) {
  return new Array(50).fill(Math.floor(rows / 2));
}

function exactReferenceCdf(rows, fullWeights, slotHistory) {
  let maxSum = 0;
  for (const slot of slotHistory) maxSum += fullWeights[slot];

  const outcomes = [];
  for (let i = 0; i <= rows; i++) {
    const c = binomialBig(rows, i);
    if (fullWeights[i] <= maxSum) outcomes.push([fullWeights[i], c]);
  }

  let dist = new Array(maxSum + 1).fill(0n);
  dist[0] = 1n;
  for (let step = 0; step < slotHistory.length; step++) {
    const next = new Array(maxSum + 1).fill(0n);
    for (let sum = 0; sum <= maxSum; sum++) {
      const cur = dist[sum];
      if (cur === 0n) continue;
      for (const [weight, count] of outcomes) {
        const target = sum + weight;
        if (target <= maxSum) next[target] += cur * count;
      }
    }
    dist = next;
  }

  let total = 0n;
  for (let sum = 0; sum <= maxSum; sum++) total += dist[sum];
  const denominator = 2 ** (rows * slotHistory.length);
  return Number(total) / denominator;
}

test('snippet exposes board and score in strict mode', () => {
  assert.equal(typeof math.board, 'function');
  assert.equal(typeof math.score, 'function');
  assert.deepEqual(loadMath().board(12, 'medium').rows, 12);
});

test('all 27 profiles have valid symmetric normalized boards', () => {
  for (let rows = 8; rows <= 16; rows++) {
    for (const risk of ['low', 'medium', 'high']) {
      const board = math.board(rows, risk);
      assert.equal(board.rows, rows);
      assert.equal(board.risk, risk);
      assert.equal(board.multipliers.length, rows + 1);
      assert.equal(board.probabilities.length, rows + 1);

      let probSum = 0;
      let weighted = 0;
      for (let i = 0; i <= rows; i++) {
        const expectedProb = Number(binomialBig(rows, i)) / 2 ** rows;
        assert.ok(close(board.probabilities[i], expectedProb, 1e-15));
        assert.ok(board.multipliers[i] > 0 && Number.isFinite(board.multipliers[i]));
        assert.equal(board.multipliers[i], board.multipliers[rows - i]);
        assert.equal(board.probabilities[i], board.probabilities[rows - i]);
        probSum += board.probabilities[i];
        weighted += board.probabilities[i] * board.multipliers[i];
      }
      assert.ok(close(probSum, 1, 1e-14), `${rows}/${risk} probability sum`);
      assert.ok(close(weighted, 1, 1e-12), `${rows}/${risk} mean multiplier`);
    }
  }
});

test('derived normalized multipliers match cached Duel source tables', (t) => {
  if (!fs.existsSync(CONFIG_PATH)) {
    t.skip('cached plinko-config.json is unavailable');
    return;
  }
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const tables = config.data.payout_tables;
  for (let rows = 8; rows <= 16; rows++) {
    for (const risk of ['low', 'medium', 'high']) {
      const raw = tables[String(rows)][risk].map(Number);
      const board = math.board(rows, risk);
      let sourceMean = 0;
      for (let i = 0; i <= rows; i++) {
        sourceMean += board.probabilities[i] * raw[i];
      }
      assert.equal(raw.length, rows + 1);
      for (let i = 0; i <= rows; i++) {
        const sourceMult = raw[i] / sourceMean;
        const rel = Math.abs(board.multipliers[i] - sourceMult) / sourceMult;
        assert.ok(rel < 1e-6, `${rows}/${risk} slot ${i} rel=${rel}`);
      }
    }
  }
});

test('board returns defensive copies', () => {
  const first = math.board(12, 'medium');
  const before = first.multipliers.slice();
  first.multipliers[0] = -999;
  first.probabilities[0] = -999;
  const second = math.board(12, 'medium');
  assert.deepEqual(second.multipliers, before);
  assert.ok(second.probabilities[0] > 0);
});

test('empty and warmup windows expose stats but no tail probability', () => {
  const board = math.board(12, 'medium');
  const empty = math.score(board, []);
  assert.equal(empty.net, 0);
  assert.equal(empty.rtp, null);
  assert.equal(empty.p, null);
  assert.equal(empty.streak, 0);
  assert.deepEqual(Array.from(empty.counts), new Array(13).fill(0));
  assert.deepEqual(Array.from(empty.curve), [0]);

  const partial = [0, 6, 4, 6, 12];
  const r = math.score(board, partial);
  let expectedNet = 0;
  let expectedSum = 0;
  const expectedCurve = [0];
  for (const slot of partial) {
    expectedNet += board.multipliers[slot] - 1;
    expectedSum += board.multipliers[slot];
    expectedCurve.push(expectedNet);
  }
  assert.ok(close(r.net, expectedNet, 1e-12));
  assert.ok(close(r.rtp, expectedSum / partial.length, 1e-12));
  assert.equal(r.p, null);
  assert.ok(close(r.curve[r.curve.length - 1], r.net, 1e-12));
  assert.equal(r.curve.length, partial.length + 1);
  assert.equal(r.curve[0], 0);
  assert.equal(r.counts.reduce((a, b) => a + b, 0), partial.length);
  assert.equal(r.streak, 0);

  assert.equal(math.score(board, new Array(49).fill(6)).p, null);
  const full = math.score(board, allMinSlots(12));
  assert.equal(typeof full.p, 'number');
  assert.ok(full.p > 0 && full.p < 1);
  // All 12-row center drops: two central slots are not tied, the minimum is slot 6.
  const expectedTail = Math.pow(board.probabilities[6], 50);
  assert.ok(close(full.p, expectedTail, expectedTail * 1e-9 + 1e-300));
});

test('streak counts trailing below-1x drops only', () => {
  const board = math.board(12, 'medium');
  assert.ok(board.multipliers[5] < 1);
  assert.ok(board.multipliers[6] < 1);
  assert.ok(board.multipliers[4] >= 1);
  assert.equal(math.score(board, [0, 5, 6, 5, 4]).streak, 0);
  assert.equal(math.score(board, [0, 5, 6, 5]).streak, 3);
  assert.equal(math.score(board, [4, 6, 6, 6]).streak, 3);
});

test('lower tails handle tied minima exactly', () => {
  const board = math.board(13, 'high');
  const minMult = Math.min(...board.multipliers);
  const minSlots = [];
  for (let i = 0; i < board.multipliers.length; i++) {
    if (board.multipliers[i] === minMult) minSlots.push(i);
  }
  assert.equal(minSlots.length, 4);

  const mixed = new Array(50).fill(0).map((_, i) => minSlots[i % minSlots.length]);
  const mixedScore = math.score(board, mixed);
  let tiedProbability = 0;
  for (const slot of minSlots) tiedProbability += board.probabilities[slot];
  const expectedMixed = Math.pow(tiedProbability, 50);
  assert.equal(typeof mixedScore.p, 'number');
  assert.ok(close(mixedScore.p, expectedMixed, expectedMixed * 1e-9));

  const single = math.score(board, new Array(50).fill(minSlots[0]));
  assert.ok(close(single.p, expectedMixed, expectedMixed * 1e-9));
  assert.ok(close(single.p, mixedScore.p, expectedMixed * 1e-9));

  // One step above the minimum: 49 minimum slots plus one next-weight slot.
  const lowBoard = math.board(8, 'low');
  const minW = lowBoard.multipliers[4]; // center is the sole minimum for 8 rows
  assert.ok(minW < 1);
  const oneStep = new Array(50).fill(4);
  oneStep[0] = 3;
  const nearTail = math.score(lowBoard, oneStep);
  const pMin = lowBoard.probabilities[4];
  const pNext = lowBoard.probabilities[3] + lowBoard.probabilities[5];
  const expectedNear = Math.pow(pMin, 50) + 50 * pNext * Math.pow(pMin, 49);
  assert.ok(close(nearTail.p, expectedNear, expectedNear * 1e-9));
});

test('full windows at or above fair mean return p=null', () => {
  const board = math.board(12, 'medium');
  const aboveMean = math.score(board, new Array(50).fill(0));
  assert.equal(aboveMean.p, null);
  const belowMean = math.score(board, allMinSlots(12));
  assert.equal(typeof belowMean.p, 'number');
});

test('nontrivial full-window CDF matches an exact BigInt reference', () => {
  const rows = 8;
  const fullWeights = [56, 21, 11, 10, 5, 10, 11, 21, 56];
  const pattern = [4, 4, 3, 4, 3, 2, 4, 4, 3, 4];
  const slots = [];
  while (slots.length < 50) slots.push(...pattern);
  const board = math.board(rows, 'low');

  let totalWeight = 0;
  for (const slot of slots) totalWeight += fullWeights[slot];
  assert.ok(totalWeight < 50 * 9.8984375);

  const result = math.score(board, slots);
  assert.equal(typeof result.p, 'number');
  const reference = exactReferenceCdf(rows, fullWeights, slots);
  assert.ok(Math.abs(result.p - reference) < 1e-11, `${result.p} vs ${reference}`);
  assert.ok(result.p > 0 && result.p < 0.5);
});

test('adjacent attainable totals straddle the default rare cutoff', () => {
  const board = math.board(12, 'medium');
  const weights = [330, 110, 40, 20, 11, 6, 3, 6, 11, 20, 40, 110, 330];
  // These differ by one integer unit. Using rounded posted multipliers would
  // split tied payouts and move the second window below the cutoff.
  for (const [a, b, rare] of [[4, 20, true], [7, 19, false]]) {
    const slots = Array(50).fill(6).fill(5, 0, a).fill(4, a, a + b);
    const {p} = math.score(board, slots);
    assert.ok(close(p, exactReferenceCdf(12, weights, slots), 1e-15));
    assert.equal(p <= 0.001, rare);
  }
});

test('invalid board and slot inputs are rejected', () => {
  for (const rows of [7, 17, 12.5, '12', null, undefined, NaN, Infinity]) {
    assert.throws(() => math.board(rows, 'low'));
  }
  for (const risk of ['LOW', 'Low', 'extreme', '', null, undefined, '__proto__']) {
    assert.throws(() => math.board(12, risk));
  }

  const board = math.board(12, 'medium');
  for (const badBoard of [null, undefined, {}, { rows: 7, risk: 'low' }, { rows: 12, risk: 'bad' }]) {
    assert.throws(() => math.score(badBoard, []));
  }
  for (const badSlots of [null, undefined, {}, '0', new Int8Array(2)]) {
    assert.throws(() => math.score(board, badSlots));
  }
  assert.throws(() => math.score(board, new Array(51).fill(0)));
  for (const badSlot of [-1, 13, 2.5, NaN, '0', undefined]) {
    assert.throws(() => math.score(board, [badSlot]));
  }

  const input = [0, 6, 12];
  const snapshot = input.slice();
  math.score(board, input);
  assert.deepEqual(input, snapshot);
});

test('cached full-window scoring stays small and fast', () => {
  const startBuild = performance.now();
  for (let rows = 8; rows <= 16; rows++) {
    for (const risk of ['low', 'medium', 'high']) {
      const board = math.board(rows, risk);
      const r = math.score(board, allMinSlots(rows));
      assert.equal(typeof r.p, 'number');
    }
  }
  const buildMs = performance.now() - startBuild;
  assert.ok(buildMs < 1500, `27 first full-window builds took ${buildMs}ms`);

  const hotBoard = math.board(16, 'high');
  const hotSlots = allMinSlots(16);
  math.score(hotBoard, hotSlots);
  const startHot = performance.now();
  for (let i = 0; i < 5000; i++) {
    const r = math.score(hotBoard, hotSlots);
    if (typeof r.p !== 'number') throw new Error('expected cached probability');
  }
  const hotMs = performance.now() - startHot;
  assert.ok(hotMs < 500, `5000 cached scores took ${hotMs}ms`);
});

// ---------------------------------------------------------------------------
// Multi-Window Statistical Engine tests
// ---------------------------------------------------------------------------

const MATH_BOARDS = [
  {key: '8:low', rows: 8, risk: 'low', half: [56, 21, 11, 10, 5]},
  {key: '12:medium', rows: 12, risk: 'medium', half: [330, 110, 40, 20, 11, 6, 3]},
  {key: '16:high', rows: 16, risk: 'high', half: [5000, 650, 130, 45, 20, 10, 1, 1, 1]}
];

function boardWeights(rows, half) {
  return Array.from({length: rows + 1}, (_, i) => half[Math.min(i, rows - i)]);
}

function exactBoardMean(rows, half) {
  const weights = boardWeights(rows, half);
  let num = 0n;
  for (let i = 0; i <= rows; i++) {
    num += BigInt(weights[i]) * binomialBig(rows, i);
  }
  return {num, den: 1n << BigInt(rows), meanW: Number(num) / 2 ** rows};
}

function bigRatioToFloat(big, exponent) {
  if (big === 0n) return 0;
  const bitLength = big.toString(2).length;
  const shift = Math.max(0, bitLength - 64);
  const top = big >> BigInt(shift);
  return Number(top) * Math.pow(2, shift - exponent);
}

function bigExactCdfAtSums(rows, half, n, requestedSums) {
  const weights = boardWeights(rows, half);
  const {num, den} = exactBoardMean(rows, half);
  const limit = Number(BigInt(n) * num / den);
  const sums = Array.from(new Set(
    requestedSums.map(s => Math.max(0, Math.min(limit, Math.floor(s))))
  )).sort((a, b) => a - b);
  const maxSum = sums[sums.length - 1];
  if (maxSum === 0) {
    const values = new Map([[0, 0]]);
    return {limit, values};
  }
  const outcomeMap = new Map();
  for (let i = 0; i <= rows; i++) {
    const w = weights[i];
    if (w <= maxSum) {
      outcomeMap.set(w, (outcomeMap.get(w) || 0n) + binomialBig(rows, i));
    }
  }
  const outcomes = Array.from(outcomeMap.entries()).sort((a, b) => a[0] - b[0]);
  const minOut = outcomes.length ? outcomes[0][0] : 1;
  const maxOut = outcomes.length ? outcomes[outcomes.length - 1][0] : 1;
  let dist = new Array(maxSum + 1).fill(0n);
  dist[0] = 1n;
  let lo = 0;
  let hi = 0;
  for (let step = 1; step <= n; step++) {
    const next = new Array(maxSum + 1).fill(0n);
    for (let s = lo; s <= hi; s++) {
      const v = dist[s];
      if (v === 0n) continue;
      for (const [w, c] of outcomes) {
        const t = s + w;
        if (t <= maxSum) next[t] += v * c;
      }
    }
    dist = next;
    lo = Math.min(maxSum, lo + minOut);
    hi = Math.min(maxSum, hi + maxOut);
  }
  const values = new Map();
  let acc = 0n;
  let qi = 0;
  for (let s = 0; s <= maxSum; s++) {
    acc += dist[s];
    while (qi < sums.length && sums[qi] === s) {
      values.set(s, bigRatioToFloat(acc, rows * n));
      qi += 1;
    }
  }
  return {limit, values};
}

function exactFloatCdfLimit(rows, half, n, limit) {
  const weights = boardWeights(rows, half);
  const probabilities = [2 ** -rows];
  for (let i = 1; i <= rows; i++) {
    probabilities.push(probabilities[i - 1] * (rows - i + 1) / i);
  }
  const outcomeMap = new Map();
  for (let i = 0; i <= rows; i++) {
    outcomeMap.set(weights[i], (outcomeMap.get(weights[i]) || 0) + probabilities[i]);
  }
  const outcomes = Array.from(outcomeMap.entries())
    .filter(([w]) => w <= limit)
    .sort((a, b) => a[0] - b[0]);
  const minOut = outcomes[0][0];
  const maxOut = outcomes[outcomes.length - 1][0];
  let dist = new Float64Array(limit + 1);
  dist[0] = 1;
  let lo = 0;
  let hi = 0;
  for (let step = 1; step <= n; step++) {
    const next = new Float64Array(limit + 1);
    for (let s = lo; s <= hi; s++) {
      const v = dist[s];
      if (v === 0) continue;
      for (const [w, pr] of outcomes) {
        const t = s + w;
        if (t <= limit) next[t] += v * pr;
      }
    }
    dist = next;
    lo = Math.min(limit, lo + minOut);
    hi = Math.min(limit, hi + maxOut);
  }
  const cdf = new Float64Array(limit + 1);
  let acc = 0;
  for (let s = 0; s <= limit; s++) {
    acc += dist[s];
    cdf[s] = acc;
  }
  return cdf;
}

function makeRandom(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function sampleSlots(rows, risk, count, seed) {
  const probabilities = math.board(rows, risk).probabilities;
  const next = makeRandom(seed);
  const slots = [];
  for (let k = 0; k < count; k++) {
    const u = next();
    let cumulative = 0;
    let chosen = rows;
    for (let i = 0; i <= rows; i++) {
      cumulative += probabilities[i];
      if (u <= cumulative) {
        chosen = i;
        break;
      }
    }
    slots.push(chosen);
  }
  return slots;
}

function referenceCurve(rows, risk, drops) {
  const b = math.board(rows, risk);
  const curve = [0];
  const drawdownCurve = [0];
  let net = 0;
  let peak = 0;
  let maxDD = 0;
  let currentStreak = 0;
  let maxStreak = 0;
  const counts = new Array(rows + 1).fill(0);
  for (const slot of drops) {
    counts[slot] += 1;
    const m = b.multipliers[slot];
    net += m - 1;
    curve.push(net);
    if (net > peak) peak = net;
    const dd = peak - net;
    if (dd > maxDD) maxDD = dd;
    drawdownCurve.push(dd);
    if (m < 1) {
      currentStreak += 1;
      if (currentStreak > maxStreak) maxStreak = currentStreak;
    } else {
      currentStreak = 0;
    }
  }
  return {curve, drawdownCurve, net, maxDD, currentDD: drawdownCurve[drawdownCurve.length - 1], currentStreak, maxStreak, counts};
}

function findQuantileSum(cdf, target) {
  let lo = 0;
  let hi = cdf.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cdf[mid] >= target) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

test('new exports, constants, board keys, and strict-mode surface are complete', () => {
  assert.deepEqual(Array.from(math.ALL_ROWS), [8, 9, 10, 11, 12, 13, 14, 15, 16]);
  assert.deepEqual(Array.from(math.ALL_RISKS), ['low', 'medium', 'high']);
  assert.deepEqual(Array.from(math.WINDOWS), [10, 25, 50, 100, 250]);
  assert.equal(math.BASE_PUBLISHED_RTP, 0.999);
  for (const fn of [
    'boardKey', 'parseBoardKey', 'allBoardKeys', 'publishedBoard', 'boardProfile',
    'exactLowerTailCdf', 'exactTailProbability', 'confidenceInterval',
    'analyzeWindow', 'classifyAnomaly', 'analyzeAllWindows'
  ]) {
    assert.equal(typeof math[fn], 'function', fn);
  }

  const keys = math.allBoardKeys();
  assert.equal(keys.length, 27);
  assert.equal(new Set(keys).size, 27);
  assert.deepEqual(keys, keys.slice().sort((a, b) => {
    const [ar, ak] = a.split(':');
    const [br, bk] = b.split(':');
    if (Number(ar) !== Number(br)) return Number(ar) - Number(br);
    return math.ALL_RISKS.indexOf(ak) - math.ALL_RISKS.indexOf(bk);
  }));
  for (const key of keys) {
    const parsed = math.parseBoardKey(key);
    assert.ok(parsed);
    assert.equal(math.boardKey(parsed.rows, parsed.risk), key);
  }
  const parsedHigh = math.parseBoardKey('16:high');
  assert.ok(parsedHigh);
  assert.equal(parsedHigh.rows, 16);
  assert.equal(parsedHigh.risk, 'high');
  for (const bad of ['08:low', '8:LOW', '8:low:extra', '7:low', '17:high', '8:extreme', '', null, 12, {}]) {
    assert.equal(math.parseBoardKey(bad), null);
  }
});

test('publishedBoard separates 99.9% base and observed config payouts from 100% RTP model', (t) => {
  let configTables = null;
  if (fs.existsSync(CONFIG_PATH)) {
    configTables = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')).data.payout_tables;
  }
  for (let rows = 8; rows <= 16; rows++) {
    for (const risk of ['low', 'medium', 'high']) {
      const normalized = math.board(rows, risk);
      const published = math.publishedBoard(rows, risk);
      assert.equal(published.rows, rows);
      assert.equal(published.risk, risk);
      assert.equal(published.source, 'base-published-99.9%');
      assert.ok(close(published.expectedRtp, 0.999, 1e-8));
      assert.ok(close(published.houseEdge, 1 - published.expectedRtp, 1e-15));
      assert.equal(published.multipliers.length, rows + 1);
      assert.equal(published.probabilities.length, rows + 1);
      let normalizedMean = 0;
      let publishedMean = 0;
      for (let i = 0; i <= rows; i++) {
        const expectedRounded = Math.round(normalized.multipliers[i] * 0.999 * 1e8) / 1e8;
        assert.equal(published.multipliers[i], expectedRounded,
          `${rows}/${risk} slot ${i} rounded base multiplier`);
        normalizedMean += normalized.probabilities[i] * normalized.multipliers[i];
        publishedMean += published.probabilities[i] * published.multipliers[i];
      }
      assert.ok(close(normalizedMean, 1, 1e-12));
      assert.ok(close(publishedMean, published.expectedRtp, 1e-15));
      assert.ok(close(published.name || publishedMean, publishedMean, 1e-15));
      assert.ok(close(published.mean || publishedMean, publishedMean, 1e-15));
      if (configTables) {
        const raw = configTables[String(rows)][risk].map(Number);
        for (let i = 0; i <= rows; i++) {
          assert.equal(published.multipliers[i], raw[i],
            `${rows}/${risk} slot ${i} matches cached 8dp table exactly`);
        }
      }
    }
  }

  const base = math.publishedBoard(12, 'medium');
  const copy = base.multipliers.slice();
  base.multipliers[0] = -1;
  base.probabilities[0] = -1;
  assert.deepEqual(math.publishedBoard(12, 'medium').multipliers, copy);

  const custom = math.board(12, 'medium').multipliers.map(m => m * 0.985);
  const observed = math.publishedBoard(12, 'medium', custom);
  assert.equal(observed.source, 'observed-config');
  assert.ok(close(observed.expectedRtp, 0.985, 1e-12));
  assert.ok(close(observed.houseEdge, 0.015, 1e-12));
  assert.deepEqual(observed.multipliers, custom);
  for (const bad of [
    [], new Array(12).fill(1), new Array(14).fill(1),
    new Array(13).fill(0), new Array(13).fill(-1),
    [NaN, ...new Array(12).fill(1)], ['1', ...new Array(12).fill(1)]
  ]) {
    assert.throws(() => math.publishedBoard(12, 'medium', bad));
  }
});

test('boardProfile provides exact theoretical moments and sample adequacy tiers', () => {
  for (let rows = 8; rows <= 16; rows++) {
    for (const risk of ['low', 'medium', 'high']) {
      const b = math.board(rows, risk);
      const p = math.boardProfile(rows, risk);
      assert.equal(p.key, rows + ':' + risk);
      assert.equal(p.rows, rows);
      assert.equal(p.risk, risk);
      assert.equal(p.mean, 1);
      assert.equal(p.publishedBaseRtp, 0.999);
      assert.deepEqual(p.multipliers, b.multipliers);
      assert.deepEqual(p.probabilities, b.probabilities);

      let variance = 0;
      let hitRate = 0;
      let below = 0;
      for (let i = 0; i <= rows; i++) {
        const d = b.multipliers[i] - 1;
        variance += b.probabilities[i] * d * d;
        if (b.multipliers[i] >= 1) hitRate += b.probabilities[i];
        if (b.multipliers[i] < 1) below += b.probabilities[i];
      }
      const stdDev = Math.sqrt(variance);
      let skew = 0;
      let kurt = 0;
      for (let i = 0; i <= rows; i++) {
        const z = (b.multipliers[i] - 1) / stdDev;
        skew += b.probabilities[i] * z ** 3;
        kurt += b.probabilities[i] * z ** 4;
      }
      kurt -= 3;
      assert.ok(close(p.variance, variance, 1e-14));
      assert.ok(close(p.stdDev, stdDev, 1e-14));
      assert.ok(close(p.skewness, skew, 1e-12));
      assert.ok(close(p.excessKurtosis, kurt, 1e-10));
      assert.ok(close(p.minMultiplier, Math.min(...b.multipliers), 1e-15));
      assert.ok(close(p.maxMultiplier, Math.max(...b.multipliers), 1e-15));
      const sortedMultipliers = b.multipliers.map((m, i) => ({m, p: b.probabilities[i]}))
        .sort((a, c) => a.m - c.m);
      let cumulative = 0;
      let expectedMedian = sortedMultipliers[sortedMultipliers.length - 1].m;
      for (const item of sortedMultipliers) {
        cumulative += item.p;
        if (cumulative >= 0.5) {
          expectedMedian = item.m;
          break;
        }
      }
      assert.ok(close(p.medianMultiplier, expectedMedian, 1e-15));
      assert.ok(close(p.hitRate, hitRate, 1e-14));
      assert.ok(close(p.belowBreakEvenRate, below, 1e-14));
      assert.ok(close(p.hitRate + p.belowBreakEvenRate, 1, 1e-14));
      const expectedTier = stdDev < 0.8 ? 'Low' : stdDev < 2.0 ? 'Medium' : stdDev < 4.5 ? 'High' : 'Extreme';
      assert.equal(p.volatilityTier, expectedTier);
      assert.equal(p.recommendedMinSample, Math.max(50, Math.min(5000, Math.ceil(25 * skew * skew))));
      assert.equal(typeof p.sampleAdequacy, 'function');
      assert.equal(typeof p.sampleAdequacyDetail, 'function');
    }
  }

  const lowSkew = math.boardProfile(8, 'low');
  assert.ok(lowSkew.skewness < 20);
  assert.equal(lowSkew.sampleAdequacy(10), 'Very Low');
  assert.equal(lowSkew.sampleAdequacy(50), 'Low');
  assert.equal(lowSkew.sampleAdequacy(150), 'Moderate');
  assert.equal(lowSkew.sampleAdequacy(600), 'High');
  const highSkew = math.boardProfile(16, 'high');
  assert.ok(highSkew.skewness > 20);
  assert.equal(highSkew.sampleAdequacy(600), 'Moderate');
  assert.equal(highSkew.sampleAdequacyDetail(600).skewnessAdjusted, true);
  assert.equal(highSkew.sampleAdequacyDetail(600).adequate, false);
  const weakCopy = math.boardProfile(8, 'low');
  weakCopy.multipliers[0] = -99;
  assert.ok(math.boardProfile(8, 'low').multipliers[0] > 0);
});

test('exact discrete CDFs match BigInt references for N=10,25,50,100,250 across low/medium/high boards', () => {
  for (const def of MATH_BOARDS) {
    const meanInfo = exactBoardMean(def.rows, def.half);
    for (const n of [10, 25, 50, 100, 250]) {
      const cdf = math.exactLowerTailCdf(def.rows, def.risk, n);
      const expectedLimit = Math.floor(n * meanInfo.meanW);
      assert.equal(Object.prototype.toString.call(cdf), '[object Float64Array]');
      assert.equal(cdf.length, expectedLimit + 1, `${def.key} n=${n} length`);
      assert.ok(cdf[0] >= 0 && cdf[0] <= 1);
      for (let s = 1; s < cdf.length; s++) {
        assert.ok(cdf[s] >= cdf[s - 1] - 1e-15, `${def.key} n=${n} monotonic at ${s}`);
        assert.ok(cdf[s] <= 1 + 1e-12, `${def.key} n=${n} bounded at ${s}`);
      }
      const weights = boardWeights(def.rows, def.half);
      const minWeight = Math.min(...weights);
      const sums = [
        0,
        n * minWeight,
        Math.floor(expectedLimit * 0.1),
        Math.floor(expectedLimit * 0.25),
        Math.floor(expectedLimit * 0.5),
        Math.floor(expectedLimit * 0.75),
        expectedLimit
      ];
      const reference = bigExactCdfAtSums(def.rows, def.half, n, sums);
      assert.equal(reference.limit, expectedLimit);
      for (const [s, expected] of reference.values) {
        assert.ok(Math.abs(cdf[s] - expected) < 2e-13,
          `${def.key} n=${n} s=${s}: ${cdf[s]} vs ${expected}`);
      }
      const cachedAgain = math.exactLowerTailCdf(def.rows, def.risk, n);
      assert.notStrictEqual(cachedAgain, cdf, 'public CDF returns defensive copy');
      assert.equal(cachedAgain.length, cdf.length);
      for (const [s, expected] of reference.values) {
        assert.equal(cachedAgain[s], cdf[s]);
        assert.ok(Math.abs(cachedAgain[s] - expected) < 2e-13);
      }
    }
    // Building N=250 must have populated all standard window caches.
    for (const w of [10, 25, 50, 100, 250]) {
      const cached = math.exactLowerTailCdf(def.rows, def.risk, w);
      assert.equal(cached.length, Math.floor(w * meanInfo.meanW) + 1);
    }
  }
  // Arbitrary integer n in [1, 250] is supported, not only standard windows.
  const arbitraryN = 37;
  const arbitraryMean = exactBoardMean(12, MATH_BOARDS[1].half).meanW;
  const arbitraryLimit = Math.floor(arbitraryN * arbitraryMean);
  const arbitraryCdf = math.exactLowerTailCdf(12, 'medium', arbitraryN);
  assert.equal(arbitraryCdf.length, arbitraryLimit + 1);
  const arbitraryRef = bigExactCdfAtSums(12, MATH_BOARDS[1].half, arbitraryN, [0, 100, arbitraryLimit]);
  for (const [s, expected] of arbitraryRef.values) {
    assert.ok(Math.abs(arbitraryCdf[s] - expected) < 2e-13);
  }
  // Mutating a returned CDF must not corrupt cached probabilities.
  const baselineP = math.exactTailProbability(12, 'medium', 10, 30).p;
  const mutable = math.exactLowerTailCdf(12, 'medium', 10);
  mutable[30] = -999;
  assert.equal(math.exactLowerTailCdf(12, 'medium', 10)[30], baselineP);
  assert.equal(math.exactTailProbability(12, 'medium', 10, 30).p, baselineP);
});

test('exactTailProbability boundaries, method selection, bounds, and saddlepoint accuracy', () => {
  for (const sumWeight of [0, undefined]) {
    const emptyTail = math.exactTailProbability(12, 'medium', 0, sumWeight);
    assert.equal(emptyTail.p, null);
    assert.equal(emptyTail.estimatedP, null);
    assert.equal(emptyTail.percentile, null);
    assert.equal(emptyTail.method, 'insufficient-data');
    assert.equal(emptyTail.exact, false);
  }

  const n = 10;
  const cdf10 = math.exactLowerTailCdf(12, 'medium', n);
  const exact = math.exactTailProbability(12, 'medium', n, 30);
  assert.equal(exact.method, 'exact-convolution');
  assert.equal(exact.exact, true);
  assert.equal(exact.p, cdf10[30]);
  assert.equal(exact.estimatedP, cdf10[30]);
  assert.equal(exact.validated, true);
  assert.ok(close(exact.percentile, cdf10[30] * 100, 1e-12));
  assert.equal(exact.cdfBounds.lower, cdf10[30]);
  assert.equal(exact.cdfBounds.upper, cdf10[30]);

  const fair250 = Math.floor(250 * 9.89892578125);
  const cdf250 = math.exactLowerTailCdf(12, 'medium', 250);
  const atFair = math.exactTailProbability(12, 'medium', 250, fair250);
  assert.equal(atFair.method, 'exact-convolution');
  assert.equal(atFair.exact, true);
  assert.equal(atFair.p, cdf250[fair250]);
  const aboveFair = math.exactTailProbability(12, 'medium', 250, fair250 + 1);
  assert.equal(aboveFair.method, 'above-mean');
  assert.equal(aboveFair.exact, false);
  assert.equal(aboveFair.aboveMean, true);
  assert.equal(aboveFair.p, null);
  assert.equal(aboveFair.percentile, null);
  assert.equal(aboveFair.cdfBounds.lower, cdf250[fair250]);
  assert.equal(aboveFair.cdfBounds.upper, 1);

  // Above-mean windows expose exact lower bounds and no unreliable percentile.
  const cdf50 = math.exactLowerTailCdf(12, 'medium', 50);
  const fair50 = Math.floor(50 * 9.89892578125);
  const above50 = math.exactTailProbability(12, 'medium', 50, fair50 + 10);
  assert.equal(above50.method, 'above-mean');
  assert.equal(above50.p, null);
  assert.equal(above50.percentile, null);
  assert.equal(above50.cdfBounds.lower, cdf50[fair50]);
  assert.equal(above50.cdfBounds.upper, 1);
  const above300 = math.exactTailProbability(12, 'medium', 300, Math.ceil(300 * 9.89892578125) + 5);
  assert.equal(above300.method, 'above-mean');
  assert.equal(above300.p, null);
  assert.equal(above300.percentile, null);
  assert.deepEqual(Object.assign({}, above300.cdfBounds), {lower: 0, upper: 1});

  // Saddlepoint accuracy against exact convolution past N=250 on skewed boards.
  const checkBoards = [
    {def: MATH_BOARDS[0], n: 300, target: 0.001},
    {def: MATH_BOARDS[1], n: 300, target: 0.001},
    {def: MATH_BOARDS[2], n: 300, target: 0.001}
  ];
  for (const {def, n: nn, target} of checkBoards) {
    const defMean = exactBoardMean(def.rows, def.half).meanW;
    const limit = Math.floor(nn * defMean);
    const cdf = exactFloatCdfLimit(def.rows, def.half, nn, limit);
    const s = findQuantileSum(cdf, target);
    const approx = math.exactTailProbability(def.rows, def.risk, nn, s);
    assert.equal(approx.method, 'saddlepoint-cgf');
    assert.equal(approx.exact, false);
    assert.equal(approx.validated, false);
    assert.equal(approx.p, null, 'unvalidated estimate is not exposed as lowerTailP');
    assert.equal(approx.percentile, null);
    assert.ok(Number.isFinite(approx.estimatedP) && approx.estimatedP >= 0 && approx.estimatedP <= 1);
    const rel = Math.abs(approx.estimatedP - cdf[s]) / Math.max(cdf[s], 1e-300);
    assert.ok(rel < 0.02, `${def.key} saddlepoint rel=${rel}`);
    assert.equal(approx.cdfBounds.lower, 0);
    assert.ok(approx.cdfBounds.upper > 0 && approx.cdfBounds.upper <= 1);
    assert.ok(approx.estimatedP <= approx.cdfBounds.upper);
  }

  // Boundary and near-mean guards must never produce NaN or out-of-range values.
  const defHigh = MATH_BOARDS[2];
  const weightsHigh = boardWeights(defHigh.rows, defHigh.half);
  const minW = Math.min(...weightsHigh);
  const maxW = Math.max(...weightsHigh);
  const pMin = math.board(16, 'high').probabilities
    .reduce((sum, pr, i) => weightsHigh[i] === minW ? sum + pr : sum, 0);
  const minSum = 300 * minW;
  const minP = math.exactTailProbability(16, 'high', 300, minSum);
  assert.equal(minP.method, 'saddlepoint-cgf');
  assert.ok(close(minP.estimatedP, Math.pow(pMin, 300), 1e-15));
  const belowMinP = math.exactTailProbability(16, 'high', 300, minSum - 1);
  assert.equal(belowMinP.p, 0);
  assert.equal(belowMinP.exact, true);
  const maxP = math.exactTailProbability(16, 'high', 300, 300 * maxW);
  assert.equal(maxP.p, 1);
  assert.equal(maxP.exact, true);
  const meanSum = Math.round(251 * exactBoardMean(16, defHigh.half).meanW);
  for (const s of [meanSum - 1, meanSum, meanSum + 1]) {
    const near = math.exactTailProbability(16, 'high', 251, s);
    if (near.p !== null) {
      assert.ok(Number.isFinite(near.p) && near.p >= 0 && near.p <= 1);
    }
    if (near.estimatedP !== null) {
      assert.ok(Number.isFinite(near.estimatedP) && near.estimatedP >= 0 && near.estimatedP <= 1);
    }
    assert.equal(near.percentile, null);
    assert.ok(near.cdfBounds.lower >= 0 && near.cdfBounds.lower <= near.cdfBounds.upper);
    assert.ok(near.cdfBounds.upper <= 1);
  }
  assert.throws(() => math.exactTailProbability(12, 'medium', -1, 0));
  assert.throws(() => math.exactTailProbability(12, 'medium', 1, -1));
  assert.throws(() => math.exactTailProbability(12, 'medium', 1, 1.5));
  assert.throws(() => math.exactLowerTailCdf(12, 'medium', 0));
  assert.throws(() => math.exactLowerTailCdf(12, 'medium', 251));
});

test('confidenceInterval uses conservative Chebyshev model-variance bound, sample SE, and range clamp', () => {
  const profile = math.boardProfile(12, 'medium');
  const n = 50;
  const observedMean = 0.8;
  const sampleStdDev = 0.6;
  const ci = math.confidenceInterval(profile, n, observedMean, sampleStdDev);
  assert.equal(ci.method, 'chebyshev-model-variance');
  assert.equal(ci.level, 0.95);
  assert.equal(ci.reliable, true);
  assert.equal(typeof ci.assumptions, 'string');
  assert.ok(ci.assumptions.includes('Chebyshev'));
  assert.ok(ci.assumptions.includes('model variance'));
  assert.ok(ci.assumptions.includes('skewness assumption'));
  assert.ok(ci.assumptions.includes('known'));
  assert.ok(ci.low >= profile.minMultiplier - 1e-15);
  assert.ok(ci.high <= profile.maxMultiplier + 1e-15);
  assert.ok(ci.low <= observedMean && observedMean <= ci.high);
  assert.ok(close(ci.halfWidth, (ci.high - ci.low) / 2, 1e-15));

  const k = Math.sqrt(1 / (1 - 0.95));
  assert.ok(close(ci.k, k, 1e-15));
  const se = Math.max(profile.stdDev / Math.sqrt(n), sampleStdDev / Math.sqrt(n));
  assert.ok(close(ci.standardError, se, 1e-15));
  assert.ok(close(ci.radius, k * se, 1e-12));
  const expectedLow = Math.min(observedMean, Math.max(profile.minMultiplier, observedMean - k * se));
  const expectedHigh = Math.max(observedMean, Math.min(profile.maxMultiplier, observedMean + k * se));
  assert.ok(close(ci.low, expectedLow, 1e-12));
  assert.ok(close(ci.high, expectedHigh, 1e-12));

  // Smaller sample SE does not shrink the theoretical model SE.
  const smallSample = math.confidenceInterval(profile, n, observedMean, 0.01);
  assert.ok(close(smallSample.low, ci.low, 1e-12));
  assert.ok(close(smallSample.high, ci.high, 1e-12));
  // Larger sample SE widens the interval once n >= 10.
  const wideSample = math.confidenceInterval(profile, n, observedMean, 5);
  assert.ok(wideSample.high > ci.high);
  assert.ok(wideSample.low <= ci.low);
  const tinyIgnored = math.confidenceInterval(profile, 9, observedMean, 100);
  const tinyTheoretical = math.confidenceInterval(profile, 9, observedMean, null);
  assert.ok(close(tinyIgnored.low, tinyTheoretical.low, 1e-12));
  assert.ok(close(tinyIgnored.high, tinyTheoretical.high, 1e-12));

  assert.equal(math.confidenceInterval(profile, 49, observedMean, null).reliable, false);
  const extremeProfile = math.boardProfile(16, 'high');
  assert.ok(extremeProfile.skewness > 15);
  // Chebyshev does not depend on skewness; it stays a conservative bound and
  // does not fail the old Cornish-Fisher skew guard.
  const extremeCi = math.confidenceInterval(extremeProfile, 50, 1, null);
  assert.equal(extremeCi.method, 'chebyshev-model-variance');
  assert.equal(extremeCi.reliable, true);
  assert.ok(Number.isFinite(extremeCi.low) && Number.isFinite(extremeCi.high));
  assert.ok(extremeCi.low <= 1 && 1 <= extremeCi.high);
  assert.equal(math.confidenceInterval(extremeProfile, 100, 1, null).reliable, true);
  const clamped = math.confidenceInterval(profile, 5, profile.minMultiplier, null);
  assert.equal(clamped.low, profile.minMultiplier);
  assert.ok(clamped.high >= clamped.low);
  const clampedHigh = math.confidenceInterval(profile, 5, profile.maxMultiplier, null);
  assert.equal(clampedHigh.high, profile.maxMultiplier);
  const empty = math.confidenceInterval(profile, 0, null, null);
  assert.equal(empty.low, null);
  assert.equal(empty.high, null);
  assert.equal(empty.reliable, false);
  assert.equal(empty.method, 'chebyshev-model-variance');
});

test('analyzeWindow tracks exact curve, streaks, drawdowns, slot stats, and buckets', () => {
  const rows = 12;
  const risk = 'medium';
  const drops = [6, 5, 6, 4, 6, 6, 5, 5, 6, 6, 4, 6];
  const stats = math.analyzeWindow(rows, risk, drops, {windowId: '12', targetN: 12});
  const ref = referenceCurve(rows, risk, drops);
  const profile = math.boardProfile(rows, risk);

  assert.equal(stats.windowId, '12');
  assert.equal(stats.targetN, 12);
  assert.equal(stats.n, 12);
  assert.equal(stats.complete, true);
  assert.equal(stats.expectedReturnUnits, 12);
  assert.ok(close(stats.observedReturnUnits, drops.reduce((s, slot) => s + profile.multipliers[slot], 0), 1e-12));
  assert.ok(close(stats.netUnits, ref.net, 1e-12));
  assert.ok(close(stats.modeledRtp, ref.net / 12 + 1, 1e-12));
  const publishedForBoard = math.publishedBoard(rows, risk);
  assert.equal(stats.publishedExpectedRtp, publishedForBoard.expectedRtp);
  assert.ok(close(stats.publishedExpectedReturnUnits, 12 * publishedForBoard.expectedRtp, 1e-12));
  const expectedPublishedSum = drops.reduce((sum, slot) => sum + publishedForBoard.multipliers[slot], 0);
  assert.ok(close(stats.publishedNetUnits, expectedPublishedSum - 12, 1e-12));
  assert.equal(stats.curve.length, ref.curve.length);
  for (let i = 0; i < ref.curve.length; i++) {
    assert.ok(close(stats.curve[i], ref.curve[i], 1e-12));
  }
  assert.equal(stats.drawdownCurve.length, ref.drawdownCurve.length);
  for (let i = 0; i < ref.drawdownCurve.length; i++) {
    assert.ok(close(stats.drawdownCurve[i], ref.drawdownCurve[i], 1e-12));
  }
  assert.ok(close(stats.currentDrawdownUnits, ref.currentDD, 1e-12));
  assert.ok(close(stats.maxDrawdownUnits, ref.maxDD, 1e-12));
  assert.equal(stats.currentLossStreak, ref.currentStreak);
  assert.equal(stats.maxLossStreak, ref.maxStreak);
  assert.deepEqual(Array.from(stats.slotCounts), ref.counts);
  assert.equal(stats.slotCounts.reduce((a, b) => a + b, 0), 12);

  const mean = drops.reduce((s, slot) => s + profile.multipliers[slot], 0) / 12;
  const sampleVariance = drops.reduce((s, slot) => s + (profile.multipliers[slot] - mean) ** 2, 0) / 11;
  assert.ok(close(stats.sampleVariance, sampleVariance, 1e-12));
  assert.ok(close(stats.sampleStdDev, Math.sqrt(sampleVariance), 1e-12));
  assert.ok(close(stats.theoreticalStdDev, profile.stdDev / Math.sqrt(12), 1e-12));
  assert.ok(close(stats.theoreticalSumStdDev, profile.stdDev * Math.sqrt(12), 1e-12));
  for (let i = 0; i <= rows; i++) {
    assert.ok(close(stats.expectedSlotCounts[i], 12 * profile.probabilities[i], 1e-12));
    const expected = 12 * profile.probabilities[i];
    const z = (stats.slotCounts[i] - expected) / Math.sqrt(expected * (1 - profile.probabilities[i]));
    assert.ok(close(stats.slotZScores[i], z, 1e-12));
  }

  const weights12 = boardWeights(rows, MATH_BOARDS[1].half);
  let sumWeight = 0;
  for (const slot of drops) sumWeight += weights12[slot];
  const expectedTail = math.exactTailProbability(rows, risk, drops.length, sumWeight);
  assert.ok(stats.lowerTailP > 0 && stats.lowerTailP <= 1);
  assert.ok(close(stats.percentile, stats.lowerTailP * 100, 1e-9));
  assert.equal(stats.tailMethod, expectedTail.method);
  assert.equal(stats.exactTail, expectedTail.exact);
  assert.equal(stats.lowerTailP, expectedTail.p);
  assert.equal(typeof stats.confidenceInterval, 'object');
  assert.equal(stats.confidenceInterval.method, 'chebyshev-model-variance');
  assert.equal(stats.lowerTailPBounds.lower, expectedTail.pLowerBound);
  assert.equal(stats.lowerTailPBounds.upper, expectedTail.pUpperBound);
  assert.equal(stats.cdfBounds.upper, expectedTail.cdfBounds.upper);

  assert.equal(stats.multiplierBuckets.length, 7);
  assert.equal(stats.multiplierBuckets.reduce((s, b) => s + b.count, 0), 12);
  assert.ok(close(stats.multiplierBuckets.reduce((s, b) => s + b.share, 0), 1, 1e-12));
  assert.equal(stats.multiplierBuckets.exact.length, new Set(profile.multipliers).size);
  assert.equal(stats.multiplierBuckets.exact.reduce((s, b) => s + b.count, 0), 12);
  for (const bucket of stats.multiplierBuckets) {
    assert.ok(close(bucket.share, bucket.count / 12, 1e-15));
  }
  assert.ok(['insufficient_data', 'normal', 'watch', 'rare', 'extreme'].includes(stats.classification.level));
  assert.equal(stats.classification.level, math.classifyAnomaly(stats).level);

  // Empty window is fully populated with safe null/zero values.
  const empty = math.analyzeWindow(rows, risk, []);
  assert.equal(empty.n, 0);
  assert.equal(empty.complete, false);
  assert.equal(empty.modeledRtp, null);
  assert.equal(empty.actualRtp, null);
  assert.equal(empty.lowerTailP, null);
  assert.equal(empty.tailMethod, 'insufficient-data');
  assert.equal(empty.exactTail, false);
  assert.equal(empty.sampleVariance, null);
  assert.equal(empty.sampleStdDev, null);
  assert.equal(empty.theoreticalStdDev, null);
  assert.equal(empty.theoreticalSumStdDev, 0);
  assert.deepEqual(Array.from(empty.curve), [0]);
  assert.deepEqual(Array.from(empty.drawdownCurve), [0]);
  assert.equal(empty.currentDrawdownUnits, 0);
  assert.equal(empty.maxDrawdownUnits, 0);
  assert.equal(empty.currentLossStreak, 0);
  assert.equal(empty.maxLossStreak, 0);
  assert.equal(empty.chiSquare.valid, false);
  assert.equal(empty.classification.level, 'insufficient_data');
  assert.equal(empty.percentile, null);

  // Chi-square pooling is valid and well-formed for a reasonably large sample.
  const largeSlots = sampleSlots(rows, risk, 500, 4242);
  const large = math.analyzeWindow(rows, risk, largeSlots);
  assert.equal(large.chiSquare.valid, true);
  assert.equal(large.chiSquare.df, large.chiSquare.pooledBins - 1);
  assert.ok(large.chiSquare.pooledBins >= 2);
  assert.ok(large.chiSquare.stat >= 0 && Number.isFinite(large.chiSquare.stat));
  assert.equal(large.chiSquare.pooledBins <= 13, true);

  assert.throws(() => math.analyzeWindow(rows, risk, [13]));
  assert.throws(() => math.analyzeWindow(rows, risk, [-1]));
  assert.throws(() => math.analyzeWindow(rows, risk, ['6']));
  assert.throws(() => math.analyzeWindow(rows, risk, [null]));
  assert.throws(() => math.analyzeWindow(rows, risk, null));
});

test('analyzeWindow keeps currencies separate and separates published from modeled accounting', () => {
  const drops = [
    {slot: 6, stake: 1, payout: 0.3, cur: 'SOL', verifiedMoney: true},
    {slot: 4, stake: 2, payout: 2.2, cur: 'sol', verifiedMoney: true},
    {slot: 5, stake: 1, payout: 0.5, cur: 'BTC', verifiedMoney: true},
    {slot: 6, stake: 1, payout: 0.2, cur: 'SOL', verifiedMoney: false},
    {slot: 6, stake: 1, payout: 0.2, cur: 'SOL'},
    {slot: 3, stake: 1, cur: 'SOL'},
    6
  ];
  const stats = math.analyzeWindow(12, 'medium', drops, {windowId: 'money'});
  assert.equal(stats.n, 7);
  assert.equal(stats.pricedCount, 4);
  assert.equal(stats.unpricedCount, 3);
  assert.ok(close(stats.verifiedCoverage, 4 / 7, 1e-15));
  assert.equal(stats.actualRtp, null, 'must not mix SOL and BTC');
  assert.deepEqual(Object.keys(stats.actualRtpByCurrency).sort(), ['BTC', 'SOL']);
  const sol = stats.actualRtpByCurrency.SOL;
  const btc = stats.actualRtpByCurrency.BTC;
  assert.ok(close(sol.wagered, 4, 1e-12));
  assert.ok(close(sol.returned, 2.7, 1e-12));
  assert.ok(close(sol.net, -1.3, 1e-12));
  assert.ok(close(sol.rtp, 0.675, 1e-12));
  assert.equal(sol.pricedCount, 3);
  assert.equal(sol.pricedDrops, 3);
  assert.ok(close(btc.wagered, 1, 1e-12));
  assert.ok(close(btc.returned, 0.5, 1e-12));
  assert.ok(close(btc.net, -0.5, 1e-12));
  assert.ok(close(btc.rtp, 0.5, 1e-12));
  assert.equal(btc.pricedCount, 1);
  assert.equal(btc.pricedDrops, 1);

  const selected = math.analyzeWindow(12, 'medium', drops, {currency: 'sol'});
  assert.ok(close(selected.actualRtp, 0.675, 1e-12));
  assert.equal(selected.actualRtpCurrency, 'SOL');
  const selectedMissing = math.analyzeWindow(12, 'medium', drops, {currency: 'USDT'});
  assert.equal(selectedMissing.actualRtp, null);

  const solOnly = math.analyzeWindow(12, 'medium', drops.filter(d => typeof d === 'number' || d.cur === 'SOL' || d.cur === 'sol'));
  assert.equal(solOnly.actualRtpByCurrency.BTC, undefined);

  // Custom observed configuration multipliers affect published accounting only.
  const custom = math.board(12, 'medium').multipliers.map(m => m * 0.98);
  const customStats = math.analyzeWindow(12, 'medium', [6, 6, 5], {customMultipliers: custom});
  const customBoard = math.publishedBoard(12, 'medium', custom);
  assert.ok(close(customStats.publishedExpectedRtp, customBoard.expectedRtp, 1e-12));
  let expectedPublishedSum = 0;
  for (const slot of [6, 6, 5]) expectedPublishedSum += custom[slot];
  assert.ok(close(customStats.publishedNetUnits, expectedPublishedSum - 3, 1e-12));
  assert.ok(close(customStats.modeledRtp, (math.board(12, 'medium').multipliers[6] * 2 + math.board(12, 'medium').multipliers[5]) / 3, 1e-12));
});

test('byCurrency preserves exact 18-decimal BigInt sums and rejects false/zero stakes', () => {
  const drops = [
    {slot: 6, stake: '0.000000000000000001', payout: '0.000000000000000002', cur: 'SOL', verifiedMoney: true},
    {slot: 6, stake: 0.1, payout: 0.2, cur: 'SOL', verifiedMoney: true},
    {slot: 6, stake: '0.000000000000000003', payout: '0', cur: 'SOL', verifiedMoney: true},
    {slot: 6, stake: 0, payout: 1, cur: 'SOL', verifiedMoney: true},
    {slot: 6, stake: '0', payout: 1, cur: 'SOL', verifiedMoney: true},
    {slot: 6, stake: 0.5, payout: 1, cur: 'SOL', verifiedMoney: false},
    {slot: 6, stake: -1, payout: 1, cur: 'SOL', verifiedMoney: true},
    {slot: 6, stake: 1, payout: -1, cur: 'SOL', verifiedMoney: true},
    {slot: 6, stake: 'not-a-number', payout: 1, cur: 'SOL', verifiedMoney: true},
    {slot: 6, stake: '0.0000000000000000001', payout: 1, cur: 'SOL', verifiedMoney: true},
    {slot: 6, stake: '0.123456789012345678', payout: '0.000000000000000001', cur: 'BTC', verifiedMoney: true}
  ];
  const stats = math.analyzeWindow(12, 'medium', drops, {windowId: 'decimal'});
  assert.equal(stats.n, 11);
  assert.equal(stats.pricedCount, 4);
  assert.equal(stats.unpricedCount, 7);
  const sol = stats.actualRtpByCurrency.SOL;
  const btc = stats.actualRtpByCurrency.BTC;
  assert.equal(sol.pricedDrops, 3);
  assert.equal(sol.pricedCount, 3);
  assert.equal(sol.wagered, '0.100000000000000004');
  assert.equal(sol.returned, '0.200000000000000002');
  assert.equal(sol.net, '0.099999999999999998');
  assert.ok(close(sol.rtp, 0.200000000000000002 / 0.100000000000000004, 1e-12));
  assert.equal(btc.pricedDrops, 1);
  assert.equal(btc.wagered, '0.123456789012345678');
  assert.equal(btc.returned, '0.000000000000000001');
  assert.equal(btc.net, '-0.123456789012345677');
  assert.ok(close(btc.rtp, 0.000000000000000001 / 0.123456789012345678, 1e-12));
  assert.equal(stats.actualRtp, null);

  // Values whose canonical decimal roundtrips through a JS number use numbers.
  const simple = math.analyzeWindow(12, 'medium', [
    {slot: 6, stake: 0.1, payout: 0.05, cur: 'SOL', verifiedMoney: true},
    {slot: 6, stake: 0.2, payout: 0.25, cur: 'SOL', verifiedMoney: true}
  ]);
  const solSimple = simple.actualRtpByCurrency.SOL;
  assert.equal(solSimple.wagered, 0.3);
  assert.equal(solSimple.returned, 0.3);
  assert.equal(solSimple.net, 0);
  assert.ok(close(solSimple.rtp, 1, 1e-15));
  assert.equal(simple.actualRtp, 1);
  assert.equal(simple.actualRtpCurrency, 'SOL');
});

test('analyzeWindow downsamples long curves while preserving extrema and exact drawdown', () => {
  const rows = 12;
  const risk = 'medium';
  const slots = sampleSlots(rows, risk, 600, 777);
  const stats = math.analyzeWindow(rows, risk, slots, {windowId: '600'});
  const ref = referenceCurve(rows, risk, slots);
  assert.equal(stats.n, 600);
  assert.ok(stats.curve.length <= 250);
  assert.equal(stats.curve.length, stats.drawdownCurve.length);
  assert.equal(stats.curve[0], 0);
  assert.ok(close(stats.curve[stats.curve.length - 1], ref.net, 1e-12));
  const fullMin = Math.min(...ref.curve);
  const fullMax = Math.max(...ref.curve);
  assert.ok(close(Math.min(...stats.curve), fullMin, 1e-12));
  assert.ok(close(Math.max(...stats.curve), fullMax, 1e-12));
  assert.ok(close(stats.maxDrawdownUnits, ref.maxDD, 1e-12));
  assert.ok(close(Math.max(...stats.drawdownCurve), stats.maxDrawdownUnits, 1e-12));
  assert.ok(close(stats.currentDrawdownUnits, ref.currentDD, 1e-12));
  assert.ok(close(stats.drawdownCurve[stats.drawdownCurve.length - 1], ref.currentDD, 1e-12));
  assert.equal(stats.tailMethod, 'saddlepoint-cgf');
  assert.equal(stats.exactTail, false);
  assert.equal(stats.chiSquare.valid, true);
});

test('classifyAnomaly implements all five tiers and discloses Bonferroni adjustment', () => {
  const base = {
    n: 50,
    targetN: 50,
    rows: 12,
    risk: 'medium',
    boardKey: '12:medium',
    tailMethod: 'exact-convolution'
  };
  assert.equal(math.classifyAnomaly({...base, lowerTailP: 0.02}).level, 'normal');
  assert.equal(math.classifyAnomaly({...base, lowerTailP: 0.0100001}).level, 'normal');
  assert.equal(math.classifyAnomaly({...base, lowerTailP: 0.01}).level, 'watch');
  assert.equal(math.classifyAnomaly({...base, lowerTailP: 0.0010001}).level, 'watch');
  assert.equal(math.classifyAnomaly({...base, lowerTailP: 0.001}).level, 'rare');
  assert.equal(math.classifyAnomaly({...base, lowerTailP: 0.0001001}).level, 'rare');
  assert.equal(math.classifyAnomaly({...base, lowerTailP: 0.0001}).level, 'extreme');
  assert.equal(math.classifyAnomaly({...base, lowerTailP: 0}).level, 'extreme');

  const insufficientN = math.classifyAnomaly({...base, n: 49, lowerTailP: 1e-9});
  assert.equal(insufficientN.level, 'insufficient_data');
  assert.equal(insufficientN.label, 'INSUFFICIENT DATA');
  assert.equal(insufficientN.pRaw, 1e-9);
  const insufficientP = math.classifyAnomaly({...base, lowerTailP: null});
  assert.equal(insufficientP.level, 'insufficient_data');
  assert.equal(insufficientP.pAdjusted, null);
  assert.equal(math.classifyAnomaly({...base, n: 10, targetN: 10, lowerTailP: 0.5}).level, 'normal');
  assert.equal(math.classifyAnomaly({...base, n: 24, targetN: null, lowerTailP: 0.5}).level, 'insufficient_data');
  assert.equal(math.classifyAnomaly({...base, n: 25, targetN: null, lowerTailP: 0.5}).level, 'normal');

  const adjusted = math.classifyAnomaly({...base, lowerTailP: 0.001}, {activeComparisons: 5});
  assert.equal(adjusted.level, 'watch', 'level uses Bonferroni-adjusted p');
  assert.equal(adjusted.rawLevel, 'rare', 'raw unadjusted level is exposed');
  assert.equal(adjusted.adjustedLevel, 'watch');
  assert.equal(adjusted.pRaw, 0.001);
  assert.equal(adjusted.pAdjusted, 0.005);
  assert.equal(adjusted.pEffective, 0.005);
  assert.deepEqual(Object.assign({}, adjusted.thresholds), {watch: 0.01, rare: 0.001, extreme: 0.0001});
  assert.equal(adjusted.sampleSize, 50);
  assert.equal(adjusted.windowSize, 50);
  assert.equal(adjusted.boardKey, '12:medium');
  assert.equal(adjusted.rows, 12);
  assert.equal(adjusted.risk, 'medium');
  assert.equal(adjusted.method, 'exact-convolution');
  assert.equal(adjusted.activeComparisons, 5);
  assert.ok(adjusted.assumptions.includes('Bonferroni'));
  assert.ok(adjusted.assumptions.includes('Retrospective'));
  assert.ok(adjusted.assumptions.includes('Repeated looks'));
  assert.ok(adjusted.assumptions.includes('complete rolling windows'));
  assert.ok(adjusted.retrospectiveNote.includes('not change future'));
  assert.ok(adjusted.retrospectiveNote.includes('due'));
  const exactThreshold = math.classifyAnomaly({...base, lowerTailP: 0.001}, {activeComparisons: 1});
  assert.equal(exactThreshold.level, 'rare');
  assert.equal(exactThreshold.rawLevel, 'rare');
  assert.equal(exactThreshold.pAdjusted, 0.001);
  const capped = math.classifyAnomaly({...base, lowerTailP: 0.4}, {activeComparisons: 100});
  assert.equal(capped.pAdjusted, 1);
  assert.equal(capped.level, 'normal');

  const custom = math.classifyAnomaly({...base, lowerTailP: 0.02}, {
    rareThreshold: 0.01, watchMultiplier: 5, extremeDivisor: 2
  });
  assert.equal(custom.level, 'watch');
  assert.deepEqual(Object.assign({}, custom.thresholds), {watch: 0.05, rare: 0.01, extreme: 0.005});
  assert.equal(math.classifyAnomaly({...base, lowerTailP: 0.004}, {
    rareThreshold: 0.01, watchMultiplier: 5, extremeDivisor: 2
  }).level, 'extreme');
  assert.equal(math.classifyAnomaly({...base, lowerTailP: 0.03}, {minSample: 100}).level, 'insufficient_data');

  // Invalid probabilities are rejected into insufficient_data, never extreme/normal.
  for (const badP of [-0.1, -1e-9, 1.0000001, 2, NaN, Infinity]) {
    const invalid = math.classifyAnomaly({...base, lowerTailP: badP});
    assert.equal(invalid.pRaw, null);
    assert.equal(invalid.level, 'insufficient_data');
    assert.equal(invalid.rawLevel, 'insufficient_data');
  }

  // Above-mean complete windows classify normal with null p and bounds exposed.
  const aboveMean = math.classifyAnomaly({
    n: 50,
    targetN: 50,
    rows: 12,
    risk: 'medium',
    boardKey: '12:medium',
    tailMethod: 'above-mean',
    aboveMean: true,
    exactTail: false,
    lowerTailP: null,
    estimatedP: null,
    cdfBounds: {lower: 0.58, upper: 1}
  }, {activeComparisons: 5});
  assert.equal(aboveMean.level, 'normal');
  assert.equal(aboveMean.rawLevel, 'normal');
  assert.equal(aboveMean.pRaw, null);
  assert.equal(aboveMean.pAdjusted, null);
  assert.equal(aboveMean.aboveMean, true);
  assert.equal(aboveMean.alertWithheld, false);

  // Unvalidated saddlepoint estimates are fail-closed: rigorous upper bound
  // controls alerts, and the separate estimate is disclosed.
  const unvalidated = math.classifyAnomaly({
    n: 300,
    targetN: null,
    rows: 16,
    risk: 'high',
    boardKey: '16:high',
    tailMethod: 'saddlepoint-cgf',
    exactTail: false,
    aboveMean: false,
    lowerTailP: null,
    estimatedP: 1e-8,
    cdfBounds: {lower: 0, upper: 0.9}
  }, {activeComparisons: 5});
  assert.equal(unvalidated.level, 'normal');
  assert.equal(unvalidated.rawLevel, 'normal');
  assert.equal(unvalidated.pRaw, null);
  assert.equal(unvalidated.pAdjusted, null);
  assert.equal(unvalidated.estimatedP, 1e-8);
  assert.equal(unvalidated.pUpperBound, 0.9);
  assert.equal(unvalidated.pEffective, Math.min(1, 0.9 * 5));
  assert.equal(unvalidated.alertWithheld, true);
  assert.ok(unvalidated.assumptions.includes('Unvalidated'));
  assert.ok(unvalidated.assumptions.includes('alert withheld'));
  const rigorousBoundAlert = math.classifyAnomaly({
    n: 300,
    targetN: null,
    rows: 12,
    risk: 'medium',
    boardKey: '12:medium',
    tailMethod: 'saddlepoint-cgf',
    exactTail: false,
    aboveMean: false,
    lowerTailP: null,
    estimatedP: 1e-9,
    cdfBounds: {lower: 0, upper: 0.000001}
  }, {activeComparisons: 1});
  assert.equal(rigorousBoundAlert.level, 'extreme');
  assert.equal(rigorousBoundAlert.rawLevel, 'extreme');
  assert.equal(rigorousBoundAlert.alertWithheld, false);
});

test('analyzeAllWindows computes rolling, session, and lifetime windows with adjusted p-values', () => {
  const rows = 8;
  const risk = 'low';
  const lifetime = sampleSlots(rows, risk, 120, 2026);
  const session = lifetime.slice(-30);
  const result = math.analyzeAllWindows(rows, risk, session, lifetime);
  assert.deepEqual(Object.keys(result.windows), ['10', '25', '50', '100', '250', 'session', 'lifetime']);
  assert.equal(result.primaryWindow, '50');
  assert.equal(result.board.rows, rows);
  assert.equal(result.profile.key, '8:low');
  assert.equal(result.activeComparisons, 4);
  assert.ok(result.methodologyNote.includes('Bonferroni'));
  assert.ok(result.methodologyNote.includes('saddlepoint'));
  assert.ok(result.methodologyNote.includes('not predictive'));

  for (const w of [10, 25, 50, 100, 250]) {
    const win = result.windows[String(w)];
    const direct = math.analyzeWindow(rows, risk, lifetime.slice(-w), {windowId: String(w), targetN: w});
    assert.equal(win.windowId, String(w));
    assert.equal(win.n, Math.min(w, lifetime.length));
    assert.equal(win.complete, w <= lifetime.length);
    assert.equal(win.observedReturnUnits, direct.observedReturnUnits);
    assert.equal(win.netUnits, direct.netUnits);
    assert.equal(win.maxLossStreak, direct.maxLossStreak);
    assert.equal(win.maxDrawdownUnits, direct.maxDrawdownUnits);
    assert.equal(win.lowerTailP, direct.lowerTailP);
    assert.deepEqual(win.slotCounts, direct.slotCounts);
    assert.equal(win.classification.activeComparisons, 4);
    if (win.classification.pRaw !== null) {
      assert.ok(close(win.classification.pAdjusted, Math.min(1, win.classification.pRaw * 4), 1e-15));
    }
  }
  const sessionWin = result.windows.session;
  const directSession = math.analyzeWindow(rows, risk, session, {windowId: 'session', targetN: null});
  assert.equal(sessionWin.n, 30);
  assert.equal(sessionWin.complete, true);
  assert.equal(sessionWin.observedReturnUnits, directSession.observedReturnUnits);
  assert.equal(sessionWin.lowerTailP, directSession.lowerTailP);
  assert.equal(sessionWin.classification.activeComparisons, 4);
  const lifetimeWin = result.windows.lifetime;
  const directLifetime = math.analyzeWindow(rows, risk, lifetime, {windowId: 'lifetime', targetN: null});
  assert.equal(lifetimeWin.n, 120);
  assert.equal(lifetimeWin.complete, true);
  assert.equal(lifetimeWin.observedReturnUnits, directLifetime.observedReturnUnits);
  assert.equal(lifetimeWin.lowerTailP, directLifetime.lowerTailP);
  assert.equal(lifetimeWin.tailMethod, directLifetime.tailMethod);
  assert.equal(lifetimeWin.exactTail, directLifetime.exactTail);
  assert.equal(lifetimeWin.classification.activeComparisons, 4);
  assert.equal(lifetimeWin.publishedExpectedRtp, math.publishedBoard(rows, risk).expectedRtp);
  const pubRow = math.publishedBoard(rows, risk);
  const expectedLifetimePubNet = lifetime.reduce((sum, slot) => sum + pubRow.multipliers[slot], 0) - lifetime.length;
  assert.ok(close(lifetimeWin.publishedNetUnits, expectedLifetimePubNet, 1e-10));

  const selected = math.analyzeAllWindows(rows, risk, session, lifetime, null, {primaryWindow: 25});
  assert.equal(selected.primaryWindow, '25');
  const noDrops = math.analyzeAllWindows(rows, risk, [], []);
  assert.equal(noDrops.activeComparisons, 0);
  for (const key of ['10', '25', '50', '100', '250', 'session', 'lifetime']) {
    assert.equal(noDrops.windows[key].classification.level, 'insufficient_data');
  }
});

test('analyzeAllWindows merges archived lifetime rollup accurately with retained drops', () => {
  const rows = 12;
  const risk = 'medium';
  const allSlots = sampleSlots(rows, risk, 100, 9001);
  const earlySlots = allSlots.slice(0, 60);
  const lateSlots = allSlots.slice(60);
  const earlyStats = math.analyzeWindow(rows, risk, earlySlots);
  const lateDrops = lateSlots.map((slot, i) => ({
    slot,
    stake: 1,
    payout: slot === 0 ? 35 : 0.5,
    cur: 'SOL',
    verifiedMoney: i !== 5
  }));
  const latePriced = lateDrops.filter(d => d.verifiedMoney).length;
  const lateWagered = lateDrops.filter(d => d.verifiedMoney).reduce((s, d) => s + d.stake, 0);
  const lateReturned = lateDrops.filter(d => d.verifiedMoney).reduce((s, d) => s + d.payout, 0);

  const rollup = {
    count: earlySlots.length,
    sumModeledMult: earlyStats.observedReturnUnits,
    sumPublishedMult: earlyStats.publishedNetUnits + earlySlots.length,
    slotCounts: earlyStats.slotCounts.slice(),
    maxLossStreak: earlyStats.maxLossStreak,
    maxDrawdownUnits: earlyStats.maxDrawdownUnits,
    peakNetUnits: Math.max(0, ...earlyStats.curve),
    endNetUnits: earlyStats.netUnits,
    endLossStreak: earlyStats.currentLossStreak,
    byCurrency: {
      SOL: {wagered: 10, returned: 12, pricedDrops: 10},
      BTC: {wagered: 5, returned: 4, pricedDrops: 5}
    }
  };
  const result = math.analyzeAllWindows(rows, risk, lateDrops, lateDrops, rollup);
  const life = result.windows.lifetime;
  const direct = math.analyzeWindow(rows, risk, allSlots, {windowId: 'lifetime', targetN: null});

  assert.equal(life.n, 100);
  assert.ok(close(life.observedReturnUnits, direct.observedReturnUnits, 1e-11));
  assert.ok(close(life.netUnits, direct.netUnits, 1e-11));
  assert.deepEqual(life.slotCounts, direct.slotCounts);
  assert.ok(close(life.sampleVariance, direct.sampleVariance, 1e-10));
  assert.ok(close(life.sampleStdDev, direct.sampleStdDev, 1e-10));
  assert.equal(life.currentLossStreak, direct.currentLossStreak);
  assert.equal(life.maxLossStreak, direct.maxLossStreak);
  assert.ok(close(life.maxDrawdownUnits, direct.maxDrawdownUnits, 1e-10));
  assert.ok(close(life.currentDrawdownUnits, direct.currentDrawdownUnits, 1e-10));
  assert.equal(life.lowerTailP, direct.lowerTailP);
  assert.equal(life.tailMethod, direct.tailMethod);
  assert.equal(life.exactTail, direct.exactTail);
  assert.equal(life.curve[0], 0);
  assert.ok(close(life.curve[life.curve.length - 1], life.netUnits, 1e-10));
  assert.ok(close(life.publishedNetUnits, direct.publishedNetUnits, 1e-10));
  assert.equal(life.chiSquare.valid, true);
  assert.equal(life.chiSquare.df, life.chiSquare.pooledBins - 1);

  const sol = life.actualRtpByCurrency.SOL;
  const btc = life.actualRtpByCurrency.BTC;
  assert.ok(close(sol.wagered, 10 + lateWagered, 1e-12));
  assert.ok(close(sol.returned, 12 + lateReturned, 1e-12));
  assert.ok(close(sol.net, (12 + lateReturned) - (10 + lateWagered), 1e-12));
  assert.ok(close(sol.rtp, (12 + lateReturned) / (10 + lateWagered), 1e-12));
  assert.equal(sol.pricedCount, 10 + latePriced);
  assert.ok(close(btc.wagered, 5, 1e-12));
  assert.ok(close(btc.returned, 4, 1e-12));
  assert.ok(close(btc.rtp, 0.8, 1e-12));
  assert.equal(btc.pricedCount, 5);
  assert.equal(life.pricedCount, 15 + latePriced);
  assert.equal(life.unpricedCount, 100 - (15 + latePriced));
  assert.ok(close(life.verifiedCoverage, (15 + latePriced) / 100, 1e-15));
  assert.equal(life.actualRtp, null);

  // Rolling windows use the retained lifetime stream tail, not session fallback.
  const rolling10 = result.windows['10'];
  const tail10 = lateSlots.slice(-10);
  const directTail10 = math.analyzeWindow(rows, risk, tail10, {targetN: 10});
  assert.equal(rolling10.n, 10);
  assert.equal(rolling10.complete, true);
  assert.equal(rolling10.observedReturnUnits, directTail10.observedReturnUnits);
  assert.equal(result.activeComparisons, 2);
  assert.ok(close(life.classification.pAdjusted, Math.min(1, life.classification.pRaw * 2), 1e-15));

  // Archive-only lifetime window still exposes exact rollup aggregates.
  const archiveOnly = math.analyzeAllWindows(rows, risk, [], [], rollup);
  const only = archiveOnly.windows.lifetime;
  assert.equal(only.n, 60);
  assert.ok(close(only.observedReturnUnits, earlyStats.observedReturnUnits, 1e-12));
  assert.deepEqual(only.slotCounts, earlyStats.slotCounts);
  assert.equal(only.maxLossStreak, earlyStats.maxLossStreak);
  assert.equal(only.currentLossStreak, earlyStats.currentLossStreak);
  assert.ok(close(only.maxDrawdownUnits, earlyStats.maxDrawdownUnits, 1e-12));
  assert.equal(only.curve[0], 0);
  assert.ok(close(only.curve[only.curve.length - 1], only.netUnits, 1e-12));
  assert.equal(only.actualRtp, null);
});

test('all 27 boards build all five exact CDFs quickly and cache them with bounded size', () => {
  const fresh = loadMath();
  const start = performance.now();
  let totalCells = 0;
  let maxLength = 0;
  for (const rows of fresh.ALL_ROWS) {
    for (const risk of fresh.ALL_RISKS) {
      const cdf250 = fresh.exactLowerTailCdf(rows, risk, 250);
      assert.equal(Object.prototype.toString.call(cdf250), '[object Float64Array]');
      maxLength = Math.max(maxLength, cdf250.length);
      assert.ok(cdf250.length <= 2479, 'bounded max CDF length');
      for (const w of fresh.WINDOWS) {
        const cdf = fresh.exactLowerTailCdf(rows, risk, w);
        assert.notStrictEqual(cdf, fresh.exactLowerTailCdf(rows, risk, w), 'defensive copy');
        assert.equal(cdf.length, fresh.exactLowerTailCdf(rows, risk, w).length);
        totalCells += cdf.length;
      }
    }
  }
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 3000, `27 boards x 5 exact CDFs took ${elapsed}ms`);
  assert.ok(maxLength <= 2479, `max CDF length ${maxLength}`);
  // Sum of all 27x5 cached arrays stays bounded (well under a few MB).
  assert.ok(totalCells < 27 * 5000, `total cached cells ${totalCells}`);

  for (const def of MATH_BOARDS) {
    const meanW = exactBoardMean(def.rows, def.half).meanW;
    for (const w of [10, 25, 50, 100, 250]) {
      const cdf = fresh.exactLowerTailCdf(def.rows, def.risk, w);
      assert.equal(cdf.length, Math.floor(w * meanW) + 1);
    }
  }
  assert.equal(fresh.exactLowerTailCdf(12, 'medium', 250).length, Math.floor(250 * 9.89892578125) + 1);
});
