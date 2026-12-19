'use strict';

// Offline: node --test tests/test_plinko_stop.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../tools/plinko_stop.js'), 'utf8');
const load = () => vm.runInNewContext(source + '\n;plinkoStop;', {});
const plain = value => JSON.parse(JSON.stringify(value));

function feed(stop, key, level, times = 1) {
  for (let i = 0; i < times; i++) stop.step(key, level);
  return stop.state(key);
}

test('default limit alerts strictly after 10 consecutive Watch rolls; Rare and Extreme immediate', () => {
  const stop = load().create();
  const key = '16:high';
  assert.deepEqual(plain(stop.state(key)), {count: 0, alert: null});
  let state = feed(stop, key, 'watch', 10);
  assert.equal(state.count, 10);
  assert.equal(state.alert, null);
  state = feed(stop, key, 'watch');
  assert.equal(state.count, 11);
  assert.deepEqual(plain(state.alert), {key, level: 'watch', count: 11});

  const rare = load().create();
  state = feed(rare, key, 'rare');
  assert.equal(state.count, 0);
  assert.deepEqual(plain(state.alert), {key, level: 'rare', count: 0});

  const extreme = load().create();
  state = feed(extreme, key, 'extreme');
  assert.equal(state.count, 0);
  assert.deepEqual(plain(state.alert), {key, level: 'extreme', count: 0});
});

test('configured limit uses strict > and accepts 0..10000', () => {
  const stop = load().create({limit: 3, watch: true, rare: true});
  let state = feed(stop, '12:medium', 'watch', 3);
  assert.equal(state.count, 3);
  assert.equal(state.alert, null);
  state = feed(stop, '12:medium', 'watch');
  assert.equal(state.count, 4);
  assert.deepEqual(plain(state.alert), {key: '12:medium', level: 'watch', count: 4});

  const zero = load().create({limit: 0, watch: true, rare: true});
  state = feed(zero, '8:low', 'watch');
  assert.deepEqual(plain(state), {count: 1, alert: {key: '8:low', level: 'watch', count: 1}});

  const high = load().create({limit: 10000, watch: true, rare: true});
  state = feed(high, '8:low', 'watch', 10000);
  assert.equal(state.count, 10000);
  assert.equal(state.alert, null);
  state = feed(high, '8:low', 'watch');
  assert.equal(state.count, 10001);
  assert.equal(state.alert.level, 'watch');
});

test('only Watch increments the count; every non-watch level resets it', () => {
  const stop = load().create({limit: 2, watch: true, rare: true});
  const key = '16:high';

  let state = feed(stop, key, 'watch', 2);
  assert.equal(state.count, 2);
  assert.equal(state.alert, null);
  state = feed(stop, key, 'normal');
  assert.deepEqual(plain(state), {count: 0, alert: null});

  state = feed(stop, key, 'watch', 2);
  assert.equal(state.count, 2);
  assert.equal(state.alert, null);
  state = feed(stop, key, 'insufficient_data');
  assert.deepEqual(plain(state), {count: 0, alert: null});

  state = feed(stop, key, 'watch', 2);
  assert.equal(state.count, 2);
  assert.equal(state.alert, null);
  state = feed(stop, key, 'rare');
  assert.equal(state.count, 0);
  assert.deepEqual(plain(state.alert), {key, level: 'rare', count: 0});

  const fresh = load().create({limit: 2, watch: true, rare: true});
  state = feed(fresh, key, 'watch', 2);
  assert.equal(state.alert, null);
  state = feed(fresh, key, 'extreme');
  assert.equal(state.count, 0);
  assert.deepEqual(plain(state.alert), {key, level: 'extreme', count: 0});
});

