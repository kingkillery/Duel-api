'use strict';

// Offline: node --test tests/test_plinko_oracle.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../tools/plinko_math.js'), 'utf8');
const math = vm.runInNewContext(source + '\n;plinkoMath;', {});
const cache = path.join(__dirname, '../.cache/plinko-config.json');
const windows = [10, 25, 50, 100, 250];

// Public payout_tables decimal strings, edge through center; not scaling_edge or
// settlement data. These inputs keep the checks independent of the implementation
// and runnable on a checkout with no cache. Compare BOTH halves when cache exists.
const halfPayouts = {
  '8:low': '5.6518011 2.11942541 1.11017522 1.0092502 0.5046251',
  '8:medium': '13.13061611 3.03014218 1.31306161 0.70703318 0.40401896',
  '8:high': '29.2451735 4.03381703 1.51268139 0.30253628 0.20169085',
  '9:low': '5.6518011 2.01850039 1.61480032 1.0092502 0.70647514',
  '9:medium': '18.13787234 4.0306383 1.71302128 0.90689362 0.50382979',
  '9:high': '43.36353312 7.05917981 2.01690852 0.60507256 0.20169085',
  '10:low': '8.98055474 3.02715328 1.41267153 1.1099562 1.00905109 0.50452555',
  '10:medium': '22.22104265 5.05023697 2.02009479 1.41406635 0.60602844 0.40401896',
  '10:high': '76.64252366 10.08454259 3.02536278 0.90760883 0.30253628 0.20169085',
  '11:low': '8.4760292 3.02715328 1.91719708 1.31176642 1.00905109 0.70633577',
  '11:medium': '24.2124497 6.05311243 3.02655621 1.81593373 0.70619645 0.50442604',
  '11:high': '120.89533189 14.10445539 5.23879772 1.41044554 0.40298444 0.20149222',
  '12:low': '10.09299985 3.02789996 1.61487998 1.41301998 1.11022998 1.00929999 0.50464999',
  '12:medium': '33.30361367 11.10120456 4.03680166 2.01840083 1.11012046 0.60552025 0.30276012',
  '12:high': '171.34432238 24.18978669 8.16405301 2.01581556 0.70553545 0.20158156 0.20158156',
  '13:low': '8.17371699 4.03640345 3.02730259 1.91729164 1.21092104 0.90819078 0.7063706',
  '13:medium': '43.39347736 13.11895827 6.05490382 3.02745191 1.31189583 0.70640545 0.40366025',
  '13:high': '262.13350416 37.30361405 11.09026364 4.03282314 1.00820579 0.20164116 0.20164116',
  '14:low': '7.16452779 4.03635368 1.917268 1.41272379 1.31181495 1.10999726 1.00908842 0.50454421',
  '14:medium': '58.5307369 15.13725954 7.06405445 4.03660255 1.91738621 1.00915064 0.50457532 0.20183013',
  '14:high': '423.91122183 56.52149624 18.16762379 5.04656216 1.91769362 0.30279373 0.20186249 0.20186249',
  '15:low': '15.13623299 8.0726576 3.0272466 2.0181644 1.5136233 1.10999042 1.0090822 0.70635754',
  '15:medium': '88.80142344 18.16392752 11.10017793 5.04553542 3.02732125 1.31183921 0.50455354 0.30273213',
  '15:high': '625.46900798 83.73214139 27.23816648 8.07056784 3.02646294 0.50441049 0.2017642 0.2017642',
  '16:low': '16.14566358 9.08193576 2.01820795 1.41274556 1.41274556 1.21092477 1.11001437 1.00910397 0.50455199',
  '16:medium': '111.01307231 41.37759968 10.09209748 5.04604874 3.02762924 1.51381462 1.00920975 0.50460487 0.30276292',
  '16:high': '1009.33110512 131.21304367 26.24260873 9.08397995 4.03732442 2.01866221 0.20186622 0.20186622 0.20186622'
};

