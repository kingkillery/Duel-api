// Protocol 1: score the next observed payout bucket, never cash or stakes.
// Evaluate only on request, not on each render. Only aggregates leave the page.
const plinkoModels = (() => {
  'use strict';
  const bucket = s => Math.min(s, 16 - s, 6);
  const zeros = () => Array(7).fill(0);

  function evaluate(log) {
    if (typeof log !== 'string' || log.length > 30000 || /[^A-Qa-q]/.test(log))
      throw new RangeError('Invalid 16 High study sequence');
    const board = plinkoMath.board(16, 'high');
    const p = zeros();
    board.probabilities.forEach((mass, slot) => { p[bucket(slot)] += mass; });
    const counts = zeros(), learned = zeros(), recent = zeros();
    const lookup = log.length > 50 ? plinkoMath.legacyTailLookup(16,'high') : null;
    let weight = 0;
    const totals = Array(5).fill(0);
    const gain = () => totals.map(v => v - totals[0]);
    const trace = [[0, ...gain()]];
    const signals = Array.from({length:4}, () => [0, 0]);
    let breaks = 0, prior = 0;
    for (let i = 0; i < log.length; ++i) {
      const char = log.charCodeAt(i);
      const slot = (char & 31) - 1, j = bucket(slot);
      if (i && char >= 97) {
        ++breaks;
        learned.fill(0); recent.fill(0); weight = 0; prior = 0;
      }
      // Each candidate assigns a probability to the observed bucket using
      // only earlier observations. The smoothing prior is 200 baseline drops.
      const base = p[j];
      const shift = prior < 50 ? 0 : (recent[6]/50 - p[6])/4;
      const delta = j === 6 ? shift : -shift*base/(1-p[6]);
      const probabilities = [base, (200*base+learned[j])/(200+prior),
        (200*base+recent[j])/(200+Math.min(50,prior)), base+delta, base-delta];
      probabilities.forEach((q,m) => { totals[m] += Math.log(q); });
      // Diagnostic only: raw prior local 50, not the multiscale alert gate.
      if (prior >= 50) {
        const tail = lookup.at(weight) ?? 1;
        const row = signals[tail <= .0001 ? 3 : tail <= .001 ? 2 : tail <= .01 ? 1 : 0];
        row[0]++;
        if (j !== 6) row[1]++;
        const oldest = (log.charCodeAt(i-50) & 31) - 1;
        recent[bucket(oldest)]--;
        weight -= lookup.weights[oldest];
      }
      counts[j]++; learned[j]++; recent[j]++; prior++;
      if (lookup) weight += lookup.weights[slot];
      if ((i+1)%250 === 0 || i+1 === log.length) trace.push([i+1, ...gain()]);
    }
    return {n:log.length, breaks, counts, loss:totals.map(v=>log.length ? -v/log.length : 0),
      gain:gain(), trace, signals};
  }
  return Object.freeze({evaluate});
})();
