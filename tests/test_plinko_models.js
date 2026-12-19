'use strict';

// Independent numerical audit of the Protocol V1 Plinko model evaluator:
//   node --test tests/test_plinko_models.js
//
// Every expected probability, exact lower-tail CDF, prediction, gain, loss,
// trace row, and signal classification below is derived from independent
// combinatorial / BigInt arithmetic. plinkoModels is only compared against
// that reference; it is never used to produce its own oracle.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');

const TOOLS = path.join(__dirname, '..', 'tools');
const mathSource = fs.readFileSync(path.join(TOOLS, 'plinko_math.js'), 'utf8');
const modelsSource = fs.readFileSync(path.join(TOOLS, 'plinko_models.js'), 'utf8');

function loadModels() {
  // Same script-scope arrangement as the browser: plinko_math.js followed by
  // plinko_models.js in one shared global lexical environment.
  const context = vm.createContext({});
  const loaded = vm.runInContext(
    '"use strict";\n' + mathSource + '\n' + modelsSource + '\n;plinkoModels;',
    context,
    { filename: 'plinko_models.js' }
  );
  assert.equal(typeof loaded.evaluate, 'function');
  return loaded;
}

const models = loadModels();
const rawEvaluate = models.evaluate;
function evaluate(log) {
  // Normalize the vm-realm arrays/objects into this realm so deepStrictEqual
  // checks values rather than cross-realm Array.prototype identity.
  return JSON.parse(JSON.stringify(rawEvaluate(log)));
}
// ---------------------------------------------------------------------------

const BINOM = (() => {
  const out = [1n];
  for (let k = 1; k <= 16; k++) {
    out.push((out[k - 1] * BigInt(17 - k)) / BigInt(k));
  }
  return out;
})();

assert.equal(BINOM.reduce((sum, c) => sum + c, 0n), 65536n);

const CATEGORY_COUNTS = Array(7).fill(0n);
for (let slot = 0; slot <= 16; slot++) {
  const j = Math.min(slot, 16 - slot, 6);
  CATEGORY_COUNTS[j] += BINOM[slot];
}
assert.deepEqual(
  CATEGORY_COUNTS.map(String),
  ['2', '32', '240', '1120', '3640', '8736', '51766']
);
assert.equal(CATEGORY_COUNTS.reduce((sum, c) => sum + c, 0n), 65536n);

// Exact dyadic probabilities, matching the normalized binomial outcome model.
const P = CATEGORY_COUNTS.map(c => Number(c) / 65536);

// ---------------------------------------------------------------------------
// Independent exact lower-tail CDF for a 50-drop 16 High window
// ---------------------------------------------------------------------------

// Normalized 16 High lattice weights (symmetric, edge -> center).
const HIGH_WEIGHTS = [
  5000, 650, 130, 45, 20, 10, 1, 1, 1, 1, 1, 10, 20, 45, 130, 650, 5000
];

const PATH_WEIGHT_SUM = HIGH_WEIGHTS.reduce(
  (sum, w, slot) => sum + BigInt(w) * BINOM[slot],
  0n
);
// fairTotal = 50 * meanWeight = 50 * PATH_WEIGHT_SUM / 65536.
const FAIR_WINDOW_SCALED = 50n * PATH_WEIGHT_SUM;
const SIGNAL_LIMIT = Number(FAIR_WINDOW_SCALED / 65536n);

function bigRatioToNumber(numerator, exponent) {
  // numerator / 2^exponent, converted without overflowing Number(numerator).
  if (numerator === 0n) return 0;
  const bits = numerator.toString(2).length;
  if (bits <= 53) return Number(numerator) * 2 ** -exponent;
  const shift = bits - 53;
  const top = Number(numerator >> BigInt(shift));
  return top * 2 ** (shift - exponent);
}

const SIGNAL_CDF = (() => {
  // exact path counts over 50 drops, truncated at floor(fairTotal) because
  // plinkoMath.score only reports a lower-tail p when sumWeight < fairTotal.
  const agg = new Map();
  for (let slot = 0; slot <= 16; slot++) {
    const w = HIGH_WEIGHTS[slot];
    agg.set(w, (agg.get(w) || 0n) + BINOM[slot]);
  }
  const outcomes = Array.from(agg.entries())
    .filter(([w]) => w <= SIGNAL_LIMIT)
    .sort((a, b) => a[0] - b[0]);

  let dist = Array(SIGNAL_LIMIT + 1).fill(0n);
  dist[0] = 1n;
  for (let step = 0; step < 50; step++) {
    const next = Array(SIGNAL_LIMIT + 1).fill(0n);
    for (const [w, count] of outcomes) {
      for (let s = 0; s + w <= SIGNAL_LIMIT; s++) {
        if (dist[s] !== 0n) next[s + w] += dist[s] * count;
      }
    }
    dist = next;
  }
  const cdf = new Array(SIGNAL_LIMIT + 1);
  let acc = 0n;
  for (let s = 0; s <= SIGNAL_LIMIT; s++) {
    acc += dist[s];
    // 50 drops, each slot has probability C(16, slot) / 2^16 => denominator 2^800.
    cdf[s] = bigRatioToNumber(acc, 50 * 16);
  }
  return cdf;
})();