function ticks(decimal) {
  assert.match(decimal, /^\d+(?:\.\d{1,8})?$/);
  const [whole, part = ''] = decimal.split('.');
  return BigInt(whole + part.padEnd(8, '0'));
}

function close(value, expected, label, abs = 0) {
  // Relative accuracy matters here: an absolute epsilon could pass a zero tail.
  if (!Number.isFinite(value) || Math.abs(value - expected) > abs + 3e-13 * Math.abs(expected)) {
    assert.fail(label + ': expected ' + expected + ', got ' + value);
  }
}

// Enumerate all left/right paths rather than deriving probabilities from the
// board under test. Recover the smallest integral payoff scale reproducing every
// printed multiplier after exact nearest-tick rounding at nominal 99.9% RTP.
function referenceBoard([key, text]) {
  const [r, risk] = key.split(':');
  const rows = Number(r);
  const paths = 2 ** rows;
  const ways = Array(rows + 1).fill(0);
  for (let mask = 0; mask < paths; mask++) {
    let ones = 0;
    for (let bits = mask; bits; bits &= bits - 1) ones++;
    ways[ones]++;
  }
  const half = text.split(' ').map(ticks);
  const printed = ways.map((_, i) => half[Math.min(i, rows - i)]);
  const unit = half.at(-1);
  const dot = values => values.reduce((sum, x, i) => sum + BigInt(ways[i]) * x, 0n);
  const round = (x, y) => (2n * x + y) / (2n * y);
  for (let k = 1n; k <= 32n; k++) {
    const lattice = printed.map(x => round(x * k, unit));
    const total = dot(lattice);
    if (!lattice.every((w, i) => round(w * BigInt(paths) * 99900000n, total) === printed[i])) continue;
    const centered = lattice.map(w => w * BigInt(paths) - total);
    const moment = p => Number(dot(centered.map(d => d ** p))) / Number(total ** p) / paths;
    const weights = lattice.map(Number);
    const mu = Number(total) / paths;
    return {
      key, rows, risk, ways, paths, weights, mu, printed, moment,
      publishedRtp: Number(dot(printed)) / paths / 1e8,
      min: Math.min(...weights), max: Math.max(...weights)
    };
  }
  assert.fail('No integral lattice reproduces ' + key);
}
const boards = Object.entries(halfPayouts).map(referenceBoard);

test('public config when available: all 351 payout and probability entries', {skip: !fs.existsSync(cache)}, () => {
  const {payout_tables: payouts, probabilities} = JSON.parse(fs.readFileSync(cache, 'utf8')).data;
  for (const b of boards) {
    assert.deepEqual(payouts[b.rows][b.risk].map(ticks), b.printed, b.key);
    assert.deepEqual(probabilities[b.rows][b.risk], b.ways.map(w => w / b.paths), b.key);
  }
});

test('27 boards: rounded published payouts and expected RTP separate from fair moments', () => {
  assert.equal(boards.length, 27);
  assert.deepEqual(Array.from(math.allBoardKeys()).sort(), boards.map(b => b.key).sort());
  let slots = 0;
  for (const b of boards) {
    const profile = math.boardProfile(b.rows, b.risk);
    const published = math.publishedBoard(b.rows, b.risk);
    const board = math.board(b.rows, b.risk);
    for (let i = 0; i <= b.rows; i++) {
      const where = b.key + '/' + i;
      for (const m of [board, profile, published]) assert.equal(m.probabilities[i], b.ways[i] / b.paths, where);
      assert.equal(board.multipliers[i], b.weights[i] / b.mu, where);
      assert.equal(profile.multipliers[i], board.multipliers[i], where);
      assert.equal(published.multipliers[i], Number(b.printed[i]) / 1e8, where);
      slots++;
    }
    close(published.expectedRtp, b.publishedRtp, b.key, 1e-15);
    close(published.houseEdge, 1 - b.publishedRtp, b.key, 1e-15);
    assert.equal(profile.mean, 1);
    close(profile.variance, b.moment(2n), b.key);
    close(profile.stdDev, Math.sqrt(b.moment(2n)), b.key);
    close(profile.skewness, b.moment(3n) / b.moment(2n) ** 1.5, b.key);
    close(profile.excessKurtosis, b.moment(4n) / b.moment(2n) ** 2 - 3, b.key);
    const lossWays = b.ways.reduce((s, x, i) => s + (b.weights[i] < b.mu ? x : 0), 0);
    assert.equal(profile.belowBreakEvenRate, lossWays / b.paths);
    assert.equal(profile.hitRate, 1 - lossWays / b.paths);
  }
  assert.equal(slots, 351);
});

