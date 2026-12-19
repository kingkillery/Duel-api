'use strict';

// Offline: node --test tests/test_plinko_dwell.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const script = name => fs.readFileSync(path.join(__dirname, '../tools', name + '.js'), 'utf8');
const math = vm.runInNewContext(script('plinko_math') + '\n;plinkoMath;', {});
const source = script('plinko_dwell') + '\n;plinkoDwell;';
// An unchanged recording must never get older merely by waiting or reopening it.
const load = plinkoMath => vm.runInNewContext(source, {plinkoMath, Date: undefined, performance: undefined});
const dwell = load(math);
const horizons = [10, 25, 50];
const clocks = elapsed => elapsed.map(ms => dwell.stamp(ms)).join('');
const samples = (n, ms = 100) => [null, ...Array(n - 1).fill(ms)];
const plain = x => JSON.parse(JSON.stringify(x));
const letter = slot => String.fromCharCode(65 + slot);

function close(actual, expected, label) {
  if (expected === null) return assert.equal(actual, null, label);
  assert.ok(Number.isFinite(actual) && Math.abs(expected - actual) <= 1e-8,
    label + ': expected ' + expected + ', got ' + actual);
}

test('all 120001 allowed millisecond deltas are distinct; invalid clocks mark a break', () => {
  const codes = new Set();
  for (let ms = 0; ms <= 120000; ms++) {
    const code = dwell.stamp(ms);
    assert.equal(typeof code, 'string');
    assert.equal(code.length, 3);
    codes.add(code);
  }
  assert.equal(codes.size, 120001);
  const gap = dwell.stamp(null);
  assert.equal(gap.length, 3);
  assert.ok(!codes.has(gap));
  for (const bad of [undefined, -1, 120001, Infinity, NaN, '42', true]) assert.equal(dwell.stamp(bad), gap);
});

// A tiny fixture pins signed half-unit boundaries and exact anchor semantics.
// A neutral, B +0.5, C -0.5, D +1, E -1. All other tests use actual boards.
const fixture = load({board: () => ({multipliers: [1, 1.5, 0.5, 2, 0, 1, 1, 1, 1]})});
const inspect = (slots, elapsed, options) => fixture.analyze(8, 'low', slots, clocks(elapsed), options);
const neutral = 'A'.repeat(50);
const trace = neutral + 'BABB' + 'A'.repeat(8) + 'D' + 'A'.repeat(40);
const deltas = samples(trace.length, 10);
deltas[52] = 0; // Simultaneously painted batch; anchor must be the last observation at that time.

test('first band is partial; exact signed half boundaries use [center−.5, center+.5)', () => {
  for (const n of [0, 1, 49]) {
    const row = inspect('A'.repeat(n), n ? samples(n) : []);
    assert.equal(row.current, null);
    assert.equal(row.matched, 0);
    assert.equal(row.visits, 0);
  }
  const result = inspect(neutral + 'C', samples(51));
  assert.deepEqual(plain(result.current), {band: 0, net: -0.5, ageMs: 100, drops: 2, partial: true});
  const negative = inspect(neutral + 'EC', samples(52));
  assert.deepEqual(plain(negative.current), {band: -1, net: -1.5, ageMs: 100, drops: 2, partial: false});
  const positive = inspect(neutral + 'BAA', samples(53, 120000));
  assert.deepEqual(plain(positive.current), {band: 1, net: 0.5, ageMs: 240000, drops: 3, partial: false});
  assert.equal(positive.visits, 0);
  const partial = inspect(neutral + 'BAA', samples(53), {band: 0, ageMs: 0});
  assert.equal(partial.visits, 0);
  assert.equal(partial.medianMs, null);
});

test('strict survival, tied timestamps, last-on-or-before anchoring, and distinct future metrics', () => {
  // Band 1 occupied at indices 50, 51, 52 (elapsed 0, 10, 10). First exit
  // at 53 (20 ms). Extra +1 at index 62 distinguishes anchors 51 and 52.
  for (const ageMs of [0, 9, 10, 11, 19, 20, 21]) {
    const report = inspect(trace, deltas, {band: 1, ageMs});
    assert.equal(report.band, 1);
    assert.equal(report.ageMs, ageMs);
    assert.equal(report.medianMs, 20);
    assert.equal(report.visits, 1);
    assert.equal(report.matched, ageMs < 20 ? 1 : 0);
    const expected = ageMs < 10 ? [[1, 1.5], [2, 2.5], [2, 2]] : [[1.5, 2.5], [1.5, 2.5], [1.5, 1.5]];
    for (const [i, k] of horizons.entries()) {
      const outcome = report.outcomes[i];
      assert.equal(outcome.k, k);
      assert.equal(outcome.n, report.matched);
      assert.equal(outcome.positive, report.matched);
      assert.equal(outcome.meanNet, report.matched ? expected[i][0] : null);
      assert.equal(outcome.meanRolling, report.matched ? expected[i][1] : null);
    }
  }
});