test('counts are isolated per board and per instance', () => {
  const stop = load().create({limit: 2, watch: true, rare: true});
  const high = '16:high';
  const low = '12:low';

  assert.deepEqual(plain(stop.state(high)), {count: 0, alert: null});
  assert.deepEqual(plain(stop.state(low)), {count: 0, alert: null});
  assert.deepEqual(plain(feed(stop, high, 'watch', 2)), {count: 2, alert: null});
  assert.deepEqual(plain(feed(stop, low, 'watch', 1)), {count: 1, alert: null});
  assert.equal(stop.state(high).count, 2);
  assert.equal(stop.state(low).count, 1);
  assert.deepEqual(plain(feed(stop, low, 'watch', 1)), {count: 2, alert: null});
  assert.equal(stop.state(high).count, 2);
  assert.deepEqual(plain(feed(stop, low, 'normal')), {count: 0, alert: null});
  assert.equal(stop.state(high).count, 2);

  const state = feed(stop, high, 'watch');
  assert.equal(state.count, 3);
  assert.deepEqual(plain(state.alert), {key: high, level: 'watch', count: 3});

  const other = load().create({limit: 2, watch: true, rare: true});
  assert.deepEqual(plain(other.state(high)), {count: 0, alert: null});
  assert.deepEqual(plain(feed(other, high, 'watch', 2)), {count: 2, alert: null});
});

test('ack dismisses pending until the level clears; clearing allows retriggering', () => {
  const stop = load().create({limit: 2, watch: true, rare: true});
  const key = '16:high';
  let state = feed(stop, key, 'watch', 3);
  assert.deepEqual(plain(state.alert), {key, level: 'watch', count: 3});

  stop.ack();
  state = stop.state(key);
  assert.equal(state.count, 3);
  assert.equal(state.alert, null);

  state = feed(stop, key, 'watch', 2);
  assert.equal(state.count, 5);
  assert.equal(state.alert, null);

  state = feed(stop, key, 'normal');
  assert.equal(state.count, 0);
  assert.equal(state.alert, null);

  state = feed(stop, key, 'watch', 2);
  assert.equal(state.alert, null);
  state = feed(stop, key, 'watch');
  assert.equal(state.count, 3);
  assert.deepEqual(plain(state.alert), {key, level: 'watch', count: 3});
});

test('Watch escalates to Rare and Extreme even while pending or acknowledged', () => {
  const stop = load().create({limit: 2, watch: true, rare: true});
  const key = '16:high';
  let state = feed(stop, key, 'watch', 3);
  assert.equal(state.alert.level, 'watch');

  state = feed(stop, key, 'rare');
  assert.equal(state.count, 0);
  assert.deepEqual(plain(state.alert), {key, level: 'rare', count: 0});

  state = feed(stop, key, 'extreme');
  assert.equal(state.count, 0);
  assert.deepEqual(plain(state.alert), {key, level: 'extreme', count: 0});

  const acknowledged = load().create({limit: 2, watch: true, rare: true});
  feed(acknowledged, key, 'watch', 3);
  acknowledged.ack();
  assert.equal(acknowledged.state(key).alert, null);
  assert.equal(feed(acknowledged, key, 'rare').alert.level, 'rare');
  acknowledged.ack();
  assert.equal(feed(acknowledged, key, 'extreme').alert.level, 'extreme');
});

test('continuous severity does not duplicate triggers after ack; clearing re-enables', () => {
  const stop = load().create({limit: 2, watch: true, rare: true});
  const key = '16:high';
  let state = feed(stop, key, 'rare');
  assert.equal(state.alert.level, 'rare');

  stop.ack();
  state = feed(stop, key, 'rare', 3);
  assert.equal(state.count, 0);
  assert.equal(state.alert, null);

  state = feed(stop, key, 'extreme');
  assert.equal(state.alert.level, 'extreme');
  stop.ack();
  state = feed(stop, key, 'extreme', 2);
  assert.equal(state.alert, null);

  feed(stop, key, 'normal');
  state = feed(stop, key, 'extreme');
  assert.deepEqual(plain(state.alert), {key, level: 'extreme', count: 0});
});

test('reset clears counts on every board but leaves a pending alert untouched', () => {
  const stop = load().create({limit: 2, watch: true, rare: true});
  const key = '16:high';
  let state = feed(stop, key, 'watch', 3);
  assert.equal(state.alert.level, 'watch');

  stop.reset();
  state = stop.state(key);
  assert.equal(state.count, 0);
  assert.deepEqual(plain(state.alert), {key, level: 'watch', count: 3});

  const quiet = load().create({limit: 5, watch: true, rare: true});
  feed(quiet, '16:high', 'watch', 3);
  feed(quiet, '12:low', 'watch', 2);
  quiet.reset();
  assert.deepEqual(plain(quiet.state('16:high')), {count: 0, alert: null});
  assert.deepEqual(plain(quiet.state('12:low')), {count: 0, alert: null});

  const acked = load().create({limit: 2, watch: true, rare: true});
  feed(acked, key, 'watch', 3);
  acked.ack();
  acked.reset();
  assert.deepEqual(plain(acked.state(key)), {count: 0, alert: null});
  assert.equal(feed(acked, key, 'watch', 3).alert.level, 'watch');
});

