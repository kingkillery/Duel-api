// Retrospective visits to the nearest whole unit of rolling 50-drop model net.
// One observation clock per board; no game, account, or cash inputs.
const plinkoDwell = (() => {
  'use strict';
  const LIMIT = 10000;
  const WIDTH = 50;
  const PAUSE = 120000;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

  // Three base64 digits per interval. Zero is a boundary, not a zero-ms drop.
  function stamp(ms) {
    const code = Number.isInteger(ms) && ms >= 0 && ms <= PAUSE ? ms + 1 : 0;
    return alphabet[code >> 12] + alphabet[(code >> 6) & 63] + alphabet[code & 63];
  }
  function elapsed(log, i) {
    const code = (alphabet.indexOf(log[i]) << 12) |
      (alphabet.indexOf(log[i+1]) << 6) | alphabet.indexOf(log[i+2]);
    if (code < 0 || code > PAUSE + 1) throw new RangeError('Invalid time interval');
    return code - 1;
  }
  function validate(log, length) {
    if (typeof log !== 'string' || log.length % 3 || log.length > Math.min(length,LIMIT)*3)
      throw new RangeError('Invalid observation clock');
    for (let i=0; i<log.length; i+=3) elapsed(log,i);
    return log;
  }
  function append(log, ms) {
    const next = log + stamp(log ? ms : null);
    // On eviction there is no longer an observed predecessor for the head.
    return next.length <= LIMIT*3 ? next : stamp(null) + next.slice(6);
  }
  function median(a) {
    if (!a.length) return null;
    a.sort((x,y) => x-y);
    const mid = a.length >> 1;
    return a.length % 2 ? a[mid] : (a[mid-1]+a[mid])/2;
  }
  function analyze(rows, risk, slotLog, clockLog, options = {}) {
    const mult = plinkoMath.board(rows,risk).multipliers;
    validate(clockLog,slotLog.length);
    const timed = clockLog.length/3;
    const offset = slotLog.length-timed;
    const events = [], groups = new Map();
    let visit = null, start = 0, time = 0, correction = 0;
    for (let i=0; i<timed; ++i) {
      const ch = slotLog.charCodeAt(offset+i);
      const slot = (ch & 31)-1;
      if (slot < 0 || slot > rows || (ch !== 65+slot && ch !== 97+slot))
        throw new RangeError('Invalid timed slot');
      const ms = elapsed(clockLog,i*3);
      if (!i || ms < 0 || ch >= 97) {
        // Censor the unfinished visit. Discard the rolling prefix, too.
        visit = null; start = i; time = 0; correction = 0;
      } else time += ms;
      // Compensated prefixes keep short horizon differences accurate even
      // after thousands of high-multiplier events in the retained prefix.
      const previous = i === start ? 0 : events[i-1].sum;
      const profit = mult[slot]-1-correction;
      const sum = previous + profit;
      correction = (sum-previous)-profit;
      const e = {time, start, sum, net:null};
      events.push(e);
      if (i-start+1 < WIDTH) continue;
      e.net = sum - (i-start+1 === WIDTH ? 0 : events[i-WIDTH].sum);
      // Avoid reclassifying exact half-unit ties from floating point drift.
      const band = Math.floor(e.net+0.5+1e-8);
      if (visit && band === visit.band) continue;
      if (visit && !visit.partial) {
        const duration = time-events[visit.at].time;
        if (!groups.has(visit.band)) groups.set(visit.band,[]);
        groups.get(visit.band).push({at:visit.at, exit:i, duration});
      }
      visit = {at:i, band, partial:visit === null};
    }
    const current = !visit || options.interrupted ? null : {
      band:visit.band, net:events.at(-1).net, ageMs:time-events[visit.at].time,
      drops:timed-visit.at, partial:visit.partial
    };
    const band = options.band ?? current?.band ?? null;
    const ageMs = options.ageMs ?? (band === current?.band ? current.ageMs : 0);
    if ((band !== null && !Number.isSafeInteger(band)) || !Number.isSafeInteger(ageMs) || ageMs < 0)
      throw new RangeError('Invalid band or elapsed time');
    const bands = Array.from(groups, ([b,visits]) => ({band:b, visits:visits.length,
      medianMs:median(visits.map(v=>v.duration)), medianDrops:median(visits.map(v=>v.exit-v.at))
    })).sort((a,b)=>a.band-b.band);
    const selected = groups.get(band) || [];
    const totals = [10,25,50].map(k => ({k,n:0,net:0,rolling:0,positive:0}));
    let matched = 0;
    for (const v of selected) {
      if (v.duration <= ageMs) continue;
      matched++;
      // One landmark per prior visit, not one vote per overlapping drop.
      let at = v.at;
      while (at+1 < v.exit && events[at+1].time-events[v.at].time <= ageMs) ++at;
      for (const t of totals) {
        const end = events[at+t.k];
        if (!end || end.start !== events[at].start) continue;
        const net = end.sum-events[at].sum;
        t.n++; t.net += net; t.rolling += end.net;
        if (net > 1e-8) t.positive++;
      }
    }
    const outcomes = totals.map(({k,n,net,rolling,positive}) => ({k,n,positive,
      meanNet:n ? net/n : null, meanRolling:n ? rolling/n : null}));
    return {timed,current,band,ageMs,visits:selected.length,matched,outcomes,bands,
      medianMs:bands.find(b=>b.band===band)?.medianMs ?? null};
  }
  return Object.freeze({stamp,validate,append,analyze,LIMIT});
})();