// Exact n-fold convolution by a generating-function recurrence, independent of
// the tracker's forward probability DP. Shift by the minimum so A(0) > 0.
// C = A^n implies A C' = n A' C. At degree k-1, solve for coefficient C[k]
// from smaller coefficients only: truncation cannot alter any retained mass.
function convolution(b, n, limit = Math.floor(n * b.mu)) {
  const minSum = n * b.min;
  const counts = new Map();
  b.weights.forEach((w, i) => {
    const offset = w - b.min;
    counts.set(offset, (counts.get(offset) || 0n) + BigInt(b.ways[i]));
  });
  const a0 = counts.get(0);
  counts.delete(0);
  const terms = [...counts];
  const coefficients = [a0 ** BigInt(n)];
  for (let k = 1; k <= limit - minSum; k++) {
    let sum = 0n;
    for (const [j, mass] of terms) {
      if (j <= k) sum += BigInt((n + 1) * j - k) * mass * coefficients[k - j];
    }
    const divisor = BigInt(k) * a0;
    assert.ok(sum >= 0n && sum % divisor === 0n);
    coefficients.push(sum / divisor);
  }
  const bits = n * b.rows;
  const denominator = 1n << BigInt(bits);
  // Keep at least 60 significant bits before converting the numerator; paths
  // can be 4000 bits even for the default windows, beyond Number's range.
  function probability(count) {
    const shift = Math.max(0, count.toString(2).length - 60);
    return Number(count >> BigInt(shift)) * 2 ** (shift - bits);
  }
  return {minSum, denominator, probability, mass: s => coefficients[s - minSum] || 0n};
}

test('oracle self-check: brute-force three-drop convolution including all ties and jackpots', () => {
  for (const b of boards) {
    const sums = new Map();
    for (const [i, x] of b.weights.entries()) {
      for (const [j, y] of b.weights.entries()) {
        for (const [k, z] of b.weights.entries()) {
          const ways = BigInt(b.ways[i] * b.ways[j] * b.ways[k]);
          sums.set(x + y + z, (sums.get(x + y + z) || 0n) + ways);
        }
      }
    }
    const oracle = convolution(b, 3, 3 * b.max);
    let total = 0n;
    for (let s = 0; s <= 3 * b.max; s++) {
      assert.equal(oracle.mass(s), sums.get(s) || 0n, b.key);
      total += oracle.mass(s);
    }
    assert.equal(total, oracle.denominator);
  }
});

test('all 27 × 5 inclusive lower CDFs and point queries, with impossible sums and plateaus', t => {
  let cells = 0, attainable = 0, worst = 0, smallest = 1;
  for (const b of boards) {
    // Check cache reuse by querying the largest first, then all smaller windows.
    for (const n of windows.slice().reverse()) {
      const oracle = convolution(b, n);
      const cdf = math.exactLowerTailCdf(b.rows, b.risk, n);
      assert.equal(cdf.length, Math.floor(n * b.mu) + 1, b.key);
      let count = 0n;
      for (let s = 0; s < cdf.length; s++) {
        const mass = oracle.mass(s);
        count += mass;
        const p = oracle.probability(count);
        const where = b.key + ' n=' + n + ' sum=' + s;
        close(cdf[s], p, where);
        if (s > 0) assert.ok(cdf[s] >= cdf[s - 1], where);
        const tail = math.exactTailProbability(b.rows, b.risk, n, s);
        assert.equal(tail.exact, true, where);
        close(tail.p, p, where);
        close(tail.percentile, 100 * p, where);
        cells++;
        if (mass !== 0n) {
          attainable++;
          smallest = Math.min(smallest, p);
          worst = Math.max(worst, Math.abs(cdf[s] / p - 1));
        }
      }
      assert.ok(count > 0n && count < oracle.denominator);
    }
  }
  t.diagnostic(cells + ' sums, ' + attainable + ' attainable, min p=' + smallest + ', max relative error=' + worst);
});