test('incomplete horizons excluded separately; a gap cannot supply missing future drops', () => {
  for (const available of [9, 10, 24, 25, 49, 50]) {
    const length = 53 + available;
    const left = trace.slice(0, length);
    for (const [suffix, gap] of [['', null], ['a' + neutral, 1], ['A' + neutral, null], ['A' + neutral, 120001], ['A' + neutral, -1]]) {
      const elapsed = deltas.slice(0, length);
      if (suffix) elapsed.push(gap, ...Array(50).fill(10));
      const result = inspect(left + suffix, elapsed, {band: 1, ageMs: 10});
      assert.equal(result.matched, 1);
      for (const o of result.outcomes) {
        assert.equal(o.n, Number(available >= o.k));
        if (!o.n) assert.equal(o.meanNet, null);
      }
    }
  }
});

test('no crossing a reset, even when an old open visit and the next partial band look identical', () => {
  const before = neutral + 'BA';
  const after = 'B' + 'A'.repeat(49);
  for (const [start, delta] of [['B', null], ['B', -1], ['B', 120001], ['b', 20]]) {
    for (const n of [1, 49, 50]) {
      const row = inspect(before + start + after.slice(1, n), [...samples(before.length), delta, ...Array(n - 1).fill(7)], {band: 1});
      assert.equal(row.visits, 0);
      if (n < 50) assert.equal(row.current, null);
      else {
        assert.equal(row.current.partial, true);
        assert.equal(row.current.ageMs, 0);
        assert.equal(row.current.drops, 1);
      }
    }
  }
});

test('zero-duration visits count in medians, not in strictly surviving matches', () => {
  const seq = neutral + 'BABB';
  const zero = samples(seq.length, 0);
  const report = inspect(seq + seq, [...zero, ...samples(seq.length, 7)], {band: 1});
  assert.equal(report.ageMs, 0);
  assert.equal(report.visits, 2);
  assert.equal(report.matched, 1);
  assert.equal(report.medianMs, 10.5);
  const band = report.bands.find(x => x.band === 1);
  assert.equal(band.medianDrops, 3);
});

test('invalid clocks, timed slots, and settings cannot yield invented visits', () => {
  for (const corrupt of ['AAA?', '???', '___', clocks(samples(51))]) {
    assert.throws(() => fixture.analyze(8, 'low', neutral, corrupt), /clock|interval/i);
  }
  for (const slot of ['J', 'Q', '?', '0', 'x']) {
    assert.throws(() => inspect(neutral + slot, samples(51)), /slot/i);
  }
  for (const option of [{band: 0.1}, {band: NaN}, {ageMs: -1}, {ageMs: Infinity}, {ageMs: 3.5}]) {
    assert.throws(() => inspect(trace, deltas, option));
  }
  assert.throws(() => inspect('A'.repeat(10001), samples(10001)));
});

function median(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const m = (sorted.length - 1) / 2;
  return (sorted[Math.floor(m)] + sorted[Math.ceil(m)]) / 2;
}
const sum = values => values.reduce((s, x) => s + x, 0);
const mean = values => values.length ? sum(values) / values.length : null;

// Independent batch calculation: split at known recording boundaries before
// computing any windows. Sum all 50 terms anew rather than subtracting two
// running sums. Group windows by adjacent band, trim both censored ends, and
// query the matched anchors directly in each segment's original time series.
function reference(segments, multipliers) {
  const complete = [];
  let current = null;
  for (const recording of segments) {
    const profits = recording.map(event => multipliers[event.slot] - 1);
    const points = [];
    for (let i = 49; i < recording.length; i++) {
      const net = sum(profits.slice(i - 49, i + 1));
      points.push({i, net, band: Math.floor(net + 0.5), time: recording[i].time});
    }
    current = null;
    let ordinal = 0;
    for (let start = 0; start < points.length; ordinal++) {
      const first = points[start];
      const end = points.findIndex((p, j) => j > start && p.band !== first.band);
      const drops = (end === -1 ? points.length : end) - start;
      if (end === -1) {
        const last = points.at(-1);
        current = {net: last.net, ageMs: last.time - first.time, band: last.band, partial: !ordinal, drops};
        break;
      }
      if (ordinal > 0) {
        complete.push({band: first.band, duration: points[end].time - first.time,
          history: points.slice(start, end), drops, profits});
      }
      start = end;
    }
  }
  const all = [...new Set(complete.map(v => v.band))].sort((a, b) => a - b);
  const bands = all.map(band => {
    const visits = complete.filter(v => v.band === band);
    return {band, visits: visits.length, medianMs: median(visits.map(v => v.duration)),
      medianDrops: median(visits.map(v => v.drops))};
  });
  return {current, bands, complete};
}

