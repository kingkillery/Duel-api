// Optional legacy-only companion. Observe the tracker's numbered DOM leaves,
// never page requests, game controls, or the overlay's private state.
const __duelStreakRun = function (cmd) {
  const KEY = 'duel_plinko_streak_v1';
  const MAX = 50000;
  const existing = window.__duelPlinkoStreak;
  const ours = existing?.__duelStreakOwn === true;
  if (ours && cmd === 'streak-status') return existing.status();
  if (ours && cmd === 'study-start' && existing.status().running)
    return existing.startStudy?.() ?? null;
  if (ours && cmd === 'streak-stop') return existing.stop();
  if (cmd === 'streak-delete') {
    if (ours) existing.stop();
    // Let the bridge's error guard report a failure, never a false deletion.
    localStorage.removeItem(KEY);
    return {running:false, logged:0, current:0, longest:0, deleted:true};
  }
  if (ours && (cmd === 'streak-log' || cmd === 'study-start')) {
    if (existing.status().running) return existing.status();
    existing.stop();
  } else if (existing && !ours) return null;

  let previous = null, saved = true, slots = [], last = null, clockLog = '', lastTs = null;
  let study = null;
  try {
    previous = localStorage.getItem(KEY);
    if (previous !== null) {
      const data = JSON.parse(previous);
      const clock = data.clockLog, ts = data.lastTs;
      if (clock !== undefined && (typeof clock !== 'string' || clock.length % 3 ||
          clock.length > 30000)) return null;
      if (ts !== undefined && ts !== null &&
          (!Number.isSafeInteger(ts) || ts < 0)) return null;
      if (data.v !== 1 || !Array.isArray(data.slots) || data.slots.length > 2*MAX ||
          data.slots.some(x => !Number.isInteger(x) || x < -1 || x > 16) ||
          (data.last !== null && (!Number.isSafeInteger(data.last) || data.last < 1))) {
        return null;
      }
      if (data.study !== undefined) {
        const s = data.study;
        if (s?.v !== 1 || typeof s.log !== 'string' || s.log.length > 30000 ||
            /[^A-Qa-q]/.test(s.log)) return null;
        study = {v:1, log:s.log};
      }
      slots = data.slots;
      last = data.last;
      clockLog = clock === undefined ? '' : clock;
      lastTs = ts === undefined ? null : ts;
    }
  } catch {
    if (previous !== null) return null; // Protect unreadable snapshots.
    saved = false;
  }
  let count = slots.reduce((n,x) => n + (x !== -1),0);
  if (count > MAX) return null;
  try { plinkoDwell.validate(clockLog, count); } catch { return null; }
  if (clockLog && !clockLog.startsWith(plinkoDwell.stamp(null))) return null;
  let paused = false, running = false, observer, monitor, anchor = new Map();
  const legacy = window.__duelPlinkoOverlay;
  const host = document.getElementById('duel-plinko-tracker-host');
  const root = host?.shadowRoot;
  function connected() {
    return running && isPlinkoPage() && host?.isConnected && window.__duelPlinkoOverlay === legacy;
  }
  function status() {
    let current = 0, longest = 0;
    for (const x of slots) {
      if (x === -1 || x === 1 || x === 2 || x === 14 || x === 15) current = 0;
      else longest = Math.max(longest, ++current);
    }
    return {running:!!connected(), paused, saved, logged:count, current, longest};
  }
  if (cmd === 'streak-status') return status();
  if (cmd === 'streak-stop') return {...status(), removed:false};
  if ((cmd !== 'streak-log' && cmd !== 'study-start') || !root) return status();

  function persist() {
    let offset = 0;
    while (count > MAX) if (slots[offset++] !== -1) count--;
    while (slots[offset] === -1) offset++;
    if (offset) slots = slots.slice(offset);
    if (!saved) return;
    try {
      // Never overwrite another tab's log or resurrect a deleted log.
      if (localStorage.getItem(KEY) !== previous) { saved = false; return; }
      const next = JSON.stringify({v:1, slots, last, clockLog, lastTs, study:study ?? undefined});
      localStorage.setItem(KEY, next);
      previous = next;
    } catch { saved = false; }
  }
  function boundary() {
    if (slots.length && slots.at(-1) !== -1) slots.push(-1);
    lastTs = null;
  }
  function startStudy() {
    // No pre-start leaves, even when the counter is ahead of the paint.
    const total = boardCount();
    if (!saved || !connected() || paused || total === null || (last ?? 0) !== total)
      return null;
    if (!study) {
      study = {v:1, log:''};
      persist();
    }
    return {...status(), study:saved};
  }
  function boardCount() {
    if (!isPlinkoPage() || !root || !legacy || window.__duelPlinkoOverlay !== legacy) return null;
    const s = legacy.status?.();
    if (s?.installed !== true || (s.version !== undefined && s.version !== 1) ||
        s.rows !== 16 || s.risk !== 'high' || !Number.isSafeInteger(s.drops) || s.drops < 0) return null;
    return s.drops;
  }
  function readLeaves(total) {
    const results = new Map();
    for (const el of root.querySelectorAll('*')) {
      if (el.childElementCount || el.tagName === 'STYLE' || el.tagName === 'SCRIPT') continue;
      const m = /^#(\d{1,15})\s+S(\d{1,2})$/.exec(el.textContent.trim());
      if (!m) continue;
      const n = +m[1], slot = +m[2];
      if (n < 1 || n > total || slot > 16) continue;
      if (results.has(n) && results.get(n) !== slot) return null;
      results.set(n,slot);
    }
    return results;
  }
  function scan(initial = false) {
    if (!connected()) { stop(); return; }
    const total = boardCount();
    const leaves = total === null ? null : readLeaves(total);
    if (!leaves) {
      if (!paused) { paused = true; boundary(); anchor.clear(); last = null; persist(); }
      return;
    }
    // The status counter may advance ahead of a render. Do not interpret
    // stale or hidden leaves as new slots or fill in missing results.
    if (total && !leaves.has(total)) return;
    if (paused || (initial && (count || study))) {
      // On reattachment, old visible rows may already be in the log.
      paused = false;
      boundary(); last = total || null; anchor = leaves; persist();
      return;
    }
    const reset = last !== null && (total < last || [...leaves].some(([n,x]) =>
      anchor.has(n) && anchor.get(n) !== x));
    if (reset) { boundary(); last = null; }
    if (last === total) return;
    let first = total;
    while (first > 1 && leaves.has(first - 1)) first--;
    first = Math.max(first, (last || 0) + 1);
    if (last !== null && first !== last + 1) boundary();
    const backfill = initial;
    const scanNow = Date.now();
    let firstFresh = true;
    for (let n = first; n <= total; ++n) {
      const slot = leaves.get(n);
      const broke = slots.length > 0 && slots.at(-1) === -1;
      slots.push(slot); count++; last = n;
      if (!backfill) {
        // This prefix freezes independently of the rolling 50,000-slot log.
        if (study && study.log.length < 30000) {
          const start = broke || !study.log.length;
          study.log += String.fromCharCode((start ? 97 : 65) + slot);
        }
        const ms = !firstFresh ? 0 : broke || lastTs === null ? null : scanNow - lastTs;
        clockLog = plinkoDwell.append(clockLog, ms);
        lastTs = scanNow;
      }
      firstFresh = false;
    }
    if (backfill) lastTs = null;
    anchor = leaves;
    if (total || reset) persist();
  }
  function stop() {
    const removed = running;
    running = false;
    observer?.disconnect();
    observer = null;
    clearInterval(monitor);
    monitor = null;
    window.removeEventListener('pagehide', stop);
    if (window.__duelPlinkoStreak === handle) delete window.__duelPlinkoStreak;
    return {...status(), removed};
  }
  function slotLogString() {
    let out = '';
    let lower = false;
    for (const x of slots) {
      if (x === -1) { lower = true; continue; }
      out += String.fromCharCode((lower ? 97 : 65) + x);
      lower = false;
    }
    return out;
  }
  function dwell(options = {}) {
    const opts = options && typeof options === 'object' && !Array.isArray(options)
      ? Object.assign({}, options) : {};
    if (paused || !connected() || slots.at(-1) === -1) opts.interrupted = true;
    return plinkoDwell.analyze(16, 'high', slotLogString(), clockLog, opts);
  }
  const handle = Object.freeze({__duelStreakOwn:true, status, stop, dwell, startStudy});
  if (boardCount() === null) return status();
  try {
    observer = new MutationObserver(() => {
      try { scan(); } catch { stop(); }
    });
    observer.observe(root,{subtree:true, childList:true, characterData:true});
    window.addEventListener('pagehide',stop);
    monitor = setInterval(() => { if (!connected()) stop(); },1000);
    running = true;
    window.__duelPlinkoStreak = handle;
    scan(true);
    return cmd === 'study-start' ? startStudy() : status();
  } catch { stop(); return null; }
};