const levels = ['extreme', 'rare', 'watch', 'normal'];
const cutoffs = [10000n, 1000n, 100n];
function referenceLevel(count, denominator, looks) {
  const adjusted = count * BigInt(looks);
  for (let i = 0; i < cutoffs.length; i++) {
    if (adjusted * cutoffs[i] <= denominator) return levels[i];
  }
  return 'normal';
}

// For each attainable sum near a threshold, reconstruct one real window, so
// classification is checked through the full stats path, not just a helper.
function witness(b, n, sum) {
  let excess = sum - n * b.min;
  const depth = [0], previous = [];
  for (let k = 1; k <= excess; k++) {
    depth[k] = Infinity;
    for (const [slot, w] of b.weights.entries()) {
      const amount = w - b.min;
      if (amount > 0 && amount <= k && depth[k - amount] + 1 < depth[k]) {
        depth[k] = depth[k - amount] + 1;
        previous[k] = slot;
      }
    }
  }
  assert.ok(depth[excess] <= n);
  const slots = Array(n - depth[excess]).fill(b.weights.indexOf(b.min));
  while (excess > 0) {
    const slot = previous[excess];
    slots.push(slot);
    excess -= b.weights[slot] - b.min;
  }
  return slots;
}

test('discrete threshold crossings use adjusted inclusive probabilities for five overlapping looks', t => {
  let transitions = 0, witnesses = 0, changed = 0;
  for (const b of boards) {
    for (const n of windows) {
      const oracle = convolution(b, n);
      const samples = new Map();
      let prev, count = 0n;
      for (let s = oracle.minSum; s <= Math.floor(n * b.mu); s++) {
        if (!oracle.mass(s)) continue;
        count += oracle.mass(s);
        const level = referenceLevel(count, oracle.denominator, 5);
        if (prev && level !== prev.level) {
          samples.set(prev.s, prev);
          samples.set(s, {s, count, level});
          transitions++;
        }
        prev = {s, count, level};
      }
      assert.equal(prev.level, 'normal');
      for (const sample of samples.values()) {
        const slots = witness(b, n, sample.s);
        const row = math.analyzeWindow(b.rows, b.risk, slots, {targetN: n, activeComparisons: 5});
        const c = row.classification;
        const raw = referenceLevel(sample.count, oracle.denominator, 1);
        const p = oracle.probability(sample.count);
        const where = b.key + ' n=' + n + ' sum=' + sample.s;
        close(row.lowerTailP, p, where);
        close(c.pRaw, p, where);
        close(c.pAdjusted, Math.min(1, 5 * p), where);
        assert.equal(c.rawLevel, raw, where);
        assert.equal(c.level, sample.level, where);
        assert.equal(c.activeComparisons, 5);
        if (raw !== sample.level) changed++;
        witnesses++;
      }
    }
  }
  assert.ok(transitions > 300 && changed > 250);
  t.diagnostic(transitions + ' crossings; ' + witnesses + ' real windows, ' + changed + ' levels changed by adjustment');
});

