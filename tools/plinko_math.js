const plinkoMath = (() => {
  'use strict';

  // Compact symmetric integer payoff ratios, edge -> center, recovered from
  // Duel's cached payout_tables with center scaling (gcd-reduced).
  // Sum(p_i * weight_i) is the exact integer-scale mean; dividing weights by
  // that mean yields the normalized 100% RTP baseline model.
  const HALF_TABLES = {
    8: {
      low: [56, 21, 11, 10, 5],
      medium: [130, 30, 13, 7, 4],
      high: [290, 40, 15, 3, 2]
    },
    9: {
      low: [56, 20, 16, 10, 7],
      medium: [180, 40, 17, 9, 5],
      high: [215, 35, 10, 3, 1]
    },
    10: {
      low: [89, 30, 14, 11, 10, 5],
      medium: [110, 25, 10, 7, 3, 2],
      high: [760, 100, 30, 9, 3, 2]
    },
    11: {
      low: [84, 30, 19, 13, 10, 7],
      medium: [240, 60, 30, 18, 7, 5],
      high: [600, 70, 26, 7, 2, 1]
    },
    12: {
      low: [100, 30, 16, 14, 11, 10, 5],
      medium: [330, 110, 40, 20, 11, 6, 3],
      high: [1700, 240, 81, 20, 7, 2, 2]
    },
    13: {
      low: [81, 40, 30, 19, 12, 9, 7],
      medium: [430, 130, 60, 30, 13, 7, 4],
      high: [1300, 185, 55, 20, 5, 1, 1]
    },
    14: {
      low: [71, 40, 19, 14, 13, 11, 10, 5],
      medium: [580, 150, 70, 40, 19, 10, 5, 2],
      high: [4200, 560, 180, 50, 19, 3, 2, 2]
    },
    15: {
      low: [150, 80, 30, 20, 15, 11, 10, 7],
      medium: [880, 180, 110, 50, 30, 13, 5, 3],
      high: [6200, 830, 270, 80, 30, 5, 2, 2]
    },
    16: {
      low: [160, 90, 20, 14, 14, 12, 11, 10, 5],
      medium: [1100, 410, 100, 50, 30, 15, 10, 5, 3],
      high: [5000, 650, 130, 45, 20, 10, 1, 1, 1]
    }
  };

  const ALL_ROWS = Object.freeze([8, 9, 10, 11, 12, 13, 14, 15, 16]);
  const ALL_RISKS = Object.freeze(['low', 'medium', 'high']);
  const WINDOWS = Object.freeze([10, 25, 50, 100, 250]);
  const BASE_PUBLISHED_RTP = 0.999;
  const LEGACY_WINDOW = 50;
  const MAX_EXACT_N = 250;
  const MAX_SADDLEPOINT_T = 50;
  const DECIMAL_PLACES = 18;
  const DECIMAL_SCALE = 10n ** BigInt(DECIMAL_PLACES);
  const CURRENCY_ID_MAP = Object.freeze({
    101: 'BTC',
    102: 'BCH',
    103: 'ETH',
    104: 'LTC',
    105: 'USDT',
    106: 'USDC',
    107: 'BNB',
    108: 'TRX',
    109: 'SOL',
    110: 'XRP',
    111: 'DOGE',
    112: 'ADA',
    113: 'LINK',
    114: 'AVAX',
    115: 'XLM',
    116: 'TON',
    117: 'HBAR',
    118: 'DOT'
  });
  const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);
  const GAMMA_LN_HALF = Math.log(Math.sqrt(Math.PI));

  const profileCache = new Map();
  const publishedBaseCache = new Map();

  function gcd(a, b) {
    a = Math.abs(a);
    b = Math.abs(b);
    while (b !== 0) {
      const r = a % b;
      a = b;
      b = r;
    }
    return a;
  }

  function buildProfile(rows, risk) {
    const half = HALF_TABLES[rows][risk];
    const weights = Array.from({length: rows + 1}, (_, i) => half[Math.min(i, rows - i)]);
    // Slot i has C(rows, i) possible paths, each with probability 2^-rows.
    const probabilities = [2 ** -rows];
    for (let i = 1; i <= rows; i++) {
      probabilities.push(probabilities[i - 1] * (rows - i + 1) / i);
    }
    const meanW = weights.reduce((sum, w, i) => sum + w * probabilities[i], 0);
    const multipliers = weights.map(w => w / meanW);
    const fairTotal = LEGACY_WINDOW * meanW;

    // Aggregate equal integer weights (symmetric slots and tied payoffs) so
    // exact convolution works over distinct payoff levels.
    const outcomeMap = new Map();
    for (let i = 0; i <= rows; i++) {
      outcomeMap.set(weights[i], (outcomeMap.get(weights[i]) || 0) + probabilities[i]);
    }
    const outcomes = Array.from(outcomeMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([weight, probability]) => ({weight, probability}));

    const minW = Math.min(...weights);
    const maxW = Math.max(...weights);
    let latticeSpan = 0;
    for (const w of weights) latticeSpan = gcd(latticeSpan, w);
    if (latticeSpan <= 0) latticeSpan = 1;

    let minGapFromMin = Infinity;
    let minGapFromMax = Infinity;
    for (const w of weights) {
      if (w > minW) minGapFromMin = Math.min(minGapFromMin, w - minW);
      if (w < maxW) minGapFromMax = Math.min(minGapFromMax, maxW - w);
    }
    if (!Number.isFinite(minGapFromMin)) minGapFromMin = latticeSpan;
    if (!Number.isFinite(minGapFromMax)) minGapFromMax = latticeSpan;

    let minWeightProbability = 0;
    let maxWeightProbability = 0;
    for (const outcome of outcomes) {
      if (outcome.weight === minW) minWeightProbability += outcome.probability;
      if (outcome.weight === maxW) maxWeightProbability += outcome.probability;
    }

    let variance = 0;
    for (let i = 0; i <= rows; i++) {
      const d = multipliers[i] - 1;
      variance += probabilities[i] * d * d;
    }
    const stdDev = Math.sqrt(variance);
    let skewness = 0;
    let excessKurtosis = 0;
    if (stdDev > 0) {
      for (let i = 0; i <= rows; i++) {
        const z = (multipliers[i] - 1) / stdDev;
        const z2 = z * z;
        skewness += probabilities[i] * z2 * z;
        excessKurtosis += probabilities[i] * z2 * z2;
      }
      excessKurtosis -= 3;
    }

    let hitRate = 0;
    let belowBreakEvenRate = 0;
    for (let i = 0; i <= rows; i++) {
      if (weights[i] >= meanW) hitRate += probabilities[i];
      if (weights[i] < meanW) belowBreakEvenRate += probabilities[i];
    }

    // Probability-weighted median of the payout distribution.
    let medianMultiplier = multipliers[0];
    if (outcomes.length > 0) {
      let cumulative = 0;
      for (const outcome of outcomes) {
        cumulative += outcome.probability;
        if (cumulative >= 0.5) {
          medianMultiplier = outcome.weight / meanW;
          break;
        }
      }
    }

    let volatilityTier;
    if (stdDev < 0.8) volatilityTier = 'Low';
    else if (stdDev < 2.0) volatilityTier = 'Medium';
    else if (stdDev < 4.5) volatilityTier = 'High';
    else volatilityTier = 'Extreme';

    const recommendedMinSample = Math.max(50, Math.min(5000, Math.ceil(25 * skewness * skewness)));

    return {
      key: rows + ':' + risk,
      rows,
      risk,
      weights,
      probabilities,
      meanW,
      multipliers,
      fairTotal,
      outcomes,
      minW,
      maxW,
      minMultiplier: Math.min(...multipliers),
      maxMultiplier: Math.max(...multipliers),
      medianMultiplier,
      latticeSpan,
      minGapFromMin,
      minGapFromMax,
      minWeightProbability,
      maxWeightProbability,
      variance,
      stdDev,
      skewness,
      excessKurtosis,
      hitRate,
      belowBreakEvenRate,
      volatilityTier,
      recommendedMinSample,
      logProbabilities: probabilities.map(p => Math.log(p)),
      cdfCache: new Map()
    };
  }

  function getProfile(rows, risk) {
    if (!Number.isInteger(rows) || rows < 8 || rows > 16) {
      throw new RangeError('plinkoMath: rows must be an integer from 8 to 16');
    }
    if (!ALL_RISKS.includes(risk)) {
      throw new RangeError('plinkoMath: risk must be low, medium, or high');
    }
    const key = rows + ':' + risk;
    let profile = profileCache.get(key);
    if (profile === undefined) {
      profile = buildProfile(rows, risk);
      profileCache.set(key, profile);
    }
    return profile;
  }

  // ---------------------------------------------------------------------------
  // Normal distribution helpers (high-accuracy incomplete gamma erfc)
  // ---------------------------------------------------------------------------

  function gammqHalf(x2) {
    if (x2 <= 0) return 1;
    const a = 0.5;
    const x = x2;
    if (x < a + 1) {
      let ap = a;
      let sum = 1 / a;
      let del = sum;
      for (let n = 1; n < 300; n++) {
        ap += 1;
        del *= x / ap;
        sum += del;
        if (Math.abs(del) < Math.abs(sum) * 1e-16) break;
      }
      const P = sum * Math.exp(-x + a * Math.log(x) - GAMMA_LN_HALF);
      return 1 - P;
    }
    let b = x + 1 - a;
    let c = 1e300;
    let d = 1 / b;
    let h = d;
    for (let i = 1; i < 300; i++) {
      const an = -i * (i - a);
      b += 2;
      d = an * d + b;
      if (Math.abs(d) < 1e-300) d = 1e-300;
      c = b + an / c;
      if (Math.abs(c) < 1e-300) c = 1e-300;
      d = 1 / d;
      const del = d * c;
      h *= del;
      if (Math.abs(del - 1) < 1e-16) break;
    }
    return Math.exp(-x + a * Math.log(x) - GAMMA_LN_HALF) * h;
  }

  function normalCdf(z) {
    if (z === 0) return 0.5;
    if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
    const ax = Math.abs(z) / Math.SQRT2;
    const q = gammqHalf(ax * ax);
    return z > 0 ? 1 - 0.5 * q : 0.5 * q;
  }

  function normalPdf(z) {
    return INV_SQRT_2PI * Math.exp(-0.5 * z * z);
  }

  // ---------------------------------------------------------------------------
  // Exact discrete convolution engine
  // ---------------------------------------------------------------------------

  function buildExactCdfs(profile, targetN, snapshotSet) {
    const limit = Math.floor(targetN * profile.meanW);
    const outcomes = [];
    for (const outcome of profile.outcomes) {
      if (outcome.weight <= limit) outcomes.push(outcome);
    }
    const snapshotsSorted = Array.from(snapshotSet).sort((a, b) => a - b);
    if (outcomes.length === 0) {
      for (const step of snapshotsSorted) {
        profile.cdfCache.set(step, new Float64Array(Math.floor(step * profile.meanW) + 1));
      }
      return;
    }

    const outcomeCount = outcomes.length;
    const ow = new Float64Array(outcomeCount);
    const op = new Float64Array(outcomeCount);
    for (let j = 0; j < outcomeCount; j++) {
      ow[j] = outcomes[j].weight;
      op[j] = outcomes[j].probability;
    }
    const minWeight = ow[0];
    const maxWeight = ow[outcomeCount - 1];

    let dist = new Float64Array(limit + 1);
    dist[0] = 1;
    let minSum = 0;
    let maxSum = 0;
    let snapIdx = 0;

    for (let step = 1; step <= targetN; step++) {
      const next = new Float64Array(limit + 1);
      for (let s = minSum; s <= maxSum; s++) {
        const v = dist[s];
        if (v === 0) continue;
        for (let j = 0; j < outcomeCount; j++) {
          const t = s + ow[j];
          if (t <= limit) next[t] += v * op[j];
        }
      }
      dist = next;
      minSum += minWeight;
      maxSum = Math.min(limit, maxSum + maxWeight);

      if (snapIdx < snapshotsSorted.length && snapshotsSorted[snapIdx] === step) {
        const snapLimit = Math.floor(step * profile.meanW);
        const cdf = new Float64Array(snapLimit + 1);
        let acc = 0;
        for (let s = 0; s <= snapLimit; s++) {
          acc += dist[s];
          cdf[s] = acc;
        }
        profile.cdfCache.set(step, cdf);
        snapIdx++;
      }
    }
  }

  function exactLowerTailCdfForProfile(profile, n) {
    let cached = profile.cdfCache.get(n);
    if (cached !== undefined) return cached;
    const snapshots = new Set();
    for (const w of WINDOWS) {
      if (w <= n) snapshots.add(w);
    }
    snapshots.add(n);
    buildExactCdfs(profile, n, snapshots);
    cached = profile.cdfCache.get(n);
    if (cached === undefined) {
      cached = new Float64Array(Math.floor(n * profile.meanW) + 1);
      profile.cdfCache.set(n, cached);
    }
    return cached;
  }

  // For ordered replays: same strict below-fair test as score(), without
  // rebuilding its curve, histogram and streak for every overlapping window.
  function legacyTailLookup(rows, risk) {
    const profile = getProfile(rows, risk);
    const cdf = exactLowerTailCdfForProfile(profile, LEGACY_WINDOW);
    return {
      weights: profile.weights.slice(),
      at: sum => sum < profile.fairTotal ? cdf[sum] : null
    };
  }

  function exactLowerTailCdf(rows, risk, n) {
    const profile = getProfile(rows, risk);
    if (!Number.isInteger(n) || n < 1 || n > MAX_EXACT_N) {
      throw new RangeError('plinkoMath: exactLowerTailCdf n must be an integer from 1 to 250');
    }
    // Public callers receive a defensive copy so mutating the returned array
    // cannot corrupt the shared cached CDF.
    return exactLowerTailCdfForProfile(profile, n).slice();
  }

  // ---------------------------------------------------------------------------
  // Saddlepoint CGF lower tail (Lugannani-Rice with lattice continuity)
  // ---------------------------------------------------------------------------

  function cgfAt(profile, t) {
    const multipliers = profile.multipliers;
    const logProbabilities = profile.logProbabilities;
    const len = multipliers.length;
    let max = -Infinity;
    for (let i = 0; i < len; i++) {
      const a = t * multipliers[i] + logProbabilities[i];
      if (a > max) max = a;
    }
    let sum = 0;
    let mu = 0;
    let m2 = 0;
    for (let i = 0; i < len; i++) {
      const e = Math.exp(t * multipliers[i] + logProbabilities[i] - max);
      sum += e;
      mu += e * multipliers[i];
      m2 += e * multipliers[i] * multipliers[i];
    }
    const K = max + Math.log(sum);
    const d1 = mu / sum;
    let d2 = m2 / sum - d1 * d1;
    if (d2 < 0) d2 = 0;
    return {K, d1, d2};
  }

  function solveSaddlepointT(profile, x) {
    if (Math.abs(x - 1) <= 1e-13) return 0;
    let lo;
    let hi;
    if (x < 1) {
      hi = 0;
      lo = -1;
      let f = cgfAt(profile, lo).d1;
      while (f > x && lo > -MAX_SADDLEPOINT_T) {
        lo = Math.max(-MAX_SADDLEPOINT_T, lo * 2);
        f = cgfAt(profile, lo).d1;
        if (lo === -MAX_SADDLEPOINT_T) break;
      }
      if (f > x) return null;
    } else {
      lo = 0;
      hi = 1;
      let f = cgfAt(profile, hi).d1;
      while (f < x && hi < MAX_SADDLEPOINT_T) {
        hi = Math.min(MAX_SADDLEPOINT_T, hi * 2);
        f = cgfAt(profile, hi).d1;
        if (hi === MAX_SADDLEPOINT_T) break;
      }
      if (f < x) return null;
    }

    let t = (lo + hi) / 2;
    for (let iter = 0; iter < 100; iter++) {
      const r = cgfAt(profile, t);
      const err = r.d1 - x;
      if (Math.abs(err) <= 1e-13 * (1 + Math.abs(x))) break;
      if (err > 0) hi = t;
      else lo = t;
      if (hi - lo <= 1e-14 * (1 + Math.abs(t))) {
        t = (lo + hi) / 2;
        break;
      }
      let nextT = NaN;
      if (r.d2 > 0 && Number.isFinite(r.d2)) nextT = t - err / r.d2;
      if (!(nextT > lo && nextT < hi) || !Number.isFinite(nextT)) {
        nextT = (lo + hi) / 2;
      }
      t = nextT;
    }
    return t;
  }

  function edgeworthCdf(profile, n, x) {
    if (!(profile.stdDev > 0)) return x >= 1 ? 1 : 0;
    const sqrtN = Math.sqrt(n);
    const z = (x - 1) * sqrtN / profile.stdDev;
    let prob = normalCdf(z);
    if (Number.isFinite(profile.skewness) && profile.skewness !== 0) {
      const adjustment = (profile.skewness / (6 * sqrtN)) * (1 - z * z) * normalPdf(z);
      const candidate = prob + adjustment;
      if (Number.isFinite(candidate) && candidate >= 0 && candidate <= 1) prob = candidate;
    }
    return Math.min(1, Math.max(0, prob));
  }

  function saddlepointLowerTail(profile, n, sumWeight) {
    const minSum = n * profile.minW;
    const maxSum = n * profile.maxW;
    if (sumWeight < minSum) return 0;
    if (sumWeight < minSum + profile.minGapFromMin) {
      return Math.pow(profile.minWeightProbability, n);
    }
    if (sumWeight >= maxSum) return 1;
    if (sumWeight >= maxSum - profile.minGapFromMax) {
      const val = 1 - Math.pow(profile.maxWeightProbability, n);
      return Math.min(1, Math.max(0, val));
    }

    const halfSpan = profile.latticeSpan / 2;
    const x = (sumWeight + halfSpan) / (n * profile.meanW);
    if (!(x > profile.minMultiplier && x < profile.maxMultiplier)) {
      if (x <= profile.minMultiplier) return Math.pow(profile.minWeightProbability, n);
      return 1;
    }
    if (Math.abs(x - 1) <= 1e-13) return edgeworthCdf(profile, n, x);

    const t = solveSaddlepointT(profile, x);
    if (t === null) return x < 1 ? 0 : 1;

    const k = cgfAt(profile, t);
    let kw = t * x - k.K;
    if (!(kw > 0) || !Number.isFinite(kw)) return edgeworthCdf(profile, n, x);

    const w = Math.sign(t) * Math.sqrt(2 * n * kw);
    const u = t * Math.sqrt(n * k.d2);
    if (!Number.isFinite(w) || !Number.isFinite(u) || Math.abs(w) < 1e-6 || Math.abs(u) < 1e-9 || !(k.d2 > 0)) {
      return edgeworthCdf(profile, n, x);
    }

    let prob = normalCdf(w) + normalPdf(w) * (1 / w - 1 / u);
    if (!Number.isFinite(prob)) return edgeworthCdf(profile, n, x);
    return Math.min(1, Math.max(0, prob));
  }

  function solveChernoffT(profile, x) {
    if (!(x > profile.minMultiplier && x < 1)) return null;
    // K'(t) is increasing in t. At t = 0, K'(0) = 1 > x; expand into
    // negative tilts until K'(t) <= x, without the -50 saddlepoint cap.
    let hi = 0;
    let lo = -1;
    let fLo = cgfAt(profile, lo).d1;
    let guard = 0;
    while (fLo > x && guard < 256) {
      hi = lo;
      lo *= 2;
      if (!Number.isFinite(lo)) return null;
      fLo = cgfAt(profile, lo).d1;
      if (!Number.isFinite(fLo)) return null;
      guard++;
    }
    if (!(fLo <= x)) return null;
    let t = (lo + hi) / 2;
    for (let iter = 0; iter < 200; iter++) {
      const r = cgfAt(profile, t);
      const err = r.d1 - x;
      if (Math.abs(err) <= 1e-13 * (1 + Math.abs(x))) break;
      if (err > 0) hi = t;
      else lo = t;
      if (hi - lo <= 1e-14 * (1 + Math.abs(t))) {
        t = (lo + hi) / 2;
        break;
      }
      let nextT = NaN;
      if (r.d2 > 0 && Number.isFinite(r.d2)) nextT = t - err / r.d2;
      if (!(nextT > lo && nextT < hi) || !Number.isFinite(nextT)) {
        nextT = (lo + hi) / 2;
      }
      t = nextT;
    }
    return t;
  }

  function lowerTailUpperBound(profile, n, sumWeight) {
    if (!(n > 0) || !(profile.variance > 0)) return 1;
    const observedMean = sumWeight / (n * profile.meanW);
    if (!(observedMean < 1)) return 1;
    const delta = 1 - observedMean;
    const varianceOfMean = profile.variance / n;
    // Cantelli one-sided inequality: P(X - mean <= -a) <= var / (var + a^2).
    // Rigorous for any finite-variance distribution, kept as a fallback.
    let cantelli = varianceOfMean > 0
      ? varianceOfMean / (varianceOfMean + delta * delta)
      : 1;
    if (!Number.isFinite(cantelli)) cantelli = 1;
    cantelli = Math.max(0, Math.min(1, cantelli));

    // Chernoff mgf bound for the lower tail: for any t < 0,
    // P(sum W_i <= s) <= exp(n * (K(t) - t * x)) with x = s / (n * meanW).
    // The exponent is minimized at K'(t) = x, giving a rigorous upper bound
    // far tighter than Cantelli for long windows. No saddlepoint estimate is
    // used here; the bound only uses the exact discrete mgf.
    const minSum = n * profile.minW;
    if (sumWeight < minSum) return 0;
    let chernoff;
    if (sumWeight < minSum + profile.minGapFromMin) {
      // Only the all-minimum configuration can produce a sum this low.
      chernoff = Math.pow(profile.minWeightProbability, n);
    } else {
      const x = sumWeight / (n * profile.meanW);
      if (!(x > profile.minMultiplier && x < profile.maxMultiplier)) {
        chernoff = x <= profile.minMultiplier
          ? Math.pow(profile.minWeightProbability, n)
          : 1;
      } else {
        const t = solveChernoffT(profile, x);
        if (t === null) return cantelli;
        const k = cgfAt(profile, t);
        const exponent = n * (k.K - t * x);
        if (Number.isNaN(exponent)) return cantelli;
        if (!Number.isFinite(exponent)) {
          chernoff = exponent > 0 ? 1 : Number.MIN_VALUE;
        } else if (exponent >= 0) {
          chernoff = 1;
        } else {
          // Small cushion covers floating-point rounding in the CGF and root
          // evaluation so the value remains a conservative upper bound.
          const scale = Math.abs(k.K) + Math.abs(t * x) + 1;
          const cushion = 1e-12 * (1 + Math.abs(exponent)) +
            32 * Number.EPSILON * n * scale;
          chernoff = Math.exp(Math.min(0, exponent + cushion));
        }
      }
    }
    if (!Number.isFinite(chernoff)) chernoff = 1;
    chernoff = Math.max(Number.MIN_VALUE, Math.min(1, chernoff));
    return Math.min(cantelli, chernoff);
  }

  function exactTailProbabilityForProfile(profile, n, sumWeight) {
    if (n === 0) {
      return {
        p: null,
        estimatedP: null,
        percentile: null,
        method: 'insufficient-data',
        exact: false,
        validated: false,
        aboveMean: false,
        cdfBounds: {lower: 0, upper: 1},
        pLowerBound: 0,
        pUpperBound: 1
      };
    }
    const minSum = n * profile.minW;
    const maxSum = n * profile.maxW;
    if (sumWeight < minSum) {
      return {
        p: 0,
        estimatedP: 0,
        percentile: 0,
        method: 'exact-boundary',
        exact: true,
        validated: true,
        aboveMean: false,
        cdfBounds: {lower: 0, upper: 0},
        pLowerBound: 0,
        pUpperBound: 0
      };
    }
    if (sumWeight >= maxSum) {
      return {
        p: 1,
        estimatedP: 1,
        percentile: 100,
        method: 'exact-boundary',
        exact: true,
        validated: true,
        aboveMean: false,
        cdfBounds: {lower: 1, upper: 1},
        pLowerBound: 1,
        pUpperBound: 1
      };
    }
    const fair = Math.floor(n * profile.meanW);
    if (n <= MAX_EXACT_N) {
      if (sumWeight <= fair) {
        const cdf = exactLowerTailCdfForProfile(profile, n);
        let p = cdf[sumWeight];
        if (!Number.isFinite(p)) p = 0;
        p = Math.min(1, Math.max(0, p));
        return {
          p,
          estimatedP: p,
          percentile: p * 100,
          method: 'exact-convolution',
          exact: true,
          validated: true,
          aboveMean: false,
          cdfBounds: {lower: p, upper: p},
          pLowerBound: p,
          pUpperBound: p
        };
      }
      const cdf = exactLowerTailCdfForProfile(profile, n);
      const lower = cdf.length > 0 ? cdf[cdf.length - 1] : 0;
      return {
        p: null,
        estimatedP: null,
        percentile: null,
        method: 'above-mean',
        exact: false,
        validated: false,
        aboveMean: true,
        cdfBounds: {lower, upper: 1},
        pLowerBound: lower,
        pUpperBound: 1
      };
    }

    // n > 250: exact convolution is too costly for live long windows. Never
    // use a naive normal CDF. If above the model mean, this is not a lower-tail
    // alert; expose trivial bounds and null percentile. If below the mean, use
    // the Lugannani-Rice saddlepoint CGF only as a clearly separate estimate,
    // expose the rigorous Chernoff mgf upper bound, and withhold alert
    // classification unless the bound itself supports it.
    if (sumWeight >= n * profile.meanW) {
      return {
        p: null,
        estimatedP: null,
        percentile: null,
        method: 'above-mean',
        exact: false,
        validated: false,
        aboveMean: true,
        cdfBounds: {lower: 0, upper: 1},
        pLowerBound: 0,
        pUpperBound: 1
      };
    }
    const saddlepoint = saddlepointLowerTail(profile, n, sumWeight);
    const upper = lowerTailUpperBound(profile, n, sumWeight);
    return {
      p: null,
      estimatedP: saddlepoint,
      percentile: null,
      method: 'saddlepoint-cgf',
      exact: false,
      validated: false,
      aboveMean: false,
      pSaddlepoint: saddlepoint,
      cdfBounds: {lower: 0, upper},
      pLowerBound: 0,
      pUpperBound: upper
    };
  }

  function exactTailProbability(rows, risk, n, sumWeight) {
    const profile = getProfile(rows, risk);
    if (!Number.isInteger(n) || n < 0) {
      throw new RangeError('plinkoMath: n must be a non-negative integer');
    }
    if (n === 0) {
      return {
        p: null,
        estimatedP: null,
        percentile: null,
        method: 'insufficient-data',
        exact: false,
        validated: false,
        aboveMean: false,
        cdfBounds: {lower: 0, upper: 1},
        pLowerBound: 0,
        pUpperBound: 1
      };
    }
    if (!Number.isInteger(sumWeight) || sumWeight < 0) {
      throw new RangeError('plinkoMath: sumWeight must be a non-negative integer');
    }
    return exactTailProbabilityForProfile(profile, n, sumWeight);
  }

  // ---------------------------------------------------------------------------
  // Backward-compatible board + score
  // ---------------------------------------------------------------------------

  function board(rows, risk) {
    const profile = getProfile(rows, risk);
    return {
      rows: profile.rows,
      risk: profile.risk,
      multipliers: profile.multipliers.slice(),
      probabilities: profile.probabilities.slice()
    };
  }

  function score(boardArg, slots) {
    if (!boardArg || typeof boardArg !== 'object') throw new TypeError('plinkoMath: invalid board');
    const profile = getProfile(boardArg.rows, boardArg.risk);
    if (!Array.isArray(slots)) throw new TypeError('plinkoMath: slots must be an array');
    const n = slots.length;
    if (n > LEGACY_WINDOW) throw new RangeError(`plinkoMath: slots length must be at most ${LEGACY_WINDOW}`);

    const counts = new Array(profile.rows + 1).fill(0);
    const curve = new Array(n + 1);
    curve[0] = 0;

    let net = 0;
    let sumMultipliers = 0;
    let sumWeight = 0;
    for (let i = 0; i < n; i++) {
      const slot = slots[i];
      if (!Number.isInteger(slot) || slot < 0 || slot > profile.rows) {
        throw new RangeError('plinkoMath: slot must be an integer within the board');
      }
      counts[slot] += 1;
      const m = profile.multipliers[slot];
      sumMultipliers += m;
      net += m - 1;
      curve[i + 1] = net;
      sumWeight += profile.weights[slot];
    }

    let streak = 0;
    for (let i = n - 1; i >= 0; i--) {
      if (profile.weights[slots[i]] < profile.meanW) streak += 1;
      else break;
    }

    const rtp = n === 0 ? null : sumMultipliers / n;
    let p = null;
    // Preserve exact legacy semantics: p only for a full 50-drop window whose
    // integer total weight is strictly below the fair total.
    if (n === LEGACY_WINDOW && sumWeight < profile.fairTotal) {
      const cdf = exactLowerTailCdfForProfile(profile, LEGACY_WINDOW);
      p = cdf[sumWeight];
    }

    return {
      net,
      rtp,
      p,
      streak,
      counts,
      curve
    };
  }

  // ---------------------------------------------------------------------------
  // Board metadata, keys, published board, profile descriptors
  // ---------------------------------------------------------------------------

  function boardKey(rows, risk) {
    const profile = getProfile(rows, risk);
    return profile.key;
  }

  function parseBoardKey(key) {
    if (typeof key !== 'string') return null;
    const parts = key.split(':');
    if (parts.length !== 2) return null;
    const rows = Number(parts[0]);
    if (!Number.isInteger(rows) || rows < 8 || rows > 16 || String(rows) !== parts[0]) return null;
    if (!ALL_RISKS.includes(parts[1])) return null;
    return {rows, risk: parts[1]};
  }

  function allBoardKeys() {
    const keys = [];
    for (const rows of ALL_ROWS) {
      for (const risk of ALL_RISKS) {
        keys.push(rows + ':' + risk);
      }
    }
    return keys;
  }

  function publishedBoard(rows, risk, customMultipliers) {
    const profile = getProfile(rows, risk);
    let multipliers;
    let expectedRtp;
    let source;
    if (customMultipliers !== undefined && customMultipliers !== null) {
      if (!Array.isArray(customMultipliers) || customMultipliers.length !== profile.rows + 1) {
        throw new RangeError('plinkoMath: customMultipliers must be an array of length rows + 1');
      }
      multipliers = new Array(profile.rows + 1);
      expectedRtp = 0;
      for (let i = 0; i <= profile.rows; i++) {
        const m = customMultipliers[i];
        if (typeof m !== 'number' || !Number.isFinite(m) || m <= 0) {
          throw new RangeError('plinkoMath: customMultipliers must contain finite positive numbers');
        }
        multipliers[i] = m;
        expectedRtp += profile.probabilities[i] * m;
      }
      source = 'observed-config';
    } else {
      let cached = publishedBaseCache.get(profile.key);
      if (cached === undefined) {
        const multipliersRounded = new Array(profile.rows + 1);
        let rtp = 0;
        for (let i = 0; i <= profile.rows; i++) {
          // Base Duel display tables are published at 8 decimal places; round
          // before weighting so the expected RTP is the true weighted sum of
          // the rounded published payouts (matches cached tables exactly).
          const rounded = Math.round(profile.multipliers[i] * BASE_PUBLISHED_RTP * 1e8) / 1e8;
          multipliersRounded[i] = rounded;
          rtp += profile.probabilities[i] * rounded;
        }
        cached = {
          multipliers: multipliersRounded,
          expectedRtp: rtp
        };
        publishedBaseCache.set(profile.key, cached);
      }
      multipliers = cached.multipliers.slice();
      expectedRtp = cached.expectedRtp;
      source = 'base-published-99.9%';
    }
    const houseEdge = 1 - expectedRtp;
    return {
      rows: profile.rows,
      risk: profile.risk,
      multipliers,
      probabilities: profile.probabilities.slice(),
      expectedRtp,
      houseEdge,
      source
    };
  }

  function boardProfile(rows, risk) {
    const p = getProfile(rows, risk);
    const skewness = p.skewness;
    const recommendedMinSample = p.recommendedMinSample;
    const adequacyTier = function adequacyTier(n) {
      const nn = Number.isFinite(n) && n > 0 ? n : 0;
      const tiers = ['Very Low', 'Low', 'Moderate', 'High'];
      let tierIndex = nn < 25 ? 0 : nn < 100 ? 1 : nn < 500 ? 2 : 3;
      if (skewness > 20 && tierIndex > 0) tierIndex -= 1;
      return {nn, tier: tiers[tierIndex], skewnessAdjusted: skewness > 20};
    };
    const sampleAdequacy = function sampleAdequacy(n) {
      return adequacyTier(n).tier;
    };
    const sampleAdequacyDetail = function sampleAdequacyDetail(n) {
      const info = adequacyTier(n);
      return {
        n: info.nn,
        tier: info.tier,
        level: info.tier,
        label: info.tier,
        adequate: info.nn >= recommendedMinSample,
        recommendedMinSample,
        ratio: recommendedMinSample > 0 ? info.nn / recommendedMinSample : 0,
        skewnessAdjusted: info.skewnessAdjusted,
        description: info.skewnessAdjusted
          ? 'Adequacy tier adjusted down for extreme skewness (skewness > 20)'
          : 'Sample-size adequacy tier'
      };
    };
    return {
      key: p.key,
      rows: p.rows,
      risk: p.risk,
      mean: 1,
      publishedBaseRtp: BASE_PUBLISHED_RTP,
      variance: p.variance,
      stdDev: p.stdDev,
      skewness: p.skewness,
      excessKurtosis: p.excessKurtosis,
      minMultiplier: p.minMultiplier,
      maxMultiplier: p.maxMultiplier,
      medianMultiplier: p.medianMultiplier,
      hitRate: p.hitRate,
      belowBreakEvenRate: p.belowBreakEvenRate,
      volatilityTier: p.volatilityTier,
      recommendedMinSample: p.recommendedMinSample,
      multipliers: p.multipliers.slice(),
      probabilities: p.probabilities.slice(),
      sampleAdequacy,
      sampleAdequacyDetail
    };
  }

  // ---------------------------------------------------------------------------
  // Confidence interval (Chebyshev conservative bound using model variance)
  // ---------------------------------------------------------------------------

  function confidenceInterval(profile, n, observedMean, sampleStdDev) {
    const method = 'chebyshev-model-variance';
    const level = 0.95;
    if (
      !profile ||
      !Number.isFinite(profile.stdDev) ||
      profile.stdDev < 0 ||
      !Number.isFinite(n) ||
      n <= 0 ||
      !Number.isFinite(observedMean)
    ) {
      return {
        low: null,
        high: null,
        level,
        halfWidth: null,
        method,
        reliable: false,
        assumptions: 'Confidence interval unavailable: insufficient observations or invalid profile.'
      };
    }
    const sigma = profile.stdDev;
    const minMultiplier = Number.isFinite(profile.minMultiplier) ? profile.minMultiplier : 0;
    const maxMultiplier = Number.isFinite(profile.maxMultiplier) ? profile.maxMultiplier : Infinity;
    const sqrtN = Math.sqrt(n);
    const theoreticalSE = sigma / sqrtN;
    const sampleSE = Number.isFinite(sampleStdDev) && sampleStdDev >= 0 && n >= 10
      ? sampleStdDev / sqrtN
      : null;
    const se = sampleSE !== null ? Math.max(theoreticalSE, sampleSE) : theoreticalSE;
    // Chebyshev two-sided inequality: P(|Xbar - mu| <= k*sigma/sqrt(n)) >= 1 - 1/k^2.
    // With level=0.95, k = sqrt(1/(1-level)) = sqrt(20) ~= 4.4721. This bound
    // holds for any finite-variance distribution and does not depend on skewness.
    const k = Math.sqrt(1 / (1 - level));
    const radius = k * se;
    const rawLow = observedMean - radius;
    const rawHigh = observedMean + radius;
    const low = Math.min(observedMean, Math.max(minMultiplier, rawLow));
    const high = Math.max(observedMean, Math.min(maxMultiplier, rawHigh));
    const halfWidth = (high - low) / 2;
    const reliable = n >= 50;
    const assumptions =
      'Conservative two-sided 95% Chebyshev bound for the mean using the 100% RTP normalized model variance; ' +
      `theoretical sigma=${sigma.toFixed(6)}, k=sqrt(1/(1-level))=${k.toFixed(6)}, ` +
      `SE=max(sigma/sqrt(n), sampleSD/sqrt(n) when n>=10)=${se.toFixed(6)}, radius=${radius.toFixed(6)}. ` +
      'Assumes independent identically distributed drops on one fixed board and treats the model variance as known; ' +
      'no normality or skewness assumption is made, so this bound is intentionally conservative and wide. ' +
      `Interval clamped to board multiplier range [${minMultiplier}, ${maxMultiplier}]. ` +
      'Overlapping windows are correlated; published RTP/house edge and stake scaling are separate from this model interval.' +
      (sampleSE !== null ? ' Sample-based SE was included conservatively via max().' : '');
    return {
      low,
      high,
      level,
      halfWidth,
      method,
      reliable,
      k,
      radius,
      standardError: se,
      theoreticalSE,
      sampleSE,
      assumptions
    };
  }

  // ---------------------------------------------------------------------------
  // Exact decimal / currency helpers (BigInt fixed-point, 18 decimals)
  // ---------------------------------------------------------------------------

  function formatCanonicalDecimal(scaled) {
    if (typeof scaled !== 'bigint') return null;
    if (scaled === 0n) return '0';
    const negative = scaled < 0n;
    const abs = negative ? -scaled : scaled;
    const digits = abs.toString().padStart(DECIMAL_PLACES + 1, '0');
    const intPart = digits.slice(0, digits.length - DECIMAL_PLACES);
    const fracPart = digits.slice(digits.length - DECIMAL_PLACES).replace(/0+$/, '');
    return (negative ? '-' : '') + intPart + (fracPart ? '.' + fracPart : '');
  }

  function expandExponentialDecimal(str) {
    const match = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(str);
    if (!match) return null;
    const negative = match[1] === '-';
    const intPart = match[2];
    const fracPart = match[3] || '';
    const exp = Number(match[4]);
    if (!Number.isFinite(exp) || Math.abs(exp) > 1000) return null;
    const digits = intPart + fracPart;
    const point = intPart.length + exp;
    let out;
    if (point <= 0) out = '0.' + '0'.repeat(-point) + digits;
    else if (point >= digits.length) out = digits + '0'.repeat(point - digits.length);
    else out = digits.slice(0, point) + '.' + digits.slice(point);
    return (negative ? '-' : '') + out;
  }

  function decimalStringFromInput(value) {
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return null;
      if (value === 0) return '0';
      const text = String(value);
      if (text.indexOf('e') !== -1 || text.indexOf('E') !== -1) {
        return expandExponentialDecimal(text);
      }
      return text;
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed === '') return null;
      if (trimmed.indexOf('e') !== -1 || trimmed.indexOf('E') !== -1) {
        return expandExponentialDecimal(trimmed);
      }
      return trimmed;
    }
    return null;
  }

  function parseDecimalScaled(value, allowNegative) {
    let text = decimalStringFromInput(value);
    if (text === null) return null;
    let negative = false;
    if (text[0] === '-') {
      if (!allowNegative) return null;
      negative = true;
      text = text.slice(1);
    } else if (text[0] === '+') {
      text = text.slice(1);
    }
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return null;
    const dot = text.indexOf('.');
    let intPart = dot === -1 ? text : text.slice(0, dot);
    let fracPart = dot === -1 ? '' : text.slice(dot + 1);
    if (intPart === '') intPart = '0';
    if (fracPart.length > DECIMAL_PLACES) {
      const extra = fracPart.slice(DECIMAL_PLACES);
      if (/[^0]/.test(extra)) return null;
      fracPart = fracPart.slice(0, DECIMAL_PLACES);
    }
    fracPart = fracPart.padEnd(DECIMAL_PLACES, '0');
    intPart = intPart.replace(/^0+(?=\d)/, '');
    let scaled = BigInt(intPart || '0') * DECIMAL_SCALE;
    if (fracPart.length > 0) scaled += BigInt(fracPart);
    if (negative && scaled !== 0n) scaled = -scaled;
    return {scaled, canonical: formatCanonicalDecimal(scaled)};
  }

  function wireDecimalFromScaled(scaled) {
    const canonical = formatCanonicalDecimal(scaled);
    if (canonical === null) return null;
    const num = Number(canonical);
    // Use a JS number only when its shortest string representation roundtrips
    // exactly to the canonical decimal string; otherwise keep the string.
    if (Number.isFinite(num) && String(num) === canonical) return num;
    return canonical;
  }

  function approximateRatio(returnedScaled, wageredScaled) {
    if (!(wageredScaled > 0n)) return null;
    const returned = Number(formatCanonicalDecimal(returnedScaled));
    const wagered = Number(formatCanonicalDecimal(wageredScaled));
    if (!Number.isFinite(returned) || !Number.isFinite(wagered) || !(wagered > 0)) return null;
    const ratio = returned / wagered;
    return Number.isFinite(ratio) ? ratio : null;
  }

  function normalizeCurrency(value) {
    if (typeof value === 'number' && Number.isInteger(value)) {
      return CURRENCY_ID_MAP[value] || null;
    }
    if (typeof value !== 'string') return null;
    const normalized = value.trim().toUpperCase();
    if (!/^[A-Z0-9]{2,10}$/.test(normalized)) return null;
    return normalized;
  }

  function extractSlot(drop, rows) {
    if (typeof drop === 'number') {
      if (!Number.isInteger(drop) || drop < 0 || drop > rows) {
        throw new RangeError('plinkoMath: slot must be an integer within the board');
      }
      return {slot: drop, object: null};
    }
    if (drop && typeof drop === 'object' && !Array.isArray(drop)) {
      const slot = drop.slot;
      if (!Number.isInteger(slot) || slot < 0 || slot > rows) {
        throw new RangeError('plinkoMath: slot must be an integer within the board');
      }
      return {slot, object: drop};
    }
    throw new TypeError('plinkoMath: drop must be an integer slot or a drop object');
  }

  function extractVerifiedMoney(drop) {
    if (!drop || typeof drop !== 'object' || Array.isArray(drop)) return null;
    if (drop.verifiedMoney === false) return null;
    const cur = normalizeCurrency(drop.cur !== undefined ? drop.cur : drop.currency);
    if (!cur) return null;
    // Reject false/zero/invalid stakes. Payout may legitimately be zero for a
    // losing drop, but must be a finite non-negative decimal.
    const stake = parseDecimalScaled(drop.stake, false);
    if (!stake || stake.scaled <= 0n) return null;
    const payout = parseDecimalScaled(drop.payout, false);
    if (!payout) return null;
    return {cur, stake: stake.scaled, payout: payout.scaled};
  }

  function createCurrencyEntry() {
    return {wagered: 0n, returned: 0n, pricedDrops: 0};
  }

  function addMoneyEntry(map, cur, stakeScaled, payoutScaled) {
    let entry = map[cur];
    if (entry === undefined) {
      entry = map[cur] = createCurrencyEntry();
    }
    entry.wagered += stakeScaled;
    entry.returned += payoutScaled;
    entry.pricedDrops += 1;
  }

  function currencyEntryFromRollup(src) {
    if (!src || typeof src !== 'object') return null;
    const wagered = parseDecimalScaled(src.wagered, false);
    const returned = parseDecimalScaled(src.returned, false);
    // Never estimate/fabricate payout from net or missing fields. Malformed
    // archived currency entries are rejected so validated data is required.
    if (!wagered || !returned) return null;
    const pricedRaw = Number.isFinite(src.pricedDrops)
      ? src.pricedDrops
      : Number.isFinite(src.pricedCount)
        ? src.pricedCount
        : null;
    if (pricedRaw === null || pricedRaw < 0) return null;
    if (!(wagered.scaled > 0n)) return null; // no false/zero stakes
    const entry = createCurrencyEntry();
    entry.wagered = wagered.scaled;
    entry.returned = returned.scaled;
    entry.pricedDrops = Math.floor(pricedRaw);
    return entry;
  }

  function finalizeCurrencyMap(map) {
    const out = {};
    for (const cur of Object.keys(map)) {
      const entry = map[cur];
      const wagered = entry.wagered || 0n;
      const returned = entry.returned || 0n;
      out[cur] = {
        wagered: wireDecimalFromScaled(wagered),
        returned: wireDecimalFromScaled(returned),
        net: wireDecimalFromScaled(returned - wagered),
        rtp: approximateRatio(returned, wagered),
        pricedDrops: entry.pricedDrops || 0,
        pricedCount: entry.pricedDrops || 0
      };
    }
    return out;
  }

  function mergeCurrencyMaps(target, source) {
    for (const cur of Object.keys(source)) {
      const src = source[cur];
      let dst = target[cur];
      if (dst === undefined) {
        dst = target[cur] = createCurrencyEntry();
      }
      dst.wagered += src.wagered || 0n;
      dst.returned += src.returned || 0n;
      dst.pricedDrops += src.pricedDrops || 0;
    }
    return target;
  }

  function scanDrops(profile, published, drops, options) {
    if (!Array.isArray(drops)) throw new TypeError('plinkoMath: drops must be an array');
    const rows = profile.rows;
    const counts = new Array(rows + 1).fill(0);
    const curve = [0];
    const drawdownCurve = [0];
    const byCurrency = {};
    let sumM = 0;
    let sumPubM = 0;
    let pricedCount = 0;
    let relNet = 0;
    let peak = 0;
    let maxDD = 0;
    let currentDD = 0;
    let currentStreak = 0;
    let maxStreak = 0;
    let leadingStreak = 0;
    let leadingActive = true;

    for (let idx = 0; idx < drops.length; idx++) {
      const drop = drops[idx];
      const extracted = extractSlot(drop, rows);
      const slot = extracted.slot;
      const m = profile.multipliers[slot];
      counts[slot] += 1;
      sumM += m;
      sumPubM += published.multipliers[slot];

      const isLoss = profile.weights[slot] < profile.meanW;
      if (isLoss) {
        currentStreak += 1;
        if (leadingActive) leadingStreak += 1;
        if (currentStreak > maxStreak) maxStreak = currentStreak;
      } else {
        currentStreak = 0;
        leadingActive = false;
      }

      relNet += m - 1;
      curve.push(relNet);
      if (relNet > peak) peak = relNet;
      const dd = peak - relNet;
      if (dd > maxDD) maxDD = dd;
      currentDD = dd;
      drawdownCurve.push(dd);

      if (extracted.object !== null) {
        const money = extractVerifiedMoney(extracted.object);
        if (money !== null) {
          pricedCount += 1;
          addMoneyEntry(byCurrency, money.cur, money.stake, money.payout);
        }
      }
    }
    // byCurrency stays in internal BigInt form until buildWindowStats finalizes it.

    return {
      n: drops.length,
      counts,
      sumM,
      sumPubM,
      pricedCount,
      byCurrency,
      curve,
      drawdownCurve,
      currentStreak,
      maxStreak,
      leadingStreak,
      relNet,
      currentDD,
      maxDD
    };
  }

  function sampleVarianceFromCounts(counts, profile, n) {
    if (!(n >= 2)) return {sampleVariance: null, sampleStdDev: null};
    let sum = 0;
    for (let i = 0; i < counts.length; i++) {
      if (counts[i]) sum += counts[i] * profile.multipliers[i];
    }
    const mean = sum / n;
    let ss = 0;
    for (let i = 0; i < counts.length; i++) {
      if (counts[i]) {
        const d = profile.multipliers[i] - mean;
        ss += counts[i] * d * d;
      }
    }
    const variance = ss / (n - 1);
    const clamped = variance > 0 ? variance : 0;
    return {sampleVariance: clamped, sampleStdDev: Math.sqrt(clamped)};
  }

  function computeChiSquare(counts, probabilities, n) {
    if (!(n > 0)) {
      return {stat: null, df: null, valid: false, pooledBins: 0};
    }
    const bins = [];
    let accO = 0;
    let accE = 0;
    for (let i = 0; i < counts.length; i++) {
      accO += counts[i];
      accE += n * probabilities[i];
      if (accE >= 5) {
        bins.push({o: accO, e: accE});
        accO = 0;
        accE = 0;
      }
    }
    if (accE > 0 || accO > 0) {
      if (bins.length > 0) {
        bins[bins.length - 1].o += accO;
        bins[bins.length - 1].e += accE;
      } else {
        bins.push({o: accO, e: accE});
      }
    }
    const pooledBins = bins.length;
    if (pooledBins === 0) {
      return {stat: null, df: null, valid: false, pooledBins: 0};
    }
    let stat = 0;
    let valid = pooledBins >= 2;
    for (const bin of bins) {
      if (!(bin.e >= 5) || !(bin.e > 0)) {
        valid = false;
        continue;
      }
      const diff = bin.o - bin.e;
      stat += diff * diff / bin.e;
    }
    const df = pooledBins - 1;
    if (!Number.isFinite(stat) || df < 1) valid = false;
    return {
      stat: valid ? stat : null,
      df,
      valid,
      pooledBins
    };
  }

  function computeMultiplierBuckets(counts, profile, n) {
    const definitions = [
      {label: '<0.5x', min: 0, max: 0.5},
      {label: '0.5x-1x', min: 0.5, max: 1},
      {label: '1x-2x', min: 1, max: 2},
      {label: '2x-5x', min: 2, max: 5},
      {label: '5x-10x', min: 5, max: 10},
      {label: '10x-50x', min: 10, max: 50},
      {label: '50x+', min: 50, max: Infinity}
    ];
    const buckets = definitions.map(def => ({
      label: def.label,
      min: def.min,
      max: def.max,
      count: 0,
      share: 0
    }));
    for (let i = 0; i < counts.length; i++) {
      const count = counts[i];
      if (!count) continue;
      const m = profile.multipliers[i];
      let bucketIndex = buckets.length - 1;
      for (let j = 0; j < buckets.length - 1; j++) {
        if (m < buckets[j].max) {
          bucketIndex = j;
          break;
        }
      }
      buckets[bucketIndex].count += count;
    }
    for (const bucket of buckets) {
      bucket.share = n > 0 ? bucket.count / n : 0;
    }

    // Exact per-multiplier tally over distinct payoff levels.
    const weightCounts = new Map();
    for (let i = 0; i < counts.length; i++) {
      if (!counts[i]) continue;
      const w = profile.weights[i];
      weightCounts.set(w, (weightCounts.get(w) || 0) + counts[i]);
    }
    const weightsSeen = Array.from(new Set(profile.weights)).sort((a, b) => a - b);
    const tally = [];
    for (const w of weightsSeen) {
      const count = weightCounts.get(w) || 0;
      let theoreticalShare = 0;
      for (let i = 0; i < counts.length; i++) {
        if (profile.weights[i] === w) theoreticalShare += profile.probabilities[i];
      }
      tally.push({
        multiplier: w / profile.meanW,
        weight: w,
        count,
        share: n > 0 ? count / n : 0,
        theoreticalShare
      });
    }
    Object.defineProperty(buckets, 'exact', {
      value: tally,
      enumerable: false,
      writable: false,
      configurable: false
    });
    Object.defineProperty(buckets, 'tally', {
      value: tally,
      enumerable: false,
      writable: false,
      configurable: false
    });
    return buckets;
  }

  function downsampleCurves(curve, drawdownCurve, maxPoints) {
    const len = curve.length;
    const target = Math.max(5, Math.floor(maxPoints));
    if (len <= target) {
      return {curve: curve.slice(), drawdownCurve: drawdownCurve.slice()};
    }
    const lastIndex = len - 1;
    let minIdx = 0;
    let maxIdx = 0;
    let ddIdx = 0;
    for (let i = 1; i < len; i++) {
      if (curve[i] < curve[minIdx]) minIdx = i;
      if (curve[i] > curve[maxIdx]) maxIdx = i;
      if (drawdownCurve[i] > drawdownCurve[ddIdx]) ddIdx = i;
    }
    const chosen = new Set([0, lastIndex, minIdx, maxIdx, ddIdx]);
    const remaining = target - chosen.size;
    if (remaining > 0) {
      for (let k = 1; k <= remaining; k++) {
        chosen.add(Math.round(k * lastIndex / (remaining + 1)));
      }
      let cursor = 0;
      while (chosen.size < target && cursor <= lastIndex) {
        chosen.add(cursor);
        cursor += 1;
      }
    }
    let indices = Array.from(chosen).sort((a, b) => a - b);
    if (indices.length > target) {
      const special = new Set([0, lastIndex, minIdx, maxIdx, ddIdx]);
      const must = Array.from(special).sort((a, b) => a - b);
      if (must.length >= target) {
        indices = must.slice(0, target);
      } else {
        const rest = indices.filter(i => !special.has(i));
        const keep = target - must.length;
        const sampled = [];
        for (let k = 0; k < keep && rest.length > 0; k++) {
          sampled.push(rest[Math.floor((k + 0.5) * rest.length / keep)]);
        }
        indices = Array.from(new Set([...must, ...sampled])).sort((a, b) => a - b);
      }
    }
    const outCurve = new Array(indices.length);
    const outDD = new Array(indices.length);
    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i];
      outCurve[i] = curve[idx];
      outDD[i] = drawdownCurve[idx];
    }
    return {curve: outCurve, drawdownCurve: outDD};
  }

  function extractClassificationOptions(options) {
    const source = options && typeof options === 'object' ? options : {};
    const nested = source.classification && typeof source.classification === 'object'
      ? source.classification
      : null;
    const out = {};
    const keys = ['rareThreshold', 'watchMultiplier', 'extremeDivisor', 'minSample', 'activeComparisons'];
    for (const key of keys) {
      if (nested && nested[key] !== undefined) out[key] = nested[key];
      else if (source[key] !== undefined) out[key] = source[key];
    }
    return out;
  }

  function buildWindowStats(profile, published, params, options) {
    const {
      windowId,
      targetN,
      complete,
      counts,
      n,
      sumModeledMult,
      sumPublishedMult,
      pricedCount,
      byCurrency,
      currentStreak,
      maxStreak,
      currentDrawdown,
      maxDrawdown,
      curve,
      drawdownCurve
    } = params;

    const rows = profile.rows;
    const modeledRtp = n > 0 ? sumModeledMult / n : null;
    const publishedExpectedRtp = published.expectedRtp;
    const expectedReturnUnits = n;
    const observedReturnUnits = sumModeledMult;
    const netUnits = sumModeledMult - n;
    const publishedExpectedReturnUnits = n * publishedExpectedRtp;
    const publishedNetUnits = sumPublishedMult - n;

    const expectedSlotCounts = profile.probabilities.map(p => n * p);
    const slotZScores = profile.probabilities.map((p, i) => {
      const expected = n * p;
      const denom = Math.sqrt(expected * (1 - p));
      if (!(denom > 0)) return null;
      return (counts[i] - expected) / denom;
    });

    let sumWeight = 0;
    for (let i = 0; i < counts.length; i++) {
      sumWeight += counts[i] * profile.weights[i];
    }
    sumWeight = Math.round(sumWeight);
    const tail = exactTailProbabilityForProfile(profile, n, sumWeight);
    const sampleMoments = sampleVarianceFromCounts(counts, profile, n);
    const theoreticalStdDev = n > 0 ? profile.stdDev / Math.sqrt(n) : null;
    const theoreticalSumStdDev = profile.stdDev * Math.sqrt(n);
    const ci = confidenceInterval(profile, n, modeledRtp, sampleMoments.sampleStdDev);
    const chiSquare = computeChiSquare(counts, profile.probabilities, n);
    const multiplierBuckets = computeMultiplierBuckets(counts, profile, n);

    const maxPoints = options && Number.isFinite(options.maxCurvePoints)
      ? Math.max(1, Math.floor(options.maxCurvePoints))
      : 250;
    let outCurve = curve;
    let outDD = drawdownCurve;
    if (n > 250 && curve.length > maxPoints) {
      const downsampled = downsampleCurves(curve, drawdownCurve, maxPoints);
      outCurve = downsampled.curve;
      outDD = downsampled.drawdownCurve;
    }

    const actualRtpByCurrency = finalizeCurrencyMap(byCurrency);
    const currencies = Object.keys(actualRtpByCurrency);
    let computedPricedCount = 0;
    for (const cur of currencies) computedPricedCount += actualRtpByCurrency[cur].pricedDrops;
    const finalPricedCount = Number.isFinite(pricedCount) && pricedCount === computedPricedCount
      ? pricedCount
      : computedPricedCount;
    let actualRtp = null;
    let actualRtpCurrency = null;
    const selectedCurrency = options && options.currency !== undefined && options.currency !== null
      ? normalizeCurrency(options.currency)
      : null;
    if (selectedCurrency && Object.prototype.hasOwnProperty.call(actualRtpByCurrency, selectedCurrency)) {
      actualRtp = actualRtpByCurrency[selectedCurrency].rtp;
      actualRtpCurrency = selectedCurrency;
    } else if (!selectedCurrency && currencies.length === 1) {
      actualRtp = actualRtpByCurrency[currencies[0]].rtp;
      actualRtpCurrency = currencies[0];
    }

    const unpricedCount = n - finalPricedCount;
    const verifiedCoverage = n > 0 ? finalPricedCount / n : 0;

    const stats = {
      windowId,
      targetN,
      n,
      complete,
      boardKey: profile.key,
      rows: profile.rows,
      risk: profile.risk,
      modeledRtp,
      publishedExpectedRtp,
      actualRtp,
      actualRtpCurrency,
      actualRtpByCurrency,
      pricedCount: finalPricedCount,
      unpricedCount,
      verifiedCoverage,
      expectedReturnUnits,
      observedReturnUnits,
      netUnits,
      publishedExpectedReturnUnits,
      publishedNetUnits,
      sampleVariance: sampleMoments.sampleVariance,
      sampleStdDev: sampleMoments.sampleStdDev,
      theoreticalStdDev,
      theoreticalSumStdDev,
      lowerTailP: tail.p,
      estimatedLowerTailP: tail.estimatedP === undefined ? null : tail.estimatedP,
      estimatedP: tail.estimatedP === undefined ? null : tail.estimatedP,
      percentile: tail.percentile,
      tailMethod: tail.method,
      exactTail: tail.exact,
      tailValidated: tail.validated === true,
      aboveMean: tail.aboveMean === true,
      lowerTailPBounds: {lower: tail.pLowerBound, upper: tail.pUpperBound},
      cdfBounds: {lower: tail.pLowerBound, upper: tail.pUpperBound},
      pLowerBound: tail.pLowerBound,
      pUpperBound: tail.pUpperBound,
      pSaddlepoint: tail.pSaddlepoint === undefined ? null : tail.pSaddlepoint,
      confidenceInterval: ci,
      currentLossStreak: currentStreak,
      maxLossStreak: maxStreak,
      currentDrawdownUnits: currentDrawdown,
      maxDrawdownUnits: maxDrawdown,
      slotCounts: counts.slice(),
      expectedSlotCounts,
      slotZScores,
      chiSquare,
      multiplierBuckets,
      multiplierTally: multiplierBuckets.exact,
      curve: outCurve,
      drawdownCurve: outDD
    };
    stats.classification = classifyAnomaly(stats, extractClassificationOptions(options));
    return stats;
  }

  function analyzeWindow(rows, risk, drops, options) {
    const profile = getProfile(rows, risk);
    if (!Array.isArray(drops)) throw new TypeError('plinkoMath: drops must be an array');
    const opts = options && typeof options === 'object' ? options : {};
    let targetN = null;
    if (opts.targetN !== undefined && opts.targetN !== null) {
      if (!Number.isInteger(opts.targetN) || opts.targetN < 1) {
        throw new RangeError('plinkoMath: targetN must be a positive integer or null');
      }
      targetN = opts.targetN;
    }
    const windowId = opts.windowId !== undefined && opts.windowId !== null
      ? String(opts.windowId)
      : targetN !== null ? String(targetN) : 'custom';
    const customPublished = opts.customMultipliers !== undefined
      ? opts.customMultipliers
      : (opts.publishedMultipliers !== undefined ? opts.publishedMultipliers : undefined);
    const published = publishedBoard(rows, risk, customPublished);
    const scanned = scanDrops(profile, published, drops, opts);
    const complete = targetN !== null ? scanned.n >= targetN : scanned.n > 0;

    return buildWindowStats(profile, published, {
      windowId,
      targetN,
      complete,
      counts: scanned.counts,
      n: scanned.n,
      sumModeledMult: scanned.sumM,
      sumPublishedMult: scanned.sumPubM,
      pricedCount: scanned.pricedCount,
      byCurrency: scanned.byCurrency,
      currentStreak: scanned.currentStreak,
      maxStreak: scanned.maxStreak,
      currentDrawdown: scanned.currentDD,
      maxDrawdown: scanned.maxDD,
      curve: scanned.curve,
      drawdownCurve: scanned.drawdownCurve
    }, opts);
  }

  function normalizeSlotCounts(profile, counts) {
    if (!Array.isArray(counts)) {
      throw new TypeError('plinkoMath: counts must be an array');
    }
    if (counts.length !== profile.rows + 1) {
      throw new RangeError('plinkoMath: counts must have length rows + 1');
    }
    const slotCounts = new Array(profile.rows + 1);
    let n = 0;
    for (let i = 0; i < counts.length; i++) {
      const value = counts[i];
      if (typeof value !== 'number' || !Number.isFinite(value) ||
          !Number.isInteger(value) || value < 0) {
        throw new RangeError('plinkoMath: counts must contain non-negative integers');
      }
      if (value > Number.MAX_SAFE_INTEGER - n) {
        throw new RangeError('plinkoMath: counts total exceeds safe integer range');
      }
      slotCounts[i] = value;
      n += value;
    }
    return {slotCounts, n};
  }

  function tailFromCounts(rows, risk, counts, options) {
    const profile = getProfile(rows, risk);
    const normalized = normalizeSlotCounts(profile, counts);
    const opts = options && typeof options === 'object' ? options : {};
    const published = publishedBoard(rows, risk);
    const n = normalized.n;
    let sumModeled = 0;
    let sumPublished = 0;
    for (let i = 0; i < normalized.slotCounts.length; i++) {
      const count = normalized.slotCounts[i];
      if (!count) continue;
      sumModeled += count * profile.multipliers[i];
      sumPublished += count * published.multipliers[i];
    }
    const windowId = opts.windowId !== undefined && opts.windowId !== null
      ? String(opts.windowId)
      : 'counts';
    return buildWindowStats(profile, published, {
      windowId,
      targetN: null,
      complete: n > 0,
      counts: normalized.slotCounts,
      n,
      sumModeledMult: sumModeled,
      sumPublishedMult: sumPublished,
      pricedCount: 0,
      byCurrency: {},
      // Order-dependent history cannot be reconstructed from frequencies.
      currentStreak: null,
      maxStreak: null,
      currentDrawdown: null,
      maxDrawdown: null,
      curve: [],
      drawdownCurve: []
    }, opts);
  }

  // ---------------------------------------------------------------------------
  // Anomaly classification
  // ---------------------------------------------------------------------------

  function classifyAnomaly(windowStats, opts) {
    const stats = windowStats && typeof windowStats === 'object' ? windowStats : {};
    const o = opts && typeof opts === 'object' ? opts : {};
    const rareThreshold = Number.isFinite(o.rareThreshold) && o.rareThreshold > 0 ? o.rareThreshold : 0.001;
    const watchMultiplier = Number.isFinite(o.watchMultiplier) && o.watchMultiplier > 0 ? o.watchMultiplier : 10;
    const extremeDivisor = Number.isFinite(o.extremeDivisor) && o.extremeDivisor > 0 ? o.extremeDivisor : 10;
    const activeComparisons = Number.isFinite(o.activeComparisons)
      ? Math.max(0, Math.floor(o.activeComparisons))
      : 1;
    const comparisonMultiplier = Math.max(1, activeComparisons);
    const n = Number.isFinite(stats.n) ? stats.n : 0;
    const rawP = stats.lowerTailP !== undefined ? stats.lowerTailP : stats.p;
    // Reject invalid probabilities (outside [0,1] or non-finite) rather than
    // misclassifying them as extreme or normal.
    const pRaw = rawP !== null && rawP !== undefined &&
      Number.isFinite(rawP) && rawP >= 0 && rawP <= 1 ? rawP : null;
    const rawEstimated = stats.estimatedLowerTailP !== undefined
      ? stats.estimatedLowerTailP
      : stats.estimatedP !== undefined
        ? stats.estimatedP
        : stats.pSaddlepoint;
    const estimatedP = rawEstimated !== null && rawEstimated !== undefined &&
      Number.isFinite(rawEstimated) && rawEstimated >= 0 && rawEstimated <= 1
      ? rawEstimated
      : null;
    const targetN = stats.targetN !== null && stats.targetN !== undefined && Number.isFinite(stats.targetN)
      ? stats.targetN
      : null;
    let minSample;
    if (o.minSample !== null && o.minSample !== undefined && Number.isFinite(o.minSample)) minSample = o.minSample;
    else if (targetN !== null) minSample = targetN;
    else minSample = 25;

    const thresholds = {
      watch: rareThreshold * watchMultiplier,
      rare: rareThreshold,
      extreme: rareThreshold / extremeDivisor
    };

    const labels = {
      insufficient_data: 'INSUFFICIENT DATA',
      normal: 'NORMAL',
      watch: 'WATCH',
      rare: 'RARE',
      extreme: 'EXTREME'
    };
    const levelFromP = function levelFromP(p) {
      if (p === null || p === undefined || !Number.isFinite(p)) return null;
      if (p <= thresholds.extreme) return 'extreme';
      if (p <= thresholds.rare) return 'rare';
      if (p <= thresholds.watch) return 'watch';
      return 'normal';
    };

    const aboveMean = stats.aboveMean === true || stats.tailMethod === 'above-mean';
    const exactTail = stats.exactTail === true ||
      stats.tailMethod === 'exact-convolution' ||
      stats.tailMethod === 'exact-boundary';
    const bounds = stats.lowerTailPBounds || stats.cdfBounds || null;
    const validProb = function validProb(x) {
      return typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1;
    };
    let pUpper = null;
    let pLower = null;
    if (bounds && typeof bounds === 'object') {
      // Invalid/malformed bounds must fail closed (treated as unavailable),
      // never clamped into an extreme alert.
      if (validProb(bounds.lower) && validProb(bounds.upper) && bounds.lower <= bounds.upper) {
        pLower = bounds.lower;
        pUpper = bounds.upper;
      }
    } else if (validProb(stats.pUpperBound) &&
      (stats.pLowerBound === undefined || (validProb(stats.pLowerBound) && stats.pLowerBound <= stats.pUpperBound))) {
      pLower = stats.pLowerBound === undefined ? 0 : stats.pLowerBound;
      pUpper = stats.pUpperBound;
    }
    const explicitUnvalidated = stats.exactTail === false ||
      stats.tailValidated === false ||
      stats.tailMethod === 'saddlepoint-cgf' ||
      stats.cdfBounds !== undefined ||
      stats.lowerTailPBounds !== undefined ||
      stats.pUpperBound !== undefined;

    const pAdjusted = pRaw === null ? null : Math.min(1, pRaw * comparisonMultiplier);
    // Fail-closed alert probability: exact convolution may use its exact p;
    // above-mean cannot alert; any explicitly unvalidated input uses the valid
    // rigorous upper bound or 1 (never an unvalidated point estimate).
    let pForAlert;
    if (aboveMean) pForAlert = 1;
    else if (exactTail && pRaw !== null) pForAlert = pRaw;
    else if (pUpper !== null) pForAlert = pUpper;
    else if (explicitUnvalidated) pForAlert = 1;
    else if (pRaw !== null) pForAlert = pRaw; // legacy synthetic stats with no validation metadata
    else pForAlert = null;
    const pEffective = pForAlert === null ? null : Math.min(1, pForAlert * comparisonMultiplier);
    const pUpperAdjusted = pUpper === null ? null : Math.min(1, pUpper * comparisonMultiplier);

    const baseInsufficient = n < minSample ||
      (pRaw === null && !aboveMean && pUpper === null && estimatedP === null);
    const rawLevel = baseInsufficient
      ? 'insufficient_data'
      : aboveMean
        ? 'normal'
        : pRaw !== null
          ? (levelFromP(pRaw) || 'insufficient_data')
          : pUpper !== null
            ? (levelFromP(pUpper) || 'insufficient_data')
            : 'insufficient_data';
    let level;
    if (baseInsufficient) {
      level = 'insufficient_data';
    } else if (aboveMean) {
      level = 'normal';
    } else if (pForAlert === null) {
      level = 'insufficient_data';
    } else {
      level = levelFromP(pEffective) || 'insufficient_data';
    }
    const estimatedLevel = estimatedP === null
      ? null
      : levelFromP(Math.min(1, estimatedP * comparisonMultiplier));
    const alertWithheld = !exactTail && !aboveMean &&
      ((estimatedLevel !== null &&
        estimatedLevel !== 'normal' && estimatedLevel !== 'insufficient_data' &&
        estimatedLevel !== level) ||
       (explicitUnvalidated && pRaw !== null &&
        rawLevel !== 'normal' && rawLevel !== 'insufficient_data' &&
        level !== rawLevel)) &&
      (level === 'normal' || level === 'insufficient_data');

    const rows = stats.rows !== undefined ? stats.rows : null;
    const risk = stats.risk !== undefined ? stats.risk : null;
    let resolvedBoardKey = stats.boardKey !== undefined ? stats.boardKey : null;
    if (resolvedBoardKey === null && rows !== null && risk !== null) {
      try {
        resolvedBoardKey = boardKey(rows, risk);
      } catch (_) {
        resolvedBoardKey = null;
      }
    }
    const method = typeof stats.tailMethod === 'string'
      ? stats.tailMethod
      : typeof stats.method === 'string'
        ? stats.method
        : stats.exactTail === true
          ? 'exact-convolution'
          : stats.exactTail === false
            ? 'saddlepoint-cgf'
            : pRaw === null ? 'insufficient-data' : 'unspecified';
    const windowSize = targetN !== null ? targetN : n;
    const sampleSize = n;
    const pText = pRaw === null ? 'n/a' : pRaw.toExponential(3);
    const pAdjText = pAdjusted === null ? 'n/a' : pAdjusted.toExponential(3);
    const pUpperText = pUpper === null ? 'n/a' : pUpper.toExponential(3);
    let tailDisclosure;
    if (exactTail) {
      tailDisclosure = 'Exact discrete convolution lower-tail probability used for classification.';
    } else if (aboveMean) {
      tailDisclosure =
        'Observed mean is at or above the 100% RTP fair mean; lower-tail alerting is not applicable and no percentile is reported. ' +
        (pLower !== null && pUpper !== null
          ? `Rigorous CDF bounds: [${pLower.toFixed(6)}, ${pUpper.toFixed(6)}].`
          : 'CDF bounds are trivial [0, 1].');
    } else {
      tailDisclosure =
        `Unvalidated ${method} estimate is not used for alerting; rigorous CDF bounds [${pLower === null ? 0 : pLower.toFixed(6)}, ${pUpperText}] are exposed ` +
        `and classification uses the conservative upper bound${alertWithheld ? ' (alert withheld)' : ''}.`;
    }
    const assumptions =
      `Retrospective one-sided lower-tail test under the 100% RTP normalized iid model (method: ${method}). ` +
      `Assumes independent, stationary drops on one fixed ${resolvedBoardKey || 'board'} configuration; ` +
      `does not model published house edge, stake scaling, or nonstationary play. ` +
      tailDisclosure + ' ' +
      `Raw p=${pText}; Bonferroni adjustment across activeComparisons=${activeComparisons} complete rolling windows gives pAdjusted=${pAdjText}; ` +
      `classification level uses the adjusted, fail-closed probability (pEffective=${pEffective === null ? 'n/a' : pEffective.toExponential(3)}). ` +
      'Overlapping rolling windows are positively correlated, so this Bonferroni factor is conservative and not an exact family-wise test. ' +
      'Repeated looks / sequential monitoring over time are acknowledged and are NOT corrected by this per-snapshot factor. ' +
      `Thresholds: watch<=${thresholds.watch}, rare<=${thresholds.rare}, extreme<=${thresholds.extreme}.`;
    const retrospectiveNote =
      'Historical observation only: past drops do not change future independent probabilities. ' +
      'A rare or extreme past sequence does not make a board "due", and changing stakes or boards does not improve expected value.';

    return {
      level,
      label: labels[level],
      rawLevel,
      rawLabel: labels[rawLevel],
      adjustedLevel: level,
      pRaw,
      pAdjusted,
      pEffective,
      estimatedP,
      pLowerBound: pLower,
      pUpperBound: pUpper,
      pUpperAdjusted,
      sampleSize,
      windowSize,
      boardKey: resolvedBoardKey,
      rows,
      risk,
      method,
      thresholds,
      activeComparisons,
      exactTail,
      aboveMean,
      alertWithheld,
      assumptions,
      retrospectiveNote
    };
  }

  // ---------------------------------------------------------------------------
  // Observatory combined gate (local + session + lifetime)
  // ---------------------------------------------------------------------------

  function observatoryValidProbability(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
  }

  function resolveObservatoryBoard(stats) {
    if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return null;
    let parsed = null;
    if (stats.boardKey !== undefined && stats.boardKey !== null) {
      parsed = parseBoardKey(stats.boardKey);
      if (!parsed) return null;
    }
    const hasRows = stats.rows !== undefined && stats.rows !== null;
    const hasRisk = stats.risk !== undefined && stats.risk !== null;
    if (hasRows || hasRisk) {
      if (!hasRows || !hasRisk) return null;
      if (!Number.isInteger(stats.rows) || stats.rows < 8 || stats.rows > 16 ||
          !ALL_RISKS.includes(stats.risk)) {
        return null;
      }
      if (parsed && (parsed.rows !== stats.rows || parsed.risk !== stats.risk)) return null;
      if (!parsed) parsed = {rows: stats.rows, risk: stats.risk};
    }
    if (!parsed) return null;
    return {key: parsed.rows + ':' + parsed.risk, rows: parsed.rows, risk: parsed.risk};
  }

  function extractObservatoryTailEvidence(stats) {
    if (!stats || typeof stats !== 'object' || Array.isArray(stats)) {
      return {valid: false, reason: 'missing'};
    }
    const board = resolveObservatoryBoard(stats);
    if (!board) return {valid: false, reason: 'board'};
    const n = stats.n;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
      return {valid: false, reason: 'n'};
    }
    const aboveMean = stats.aboveMean === true || stats.tailMethod === 'above-mean';
    const exact = stats.exactTail === true ||
      stats.tailMethod === 'exact-convolution' ||
      stats.tailMethod === 'exact-boundary';
    const rawInput = stats.lowerTailP !== undefined ? stats.lowerTailP : stats.p;
    let rawP = null;
    if (rawInput !== undefined && rawInput !== null) {
      if (!observatoryValidProbability(rawInput)) {
        return {valid: false, reason: 'invalid-p'};
      }
      rawP = rawInput;
    }
    let boundLower = null;
    let boundUpper = null;
    let rawBounds = null;
    if (stats.lowerTailPBounds !== undefined && stats.lowerTailPBounds !== null) {
      rawBounds = stats.lowerTailPBounds;
    } else if (stats.cdfBounds !== undefined && stats.cdfBounds !== null) {
      rawBounds = stats.cdfBounds;
    }
    if (rawBounds !== null) {
      if (typeof rawBounds !== 'object' || Array.isArray(rawBounds) ||
          !observatoryValidProbability(rawBounds.lower) ||
          !observatoryValidProbability(rawBounds.upper) ||
          rawBounds.lower > rawBounds.upper) {
        return {valid: false, reason: 'invalid-bounds'};
      }
      boundLower = rawBounds.lower;
      boundUpper = rawBounds.upper;
    } else if (stats.pUpperBound !== undefined && stats.pUpperBound !== null) {
      if (!observatoryValidProbability(stats.pUpperBound)) {
        return {valid: false, reason: 'invalid-bounds'};
      }
      if (stats.pLowerBound !== undefined && stats.pLowerBound !== null) {
        if (!observatoryValidProbability(stats.pLowerBound) ||
            stats.pLowerBound > stats.pUpperBound) {
          return {valid: false, reason: 'invalid-bounds'};
        }
        boundLower = stats.pLowerBound;
      } else {
        boundLower = 0;
      }
      boundUpper = stats.pUpperBound;
    }
    let effective = null;
    if (aboveMean) {
      effective = 1;
    } else if (exact) {
      if (rawP === null) return {valid: false, reason: 'missing-exact-p'};
      if (boundLower !== null && boundUpper !== null &&
          (rawP < boundLower || rawP > boundUpper)) {
        return {valid: false, reason: 'inconsistent-bounds'};
      }
      effective = rawP;
    } else {
      if (boundUpper === null) return {valid: false, reason: 'missing-bound'};
      effective = boundUpper;
    }
    const rawEstimate = stats.estimatedLowerTailP !== undefined
      ? stats.estimatedLowerTailP
      : stats.estimatedP !== undefined
        ? stats.estimatedP
        : stats.pSaddlepoint;
    let estimatedP = null;
    if (rawEstimate !== undefined && rawEstimate !== null &&
        observatoryValidProbability(rawEstimate)) {
      estimatedP = rawEstimate;
    }
    const method = typeof stats.tailMethod === 'string'
      ? stats.tailMethod
      : typeof stats.method === 'string'
        ? stats.method
        : aboveMean ? 'above-mean'
          : exact ? 'exact-convolution'
            : 'unspecified';
    return {
      valid: true,
      board,
      n,
      aboveMean,
      exact,
      rawP,
      boundLower,
      boundUpper,
      effective,
      estimatedP,
      hasUnvalidatedEstimate: !exact && !aboveMean && estimatedP !== null,
      method
    };
  }

  function classifyObservatory(local, session, lifetime, options) {
    const o = options && typeof options === 'object' ? options : {};
    const rareThreshold = Number.isFinite(o.rareThreshold) && o.rareThreshold > 0
      ? o.rareThreshold
      : 0.001;
    const watchMultiplier = Number.isFinite(o.watchMultiplier) && o.watchMultiplier > 0
      ? o.watchMultiplier
      : 10;
    const extremeDivisor = Number.isFinite(o.extremeDivisor) && o.extremeDivisor > 0
      ? o.extremeDivisor
      : 10;
    const activeComparisons = Number.isFinite(o.activeComparisons)
      ? Math.max(0, Math.floor(o.activeComparisons))
      : 1;
    const comparisonMultiplier = Math.max(1, activeComparisons);
    const thresholds = {
      watch: rareThreshold * watchMultiplier,
      rare: rareThreshold,
      extreme: rareThreshold / extremeDivisor
    };
    const labels = {
      insufficient_data: 'INSUFFICIENT DATA',
      normal: 'NORMAL',
      watch: 'WATCH',
      rare: 'RARE',
      extreme: 'EXTREME'
    };
    const levelFromP = function levelFromP(p) {
      if (p === null || p === undefined || !Number.isFinite(p)) return null;
      if (p <= thresholds.extreme) return 'extreme';
      if (p <= thresholds.rare) return 'rare';
      if (p <= thresholds.watch) return 'watch';
      return 'normal';
    };
    const fmtP = function fmtP(p) {
      return p === null || p === undefined || !Number.isFinite(p) ? 'n/a' : p.toExponential(3);
    };

    const localEv = extractObservatoryTailEvidence(local);
    const sessionEv = extractObservatoryTailEvidence(session);
    const lifetimeEv = extractObservatoryTailEvidence(lifetime);

    const localTargetN = local && typeof local === 'object' && !Array.isArray(local)
      ? local.targetN
      : undefined;
    const targetNValid = typeof localTargetN === 'number' &&
      Number.isInteger(localTargetN) && WINDOWS.includes(localTargetN);
    const localComplete = localEv.valid && local.complete === true &&
      targetNValid && localEv.n === localTargetN;
    const sessionNEnough = sessionEv.valid && targetNValid &&
      sessionEv.n >= localTargetN;
    const lifetimeNEnough = lifetimeEv.valid && sessionEv.valid &&
      lifetimeEv.n >= sessionEv.n;
    const boardsMatch = localEv.valid && sessionEv.valid && lifetimeEv.valid &&
      localEv.board.key === sessionEv.board.key &&
      localEv.board.key === lifetimeEv.board.key;

    const reasons = [];
    if (!localEv.valid) reasons.push('local-' + (localEv.reason || 'invalid'));
    if (!sessionEv.valid) reasons.push('session-' + (sessionEv.reason || 'invalid'));
    if (!lifetimeEv.valid) reasons.push('lifetime-' + (lifetimeEv.reason || 'invalid'));
    if (!targetNValid) reasons.push('invalid-targetN');
    if (localEv.valid && !localComplete) reasons.push('local-incomplete');
    if (sessionEv.valid && targetNValid && !sessionNEnough) reasons.push('session-too-small');
    if (lifetimeEv.valid && sessionEv.valid && !lifetimeNEnough) {
      reasons.push('lifetime-smaller-than-session');
    }
    if (localEv.valid && sessionEv.valid && lifetimeEv.valid && !boardsMatch) {
      reasons.push('board-mismatch');
    }

    const pRaw = localEv.valid ? localEv.rawP : null;
    const localEffective = localEv.valid ? localEv.effective : null;
    const sessionP = sessionEv.valid ? sessionEv.effective : null;
    const lifetimeP = lifetimeEv.valid ? lifetimeEv.effective : null;
    const localAdjusted = localEffective === null
      ? null
      : Math.min(1, localEffective * comparisonMultiplier);
    const overallP = sessionP !== null && lifetimeP !== null
      ? Math.max(sessionP, lifetimeP)
      : null;
    const structuralOk = reasons.length === 0;
    let pAdjusted = null;
    if (structuralOk && localAdjusted !== null && overallP !== null) {
      const value = Math.min(1, 27 * Math.max(localAdjusted, overallP));
      if (Number.isFinite(value)) pAdjusted = Math.max(0, value);
    }
    const pEffective = pAdjusted;
    const level = pAdjusted === null
      ? 'insufficient_data'
      : (levelFromP(pAdjusted) || 'insufficient_data');
    const rawLevel = pAdjusted === null && !localEv.valid
      ? 'insufficient_data'
      : localEv.valid && localEv.aboveMean && pRaw === null
        ? 'normal'
        : pRaw === null
          ? 'insufficient_data'
          : (levelFromP(pRaw) || 'insufficient_data');

    const localLevel = localAdjusted === null ? null : levelFromP(localAdjusted);
    const localRawLevel = pRaw === null ? null : levelFromP(pRaw);
    const sessionLevel = sessionP === null ? null : levelFromP(sessionP);
    const lifetimeLevel = lifetimeP === null ? null : levelFromP(lifetimeP);
    const overallLevel = overallP === null ? null : levelFromP(overallP);

    const severityRank = function severityRank(lvl) {
      if (lvl === 'extreme') return 3;
      if (lvl === 'rare') return 2;
      if (lvl === 'watch') return 1;
      return 0;
    };
    const finalRank = severityRank(level);
    let alertWithheld = false;
    for (const candidate of [localRawLevel, localLevel, sessionLevel, lifetimeLevel, overallLevel]) {
      if (candidate !== null && severityRank(candidate) > finalRank) {
        alertWithheld = true;
        break;
      }
    }
    if (boardsMatch &&
        ((!localEv.aboveMean && !localEv.exact && localEv.hasUnvalidatedEstimate) ||
         (!sessionEv.aboveMean && !sessionEv.exact && sessionEv.hasUnvalidatedEstimate) ||
         (!lifetimeEv.aboveMean && !lifetimeEv.exact && lifetimeEv.hasUnvalidatedEstimate))) {
      const localEstEff = localEv.aboveMean
        ? 1
        : localEv.exact
          ? localEv.effective
          : localEv.hasUnvalidatedEstimate ? localEv.estimatedP : localEv.effective;
      const sessionEstP = sessionEv.aboveMean
        ? 1
        : sessionEv.exact
          ? sessionEv.effective
          : sessionEv.hasUnvalidatedEstimate ? sessionEv.estimatedP : sessionEv.effective;
      const lifetimeEstP = lifetimeEv.aboveMean
        ? 1
        : lifetimeEv.exact
          ? lifetimeEv.effective
          : lifetimeEv.hasUnvalidatedEstimate ? lifetimeEv.estimatedP : lifetimeEv.effective;
      if (localEstEff !== null && sessionEstP !== null && lifetimeEstP !== null) {
        const localEstAdj = Math.min(1, localEstEff * comparisonMultiplier);
        const overallEstP = Math.max(sessionEstP, lifetimeEstP);
        const pEstimate = Math.min(1, 27 * Math.max(localEstAdj, overallEstP));
        const estimatedLevel = Number.isFinite(pEstimate) ? levelFromP(pEstimate) : null;
        if (estimatedLevel !== null &&
            severityRank(estimatedLevel) > finalRank) {
          alertWithheld = true;
        }
      }
    }

    const board = localEv.valid
      ? localEv.board
      : sessionEv.valid
        ? sessionEv.board
        : lifetimeEv.valid ? lifetimeEv.board : null;
    const resolvedBoardKey = board ? board.key : null;
    const rows = board ? board.rows : null;
    const risk = board ? board.risk : null;
    const sampleSize = localEv.valid ? localEv.n : null;
    const windowSize = targetNValid
      ? localTargetN
      : (localEv.valid ? localEv.n : null);
    const exactTail = localEv.valid && sessionEv.valid && lifetimeEv.valid &&
      (localEv.aboveMean || localEv.exact) &&
      (sessionEv.aboveMean || sessionEv.exact) &&
      (lifetimeEv.aboveMean || lifetimeEv.exact);
    const method = 'observatory-max-gate';
    const reasonsText = reasons.length ? reasons.join(', ') : 'none';
    const assumptions =
      `Retrospective one-sided lower-tail observatory gate under the 100% RTP normalized iid model (local=${localEv.method || 'n/a'}, session=${sessionEv.method || 'n/a'}, lifetime=${lifetimeEv.method || 'n/a'}). ` +
      `Assumes independent, stationary drops on one fixed ${resolvedBoardKey || 'board'} configuration; does not model published house edge, stake scaling, or nonstationary play. ` +
      `Local raw p=${fmtP(pRaw)} unadjusted; local effective p=${fmtP(localEffective)} uses exact convolution or the rigorous upper bound; ` +
      `localAdjusted=min(1, localEffective x completeRollingWindows=${comparisonMultiplier})=${fmtP(localAdjusted)}. ` +
      `SessionP=${fmtP(sessionP)} and lifetimeP=${fmtP(lifetimeP)} are effective exact or rigorous upper bounds (above-mean always 1); ` +
      `overallP=max(sessionP,lifetimeP)=${fmtP(overallP)}. ` +
      `Combined pAdjusted=pEffective=min(1, 27*max(localAdjusted,overallP))=${fmtP(pAdjusted)}; ` +
      'Bonferroni 27-board adjustment is applied to a single look across all 27 board configurations. ' +
      'Correlated local/session/lifetime tails are combined with max() and are NEVER multiplied as independent probabilities. ' +
      'Repeated looks / sequential monitoring over time are acknowledged and are NOT corrected by this per-snapshot factor. ' +
      'Exact discrete convolution is used for n<=250 below mean; n>250 uses only a rigorous Chernoff mgf upper bound, never an unvalidated saddlepoint estimate. ' +
      `Insufficient-data reasons: ${reasonsText}. ` +
      `Thresholds: watch<=${thresholds.watch}, rare<=${thresholds.rare}, extreme<=${thresholds.extreme}.`;
    const retrospectiveNote =
      'Historical observation only: past drops do not change future independent probabilities. ' +
      'A rare or extreme past sequence does not make a board "due", and changing stakes or boards does not improve expected value. ' +
      'This gate is not a prediction and does not correct for sequential monitoring over time.';
    const sourceLevels = {
      local: localLevel,
      session: sessionLevel,
      lifetime: lifetimeLevel
    };

    return {
      level,
      label: labels[level] || labels.insufficient_data,
      rawLevel,
      rawLabel: labels[rawLevel] || labels.insufficient_data,
      adjustedLevel: level,
      pRaw,
      pAdjusted,
      pEffective,
      localEffective,
      localAdjusted,
      sessionP,
      lifetimeP,
      overallP,
      localLevel,
      localRawLevel,
      sessionLevel,
      lifetimeLevel,
      overallLevel,
      localSeverity: localLevel,
      sessionSeverity: sessionLevel,
      lifetimeSeverity: lifetimeLevel,
      sourceLevels,
      sampleSize,
      windowSize,
      boardKey: resolvedBoardKey,
      rows,
      risk,
      method,
      thresholds,
      activeComparisons,
      comparisonMultiplier,
      boardComparisons: 27,
      exactTail,
      localExact: localEv.valid ? localEv.exact : null,
      sessionExact: sessionEv.valid ? sessionEv.exact : null,
      lifetimeExact: lifetimeEv.valid ? lifetimeEv.exact : null,
      localAboveMean: localEv.valid ? localEv.aboveMean : null,
      sessionAboveMean: sessionEv.valid ? sessionEv.aboveMean : null,
      lifetimeAboveMean: lifetimeEv.valid ? lifetimeEv.aboveMean : null,
      alertWithheld,
      insufficientReasons: reasons.slice(),
      assumptions,
      retrospectiveNote
    };
  }

  // ---------------------------------------------------------------------------
  // Lifetime rollup merge
  // ---------------------------------------------------------------------------

  function looksLikeRollup(value) {
    if (!value || typeof value !== 'object') return false;
    const rollupKeys = [
      'count', 'slotCounts', 'sumModeledMult', 'sumPublishedMult', 'byCurrency',
      'endNetUnits', 'peakNetUnits', 'maxDrawdownUnits', 'endLossStreak', 'maxLossStreak'
    ];
    for (const key of rollupKeys) {
      if (Object.prototype.hasOwnProperty.call(value, key)) return true;
    }
    return false;
  }

  function buildMergedWindow(rows, risk, archiveRollup, drops, options, windowId) {
    const profile = getProfile(rows, risk);
    const opts = options && typeof options === 'object' ? options : {};
    const retainedDrops = Array.isArray(drops) ? drops : [];
    const customPublished = opts.customMultipliers !== undefined
      ? opts.customMultipliers
      : (opts.publishedMultipliers !== undefined ? opts.publishedMultipliers : undefined);
    const published = publishedBoard(rows, risk, customPublished);
    const scanned = scanDrops(profile, published, retainedDrops, opts);
    const rollup = archiveRollup && typeof archiveRollup === 'object' ? archiveRollup : null;

    const archiveSlotCounts = new Array(profile.rows + 1).fill(0);
    let archiveCount = 0;
    if (rollup) {
      if (Array.isArray(rollup.slotCounts)) {
        for (let i = 0; i <= profile.rows; i++) {
          const value = rollup.slotCounts[i];
          if (Number.isFinite(value) && value >= 0) {
            archiveSlotCounts[i] = Number.isInteger(value) ? value : Math.round(value);
          }
        }
      }
      if (Number.isFinite(rollup.count) && rollup.count >= 0) {
        archiveCount = Number.isInteger(rollup.count) ? rollup.count : Math.round(rollup.count);
      } else {
        archiveCount = archiveSlotCounts.reduce((a, b) => a + b, 0);
      }
    }

    if (archiveCount <= 0) {
      return analyzeWindow(rows, risk, retainedDrops, Object.assign({}, opts, {
        windowId,
        targetN: null
      }));
    }

    const counts = new Array(profile.rows + 1).fill(0);
    for (let i = 0; i <= profile.rows; i++) counts[i] = archiveSlotCounts[i] + scanned.counts[i];
    const n = archiveCount + scanned.n;

    const archiveSumM = Number.isFinite(rollup.sumModeledMult)
      ? rollup.sumModeledMult
      : archiveSlotCounts.reduce((sum, c, i) => sum + c * profile.multipliers[i], 0);
    let archiveSumPubM;
    if (customPublished !== undefined) {
      archiveSumPubM = archiveSlotCounts.reduce((sum, c, i) => sum + c * published.multipliers[i], 0);
    } else if (Number.isFinite(rollup.sumPublishedMult)) {
      archiveSumPubM = rollup.sumPublishedMult;
    } else {
      archiveSumPubM = archiveSlotCounts.reduce((sum, c, i) => sum + c * published.multipliers[i], 0);
    }
    const sumModeledMult = archiveSumM + scanned.sumM;
    const sumPublishedMult = archiveSumPubM + scanned.sumPubM;

    const archiveEndNet = Number.isFinite(rollup.endNetUnits)
      ? rollup.endNetUnits
      : archiveSumM - archiveCount;
    const archivePeakNet = Number.isFinite(rollup.peakNetUnits)
      ? rollup.peakNetUnits
      : Math.max(0, archiveEndNet);
    const archiveMaxDD = Number.isFinite(rollup.maxDrawdownUnits) && rollup.maxDrawdownUnits >= 0
      ? rollup.maxDrawdownUnits
      : 0;
    const archiveEndLoss = Number.isFinite(rollup.endLossStreak) && rollup.endLossStreak >= 0
      ? rollup.endLossStreak
      : 0;
    const archiveMaxLoss = Number.isFinite(rollup.maxLossStreak) && rollup.maxLossStreak >= 0
      ? rollup.maxLossStreak
      : 0;

    const archiveCurrency = {};
    if (rollup.byCurrency && typeof rollup.byCurrency === 'object') {
      for (const rawCur of Object.keys(rollup.byCurrency)) {
        const cur = normalizeCurrency(rawCur);
        if (!cur) continue;
        const src = rollup.byCurrency[rawCur];
        if (!src || typeof src !== 'object') continue;
        const entry = currencyEntryFromRollup(src);
        if (entry === null) continue;
        let dst = archiveCurrency[cur];
        if (!dst) dst = archiveCurrency[cur] = createCurrencyEntry();
        dst.wagered += entry.wagered;
        dst.returned += entry.returned;
        dst.pricedDrops += entry.pricedDrops;
      }
    }
    const byCurrency = mergeCurrencyMaps({}, archiveCurrency);
    mergeCurrencyMaps(byCurrency, scanned.byCurrency);
    let pricedCount = 0;
    for (const cur of Object.keys(byCurrency)) pricedCount += byCurrency[cur].pricedDrops;

    const combinedCurrentStreak = scanned.n === 0
      ? archiveEndLoss
      : scanned.currentStreak === scanned.n
        ? archiveEndLoss + scanned.n
        : scanned.currentStreak;
    const combinedMaxStreak = Math.max(
      archiveMaxLoss,
      scanned.maxStreak,
      archiveEndLoss + scanned.leadingStreak
    );

    const combinedCurve = [0];
    const combinedDD = [0];
    let peakAbs = Math.max(0, archivePeakNet, archiveEndNet);
    let maxDD = Math.max(0, archiveMaxDD, peakAbs - archiveEndNet);
    let currentDD = Math.max(0, peakAbs - archiveEndNet);
    if (archiveEndNet !== 0 || scanned.curve.length > 1) {
      combinedCurve.push(archiveEndNet);
      combinedDD.push(currentDD);
    }
    for (let i = 1; i < scanned.curve.length; i++) {
      const equity = archiveEndNet + scanned.curve[i];
      combinedCurve.push(equity);
      if (equity > peakAbs) peakAbs = equity;
      const dd = peakAbs - equity;
      if (dd > maxDD) maxDD = dd;
      currentDD = dd;
      combinedDD.push(dd);
    }
    if (scanned.curve.length === 1) {
      const endDD = Math.max(0, peakAbs - archiveEndNet);
      currentDD = endDD;
      if (combinedDD.length > 1) combinedDD[combinedDD.length - 1] = endDD;
    }

    return buildWindowStats(profile, published, {
      windowId,
      targetN: null,
      complete: n > 0,
      counts,
      n,
      sumModeledMult,
      sumPublishedMult,
      pricedCount,
      byCurrency,
      currentStreak: combinedCurrentStreak,
      maxStreak: combinedMaxStreak,
      currentDrawdown: currentDD,
      maxDrawdown: maxDD,
      curve: combinedCurve,
      drawdownCurve: combinedDD
    }, opts);
  }

  // ---------------------------------------------------------------------------
  // Multi-window analysis
  // ---------------------------------------------------------------------------

  function analyzeAllWindows(rows, risk, sessionDrops, lifetimeDrops, lifetimeRollup, options) {
    const profile = getProfile(rows, risk);
    let rollup = lifetimeRollup;
    let opts = options;
    if (opts === undefined && rollup !== null && rollup !== undefined && typeof rollup === 'object' && !looksLikeRollup(rollup)) {
      opts = rollup;
      rollup = null;
    }
    if (opts === undefined || opts === null || typeof opts !== 'object') opts = {};
    if (!Array.isArray(sessionDrops)) throw new TypeError('plinkoMath: sessionDrops must be an array');
    if (!Array.isArray(lifetimeDrops)) throw new TypeError('plinkoMath: lifetimeDrops must be an array');

    const classOptions = extractClassificationOptions(opts);
    const stream = lifetimeDrops.length > 0 ? lifetimeDrops : sessionDrops;
    const windows = {};

    for (const windowSize of WINDOWS) {
      const start = stream.length > windowSize ? stream.length - windowSize : 0;
      const slice = stream.slice(start);
      windows[String(windowSize)] = analyzeWindow(rows, risk, slice, Object.assign({}, opts, {
        windowId: String(windowSize),
        targetN: windowSize
      }));
    }

    const sessionRollup = opts.sessionRollup && typeof opts.sessionRollup === 'object'
      ? opts.sessionRollup
      : null;
    windows.session = sessionRollup
      ? buildMergedWindow(rows, risk, sessionRollup, sessionDrops, opts, 'session')
      : analyzeWindow(rows, risk, sessionDrops, Object.assign({}, opts, {
        windowId: 'session',
        targetN: null
      }));

    windows.lifetime = buildMergedWindow(rows, risk, rollup, lifetimeDrops, opts, 'lifetime');

    // Bonferroni comparisons count only complete rolling windows (10/25/50/100/250).
    let activeComparisons = 0;
    for (const windowSize of WINDOWS) {
      if (windows[String(windowSize)].complete) activeComparisons += 1;
    }

    const finalClassOpts = Object.assign({}, classOptions, {activeComparisons});
    for (const key of [...WINDOWS.map(String), 'session', 'lifetime']) {
      const win = windows[key];
      win.classification = classifyAnomaly(win, finalClassOpts);
    }

    let primaryWindow = '50';
    if (opts.primaryWindow !== undefined && opts.primaryWindow !== null) {
      const candidate = String(opts.primaryWindow);
      if (Object.prototype.hasOwnProperty.call(windows, candidate)) primaryWindow = candidate;
    }

    const methodologyNote =
      'Rolling windows (10/25/50/100/250) use the tail of the continuous lifetime board stream (falling back to the session stream when the lifetime buffer is empty) so reloads/session switches preserve rolling context; ' +
      'the session window merges options.sessionRollup (archived current-session aggregates) with current-session drops; ' +
      'the lifetime window merges lifetimeRollup (archived lifetime aggregates) with retained lifetime drops, including exact BigInt fixed-point byCurrency sums (18 decimal places). ' +
      'Published RTP uses base Duel multipliers rounded to 8 decimal places and then probability-weighted; the 100% RTP normalized model remains a separate baseline. ' +
      'Exact discrete integer-weight convolution is used for n<=250 lower-tail queries at or below the model mean. ' +
     'Above-mean outcomes expose rigorous CDF bounds and no percentile; n>250 lower tails expose only a separate saddlepoint estimate plus a rigorous Chernoff mgf upper bound, and never raise alert levels from that unvalidated estimate. ' +
      'Confidence intervals use a conservative Chebyshev bound based on the stated known model variance (not Cornish-Fisher). ' +
      'Raw lower-tail p-values and Bonferroni-adjusted p-values are exposed for every window; activeComparisons counts only complete rolling windows (' +
      activeComparisons + '), overlapping rolling windows are correlated, and repeated looks / sequential monitoring over time are acknowledged rather than corrected. ' +
      'Past results are retrospective observations and are not predictive of future independent drops.';

    return {
      board: board(rows, risk),
      profile: boardProfile(rows, risk),
      windows,
      primaryWindow,
      activeComparisons,
      methodologyNote
    };
  }

  return {
    board,
    score,
    legacyTailLookup,
    ALL_ROWS,
    ALL_RISKS,
    WINDOWS,
    BASE_PUBLISHED_RTP,
    boardKey,
    parseBoardKey,
    allBoardKeys,
    publishedBoard,
    boardProfile,
    exactLowerTailCdf,
    exactTailProbability,
    confidenceInterval,
    analyzeWindow,
    tailFromCounts,
    classifyObservatory,
    classifyAnomaly,
    analyzeAllWindows
  };
})();