function verify(actual, ref, timed, options, name) {
  const band = options.band ?? ref.current?.band ?? null;
  const ageMs = options.ageMs ?? (band === ref.current?.band ? ref.current.ageMs : 0);
  assert.equal(actual.timed, timed, name);
  assert.equal(actual.band, band, name);
  assert.equal(actual.ageMs, ageMs, name);
  if (ref.current) {
    close(actual.current.net, ref.current.net, name + ' current net');
    for (const key of ['band', 'ageMs', 'drops', 'partial']) assert.equal(actual.current[key], ref.current[key], name);
  } else assert.equal(actual.current, null, name);
  assert.deepEqual(plain(actual.bands), ref.bands, name + ' summaries');
  const visits = ref.complete.filter(v => v.band === band);
  const survivors = visits.filter(v => v.duration > ageMs);
  assert.equal(actual.visits, visits.length, name);
  assert.equal(actual.medianMs, median(visits.map(v => v.duration)), name);
  assert.equal(actual.matched, survivors.length, name);
  assert.equal(actual.outcomes.length, 3);
  for (const k of horizons) {
    const future = [], rolling = [];
    for (const v of survivors) {
      const deadline = v.history[0].time + ageMs;
      const anchor = v.history.filter(event => event.time <= deadline).at(-1).i;
      if (anchor + k >= v.profits.length) continue;
      future.push(sum(v.profits.slice(anchor + 1, anchor + k + 1)));
      rolling.push(sum(v.profits.slice(anchor + k - 49, anchor + k + 1)));
    }
    const result = actual.outcomes.find(o => o.k === k);
    assert.equal(result.n, future.length, name + ' complete horizon ' + k);
    assert.equal(result.positive, future.filter(x => x > 0).length, name + ' positive ' + k);
    close(result.meanNet, mean(future), name + ' future net ' + k);
    close(result.meanRolling, mean(rolling), name + ' rolling net ' + k);
    if (k === 50) close(result.meanRolling, result.meanNet, name + ' invariant k=50');
  }
}

function dataset(rows, lengths) {
  let seed = 47821 + rows;
  function next() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed;
  }
  let slots = '', clock = '';
  const segments = lengths.map((n, index) => {
    let time = 0;
    return Array.from({length: n}, (_, i) => {
      const ms = [0, 1, 71, 156, 888, 1709, 6500, 120000][next() >>> 29];
      time += ms;
      let slot = 0;
      for (let j = 0; j < rows; j++) slot += next() >>> 31;
      const lowercase = !i && index % 4 === 1;
      slots += lowercase ? letter(slot).toLowerCase() : letter(slot);
      clock += dwell.stamp(i || lowercase ? ms : [null, 0, -1, 120001][index % 4]);
      return {time, slot};
    });
  });
  return {segments, slots, clock};
}

test('all boards: recorded batches, missing clocks, signed overrides and right-aligned clock suffix', t => {
  let visits = 0, matches = 0, observations = 0, comparisons = 0;
  for (let rows = 8; rows <= 16; rows++) {
    const {segments, slots, clock} = dataset(rows, [322, 64, 49, 202, 189, 324]);
    for (const risk of ['low', 'medium', 'high']) {
      const name = rows + ':' + risk;
      const ref = reference(segments, math.board(rows, risk).multipliers);
      const largest = ref.bands.reduce((a, b) => a.visits > b.visits ? a : b);
      observations += slots.length;
      visits += ref.complete.length;
      for (const options of [{}, {ageMs: 0}, {band: -20}, {band: 20, ageMs: 1000},
        {band: largest.band, ageMs: 0}, {band: largest.band, ageMs: Math.floor(largest.medianMs)}]) {
        const actual = dwell.analyze(rows, risk, 'A'.repeat(300) + slots, clock, options);
        verify(actual, ref, slots.length, options, name);
        matches += actual.matched;
        comparisons++;
      }
    }
  }
  assert.ok(matches > 1000);
  t.diagnostic(observations + ' timed observations, ' + visits + ' completed visits, ' + comparisons + ' reports checked');
});

test('50k slot log with a 10k-sample suffix; stale or interrupted history is not current', () => {
  const {segments, slots, clock} = dataset(16, Array(20).fill(500));
  const all = 'A'.repeat(40000) + slots;
  const ref = reference(segments, math.board(16, 'high').multipliers);
  const report = dwell.analyze(16, 'high', all, clock);
  verify(report, ref, 10000, {}, 'bounded suffix');
  assert.deepEqual(plain(report), plain(dwell.analyze(16, 'high', slots, clock)));
  const stale = dwell.analyze(16, 'high', all, clock, {interrupted: true});
  assert.equal(stale.current, null);
  assert.deepEqual(plain(stale.bands), ref.bands);
  const untimed = dwell.analyze(16, 'high', all, '');
  assert.equal(untimed.timed, 0);
  assert.equal(untimed.current, null);
  assert.equal(untimed.bands.length, 0);
});