test('equality at cutoffs, invalid probabilities, incomplete windows and repeated-look disclosure', () => {
  for (const [i, divisor] of cutoffs.entries()) {
    const p = 1 / Number(divisor);
    assert.equal(math.classifyAnomaly({n: 50, exactTail: true, lowerTailP: p}).level, levels[i]);
    assert.equal(math.classifyAnomaly({n: 50, exactTail: true, lowerTailP: p + 1e-12}).level, levels[i + 1]);
  }
  for (const p of [-1, NaN, 1.01, Infinity]) {
    assert.equal(math.classifyAnomaly({n: 250, lowerTailP: p}).level, 'insufficient_data');
  }
  for (const n of [0, 9, 10, 24, 25, 49, 50, 99, 100, 249, 250]) {
    const drops = Array(n).fill(4);
    const all = math.analyzeAllWindows(8, 'low', drops, drops);
    const looks = windows.filter(size => size <= n).length;
    assert.equal(all.activeComparisons, looks);
    assert.equal(all.primaryWindow, '50');
    assert.match(all.methodologyNote, /repeat|sequential/i);
    for (const size of windows) {
      const c = all.windows[size].classification;
      assert.equal(c.activeComparisons, looks);
      if (size > n) assert.equal(c.level, 'insufficient_data');
      else close(c.pAdjusted, Math.min(1, looks * (70 / 256) ** size), 'single minimum payout');
    }
  }
});

test('tied payouts have identical tails; returned CDF snapshots cannot corrupt cached data', () => {
  const b = boards.find(x => x.key === '16:high');
  const tied = [6, 7, 8, 9, 10];
  const p = (tied.reduce((s, i) => s + b.ways[i], 0) / b.paths) ** 50;
  const snapshot = math.exactLowerTailCdf(16, 'high', 50);
  snapshot[50] = 1;
  const slots = Array.from({length: 50}, (_, i) => tied[i % tied.length]);
  close(math.score(math.board(16, 'high'), slots).p, p, 'score');
  close(math.analyzeWindow(16, 'high', slots).lowerTailP, p, 'analyzeWindow');
});

test('above fair and beyond n=250: rigorous bounds contain truth; no spurious percentile or raw p', t => {
  let bounded = 0, worst = 0;
  for (const b of boards) {
    for (const n of [50, 251]) {
      const fair = Math.floor(n * b.mu);
      const cap = Math.ceil(n * b.mu * 1.05);
      const oracle = convolution(b, n, cap);
      let count = 0n;
      for (let s = oracle.minSum; s <= cap; s++) {
        count += oracle.mass(s);
        if (!oracle.mass(s) || (n <= 250 && s <= fair)) continue;
        const truth = oracle.probability(count);
        const q = math.exactTailProbability(b.rows, b.risk, n, s);
        const where = b.key + ' n=' + n + ' sum=' + s;
        assert.equal(q.exact, false, where);
        assert.equal(q.validated, false, where);
        assert.equal(q.p, null, where);
        assert.equal(q.percentile, null, where);
        const {lower, upper} = q.cdfBounds;
        assert.ok(0 <= lower && lower <= truth + 3e-14 && truth <= upper + 3e-14 && upper <= 1, where);
        if (s <= fair) {
          const variance = b.moment(2n) * n * b.mu ** 2;
          const bound = variance / (variance + (n * b.mu - s) ** 2);
          assert.ok(upper <= bound + 3e-14, where);
          if (q.estimatedP !== null) worst = Math.max(worst, Math.abs(q.estimatedP - truth));
        }
        bounded++;
      }
    }
  }
  t.diagnostic(bounded + ' non-exact tails; max absolute error of segregated estimate=' + worst);
});

test('16 high counterexamples: unvalidated approximations never decide the anomaly level', () => {
  const b = boards.find(x => x.key === '16:high');
  for (const [n, sum] of [[50, 248], [251, 1196], [500, 2382], [500, 500]]) {
    const oracle = convolution(b, n, sum);
    let count = 0n;
    for (let s = oracle.minSum; s <= sum; s++) count += oracle.mass(s);
    const row = math.analyzeWindow(16, 'high', witness(b, n, sum));
    const truth = oracle.probability(count);
    const {lower, upper} = row.cdfBounds;
    assert.ok(lower <= truth + 1e-14 && upper >= truth - 1e-14);
    assert.equal(row.percentile, null);
    assert.equal(row.lowerTailP, null);
    assert.equal(row.classification.pRaw, null);
    assert.equal(row.classification.pAdjusted, null);
    // At the absolute minimum the tightened MGF bound is the exact mass
    // of tied minimum payouts, so it alone supports an extreme result.
    if (sum === oracle.minSum) close(upper, truth, 'all-minimum upper bound');
    assert.equal(row.classification.level, sum === oracle.minSum ? 'extreme' : 'normal');
  }
});