function exactLowerTailForSum(sumWeight) {
  // Mirrors plinkoMath.score(...).p semantics: p only below fairTotals.
  if (BigInt(sumWeight) * 65536n < FAIR_WINDOW_SCALED) {
    return SIGNAL_CDF[sumWeight];
  }
  return null;
}

// ---------------------------------------------------------------------------
// Independent prefix-only oracle for plinkoModels.evaluate(log)
// ---------------------------------------------------------------------------

const BUCKET = slot => Math.min(slot, 16 - slot, 6);

function oracleEvaluate(log) {
  const n = log.length;
  const counts = Array(7).fill(0);
  const learned = Array(7).fill(0);
  const recent = Array(7).fill(0);
  const window = [];
  let prior = 0;
  let breaks = 0;
  const totals = Array(5).fill(0);
  const trace = [[0, 0, 0, 0, 0, 0]];
  const signals = Array.from({ length: 4 }, () => [0, 0]);

  for (let i = 0; i < n; i++) {
    const ch = log[i];
    const code = ch.charCodeAt(0);
    const lowercase = code >= 97;
    const slot = lowercase ? code - 97 : code - 65;
    if (slot < 0 || slot > 16) throw new RangeError('oracle: bad slot');
    const j = BUCKET(slot);

    if (i > 0 && lowercase) {
      breaks++;
      learned.fill(0);
      recent.fill(0);
      window.length = 0;
      prior = 0;
    }

    // Every candidate prediction uses only the prefix seen so far.
    const base = P[j];
    const qIndependent = base;
    const qLearned = (200 * base + learned[j]) / (200 + prior);
    const qRecent = (200 * base + recent[j]) / (200 + window.length);

    let qPersistence = base;
    let qReversal = base;
    if (window.length === 50) {
      const lowFraction = recent[6] / 50;
      const shift = (lowFraction - P[6]) / 4;
      const q6p = P[6] + shift;
      const q6r = P[6] - shift;
      qPersistence = j === 6 ? q6p : (base * (1 - q6p)) / (1 - P[6]);
      qReversal = j === 6 ? q6r : (base * (1 - q6r)) / (1 - P[6]);
    }

    const predictions = [
      qIndependent,
      qLearned,
      qRecent,
      qPersistence,
      qReversal
    ];
    for (let m = 0; m < 5; m++) totals[m] += Math.log(predictions[m]);

    // Diagnostic signal based on the PREVIOUS continuous 50 drops only.
    if (window.length === 50) {
      let sumWeight = 0;
      for (const s of window) sumWeight += HIGH_WEIGHTS[s];
      const pTail = exactLowerTailForSum(sumWeight);
      const tail = pTail === null ? 1 : pTail;
      const tier = tail <= 0.0001 ? 3 : tail <= 0.001 ? 2 : tail <= 0.01 ? 1 : 0;
      signals[tier][0] += 1;
      if (j < 6) signals[tier][1] += 1;
    }

    counts[j]++;
    learned[j]++;
    if (window.length === 50) {
      const removed = window.shift();
      recent[BUCKET(removed)]--;
    }
    recent[j]++;
    window.push(slot);
    prior++;

    if ((i + 1) % 250 === 0 || i + 1 === n) {
      const g = totals.map(v => v - totals[0]);
      trace.push([i + 1, ...g]);
    }
  }

  const gain = totals.map(v => v - totals[0]);
  const loss = totals.map(v => (n ? -v / n : 0));
  return { n, breaks, counts, loss, gain, trace, signals };
}

// ---------------------------------------------------------------------------
// Comparison helpers
// ---------------------------------------------------------------------------

function assertClose(actual, expected, label, tol = 1e-9) {
  assert.equal(typeof actual, 'number', `${label}: expected number`);
  assert.ok(Number.isFinite(actual), `${label}: non-finite value ${actual}`);
  assert.ok(Number.isFinite(expected), `${label}: non-finite oracle ${expected}`);
  const diff = Math.abs(actual - expected);
  const scale = Math.max(1, Math.abs(expected));
  assert.ok(
    diff <= tol * scale,
    `${label}: actual=${actual} expected=${expected} diff=${diff}`
  );
}