test('configure resets counts and applies the new limit and gates', () => {
  const stop = load().create({limit: 10, watch: true, rare: true});
  const key = '16:high';
  feed(stop, key, 'watch', 5);
  stop.configure({limit: 2, watch: true, rare: true});
  assert.deepEqual(plain(stop.state(key)), {count: 0, alert: null});
  assert.equal(feed(stop, key, 'watch', 2).alert, null);
  let state = feed(stop, key, 'watch');
  assert.equal(state.count, 3);
  assert.deepEqual(plain(state.alert), {key, level: 'watch', count: 3});

  const gated = load().create({limit: 10, watch: true, rare: true});
  feed(gated, key, 'watch', 4);
  gated.configure({limit: 10, watch: false, rare: true});
  state = feed(gated, key, 'watch', 10);
  assert.equal(state.count, 10);
  assert.equal(state.alert, null);
});

test('settings gate severity independently: Watch toggle and Rare/Extreme toggle', () => {
  const key = '16:high';
  const noWatch = load().create({limit: 2, watch: false, rare: true});
  let state = feed(noWatch, key, 'watch', 5);
  assert.equal(state.count, 5);
  assert.equal(state.alert, null);
  state = feed(noWatch, key, 'rare');
  assert.equal(state.count, 0);
  assert.equal(state.alert.level, 'rare');

  const noRare = load().create({limit: 2, watch: true, rare: false});
  state = feed(noRare, key, 'rare');
  assert.deepEqual(plain(state), {count: 0, alert: null});
  state = feed(noRare, key, 'extreme');
  assert.deepEqual(plain(state), {count: 0, alert: null});
  assert.equal(feed(noRare, key, 'watch', 2).alert, null);
  state = feed(noRare, key, 'watch');
  assert.equal(state.count, 3);
  assert.deepEqual(plain(state.alert), {key, level: 'watch', count: 3});
});

test('invalid settings are rejected without mutating state; boundaries are accepted', () => {
  const stop = load().create({limit: 5, watch: true, rare: true});
  const key = '16:high';
  feed(stop, key, 'watch', 2);

  const base = {limit: 5, watch: true, rare: true};
  const invalid = [
    {...base, limit: -1},
    {...base, limit: 10001},
    {...base, limit: 1.5},
    {...base, limit: '5'},
    {...base, limit: null},
    {...base, limit: NaN},
    {...base, limit: Infinity},
    {...base, limit: true},
    {...base, watch: 1},
    {...base, watch: 0},
    {...base, watch: 'true'},
    {...base, watch: null},
    {...base, rare: 1},
    {...base, rare: 'false'},
    {...base, rare: null}
  ];
  for (const opts of invalid) {
    assert.throws(() => stop.configure(opts), 'configure should reject invalid settings');
  }

  let state = stop.state(key);
  assert.equal(state.count, 2);
  assert.equal(state.alert, null);
  state = feed(stop, key, 'watch', 3);
  assert.equal(state.count, 5);
  assert.equal(state.alert, null);
  state = feed(stop, key, 'watch');
  assert.equal(state.count, 6);
  assert.deepEqual(plain(state.alert), {key, level: 'watch', count: 6});

  for (const opts of [
    {limit: -1},
    {limit: 10001},
    {limit: 2.5},
    {limit: '5'},
    {watch: 1},
    {rare: 'false'}
  ]) {
    assert.throws(() => load().create(opts), 'create should reject invalid settings');
  }
  for (const limit of [0, 10000]) {
    const ok = load().create({limit, watch: true, rare: true});
    assert.deepEqual(plain(ok.state('8:low')), {count: 0, alert: null});
  }
});