test('contradictory bounds or unvalidated estimates cannot create false alarms', () => {
  const cases = [
    {tailMethod: 'saddlepoint-cgf', cdfBounds: {lower: 0, upper: -2}},
    {tailMethod: 'saddlepoint-cgf', cdfBounds: {lower: 0.6, upper: 0.0001}},
    {exactTail: false, tailValidated: false, lowerTailP: 1e-10}
  ];
  for (const stats of cases) {
    const c = math.classifyAnomaly({n: 500, ...stats});
    assert.ok(['insufficient_data', 'normal'].includes(c.level), JSON.stringify(stats));
  }
});

test('95% model-variance confidence bound: exact coverage at all 135 board/window pairs', t => {
  let minimumCoverage = 1;
  for (const b of boards) {
    const profile = math.boardProfile(b.rows, b.risk);
    for (const n of windows) {
      const radius = Math.sqrt(20 * b.moment(2n) / n);
      const cap = Math.floor((1 + radius) * n * b.mu);
      const oracle = convolution(b, n, cap);
      let covered = 0n;
      for (let s = oracle.minSum; s <= cap; s++) {
        const mass = oracle.mass(s);
        if (!mass) continue;
        const mean = s / (n * b.mu);
        // Zero sample deviation gives the narrowest allowed model interval.
        const ci = math.confidenceInterval(profile, n, mean, 0);
        assert.equal(ci.level, 0.95);
        close(ci.low, Math.max(b.min / b.mu, mean - radius), b.key, 1e-14);
        close(ci.high, Math.min(b.max / b.mu, mean + radius), b.key, 1e-14);
        if (ci.low <= 1 && ci.high >= 1) covered += mass;
      }
      // Truncating the upper tail omits only mass that cannot cover the mean
      // with the minimum radius. Any widening only increases this guarantee.
      assert.ok(20n * covered >= 19n * oracle.denominator, b.key + ' n=' + n);
      minimumCoverage = Math.min(minimumCoverage, oracle.probability(covered));
      const wider = math.confidenceInterval(profile, n, 1, 2 * profile.stdDev);
      close(wider.low, Math.max(b.min / b.mu, 1 - 2 * radius), b.key, 1e-14);
      close(wider.high, Math.min(b.max / b.mu, 1 + 2 * radius), b.key, 1e-14);
      assert.match(wider.assumptions, /independent/i);
      assert.match(wider.assumptions, /variance/i);
    }
  }
  t.diagnostic('minimum coverage of model mean=' + minimumCoverage);
});

// Accumulate integer payoffs, including prefix extrema, before converting to
// normalized units. Model and published amounts must never fill actual RTP.
function summarize(b, slots) {
  const slotCounts = b.weights.map(() => 0);
  let w = 0, squares = 0, published = 0n, peak = 0, drawdown = 0, maxDD = 0;
  let streak = 0, longest = 0;
  const n = slots.length;
  for (const [i, slot] of slots.entries()) {
    slotCounts[slot]++;
    w += b.weights[slot];
    squares += b.weights[slot] ** 2;
    published += b.printed[slot];
    const net = w - (i + 1) * b.mu;
    peak = Math.max(peak, net);
    drawdown = peak - net;
    maxDD = Math.max(maxDD, drawdown);
    streak = b.weights[slot] < b.mu ? streak + 1 : 0;
    longest = Math.max(longest, streak);
  }
  const archive = {
    count: n, slotCounts, sumModeledMult: w / b.mu, sumPublishedMult: Number(published) / 1e8,
    endNetUnits: (w - n * b.mu) / b.mu, peakNetUnits: peak / b.mu,
    maxDrawdownUnits: maxDD / b.mu, endLossStreak: streak, maxLossStreak: longest,
    byCurrency: {}
  };
  return {
    archive, drawdown: drawdown / b.mu,
    sampleVariance: (n * squares - w ** 2) / (n * (n - 1) * b.mu ** 2)
  };
}