const EXACT_FIELDS = ['breaks', 'counts', 'gain', 'loss', 'n', 'signals', 'trace'];

function assertResultMatchesOracle(actual, expected, label = 'evaluate') {
  assert.deepEqual(
    Object.keys(actual).sort(),
    EXACT_FIELDS,
    `${label}: exact output fields`
  );
  assert.equal(actual.n, expected.n, `${label}: n`);
  assert.equal(actual.breaks, expected.breaks, `${label}: breaks`);
  assert.deepEqual(actual.counts, expected.counts, `${label}: counts`);
  assert.deepEqual(actual.signals, expected.signals, `${label}: signals`);

  assert.ok(Array.isArray(actual.loss) && actual.loss.length === 5, `${label}: loss shape`);
  assert.ok(Array.isArray(actual.gain) && actual.gain.length === 5, `${label}: gain shape`);
  assert.equal(actual.gain[0], 0, `${label}: baseline gain must be exactly 0`);

  for (let m = 0; m < 5; m++) {
    assertClose(actual.loss[m], expected.loss[m], `${label}: loss[${m}]`);
    assertClose(actual.gain[m], expected.gain[m], `${label}: gain[${m}]`);
  }

  if (actual.n > 0) {
    // loss[m] = loss[0] - gain[m] / n, because gain is vs Independent.
    for (let m = 0; m < 5; m++) {
      assertClose(
        actual.loss[m],
        actual.loss[0] - actual.gain[m] / actual.n,
        `${label}: loss/gain identity[${m}]`
      );
    }
  } else {
    assert.deepEqual(actual.loss, [0, 0, 0, 0, 0], `${label}: empty loss`);
    assert.deepEqual(actual.gain, [0, 0, 0, 0, 0], `${label}: empty gain`);
  }

  const expectedTraceLen = 1 + Math.ceil(actual.n / 250);
  assert.equal(actual.trace.length, expectedTraceLen, `${label}: trace length`);
  assert.equal(expected.trace.length, expectedTraceLen, `${label}: oracle trace length`);
  for (let i = 0; i < expectedTraceLen; i++) {
    const row = actual.trace[i];
    const oracleRow = expected.trace[i];
    assert.ok(Array.isArray(row) && row.length === 6, `${label}: trace row ${i} shape`);
    assert.equal(row[0], Math.min(250 * i, actual.n), `${label}: trace row ${i} n`);
    assert.equal(row[1], 0, `${label}: trace row ${i} baseline gain`);
    assert.equal(oracleRow.length, 6);
    assert.equal(oracleRow[0], row[0]);
    for (let m = 0; m < 5; m++) {
      assertClose(row[m + 1], oracleRow[m + 1], `${label}: trace[${i}][${m + 1}]`);
    }
  }
  const last = actual.trace[actual.trace.length - 1];
  for (let m = 0; m < 5; m++) {
    assertClose(last[m + 1], actual.gain[m], `${label}: final trace == gain[${m}]`);
  }

  assert.equal(
    actual.counts.reduce((sum, c) => sum + c, 0),
    actual.n,
    `${label}: counts sum to n`
  );
}

// ---------------------------------------------------------------------------
// Deterministic synthetic data helpers
// ---------------------------------------------------------------------------