function checkStats(b, row, slots) {
  const n = slots.length;
  const where = b.key + '/' + row.windowId;
  const {archive: a, drawdown, sampleVariance} = summarize(b, slots);
  const expected = {
    modeledRtp: a.sumModeledMult / n, publishedExpectedRtp: b.publishedRtp,
    expectedReturnUnits: n, observedReturnUnits: a.sumModeledMult, netUnits: a.endNetUnits,
    publishedExpectedReturnUnits: n * b.publishedRtp, publishedNetUnits: a.sumPublishedMult - n,
    sampleVariance, sampleStdDev: Math.sqrt(sampleVariance),
    theoreticalStdDev: Math.sqrt(b.moment(2n) / n), theoreticalSumStdDev: Math.sqrt(n * b.moment(2n)),
    currentDrawdownUnits: drawdown, maxDrawdownUnits: a.maxDrawdownUnits
  };
  for (const [name, value] of Object.entries(expected)) close(row[name], value, where + ' ' + name, 2e-10);
  assert.equal(row.n, n, where);
  assert.equal(row.currentLossStreak, a.endLossStreak, where);
  assert.equal(row.maxLossStreak, a.maxLossStreak, where);
  assert.equal(row.actualRtp, null, where);
  assert.equal(row.pricedCount, 0, where);
  assert.deepEqual(Array.from(row.slotCounts), a.slotCounts, where);
  assert.deepEqual(Array.from(row.expectedSlotCounts), b.ways.map(x => n * x / b.paths), where);
  assert.equal(row.multiplierTally.length, new Set(b.weights).size, where);
  for (const item of row.multiplierTally) {
    const sumForWeight = a => a.reduce((s, x, i) => s + (b.weights[i] === item.weight ? x : 0), 0);
    assert.equal(item.count, sumForWeight(a.slotCounts), where);
    assert.equal(item.theoreticalShare, sumForWeight(b.ways) / b.paths, where);
  }
  close(row.curve.at(-1), a.endNetUnits, where + ' curve endpoint', 2e-10);
  close(row.drawdownCurve.at(-1), drawdown, where + ' drawdown endpoint', 2e-10);
}

test('all boards: 100-drop sessions plus archived histories spanning streaks, peaks and session boundaries', () => {
  for (const b of boards) {
    const center = Math.floor(b.rows / 2);
    const slots = Array.from({length: 733}, (_, i) => {
      if (i === 399) return 0;
      if ((i >= 400 && i < 511) || i >= 680 || i % 3) return center;
      return (17 + i * 47 + Math.floor(i / 7)) % (b.rows + 1);
    });
    const hundred = slots.slice(0, 100);
    const direct = math.analyzeAllWindows(b.rows, b.risk, hundred, hundred);
    for (const name of ['session', 'lifetime', '100']) checkStats(b, direct.windows[name], hundred);
    const retained = slots.slice(421);
    const archive = summarize(b, slots.slice(0, 421)).archive;
    const sessionRollup = summarize(b, slots.slice(137, 421)).archive;
    const all = math.analyzeAllWindows(b.rows, b.risk, retained, retained, archive, {sessionRollup});
    assert.equal(all.activeComparisons, 5);
    for (const n of windows) checkStats(b, all.windows[n], slots.slice(-n));
    checkStats(b, all.windows.session, slots.slice(137));
    checkStats(b, all.windows.lifetime, slots);
  }
});