function makeRng(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleCategory(rng, probabilities) {
  const u = rng();
  let acc = 0;
  for (let j = 0; j < probabilities.length; j++) {
    acc += probabilities[j];
    if (u < acc) return j;
  }
  return probabilities.length - 1;
}

const CATEGORY_SLOTS = [
  [0, 16],
  [1, 15],
  [2, 14],
  [3, 13],
  [4, 12],
  [5, 11],
  [6, 7, 8, 9, 10]
];

function categoriesToLog(categories) {
  // Cycle through every slot in each bucket; symmetric weights ensure this
  // exercises the full A-Q parser without changing any category or signal math.
  let out = '';
  for (let i = 0; i < categories.length; i++) {
    const slots = CATEGORY_SLOTS[categories[i]];
    const slot = slots[i % slots.length];
    out += String.fromCharCode(65 + slot);
  }
  return out;
}

function makeNullCategories(length, seed) {
  const rng = makeRng(seed);
  const out = new Array(length);
  for (let i = 0; i < length; i++) out[i] = sampleCategory(rng, P);
  return out;
}

function makePersistenceCategories(length, seed) {
  // Two-state Markov low bucket rate with stationary marginal p6:
  // low state p6 = 0.95, high state p6 = 0.30, long low-state runs.
  const rng = makeRng(seed);
  const pLow = 0.95;
  const pHigh = 0.3;
  const stayLow = 0.98;
  const wLow = (P[6] - pHigh) / (pLow - pHigh);
  const lowToHigh = 1 - stayLow;
  const highToLow = (lowToHigh * wLow) / (1 - wLow);
  const nonLowP = P.slice(0, 6).map(x => x / (1 - P[6]));
  let lowState = rng() < wLow ? 1 : 0;
  const out = new Array(length);
  for (let t = 0; t < length; t++) {
    const p6 = lowState ? pLow : pHigh;
    const j = rng() < p6 ? 6 : sampleCategory(rng, nonLowP);
    out[t] = j;
    if (lowState) {
      if (rng() > stayLow) lowState = 0;
    } else if (rng() < highToLow) {
      lowState = 1;
    }
  }
  return out;
}

function makeMeanRevertingCategories(length, seed) {
  // Mean-reverting low-rate process: true conditional p6 moves against the
  // previous 50 low fraction, centered on p6. Reversal is the matching model.
  const rng = makeRng(seed);
  const strength = 0.8;
  const nonLowP = P.slice(0, 6).map(x => x / (1 - P[6]));
  const win = [];
  let lowCount = 0;
  const out = new Array(length);
  for (let t = 0; t < length; t++) {
    const frac = win.length === 50 ? lowCount / 50 : P[6];
    const p6 = Math.min(0.95, Math.max(0.05, P[6] - strength * (frac - P[6])));
    const j = rng() < p6 ? 6 : sampleCategory(rng, nonLowP);
    out[t] = j;
    if (j === 6) lowCount++;
    win.push(j);
    if (win.length > 50) {
      if (win.shift() === 6) lowCount--;
    }
  }
  return out;
}

// Contract decision rule (evaluate itself returns only the exact fields above;
// this is the specified ranking interpretation applied to gain):
// no winner before 30,000, and the top model must beat every other by >= ln(80).
const LN_80 = Math.log(4 / 0.05);
assertClose(LN_80, Math.log(80), 'ln(4/.05) == ln(80)', 1e-15);

function rankModels(result) {
  const order = result.gain
    .map((gain, index) => ({ gain, index }))
    .sort((a, b) => b.gain - a.gain || a.index - b.index);
  const top = order[0];
  const runnerUp = order[1];
  const beatsAll =
    result.n >= 30000 &&
    result.gain.every((g, i) => i === top.index || top.gain - g >= LN_80);
  return {
    top: top.index,
    topGain: top.gain,
    runnerUp: runnerUp.index,
    gapToRunnerUp: top.gain - runnerUp.gain,
    meetsThreshold: beatsAll,
    winner: beatsAll ? top.index : null
  };
}

// ---------------------------------------------------------------------------
// Surface, empty input, and independent bucket math
// ---------------------------------------------------------------------------

test('empty input returns exact zero-valued aggregate shape', () => {
  const result = evaluate('');
  assert.deepEqual(Object.keys(result).sort(), EXACT_FIELDS);
  assert.deepEqual(result, {
    n: 0,
    breaks: 0,
    counts: [0, 0, 0, 0, 0, 0, 0],
    loss: [0, 0, 0, 0, 0],
    gain: [0, 0, 0, 0, 0],
    trace: [[0, 0, 0, 0, 0, 0]],
    signals: [[0, 0], [0, 0], [0, 0], [0, 0]]
  });
  assertResultMatchesOracle(result, oracleEvaluate(''));
});

test('all 17 slots and both cases map to the seven independent binomial buckets', () => {
  for (let slot = 0; slot <= 16; slot++) {
    const j = Math.min(slot, 16 - slot, 6);
    const expectedLoss = -Math.log(P[j]);
    for (const ch of [
      String.fromCharCode(65 + slot),
      String.fromCharCode(97 + slot)
    ]) {
      const result = evaluate(ch);
      const expectedCounts = Array(7).fill(0);
      expectedCounts[j] = 1;
      assert.equal(result.n, 1, `${ch}: n`);
      assert.equal(result.breaks, 0, `${ch}: first lowercase is not a break`);
      assert.deepEqual(result.counts, expectedCounts, `${ch}: bucket counts`);
      assert.deepEqual(result.gain, [0, 0, 0, 0, 0], `${ch}: no history, all equal p`);
      for (let m = 0; m < 5; m++) {
        assertClose(result.loss[m], expectedLoss, `${ch}: loss[${m}]`);
      }
      assert.equal(result.trace.length, 2, `${ch}: trace includes endpoint 1`);
      assert.deepEqual(result.trace[0], [0, 0, 0, 0, 0, 0]);
      assert.deepEqual(result.trace[1], [1, 0, 0, 0, 0, 0]);
      assert.deepEqual(result.signals, [[0, 0], [0, 0], [0, 0], [0, 0]]);
      assertResultMatchesOracle(result, oracleEvaluate(ch), `single ${ch}`);
    }
  }
});

test('probability table sums to one and a lowercase first character is not a break', () => {
  const sumP = P.reduce((a, b) => a + b, 0);
  assertClose(sumP, 1, 'binomial category probabilities sum', 1e-15);

  const lowerFirst = evaluate('aABGQ');
  const upperFirst = evaluate('AABGQ');
  assert.deepEqual(lowerFirst, upperFirst);
  assert.equal(lowerFirst.breaks, 0);
  assertResultMatchesOracle(lowerFirst, oracleEvaluate('aABGQ'));
});

// ---------------------------------------------------------------------------
// 30,000 outcomes, all models, trace, and independent prefix-only oracle
// ---------------------------------------------------------------------------

test('30,000 outcomes match the independent oracle across all models and trace', () => {
  const log = categoriesToLog(makeNullCategories(30000, 123456789));
  assert.equal(log.length, 30000);

  const started = performance.now();
  const result = evaluate(log);
  const elapsedMs = performance.now() - started;

  const expected = oracleEvaluate(log);
  assertResultMatchesOracle(result, expected, '30k');
  assert.equal(result.n, 30000);
  assert.equal(result.breaks, 0);
  assert.equal(result.trace.length, 121);
  assert.equal(result.trace[result.trace.length - 1][0], 30000);
  assert.equal(
    result.signals.reduce((sum, row) => sum + row[0], 0),
    29950,
    'one diagnostic row per observation with 50 previous continuous drops'
  );
  assert.ok(elapsedMs < 5000, `30k evaluation took ${elapsedMs.toFixed(1)} ms`);

  // Independent check that random trace checkpoints equal evaluating only that prefix.
  for (const checkpoint of [250, 750, 5000, 30000]) {
    const prefix = log.slice(0, checkpoint);
    const prefixExpected = oracleEvaluate(prefix);
    const row = result.trace[checkpoint / 250];
    assert.equal(row[0], checkpoint);
    for (let m = 0; m < 5; m++) {
      assertClose(row[m + 1], prefixExpected.gain[m], `prefix ${checkpoint} gain[${m}]`);
    }
    if (checkpoint === 30000) {
      for (let m = 0; m < 5; m++) {
        assertClose(row[m + 1], result.gain[m], `final gain[${m}]`);
      }
    }
  }
});

test('trace checkpoints occur at 0, every 250, and a non-multiple endpoint', () => {
  for (const length of [1, 249, 250, 251, 499, 500, 501]) {
    const log = categoriesToLog(makeNullCategories(length, 7000 + length));
    const result = evaluate(log);
    assertResultMatchesOracle(result, oracleEvaluate(log), `length ${length}`);
    const expectedNs = [0];
    for (let k = 250; k <= length; k += 250) expectedNs.push(k);
    if (length % 250 !== 0) expectedNs.push(length);
    assert.deepEqual(result.trace.map(row => row[0]), expectedNs, `trace n at ${length}`);
  }
});

// ---------------------------------------------------------------------------
// Continuity and reset behavior across breaks
// ---------------------------------------------------------------------------

test('lowercase breaks reset sequential memory but not cumulative score or counts', () => {
  const seg1 = categoriesToLog(makeNullCategories(120, 101));
  const seg2 = categoriesToLog(makeNullCategories(120, 202));
  const marker = 'a';

  const first = evaluate(seg1);
  const freshSegment = evaluate(marker + seg2);
  const joined = evaluate(seg1 + marker + seg2);
  const joinedExpected = oracleEvaluate(seg1 + marker + seg2);

  assertResultMatchesOracle(joined, joinedExpected, 'joined with break');
  assertResultMatchesOracle(first, oracleEvaluate(seg1), 'segment 1');
  assertResultMatchesOracle(freshSegment, oracleEvaluate(marker + seg2), 'fresh segment');

  assert.equal(joined.breaks, 1);
  assert.equal(first.breaks, 0);
  assert.equal(freshSegment.breaks, 0);

  for (let j = 0; j < 7; j++) {
    assert.equal(
      joined.counts[j],
      first.counts[j] + freshSegment.counts[j],
      `counts[${j}] cumulative across break`
    );
  }
  for (let m = 0; m < 5; m++) {
    assertClose(
      joined.gain[m],
      first.gain[m] + freshSegment.gain[m],
      `gain[${m}] additive across reset`
    );
    const joinedLL = -joined.loss[m] * joined.n;
    const expectedLL =
      -first.loss[m] * first.n - freshSegment.loss[m] * freshSegment.n;
    assertClose(joinedLL, expectedLL, `log-likelihood additive[${m}]`);
  }
  for (let tier = 0; tier < 4; tier++) {
    for (let c = 0; c < 2; c++) {
      assert.equal(
        joined.signals[tier][c],
        first.signals[tier][c] + freshSegment.signals[tier][c],
        `signals[${tier}][${c}] additive across reset`
      );
    }
  }

  // Uppercase continues memory instead of resetting; lowercase at index 0 is skipped.
  const uppercaseJoined = evaluate(seg1 + 'A' + seg2);
  assertResultMatchesOracle(uppercaseJoined, oracleEvaluate(seg1 + 'A' + seg2), 'uppercase continuation');
  assert.equal(uppercaseJoined.breaks, 0);
  assert.notDeepEqual(uppercaseJoined.gain, joined.gain);

  assert.equal(evaluate('aAbA').breaks, 1);
  assert.equal(evaluate('ABcdEF').breaks, 2);
  assert.equal(evaluate('a').breaks, 0);
  assert.equal(evaluate('Aa').breaks, 1);
  for (const sample of ['aAbA', 'ABcdEF', 'Aa']) {
    assertResultMatchesOracle(evaluate(sample), oracleEvaluate(sample), `break count ${sample}`);
  }
});

test('reset clears the 50-drop signal window, learned counts, and recent counts', () => {
  const fiftyCenters = 'G'.repeat(50);
  const withUpper = evaluate(fiftyCenters + 'A');
  const expectedUpper = oracleEvaluate(fiftyCenters + 'A');
  assertResultMatchesOracle(withUpper, expectedUpper, '50 centers + A');
  assert.deepEqual(withUpper.signals, [[0, 0], [0, 0], [0, 0], [1, 1]]);

  const withLower = evaluate(fiftyCenters + 'a');
  const expectedLower = oracleEvaluate(fiftyCenters + 'a');
  assertResultMatchesOracle(withLower, expectedLower, '50 centers + break a');
  assert.equal(withLower.breaks, 1);
  assert.deepEqual(withLower.signals, [[0, 0], [0, 0], [0, 0], [0, 0]]);

  // Explicit reset benefit: after a long low-bucket run, the lower-case break
  // makes the next observation score at baseline, whereas uppercase memory does not.
  const pre = 'G'.repeat(100);
  const resetLog = pre + 'a' + 'A'.repeat(20);
  const continueLog = pre + 'A' + 'A'.repeat(20);
  const reset = evaluate(resetLog);
  const continuous = evaluate(continueLog);
  assertResultMatchesOracle(reset, oracleEvaluate(resetLog), 'reset after low run');
  assertResultMatchesOracle(continuous, oracleEvaluate(continueLog), 'continue after low run');
  for (let m = 1; m < 5; m++) {
    assert.notEqual(reset.gain[m], continuous.gain[m]);
  }
});

// ---------------------------------------------------------------------------
// No leakage: prefix only predictions and future-independent trace
// ---------------------------------------------------------------------------

test('future suffix changes do not alter earlier trace rows or prefix results', () => {
  const prefix = categoriesToLog(makeNullCategories(500, 314159));
  const base = evaluate(prefix);
  assertResultMatchesOracle(base, oracleEvaluate(prefix), 'base 500');

  const suffixA = evaluate(prefix + 'A'.repeat(250));
  const suffixB = evaluate(prefix + 'Q'.repeat(250));
  // Rows at 0, 250, and 500 occurred before the differing suffixes.
  for (let i = 0; i <= 2; i++) {
    assert.deepEqual(suffixA.trace[i], suffixB.trace[i], `trace row ${i} prefix invariance`);
    assert.deepEqual(suffixA.trace[i], base.trace[i], `trace row ${i} matches shorter log`);
  }

  const p250 = categoriesToLog(makeNullCategories(250, 271828));
  const p250Result = evaluate(p250);
  const plusA = evaluate(p250 + 'A');
  const plusG = evaluate(p250 + 'G');
  assert.deepEqual(plusA.trace[1], plusG.trace[1], 'n=250 row independent of 251st outcome');
  for (let m = 0; m < 5; m++) {
    assertClose(plusA.trace[1][m + 1], p250Result.gain[m], `n=250 row equals prefix gain[${m}]`);
  }
  assert.notDeepEqual(plusA.gain, plusG.gain, '251st outcome affects full result');
  assert.notDeepEqual(plusA.counts, plusG.counts, '251st outcome updates counts');
  assertResultMatchesOracle(plusA, oracleEvaluate(p250 + 'A'), 'plus A');
  assertResultMatchesOracle(plusG, oracleEvaluate(p250 + 'G'), 'plus G');
});

test('evaluate is deterministic and returns fresh defensive aggregates', () => {
  const log = categoriesToLog(makeNullCategories(1000, 606060));
  const first = evaluate(log);
  const second = evaluate(log);
  assert.deepEqual(first, second);

  first.counts[0] = 999;
  first.loss[0] = -999;
  first.gain[1] = 999;
  first.trace[0][0] = 999;
  first.signals[0][0] = 999;
  const third = evaluate(log);
  assert.deepEqual(third, second);
});

// ---------------------------------------------------------------------------
// Invalid input rejection
// ---------------------------------------------------------------------------

test('invalid log inputs are rejected', () => {
  const invalid = [
    null,
    undefined,
    0,
    1,
    NaN,
    true,
    false,
    [],
    ['A'],
    {},
    new String('A'),
    () => 'A',
    Symbol('A'),
    'R',
    'r',
    'Z',
    'z',
    'A B',
    'A\nB',
    'A0',
    'A-',
    'Ä',
    'A'.repeat(30001)
  ];
  for (const value of invalid) {
    assert.throws(
      () => evaluate(value),
      `expected rejection for ${typeof value === 'string' ? JSON.stringify(value.slice(0, 40)) + ` (len ${value.length})` : String(value)}`
    );
  }
  // Boundary 30,000 is accepted.
  const boundary = evaluate('A'.repeat(30000));
  assert.equal(boundary.n, 30000);
  assert.equal(boundary.counts[0], 30000);
});

// ---------------------------------------------------------------------------
// Secondary raw local 50-drop signal diagnostic
// ---------------------------------------------------------------------------

test('independent exact lower-tail CDF identifies all four signal tiers', () => {
  // Exact independent CDF checks at the normalized 100% thresholds.
  assert.ok(exactLowerTailForSum(50) <= 0.0001, 'sum 50 is extreme');
  assert.ok(
    exactLowerTailForSum(68) > 0.0001 && exactLowerTailForSum(68) <= 0.001,
    'sum 68 is rare'
  );
  assert.ok(
    exactLowerTailForSum(77) > 0.001 && exactLowerTailForSum(77) <= 0.01,
    'sum 77 is watch (just above rare)'
  );
  assert.ok(
    exactLowerTailForSum(103) > 0.001 && exactLowerTailForSum(103) <= 0.01,
    'sum 103 is watch (just below normal)'
  );
  assert.ok(exactLowerTailForSum(104) > 0.01, 'sum 104 is normal');
  assert.equal(exactLowerTailForSum(248), null, 'at/above fair total has null score p');

  const cases = [
    { label: 'extreme sum 50', window: 'G'.repeat(50), tier: 3 },
    { label: 'rare sum 68', window: 'G'.repeat(48) + 'F'.repeat(2), tier: 2 },
    { label: 'watch sum 77', window: 'G'.repeat(47) + 'F'.repeat(3), tier: 1 },
    { label: 'watch sum 103', window: 'G'.repeat(48) + 'D' + 'F', tier: 1 },
    { label: 'normal sum 104', window: 'G'.repeat(44) + 'F'.repeat(6), tier: 0 }
  ];

  for (const { label, window, tier } of cases) {
    assert.equal(window.length, 50, `${label}: window length`);
    for (const probe of [{ ch: 'A', nonlow: 1 }, { ch: 'G', nonlow: 0 }]) {
      const log = window + probe.ch;
      const result = evaluate(log);
      assertResultMatchesOracle(result, oracleEvaluate(log), `${label} probe ${probe.ch}`);
      const expectedSignals = [[0, 0], [0, 0], [0, 0], [0, 0]];
      expectedSignals[tier] = [1, probe.nonlow];
      assert.deepEqual(result.signals, expectedSignals, `${label} probe ${probe.ch}`);
    }
  }
});

test('signals require 50 previous continuous drops and use only the previous window', () => {
  for (const length of [0, 1, 49, 50]) {
    const result = evaluate('G'.repeat(length));
    assert.deepEqual(
      result.signals,
      [[0, 0], [0, 0], [0, 0], [0, 0]],
      `no label with ${length} observations`
    );
  }

  // 51st observation scores the previous 50 centers; current bucket only
  // contributes to nonlow count, not the tier.
  const extremeNonlow = evaluate('G'.repeat(50) + 'A');
  assert.deepEqual(extremeNonlow.signals, [[0, 0], [0, 0], [0, 0], [1, 1]]);
  const extremeLow = evaluate('G'.repeat(50) + 'G');
  assert.deepEqual(extremeLow.signals, [[0, 0], [0, 0], [0, 0], [1, 0]]);

  // After a nonlow edge drop (weight 5000) enters the window, the next raw
  // 50-drop sum is far above fair and is Normal, not Extreme.
  const sliding = 'G'.repeat(50) + 'AA';
  const slidingResult = evaluate(sliding);
  assertResultMatchesOracle(slidingResult, oracleEvaluate(sliding), 'sliding signal window');
  assert.deepEqual(slidingResult.signals, [[1, 1], [0, 0], [0, 0], [1, 1]]);
});

test('signal aggregates count labels and nonlow j<6 observations across long logs', () => {
  const log = categoriesToLog(makeNullCategories(5000, 8080));
  const result = evaluate(log);
  const expected = oracleEvaluate(log);
  assertResultMatchesOracle(result, expected, '5000 signal log');
  assert.equal(result.signals.length, 4);
  let totalSignals = 0;
  for (const [count, nonlow] of result.signals) {
    assert.ok(Number.isInteger(count) && count >= 0);
    assert.ok(Number.isInteger(nonlow) && nonlow >= 0 && nonlow <= count);
    totalSignals += count;
  }
  assert.equal(totalSignals, 5000 - 50);
  assert.ok(result.signals.some(row => row[0] > 0), 'normal diagnostic rows populated');
});

// ---------------------------------------------------------------------------
// Synthetic controls for the ranking rule
// ---------------------------------------------------------------------------

test('null control: Independent is top and no alternative model can win', () => {
  // Synthetic controls test ranking mechanics only; they are never evidence
  // about Duel.com or a winning strategy ("No winner from synthetic").
  const log = categoriesToLog(makeNullCategories(30000, 123456789));
  const result = evaluate(log);
  assertResultMatchesOracle(result, oracleEvaluate(log), 'null control');

  const ranking = rankModels(result);
  assert.equal(ranking.top, 0, 'Independent has top gain on iid null data');
  assert.equal(result.gain[0], 0);
  for (let m = 1; m < 5; m++) {
    assert.ok(result.gain[m] < 0, `alternative model ${m} loses to baseline on null`);
    assert.ok(
      result.gain[0] - result.gain[m] >= LN_80,
      `baseline beats misspecified model ${m} by ln(80)`
    );
  }
  // Any threshold-based verdict must select baseline (0) or nothing, never an
  // adaptive alternative model. Baseline winning here only means rivals lose.
  assert.ok(ranking.winner === null || ranking.winner === 0);
  assert.equal(ranking.winner, 0, 'baseline is the only model beating all rivals by ln(80)');
});

test('persistence control selects model 3 by the ln(80) likelihood rule', () => {
  const log = categoriesToLog(makePersistenceCategories(30000, 2222));
  const result = evaluate(log);
  assertResultMatchesOracle(result, oracleEvaluate(log), 'persistence control');

  const ranking = rankModels(result);
  assert.equal(ranking.top, 3, 'Persistence is top');
  assert.equal(ranking.winner, 3, 'Persistence wins with n=30000 and >= ln(80) margin');
  assert.ok(ranking.gapToRunnerUp >= LN_80, `margin ${ranking.gapToRunnerUp} >= ln(80)`);
  assert.ok(result.gain[3] > 0, 'Persistence improves over Independent');
  assert.ok(result.gain[4] < result.gain[3], 'Reversal loses to Persistence');
});

test('mean-reverting control selects model 4 by the ln(80) likelihood rule', () => {
  const log = categoriesToLog(makeMeanRevertingCategories(30000, 777));
  const result = evaluate(log);
  assertResultMatchesOracle(result, oracleEvaluate(log), 'mean-reverting control');

  const ranking = rankModels(result);
  assert.equal(ranking.top, 4, 'Reversal is top');
  assert.equal(ranking.winner, 4, 'Reversal wins with n=30000 and >= ln(80) margin');
  assert.ok(ranking.gapToRunnerUp >= LN_80, `margin ${ranking.gapToRunnerUp} >= ln(80)`);
  assert.ok(result.gain[4] > 0, 'Reversal improves over Independent');
  assert.ok(result.gain[3] < result.gain[4], 'Persistence loses to Reversal');
});

test('no winner is declared before 30,000 observations despite a large margin', () => {
  const shortCats = makePersistenceCategories(29999, 2222);
  const shortLog = categoriesToLog(shortCats);
  const shortResult = evaluate(shortLog);
  assertResultMatchesOracle(shortResult, oracleEvaluate(shortLog), 'persistence 29999');
  assert.equal(shortResult.n, 29999);
  const ranking = rankModels(shortResult);
  assert.equal(ranking.top, 3);
  assert.equal(ranking.winner, null, 'n < 30000 must be inconclusive');
  assert.ok(ranking.gapToRunnerUp >= LN_80, 'large synthetic margin still blocked by n < 30000');

  const fullLog = categoriesToLog(makePersistenceCategories(30000, 2222));
  const fullResult = evaluate(fullLog);
  assert.equal(rankModels(fullResult).winner, 3, 'same process at n=30000 can meet rule');
});
