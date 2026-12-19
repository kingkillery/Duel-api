const plinkoStore = (() => {
  'use strict';

  const SCHEMA_VERSION = 2;
  const STORAGE_KEY = 'duel_plinko_observatory_v2';
  const ALL_ROWS = Object.freeze([8, 9, 10, 11, 12, 13, 14, 15, 16]);
  const ALL_RISKS = Object.freeze(['low', 'medium', 'high']);
  const WINDOWS = Object.freeze([10, 25, 50, 100, 250]);
  const BASE_PUBLISHED_RTP = 0.999;
  const ATTRIBUTIONS = Object.freeze(['verified', 'partial', 'manual', 'migrated']);
  const LEVELS = Object.freeze(['waiting', 'insufficient_data', 'normal', 'watch', 'rare', 'extreme']);
  const ALERT_LEVELS = Object.freeze(['watch', 'rare', 'extreme']);
  const ADJUSTMENT_KINDS = Object.freeze(['deposit', 'withdrawal', 'bonus', 'unexplained']);
  const BALANCE_SOURCES = Object.freeze(['api-balance', 'operator-declared', 'unverified']);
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

  // Same compact symmetric payoff ratios used by plinko_math.js. Kept here so
  // the store remains self-contained when no math library is supplied.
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

  // 18 decimal places, like the source strings. JSON numbers are used only
  // when their shortest decimal spelling denotes exactly the same atoms.
  const UNIT = 10n ** 18n;
  function atoms(value) {
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    const text = String(value);
    if (text.length > 84) return null;
    const m = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
    if (!m) return null;
    const power = 18 + Number(m[4] || 0) - (m[3] || '').length;
    if (Math.abs(power) > 80) return null;
    const factor = 10n ** BigInt(Math.abs(power));
    const digits = BigInt(m[1] + m[2] + (m[3] || ''));
    if (power < 0 && digits % factor !== 0n) return null;
    return power < 0 ? digits / factor : digits * factor;
  }
  function wire(v) {
    const abs = v < 0n ? -v : v;
    const digits = String(abs).padStart(19, '0');
    const frac = digits.slice(-18).replace(/0+$/, '');
    const text = (v < 0n ? '-' : '') + digits.slice(0,-18) + (frac ? '.' + frac : '');
    return String(Number(text)) === text ? Number(text) : text;
  }
  function money(v, signed = false) {
    const n = atoms(v);
    return n === null || (!signed && n < 0n) ? null : wire(n);
  }
  function readMoney(obj, key, min, fallback) {
    if (obj[key] == null) return fallback;
    const v = money(obj[key], min === null);
    if (v == null) throw invalidImport('Invalid amount: ' + key);
    return v;
  }
  const plus = (x,y) => wire(atoms(x) + atoms(y));
  const minus = (x,y) => wire(atoms(x) - atoms(y));
  const larger = (x,y) => atoms(x) > atoms(y) ? x : y;
  function addPair(entry, stake, payout) {
    entry.wagered = plus(entry.wagered, stake);
    entry.returned = plus(entry.returned, payout);
    entry.net = minus(entry.returned, entry.wagered);
    entry.pricedDrops++;
  }

  const DEFAULTS = Object.freeze({
    maxDropsMemory: 5000,
    maxDropsPersisted: 2000,
    maxAnomalies: 100,
    maxSeenMemory: 2048,
    maxSeenPersisted: 256,
    maxSessions: 100,
    maxExternalAdjustments: 200,
    stalledThresholdMs: 120000,
    approachRatio: 0.75,
    autoPersist: true
  });

  // ---------------------------------------------------------------------------
  // Generic helpers
  // ---------------------------------------------------------------------------

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function cloneJson(value) {
    if (value === null || typeof value !== 'object') return value;
    return JSON.parse(JSON.stringify(value));
  }

  function finiteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  function finiteNonNeg(value) {
    const n = finiteNumber(value);
    return n !== null && n >= 0 ? n : null;
  }

  function finiteNonNegOr(value, fallback) {
    const n = finiteNonNeg(value);
    return n === null ? fallback : n;
  }

  function finiteIntNonNeg(value) {
    const n = finiteNumber(value);
    return n !== null && Number.isInteger(n) && n >= 0 ? n : null;
  }

  function sanitizeText(value, maxLen) {
    if (typeof value !== 'string') return '';
    let text = value
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted-email]')
      .replace(/\b(?:https?|wss?):\/\/\S+/gi, '[redacted-url]')
      .replace(/\b(?:authorization|cookie|set-cookie|token|access_token|refresh_token|server_seed|client_seed|seed|password|passwd|api[_-]?key|secret)\b\s*[:=]\s*\S+/gi, '[redacted-secret]')
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, '[redacted-token]');
    text = text.trim();
    const limit = typeof maxLen === 'number' && maxLen > 0 ? maxLen : 200;
    if (text.length > limit) text = text.slice(0, limit);
    return text;
  }

  function normalizeCurrency(val) {
    if (typeof val === 'number') {
      if (Number.isInteger(val) && Object.prototype.hasOwnProperty.call(CURRENCY_ID_MAP, val)) {
        return CURRENCY_ID_MAP[val];
      }
      return null;
    }
    if (typeof val !== 'string') return null;
    const s = val.trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      if (Object.prototype.hasOwnProperty.call(CURRENCY_ID_MAP, n)) return CURRENCY_ID_MAP[n];
      return null;
    }
    const upper = s.toUpperCase();
    return /^[A-Z0-9]{2,10}$/.test(upper) ? upper : null;
  }

  function normalizeRisk(val) {
    if (typeof val === 'number') {
      if (Number.isInteger(val) && val >= 1 && val <= 3) return ALL_RISKS[val - 1];
      return null;
    }
    if (typeof val === 'string') {
      const r = val.trim().toLowerCase();
      if (ALL_RISKS.indexOf(r) >= 0) return r;
      if (/^[123]$/.test(r)) return ALL_RISKS[Number(r) - 1];
    }
    return null;
  }

  function normalizeRows(val) {
    if (typeof val === 'string' && /^\d{1,2}$/.test(val.trim())) val = Number(val.trim());
    if (typeof val === 'number' && Number.isInteger(val) && val >= 8 && val <= 16) return val;
    return null;
  }

  function boardKeyOf(rows, risk) {
    return rows + ':' + risk;
  }

  function parseBoardKey(key) {
    if (typeof key !== 'string') return null;
    const match = /^(\d{1,2}):(low|medium|high)$/.exec(key.trim());
    if (!match) return null;
    const rows = Number(match[1]);
    const risk = match[2];
    if (ALL_ROWS.indexOf(rows) < 0) return null;
    return { rows: rows, risk: risk };
  }

  function allBoardKeys() {
    const keys = [];
    for (const rows of ALL_ROWS) {
      for (const risk of ALL_RISKS) keys.push(boardKeyOf(rows, risk));
    }
    return keys;
  }

  function sanitizeRoundId(value) {
    let v = value;
    if (typeof v === 'number' && Number.isFinite(v)) v = String(v);
    if (typeof v !== 'string') return null;
    const trimmed = v.trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(trimmed)) return null;
    return trimmed;
  }

  function sanitizeSessionId(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(trimmed)) return null;
    return trimmed;
  }

  function isLevel(value) {
    return typeof value === 'string' && LEVELS.indexOf(value) >= 0;
  }

  function isAttribution(value) {
    return typeof value === 'string' && ATTRIBUTIONS.indexOf(value) >= 0;
  }

  function makeStoreError(code, message) {
    const err = new Error(message);
    err.name = 'PlinkoStoreError';
    err.code = code;
    return err;
  }

  function invalidImport(message) {
    return makeStoreError('INVALID_IMPORT', message);
  }

  function fallbackMultipliers(rows, risk) {
    const table = HALF_TABLES[rows];
    if (!table) return null;
    const half = table[risk];
    if (!half) return null;
    const probabilities = [2 ** -rows];
    for (let i = 1; i <= rows; i++) {
      probabilities.push(probabilities[i - 1] * (rows - i + 1) / i);
    }
    const weights = [];
    for (let i = 0; i <= rows; i++) weights.push(half[Math.min(i, rows - i)]);
    let mean = 0;
    for (let i = 0; i <= rows; i++) mean += weights[i] * probabilities[i];
    if (!Number.isFinite(mean) || mean <= 0) return null;
    return weights.map(function (w) { return w / mean; });
  }

  function detectGlobalMath() {
    try {
      if (typeof plinkoMath !== 'undefined' && plinkoMath && typeof plinkoMath.board === 'function') {
        return plinkoMath;
      }
    } catch (_) { /* not defined in this scope */ }
    try {
      if (typeof globalThis !== 'undefined' && globalThis.plinkoMath &&
          typeof globalThis.plinkoMath.board === 'function') {
        return globalThis.plinkoMath;
      }
    } catch (_) { /* ignore */ }
    return null;
  }

  function defaultMemoryStorage() {
    const map = new Map();
    return {
      getItem: function (key) { return map.has(key) ? map.get(key) : null; },
      setItem: function (key, value) { map.set(String(key), String(value)); },
      removeItem: function (key) { map.delete(String(key)); }
    };
  }

  function resolveStorage(storage) {
    if (storage && typeof storage.getItem === 'function' &&
        typeof storage.setItem === 'function' && typeof storage.removeItem === 'function') {
      return storage;
    }
    try {
      if (typeof window !== 'undefined' && window.localStorage &&
          typeof window.localStorage.getItem === 'function') {
        return window.localStorage;
      }
    } catch (_) { /* blocked storage */ }
    try {
      if (typeof globalThis !== 'undefined' && globalThis.localStorage &&
          typeof globalThis.localStorage.getItem === 'function') {
        return globalThis.localStorage;
      }
    } catch (_) { /* blocked storage */ }
    return defaultMemoryStorage();
  }

  // ---------------------------------------------------------------------------
  // Fresh state factories
  // ---------------------------------------------------------------------------

  function freshArchive(rows) {
    return {
      count: 0,
      sumModeledMult: 0,
      sumPublishedMult: 0,
      slotCounts: new Array(rows + 1).fill(0),
      maxLossStreak: 0,
      endLossStreak: 0,
      maxDrawdownUnits: 0,
      peakNetUnits: 0,
      endNetUnits: 0,
      byCurrency: {}
    };
  }

  // One ASCII letter per observed slot, A=0 through Q=16. Lowercase
  // marks the first observation after a break, never a fabricated drop.
  const SLOT_LOG_LIMIT = 50000;
  function appendSlot(board, slot, boundary = false, ts = null) {
    const code = (boundary || board.slotBreak ? 97 : 65) + slot;
    // Optional for standalone legacy store consumers. A missing time is
    // a boundary, never an instruction to backfill from wall-clock time.
    if (typeof plinkoDwell !== 'undefined' && ts !== null) {
      const prev = board.drops.at(-2)?.ts;
      const ms = code >= 97 || prev == null ? null : ts - prev;
      board.clockLog = plinkoDwell.append(board.clockLog, ms);
    } else board.clockLog = '';
    board.slotLog = (board.slotLog + String.fromCharCode(code)).slice(-SLOT_LOG_LIMIT);
    board.slotBreak = false;
  }

  function readSlotLog(raw, rows, drops, archive, total) {
    const log = raw.slotLog;
    if (log === undefined) {
      // Old snapshots have no gap positions. Do not infer continuity.
      if (raw.gaps) return '';
      return drops.slice(-SLOT_LOG_LIMIT).map(d => String.fromCharCode(65 + d.slot)).join('');
    }
    if (typeof log !== 'string' || log.length > Math.min(total, SLOT_LOG_LIMIT) ||
        /[^A-Qa-q]/.test(log) || typeof raw.slotBreak !== 'boolean')
      throw invalidImport('Invalid ordered slot history');
    const available = archive.slotCounts.slice();
    const offset = drops.length - log.length;
    for (let i = 0; i < log.length; ++i) {
      const slot = (log.charCodeAt(i) & 31) - 1;
      const d = drops[offset + i];
      if (slot > rows || (d ? d.slot !== slot : --available[slot] < 0))
        throw invalidImport('Slot history contradicts observed drops');
    }
    return log;
  }

  function readClockLog(raw, drops) {
    // Old snapshots and visible rows from the legacy tracker have no clock.
    if (raw.clockLog === undefined || raw.clockLog === '') return '';
    if (typeof plinkoDwell === 'undefined' || typeof raw.slotLog !== 'string')
      throw invalidImport('Timing history requires an ordered slot log');
    const log = raw.clockLog;
    try { plinkoDwell.validate(log, raw.slotLog.length); }
    catch { throw invalidImport('Invalid observation clock'); }
    const n = log.length/3, offset = raw.slotLog.length-n;
    for (let i=0; i<n; ++i) {
      const code = log.slice(3*i,3*i+3);
      if (code === plinkoDwell.stamp(null)) continue;
      const j = drops.length-n+i;
      if (!i || raw.slotLog.charCodeAt(offset+i) >= 97 ||
          (j > 0 && code !== plinkoDwell.stamp(drops[j].ts - drops[j-1].ts)))
        throw invalidImport('Timing history contradicts observed drops');
    }
    return log;
  }

  function drought(board) {
    if (board.key !== '16:high') return null;
    let current = 0, longest = 0, end = null, hits = 0, breaks = 0;
    const log = board.slotLog;
    for (let i = 0; i < log.length; ++i) {
      const code = log.charCodeAt(i);
      if (code >= 97) { current = 0; if (i) breaks++; }
      // Base table buckets, NOT normalized returns or money. Edge jackpots
      // (0 and 16) are not either of the two requested buckets.
      const slot = (code & 31) - 1;
      if (slot === 1 || slot === 2 || slot === 14 || slot === 15) {
        current = 0;
        hits++;
      } else if (++current > longest) {
        longest = current;
        end = board.totalDrops - log.length + i + 1;
      }
    }
    return {logged:log.length, hits, current:board.slotBreak ? 0 : current,
      longest, start:end === null ? null : end-longest+1, end, breaks:breaks+Number(board.slotBreak)};
  }

  function freshBoard(rows, risk) {
    return {
      key: boardKeyOf(rows, risk),
      rows: rows,
      risk: risk,
      totalDrops: 0,
      drops: [],
      slotLog: '',
      slotBreak: false,
      clockLog: '',
      sessionArchive: freshArchive(rows),
      archive: freshArchive(rows),
      anomalies: [],
      gaps: 0,
      lastLevel: {},
      lastDropTs: null,
      attribution: 'manual',
      migratedFromV1: null
    };
  }

  function freshLimits() {
    return {
      sessionLossLimit: null,
      drawdownLimit: null,
      drawdownPctLimit: null,
      approachRatio: DEFAULTS.approachRatio
    };
  }

  function freshLedger(currency) {
    return {
      adjustmentCarry: 0,
      currency: currency,
      resetTotals: {wagered:0,returned:0,net:0,pricedDrops:0},
      startingBalance: null,
      startingBalanceSource: 'unverified',
      currentBalance: null,
      currentBalanceSource: 'unverified',
      peakBalance: null,
      currentBankrollDrawdown: null,
      maxBankrollDrawdown: null,
      bankrollChangePct: null,
      sessionWagered: 0,
      sessionReturned: 0,
      sessionRealizedNet: 0,
      sessionPricedDrops: 0,
      sessionUnpricedDrops: 0,
      lifetimeWagered: 0,
      lifetimeReturned: 0,
      lifetimeRealizedNet: 0,
      lifetimePricedDrops: 0,
      lifetimeUnpricedDrops: 0,
      sessionPeakRealizedNet: 0,
      sessionRealizedDrawdown: 0,
      sessionMaxRealizedDrawdown: 0,
      avgStake: null,
      maxStake: 0,
      stakeSum: 0,
      stakeCount: 0,
      lifetimeAvgStake: null,
      lifetimeMaxStake: 0,
      lifetimeStakeSum: 0,
      lifetimeStakeCount: 0,
      exposureByBoard: {},
      externalAdjustments: [],
      limits: freshLimits()
    };
  }

  function freshSession(nowMs, idSuffix) {
    const suffix = idSuffix || (Math.floor(Math.random() * 0x1000000).toString(36));
    return {
      id: 's_' + Math.floor(nowMs).toString(36) + '_' + suffix,
      startedAt: nowMs,
      endedAt: null,
      dropCount: 0,
      gaps: 0,
      boardsTouched: [],
      byCurrency: {},
      anomalyCount: 0
    };
  }

  function freshHealth(stalledThresholdMs) {
    return {
      connected: true,
      lastDropTs: null,
      lastActivityTs: null,
      gapsTotal: 0,
      malformedCount: 0,
      duplicateCount: 0,
      outOfOrderCount: 0,
      stalledThresholdMs: stalledThresholdMs || DEFAULTS.stalledThresholdMs,
      lastGapTs: null,
      lastGapReason: ''
    };
  }

  function freshState(nowMs, stalledThresholdMs) {
    const boards = {};
    for (const rows of ALL_ROWS) {
      for (const risk of ALL_RISKS) {
        boards[boardKeyOf(rows, risk)] = freshBoard(rows, risk);
      }
    }
    return {
      version: SCHEMA_VERSION,
      createdAt: nowMs,
      updatedAt: nowMs,
      activeBoard: { key: '12:medium', rows: 12, risk: 'medium', source: 'default' },
      boards: boards,
      bankroll: {},
      currentSession: freshSession(nowMs, '0'),
      sessions: [],
      health: freshHealth(stalledThresholdMs),
      seenRoundIds: []
    };
  }

  // ---------------------------------------------------------------------------
  // Sanitizers (allowlist only)
  // ---------------------------------------------------------------------------

  function cloneDrop(drop) {
    return {
      id: drop.id === undefined ? null : drop.id,
      seq: drop.seq,
      ts: drop.ts,
      slot: drop.slot,
      rows: drop.rows,
      risk: drop.risk,
      attr: drop.attr,
      sessionId: drop.sessionId,
      stake: drop.stake === undefined ? null : drop.stake,
      payout: drop.payout === undefined ? null : drop.payout,
      mult: drop.mult === undefined ? null : drop.mult,
      cur: drop.cur === undefined ? null : drop.cur,
      balAfter: drop.balAfter === undefined ? null : drop.balAfter,
      verifiedMoney: !!drop.verifiedMoney
    };
  }

  function cloneByCurrencyEntry(entry) {
    return {
      wagered: entry.wagered || 0,
      returned: entry.returned || 0,
      net: entry.net || 0,
      pricedDrops: entry.pricedDrops || 0,
      maxStake: entry.maxStake || 0,
      stakeSum: entry.stakeSum || 0,
      stakeCount: entry.stakeCount || 0
    };
  }

  function cloneArchive(archive, rows) {
    const byCurrency = {};
    if (isPlainObject(archive.byCurrency)) {
      for (const cur of Object.keys(archive.byCurrency)) {
        const normalized = normalizeCurrency(cur);
        if (!normalized) continue;
        const e = archive.byCurrency[cur];
        if (!isPlainObject(e)) continue;
        byCurrency[normalized] = cloneByCurrencyEntry(e);
      }
    }
    const counts = new Array(rows + 1).fill(0);
    if (Array.isArray(archive.slotCounts)) {
      for (let i = 0; i <= rows; i++) {
        const v = finiteIntNonNeg(archive.slotCounts[i]);
        counts[i] = v === null ? 0 : v;
      }
    }
    return {
      count: finiteIntNonNeg(archive.count) || 0,
      sumModeledMult: finiteNumber(archive.sumModeledMult) || 0,
      sumPublishedMult: finiteNumber(archive.sumPublishedMult) || 0,
      slotCounts: counts,
      maxLossStreak: finiteIntNonNeg(archive.maxLossStreak) || 0,
      endLossStreak: finiteIntNonNeg(archive.endLossStreak) || 0,
      maxDrawdownUnits: finiteNonNeg(archive.maxDrawdownUnits) || 0,
      peakNetUnits: finiteNumber(archive.peakNetUnits) || 0,
      endNetUnits: finiteNumber(archive.endNetUnits) || 0,
      byCurrency: byCurrency
    };
  }

  function cloneAfter(value) {
    if (!isPlainObject(value)) return null;
    return {
      drops: finiteIntNonNeg(value.drops) || 0,
      rtp: finiteNumber(value.rtp),
      netUnits: finiteNumber(value.netUnits)
    };
  }

  function cloneAnomaly(a) {
    const sub = isPlainObject(a.subsequent) ? a.subsequent : {};
    return {
      id: a.id,
      ts: a.ts,
      boardKey: a.boardKey,
      rows: a.rows,
      risk: a.risk,
      dropSeq: a.dropSeq,
      windowSize: a.windowSize,
      level: a.level,
      pRaw: a.pRaw === undefined ? null : a.pRaw,
      pAdjusted: a.pAdjusted === undefined ? null : a.pAdjusted,
      observedRtp: a.observedRtp === undefined ? null : a.observedRtp,
      netUnits: a.netUnits === undefined ? null : a.netUnits,
      assumptions: a.assumptions,
      subsequent: {
        count: finiteIntNonNeg(sub.count) || 0,
        after10: cloneAfter(sub.after10),
        after25: cloneAfter(sub.after25),
        after50: cloneAfter(sub.after50)
      }
    };
  }

  function cloneMigratedMeta(meta) {
    if (!isPlainObject(meta)) return null;
    let windowCounts = null;
    if (Array.isArray(meta.windowCounts)) {
      windowCounts = meta.windowCounts.map(function (v) {
        return finiteIntNonNeg(v) || 0;
      });
    }
    return {
      legacyDrops: finiteIntNonNeg(meta.legacyDrops) || 0,
      recentCount: finiteIntNonNeg(meta.recentCount) || 0,
      windowCounts: windowCounts,
      threshold: finiteNumber(meta.threshold),
      alertsCount: finiteIntNonNeg(meta.alertsCount) || 0,
      preWindowUnobserved: finiteIntNonNeg(meta.preWindowUnobserved) || 0,
      migratedAt: finiteNumber(meta.migratedAt)
    };
  }

  function cloneLastLevel(lastLevel) {
    const out = {};
    if (!isPlainObject(lastLevel)) return out;
    for (const key of Object.keys(lastLevel)) {
      if (!/^\d{1,5}$/.test(key)) continue;
      const value = lastLevel[key];
      if (isLevel(value)) out[key] = value;
    }
    return out;
  }

  function cloneBoard(board, trimDropsTo) {
    const drops = [];
    const limit = typeof trimDropsTo === 'number' ? trimDropsTo : board.drops.length;
    for (const d of board.drops) drops.push(cloneDrop(d));
    const out = {
      key: board.key,
      rows: board.rows,
      risk: board.risk,
      totalDrops: board.totalDrops,
      drops: drops,
      slotLog: board.slotLog,
      slotBreak: board.slotBreak,
      clockLog: board.clockLog,
      sessionArchive: cloneArchive(board.sessionArchive, board.rows),
      archive: cloneArchive(board.archive, board.rows),
      anomalies: board.anomalies.slice(0, 100).map(cloneAnomaly),
      gaps: board.gaps,
      lastLevel: cloneLastLevel(board.lastLevel),
      lastDropTs: board.lastDropTs === undefined ? null : board.lastDropTs,
      attribution: isAttribution(board.attribution) ? board.attribution : 'manual',
      migratedFromV1: cloneMigratedMeta(board.migratedFromV1)
    };
    if (typeof trimDropsTo === 'number' && drops.length > limit) {
      out.drops = drops.slice(drops.length - Math.max(0, limit));
    }
    return out;
  }

  function cloneExposure(map) {
    const out = {};
    if (!isPlainObject(map)) return out;
    for (const key of Object.keys(map)) {
      if (!parseBoardKey(key)) continue;
      const e = map[key];
      if (!isPlainObject(e)) continue;
      out[key] = {
        wagered: e.wagered || 0,
        returned: e.returned || 0,
        net: e.net || 0,
        ...(e.reset && {reset: {...e.reset}}),
        drops: finiteIntNonNeg(e.drops) || 0,
        pricedDrops: finiteIntNonNeg(e.pricedDrops) || 0
      };
    }
    return out;
  }

  function cloneLimits(limits) {
    const l = isPlainObject(limits) ? limits : {};
    const ratio = finiteNumber(l.approachRatio);
    return {
      sessionLossLimit: l.sessionLossLimit,
      drawdownLimit: l.drawdownLimit,
      drawdownPctLimit: l.drawdownPctLimit,
      approachRatio: ratio !== null && ratio > 0 && ratio <= 1 ? ratio : DEFAULTS.approachRatio
    };
  }

  function cloneAdjustment(a) {
    return {
      ts: a.ts,
      delta: a.delta,
      kind: a.kind,
      source: a.source,
      note: a.note
    };
  }

  function cloneLedger(ledger) {
    const adjustments = [];
    if (Array.isArray(ledger.externalAdjustments)) {
      for (const a of ledger.externalAdjustments.slice(-200)) {
        if (isPlainObject(a) && atoms(a.delta) !== null && isFiniteNumber(a.ts) &&
            ADJUSTMENT_KINDS.indexOf(a.kind) >= 0) {
          adjustments.push(cloneAdjustment(a));
        }
      }
    }
    return {
      adjustmentCarry: ledger.adjustmentCarry || 0,
      currency: ledger.currency,
      resetTotals: cloneByCurrencyEntry(ledger.resetTotals),
      startingBalance: ledger.startingBalance,
      startingBalanceSource: BALANCE_SOURCES.indexOf(ledger.startingBalanceSource) >= 0
        ? ledger.startingBalanceSource : 'unverified',
      currentBalance: ledger.currentBalance,
      currentBalanceSource: BALANCE_SOURCES.indexOf(ledger.currentBalanceSource) >= 0
        ? ledger.currentBalanceSource : 'unverified',
      peakBalance: ledger.peakBalance,
      currentBankrollDrawdown: ledger.currentBankrollDrawdown,
      maxBankrollDrawdown: ledger.maxBankrollDrawdown,
      bankrollChangePct: ledger.bankrollChangePct,
      sessionWagered: ledger.sessionWagered || 0,
      sessionReturned: ledger.sessionReturned || 0,
      sessionRealizedNet: ledger.sessionRealizedNet || 0,
      sessionPricedDrops: finiteIntNonNeg(ledger.sessionPricedDrops) || 0,
      sessionUnpricedDrops: finiteIntNonNeg(ledger.sessionUnpricedDrops) || 0,
      lifetimeWagered: ledger.lifetimeWagered || 0,
      lifetimeReturned: ledger.lifetimeReturned || 0,
      lifetimeRealizedNet: ledger.lifetimeRealizedNet || 0,
      lifetimePricedDrops: finiteIntNonNeg(ledger.lifetimePricedDrops) || 0,
      lifetimeUnpricedDrops: finiteIntNonNeg(ledger.lifetimeUnpricedDrops) || 0,
      sessionPeakRealizedNet: ledger.sessionPeakRealizedNet || 0,
      sessionRealizedDrawdown: ledger.sessionRealizedDrawdown || 0,
      sessionMaxRealizedDrawdown: ledger.sessionMaxRealizedDrawdown || 0,
      avgStake: ledger.avgStake,
      maxStake: ledger.maxStake || 0,
      stakeSum: ledger.stakeSum || 0,
      stakeCount: finiteIntNonNeg(ledger.stakeCount) || 0,
      lifetimeAvgStake: ledger.lifetimeAvgStake,
      lifetimeMaxStake: ledger.lifetimeMaxStake || 0,
      lifetimeStakeSum: ledger.lifetimeStakeSum || 0,
      lifetimeStakeCount: finiteIntNonNeg(ledger.lifetimeStakeCount) || 0,
      exposureByBoard: cloneExposure(ledger.exposureByBoard),
      externalAdjustments: adjustments,
      limits: cloneLimits(ledger.limits)
    };
  }

  function isFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
  }

  function cloneSession(session) {
    const byCurrency = {};
    if (isPlainObject(session.byCurrency)) {
      for (const cur of Object.keys(session.byCurrency)) {
        const normalized = normalizeCurrency(cur);
        if (!normalized) continue;
        const e = session.byCurrency[cur];
        if (!isPlainObject(e)) continue;
        byCurrency[normalized] = {
          wagered: e.wagered || 0,
          returned: e.returned || 0,
          net: e.net || 0,
          pricedDrops: finiteIntNonNeg(e.pricedDrops) || 0
        };
      }
    }
    const touched = [];
    if (Array.isArray(session.boardsTouched)) {
      for (const key of session.boardsTouched) {
        if (parseBoardKey(key) && touched.indexOf(key) < 0) touched.push(key);
      }
    }
    return {
      id: sanitizeSessionId(session.id) || 's_imported',
      startedAt: finiteNumber(session.startedAt) || 0,
      endedAt: session.endedAt === null || session.endedAt === undefined
        ? null : finiteNumber(session.endedAt),
      dropCount: finiteIntNonNeg(session.dropCount) || 0,
      gaps: finiteIntNonNeg(session.gaps) || 0,
      boardsTouched: touched,
      byCurrency: byCurrency,
      anomalyCount: finiteIntNonNeg(session.anomalyCount) || 0
    };
  }

  function cloneHealth(health, defaultThreshold) {
    const h = isPlainObject(health) ? health : {};
    return {
      connected: h.connected === undefined ? true : !!h.connected,
      lastDropTs: finiteNumber(h.lastDropTs),
      lastActivityTs: finiteNumber(h.lastActivityTs),
      gapsTotal: finiteIntNonNeg(h.gapsTotal) || 0,
      malformedCount: finiteIntNonNeg(h.malformedCount) || 0,
      duplicateCount: finiteIntNonNeg(h.duplicateCount) || 0,
      outOfOrderCount: finiteIntNonNeg(h.outOfOrderCount) || 0,
      stalledThresholdMs: finiteNonNeg(h.stalledThresholdMs) && h.stalledThresholdMs > 0
        ? h.stalledThresholdMs : (defaultThreshold || DEFAULTS.stalledThresholdMs),
      lastGapTs: finiteNumber(h.lastGapTs),
      lastGapReason: sanitizeText(h.lastGapReason || '', 120)
    };
  }

  function cloneActiveBoard(active) {
    const a = isPlainObject(active) ? active : {};
    let parsed = parseBoardKey(a.key);
    if (!parsed) {
      const rows = normalizeRows(a.rows);
      const risk = normalizeRisk(a.risk);
      if (rows && risk) parsed = { rows: rows, risk: risk };
    }
    if (!parsed) return { key: '12:medium', rows: 12, risk: 'medium', source: 'default' };
    const src = typeof a.source === 'string' && /^[a-z0-9_-]{1,32}$/i.test(a.source) ? a.source : 'manual';
    return {
      key: boardKeyOf(parsed.rows, parsed.risk),
      rows: parsed.rows,
      risk: parsed.risk,
      source: src
    };
  }

  // ---------------------------------------------------------------------------
  // Store factory
  // ---------------------------------------------------------------------------

  function createStore(config) {
    const rawConfig = isPlainObject(config) ? config : {};
    const options = {
      maxDropsMemory: finiteIntNonNeg(rawConfig.maxDropsMemory) || DEFAULTS.maxDropsMemory,
      maxDropsPersisted: finiteIntNonNeg(rawConfig.maxDropsPersisted) !== null
        ? finiteIntNonNeg(rawConfig.maxDropsPersisted) : DEFAULTS.maxDropsPersisted,
      maxAnomalies: finiteIntNonNeg(rawConfig.maxAnomalies) || DEFAULTS.maxAnomalies,
      maxSeenMemory: finiteIntNonNeg(rawConfig.maxSeenMemory) || DEFAULTS.maxSeenMemory,
      maxSeenPersisted: finiteIntNonNeg(rawConfig.maxSeenPersisted) || DEFAULTS.maxSeenPersisted,
      maxSessions: finiteIntNonNeg(rawConfig.maxSessions) || DEFAULTS.maxSessions,
      maxExternalAdjustments: finiteIntNonNeg(rawConfig.maxExternalAdjustments) || DEFAULTS.maxExternalAdjustments,
      stalledThresholdMs: finiteNonNeg(rawConfig.stalledThresholdMs) || DEFAULTS.stalledThresholdMs,
      approachRatio: finiteNumber(rawConfig.approachRatio) &&
        rawConfig.approachRatio > 0 && rawConfig.approachRatio <= 1
        ? rawConfig.approachRatio : DEFAULTS.approachRatio,
      autoPersist: rawConfig.autoPersist === false ? false : true,
      autoLoad: rawConfig.autoLoad === false ? false : true,
      storageKey: typeof rawConfig.storageKey === 'string' && rawConfig.storageKey.length > 0 && rawConfig.storageKey.length <= 128
        ? rawConfig.storageKey : STORAGE_KEY,
      now: typeof rawConfig.now === 'function' ? rawConfig.now : function () { return Date.now(); }
    };
    let explicitMath = rawConfig.math || rawConfig.mathLib || null;
    let storage = resolveStorage(rawConfig.storage);
    const profileCache = new Map();
    let state = null;
    let seenSet = new Set();
    let idCounter = 0;
    let lastPersistOk = true;
    let timer = null, blocked = false;
    const retained = new Set();
    let lastPersistError = null;
    let instance = null;

    function nowMs() {
      let t;
      try { t = Number(options.now()); } catch (_) { t = Date.now(); }
      return Number.isFinite(t) ? t : Date.now();
    }

    function resolveMath() {
      if (explicitMath && typeof explicitMath.board === 'function') return explicitMath;
      return detectGlobalMath();
    }

    function getMultipliers(rows, risk) {
      const key = boardKeyOf(rows, risk);
      if (profileCache.has(key)) return profileCache.get(key);
      let multipliers = null;
      const mathLib = resolveMath();
      if (mathLib) {
        try {
          const b = mathLib.board(rows, risk);
          if (b && Array.isArray(b.multipliers) && b.multipliers.length === rows + 1 &&
              b.multipliers.every(function (m) { return typeof m === 'number' && Number.isFinite(m); })) {
            multipliers = b.multipliers.slice();
          }
        } catch (_) { multipliers = null; }
      }
      if (!multipliers) multipliers = fallbackMultipliers(rows, risk);
      if (!multipliers) multipliers = new Array(rows + 1).fill(1);
      profileCache.set(key, multipliers);
      return multipliers;
    }

    function modeledMultiplier(rows, risk, slot) {
      const m = getMultipliers(rows, risk);
      return m[slot];
    }

    function ensureBoard(rows, risk) {
      const key = boardKeyOf(rows, risk);
      if (!state.boards[key]) state.boards[key] = freshBoard(rows, risk);
      return state.boards[key];
    }

    function ensureLedger(currency) {
      if (!state.bankroll[currency]) state.bankroll[currency] = freshLedger(currency);
      return state.bankroll[currency];
    }

    function sumExternalAdjustments(ledger) {
      return ledger.externalAdjustments.reduce((sum,a) => plus(sum,a.delta), ledger.adjustmentCarry || 0);
    }

    function pushExternalAdjustment(ledger, entry) {
      ledger.externalAdjustments.push(entry);
      while (ledger.externalAdjustments.length > Math.min(200, options.maxExternalAdjustments)) {
        ledger.adjustmentCarry = plus(ledger.adjustmentCarry, ledger.externalAdjustments.shift().delta);
      }
    }

    function recalcLedgerDerived(l) {
      l.avgStake = l.stakeCount ? Number(l.stakeSum) / l.stakeCount : null;
      l.lifetimeAvgStake = l.lifetimeStakeCount ? Number(l.lifetimeStakeSum) / l.lifetimeStakeCount : null;
      const current = l.currentBalanceSource !== 'unverified' ? l.currentBalance : null;
      if (current !== null) {
        l.peakBalance = larger(l.peakBalance ?? 0, current);
        l.currentBankrollDrawdown = minus(l.peakBalance, current);
        l.maxBankrollDrawdown = larger(l.maxBankrollDrawdown ?? 0, l.currentBankrollDrawdown);
      } else l.currentBankrollDrawdown = null;
      l.bankrollChangePct = current !== null && l.startingBalance > 0 && l.startingBalanceSource !== 'unverified'
        ? 100 * Number(minus(current,l.startingBalance)) / Number(l.startingBalance) : null;
      l.sessionPeakRealizedNet = larger(l.sessionPeakRealizedNet,l.sessionRealizedNet);
      l.sessionRealizedDrawdown = minus(l.sessionPeakRealizedNet,l.sessionRealizedNet);
      l.sessionMaxRealizedDrawdown = larger(l.sessionMaxRealizedDrawdown,l.sessionRealizedDrawdown);
    }
    // -------------------------------------------------------------------------
    // Archive folding
    // -------------------------------------------------------------------------

    function foldDropInto(target, drop) {
      const m = modeledMultiplier(drop.rows, drop.risk, drop.slot);
      const pub = Number((m * BASE_PUBLISHED_RTP).toFixed(8));
      target.count += 1;
      target.sumModeledMult += m;
      target.sumPublishedMult += pub;
      if (target.slotCounts[drop.slot] === undefined) target.slotCounts[drop.slot] = 0;
      target.slotCounts[drop.slot] += 1;
      const net = m - 1;
      target.endNetUnits += net;
      if (target.endNetUnits > target.peakNetUnits) target.peakNetUnits = target.endNetUnits;
      const dd = target.peakNetUnits - target.endNetUnits;
      if (dd > target.maxDrawdownUnits) target.maxDrawdownUnits = dd;
      if (m < 1) {
        target.endLossStreak += 1;
        if (target.endLossStreak > target.maxLossStreak) target.maxLossStreak = target.endLossStreak;
      } else {
        target.endLossStreak = 0;
      }
      if (drop.verifiedMoney && drop.cur) {
        const entry = target.byCurrency[drop.cur] || (target.byCurrency[drop.cur] = {
          wagered: 0, returned: 0, net: 0, pricedDrops: 0, maxStake: 0, stakeSum: 0, stakeCount: 0
        });
        addPair(entry,drop.stake,drop.payout);
        entry.maxStake = larger(entry.maxStake, drop.stake);
        entry.stakeSum = entry.wagered;
        entry.stakeCount += 1;
      }
    }

    function compactBoardDrops(board, maxLen) {
      if (!Number.isFinite(maxLen) || maxLen < 0) maxLen = 0;
      const excess = board.drops.length - maxLen;
      if (excess <= 0) return 0;
      for (const d of board.drops.slice(0,excess)) {
        foldDropInto(board.archive,d);
        if (d.sessionId === state.currentSession.id) foldDropInto(board.sessionArchive,d);
        if (d.id) retained.delete(d.id);
      }
      board.drops = board.drops.slice(excess);
      return excess;
    }

    function lifetimeSummary(board) {
      const summary = cloneArchive(board.archive, board.rows);
      for (const drop of board.drops) foldDropInto(summary, drop);
      return summary;
    }

    // Read-only preview: a duplicate rejected by recordDrop must not enter
    // either probability sample. Use counts, not reconstructed drop order.
    function previewCounts(key, slot) {
      const b = state.boards[key];
      if (!b || !Number.isInteger(slot) || slot < 0 || slot > b.rows) {
        throw new RangeError('Invalid board or slot');
      }
      const session = b.sessionArchive.slotCounts.slice();
      const lifetime = b.archive.slotCounts.slice();
      for (const d of b.drops) {
        lifetime[d.slot]++;
        if (d.sessionId === state.currentSession.id) session[d.slot]++;
      }
      session[slot]++;
      lifetime[slot]++;
      return {session, lifetime};
    }

    // -------------------------------------------------------------------------
    // Seeded round id ring buffer
    // -------------------------------------------------------------------------

    function pushSeenRoundId(id) {
      if (!id) return;
      if (seenSet.has(id)) return;
      seenSet.add(id);
      state.seenRoundIds.push(id);
      while (state.seenRoundIds.length > options.maxSeenMemory) {
        const removed = state.seenRoundIds.shift();
        if (removed && !state.seenRoundIds.includes(removed)) seenSet.delete(removed);
      }
    }

    function hydrateRuntime() {
      retained.clear();
      seenSet = new Set();
      if (Array.isArray(state.seenRoundIds)) {
        const trimmed = [];
        for (const id of state.seenRoundIds.slice(-options.maxSeenMemory)) {
          const clean = sanitizeRoundId(id);
          if (clean && !seenSet.has(clean)) {
            seenSet.add(clean);
            trimmed.push(clean);
          }
        }
        state.seenRoundIds = trimmed;
      } else {
        state.seenRoundIds = [];
      }
      for (const key of allBoardKeys()) {
        const parsed = parseBoardKey(key);
        if (!state.boards[key]) state.boards[key] = freshBoard(parsed.rows, parsed.risk);
        const b = state.boards[key];
        b.key = key;
        b.rows = parsed.rows;
        b.risk = parsed.risk;
        if (!Array.isArray(b.drops)) b.drops = [];
        for (const d of b.drops) if (d.id) retained.add(d.id);
        if (!isPlainObject(b.archive)) b.archive = freshArchive(parsed.rows);
        if (!Array.isArray(b.archive.slotCounts)) b.archive.slotCounts = new Array(parsed.rows + 1).fill(0);
        while (b.archive.slotCounts.length < parsed.rows + 1) b.archive.slotCounts.push(0);
        if (b.archive.slotCounts.length > parsed.rows + 1) b.archive.slotCounts.length = parsed.rows + 1;
        if (!Array.isArray(b.anomalies)) b.anomalies = [];
        if (!isPlainObject(b.lastLevel)) b.lastLevel = {};
        if (!isAttribution(b.attribution)) b.attribution = 'manual';
        if (b.totalDrops === undefined || b.totalDrops === null) {
          b.totalDrops = b.archive.count + b.drops.length;
        }
      }
      if (!isPlainObject(state.bankroll)) state.bankroll = {};
      for (const cur of Object.keys(state.bankroll)) {
        recalcLedgerDerived(state.bankroll[cur]);
      }
      if (!isPlainObject(state.currentSession)) {
        state.currentSession = freshSession(nowMs(), String(++idCounter));
      }
      if (!Array.isArray(state.sessions)) state.sessions = [];
      if (!isPlainObject(state.health)) state.health = freshHealth(options.stalledThresholdMs);
      if (!isPlainObject(state.activeBoard)) {
        state.activeBoard = { key: '12:medium', rows: 12, risk: 'medium', source: 'default' };
      }
    }

    // -------------------------------------------------------------------------
    // Persistence
    // -------------------------------------------------------------------------

    function serializeState(targetState, dropsCap, anomaliesCap, metadata) {
      const boards = {};
      let totalDropsAll = 0;
      let boardsWithDrops = 0;
      for (const key of allBoardKeys()) {
        const source = targetState.boards[key] || freshBoard(parseBoardKey(key).rows, parseBoardKey(key).risk);
        const copy = cloneBoard(source);
        const cap = typeof dropsCap === 'number' ? Math.max(0, dropsCap) : copy.drops.length;
        if (copy.drops.length > cap) {
          const excess = copy.drops.length - cap;
          for (let i = 0; i < excess; i++) {
            // Fold using the copy's own board rows/risk.
            const d = copy.drops[i];
            foldDropInto(copy.archive, d);
            if (d.sessionId === targetState.currentSession.id) foldDropInto(copy.sessionArchive,d);
          }
          copy.drops = copy.drops.slice(excess);
        }
        if (anomaliesCap !== undefined && anomaliesCap !== null) {
          copy.anomalies = copy.anomalies.slice(0, Math.max(0, anomaliesCap));
        }
        boards[key] = copy;
        totalDropsAll += copy.totalDrops;
        if (copy.totalDrops > 0) boardsWithDrops += 1;
      }
      const bankroll = {};
      for (const cur of Object.keys(targetState.bankroll || {})) {
        const normalized = normalizeCurrency(cur);
        if (!normalized) continue;
        bankroll[normalized] = cloneLedger(targetState.bankroll[cur]);
        bankroll[normalized].currency = normalized;
      }
      const sessions = (targetState.sessions || []).slice(-options.maxSessions).map(cloneSession);
      const activeBoard = cloneActiveBoard(targetState.activeBoard);
      const health = cloneHealth(targetState.health, options.stalledThresholdMs);
      const seenRoundIds = [];
      const seenLimit = metadata && metadata.seenLimit ? metadata.seenLimit : options.maxSeenPersisted;
      const sourceSeen = Array.isArray(targetState.seenRoundIds) ? targetState.seenRoundIds : [];
      const seenStart = Math.max(0, sourceSeen.length - seenLimit);
      const seenDedup = new Set();
      for (let i = seenStart; i < sourceSeen.length; i++) {
        const clean = sanitizeRoundId(sourceSeen[i]);
        if (clean && !seenDedup.has(clean)) {
          seenDedup.add(clean);
          seenRoundIds.push(clean);
        }
      }
      const payload = {
        version: SCHEMA_VERSION,
        activeBoard: activeBoard,
        boards: boards,
        bankroll: bankroll,
        currentSession: cloneSession(targetState.currentSession),
        sessions: sessions,
        health: health,
        seenRoundIds: seenRoundIds
      };
      if (metadata && metadata.export) {
        let currencyCount = 0;
        for (const cur of Object.keys(bankroll)) {
          if (bankroll[cur]) currencyCount += 1;
        }
        let sessionDrops = 0;
        if (payload.currentSession) sessionDrops = payload.currentSession.dropCount;
        payload.exportedAt = metadata.exportedAt;
        payload.metadata = {
          schema: 'duel-plinko-observatory',
          schemaVersion: SCHEMA_VERSION,
          exportedAt: metadata.exportedAt,
          boardCount: 27,
          boardsWithDrops: boardsWithDrops,
          totalDrops: totalDropsAll,
          currencyCount: currencyCount,
          sessionCount: sessions.length,
          currentSessionDrops: sessionDrops,
          privacy: 'allowlist-sanitized'
        };
      } else {
        payload.savedAt = metadata && metadata.savedAt !== undefined ? metadata.savedAt : nowMs();
      }
      return payload;
    }

    function persist() {
      if (!options.autoPersist || blocked) return false;
      if (!(rawConfig.persistDelayMs > 0) || typeof setTimeout !== 'function') return save();
      if (timer === null) timer = setTimeout(flush, rawConfig.persistDelayMs);
      return true;
    }
    function flush() {
      if (timer === null) return lastPersistOk;
      clearTimeout(timer); timer = null;
      return save();
    }
    function save() {
      if (!options.autoPersist) return true;
      state.updatedAt = nowMs();
      let cap = options.maxDropsPersisted;
      let anomaliesCap = options.maxAnomalies;
      for (let attempt = 0; attempt < 32; attempt++) {
        let payload;
        try {
          payload = serializeState(state, cap, anomaliesCap, { savedAt: nowMs(), seenLimit: options.maxSeenPersisted });
        } catch (err) {
          lastPersistError = err;
          lastPersistOk = false;
          return false;
        }
        let text;
        try {
          text = JSON.stringify(payload);
        } catch (err) {
          lastPersistError = err;
          lastPersistOk = false;
          return false;
        }
        try {
          storage.setItem(options.storageKey, text);
          lastPersistOk = true;
          lastPersistError = null;
          return true;
        } catch (err) {
          lastPersistError = err;
          lastPersistOk = false;
          if (cap > 0) {
            cap = Math.floor(cap / 2);
            continue;
          }
          if (anomaliesCap > 0) {
            anomaliesCap = 0;
            continue;
          }
          break;
        }
      }
      return false;
    }

    function loadFromStorage() {
      state = freshState(nowMs(), options.stalledThresholdMs);
      if (!options.autoLoad) {
        hydrateRuntime();
        return;
      }
      let raw = null;
      try { raw = storage.getItem(options.storageKey); } catch (err) {
        blocked = true;
        lastPersistOk = false;
        lastPersistError = err;
      }
      if (typeof raw !== 'string' || raw.length === 0) {
        hydrateRuntime();
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        const candidate = validateImportedState(parsed);
        state = mergeCandidateIntoFresh(candidate, nowMs());
        hydrateRuntime();
      } catch (_) {
        blocked = true;
        lastPersistOk = false;
        lastPersistError = new Error('Existing snapshot invalid. Protected from overwrite.');
        state = freshState(nowMs(), options.stalledThresholdMs);
        hydrateRuntime();
      }
    }

    // -------------------------------------------------------------------------
    // State validation / import sanitization
    // -------------------------------------------------------------------------

    function validateNullableNumber(obj, key, min, fallback) {
      if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === null || obj[key] === undefined) {
        return fallback;
      }
      const v = obj[key];
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw invalidImport('Invalid numeric field: ' + key);
      }
      if (min !== null && v < min) throw invalidImport('Numeric field below minimum: ' + key);
      return v;
    }

    function validateNumber(obj, key, min, fallback) {
      if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) return fallback;
      const v = obj[key];
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw invalidImport('Invalid numeric field: ' + key);
      }
      if (min !== null && v < min) throw invalidImport('Numeric field below minimum: ' + key);
      return v;
    }

    function validateInteger(obj, key, min, fallback) {
      if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === undefined) return fallback;
      const v = obj[key];
      if (typeof v !== 'number' || !Number.isInteger(v)) {
        throw invalidImport('Invalid integer field: ' + key);
      }
      if (min !== null && v < min) throw invalidImport('Integer field below minimum: ' + key);
      return v;
    }

    function validateDrop(raw, rows) {
      if (!isPlainObject(raw)) throw invalidImport('Drop must be an object');
      const slot = validateInteger(raw, 'slot', 0, NaN);
      if (slot === null || Number.isNaN(slot) || slot > rows) {
        throw invalidImport('Invalid drop slot');
      }
      const seq = validateInteger(raw, 'seq', 1, NaN);
      if (Number.isNaN(seq)) throw invalidImport('Invalid drop seq');
      const ts = validateNumber(raw, 'ts', 0, NaN);
      if (Number.isNaN(ts)) throw invalidImport('Invalid drop timestamp');
      const attr = raw.attr === undefined ? 'manual' : raw.attr;
      if (!isAttribution(attr)) throw invalidImport('Invalid drop attribution');
      const stake = readMoney(raw, 'stake', 0, null);
      const payout = readMoney(raw, 'payout', 0, null);
      const mult = readMoney(raw, 'mult', 0, null);
      const balAfter = readMoney(raw, 'balAfter', 0, null);
      let cur = null;
      if (raw.cur !== undefined && raw.cur !== null && raw.cur !== '') {
        cur = normalizeCurrency(raw.cur);
        if (!cur) throw invalidImport('Invalid drop currency');
      }
      const sessionId = sanitizeSessionId(raw.sessionId) || 's_imported';
      return {
        id: sanitizeRoundId(raw.id),
        seq: seq,
        ts: ts,
        slot: slot,
        rows: rows,
        risk: null,
        attr: attr,
        sessionId: sessionId,
        stake: stake,
        payout: payout,
        mult: mult,
        cur: cur,
        balAfter: balAfter,
        verifiedMoney: raw.verifiedMoney === true && stake > 0 && payout !== null && cur !== null
      };
    }

    function validateArchive(raw, rows) {
      if (raw === undefined || raw === null) return freshArchive(rows);
      if (!isPlainObject(raw)) throw invalidImport('Invalid board archive');
      let slotCounts = new Array(rows + 1).fill(0);
      if (raw.slotCounts !== undefined) {
        if (!Array.isArray(raw.slotCounts) || raw.slotCounts.length !== rows + 1) {
          throw invalidImport('Invalid archive slotCounts');
        }
        slotCounts = raw.slotCounts.map(function (v) {
          if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
            throw invalidImport('Invalid archive slot count');
          }
          return v;
        });
      }
      const byCurrency = {};
      if (raw.byCurrency !== undefined) {
        if (!isPlainObject(raw.byCurrency)) throw invalidImport('Invalid archive byCurrency');
        for (const key of Object.keys(raw.byCurrency)) {
          const cur = normalizeCurrency(key);
          if (!cur || cur !== key) throw invalidImport('Invalid archive currency');
          const e = raw.byCurrency[key];
          if (!isPlainObject(e)) throw invalidImport('Invalid archive currency entry');
          byCurrency[cur] = {
            wagered: readMoney(e, 'wagered', 0, 0),
            returned: readMoney(e, 'returned', 0, 0),
            net: readMoney(e, 'net', null, 0),
            pricedDrops: validateInteger(e, 'pricedDrops', 0, 0),
            maxStake: readMoney(e, 'maxStake', 0, 0),
            stakeSum: readMoney(e, 'stakeSum', 0, 0),
            stakeCount: validateInteger(e, 'stakeCount', 0, 0)
          };
        }
      }
      return {
        count: validateInteger(raw, 'count', 0, 0),
        sumModeledMult: validateNumber(raw, 'sumModeledMult', null, 0),
        sumPublishedMult: validateNumber(raw, 'sumPublishedMult', null, 0),
        slotCounts: slotCounts,
        maxLossStreak: validateInteger(raw, 'maxLossStreak', 0, 0),
        endLossStreak: validateInteger(raw, 'endLossStreak', 0, 0),
        maxDrawdownUnits: validateNumber(raw, 'maxDrawdownUnits', 0, 0),
        peakNetUnits: validateNumber(raw, 'peakNetUnits', null, 0),
        endNetUnits: validateNumber(raw, 'endNetUnits', null, 0),
        byCurrency: byCurrency
      };
    }

    function validateAnomaly(raw, board) {
      if (!isPlainObject(raw)) throw invalidImport('Invalid anomaly');
      const level = raw.level;
      if (ALERT_LEVELS.indexOf(level) < 0) throw invalidImport('Invalid anomaly level');
      const ts = validateNumber(raw, 'ts', 0, NaN);
      if (Number.isNaN(ts)) throw invalidImport('Invalid anomaly timestamp');
      const dropSeq = validateInteger(raw, 'dropSeq', 0, NaN);
      if (Number.isNaN(dropSeq)) throw invalidImport('Invalid anomaly dropSeq');
      const windowSize = validateInteger(raw, 'windowSize', 1, 50);
      const sub = isPlainObject(raw.subsequent) ? raw.subsequent : {};
      const after = function (name) {
        const val = sub[name];
        if (val === null || val === undefined) return null;
        if (!isPlainObject(val)) throw invalidImport('Invalid anomaly subsequent entry');
        return {
          drops: validateInteger(val, 'drops', 0, 0),
          rtp: validateNullableNumber(val, 'rtp', null, null),
          netUnits: validateNullableNumber(val, 'netUnits', null, null)
        };
      };
      return {
        id: sanitizeSessionId(raw.id) || ('a_imp_' + Math.floor(ts).toString(36) + '_' + dropSeq.toString(36)),
        ts: ts,
        boardKey: board.key,
        rows: board.rows,
        risk: board.risk,
        dropSeq: dropSeq,
        windowSize: windowSize,
        level: level,
        pRaw: validateNullableNumber(raw, 'pRaw', null, null),
        pAdjusted: validateNullableNumber(raw, 'pAdjusted', null, null),
        observedRtp: validateNullableNumber(raw, 'observedRtp', null, null),
        netUnits: validateNullableNumber(raw, 'netUnits', null, null),
        assumptions: sanitizeText(typeof raw.assumptions === 'string' ? raw.assumptions : '', 240) ||
          'Retrospective threshold crossing; past results do not change future odds.',
        subsequent: {
          count: validateInteger(sub, 'count', 0, 0),
          after10: after('after10'),
          after25: after('after25'),
          after50: after('after50')
        }
      };
    }

    function validateBoard(raw, key) {
      if (!isPlainObject(raw)) throw invalidImport('Board must be an object: ' + key);
      const parsed = parseBoardKey(key);
      if (!parsed) throw invalidImport('Unknown board key: ' + key);
      if (raw.rows !== undefined && raw.rows !== parsed.rows) throw invalidImport('Board rows mismatch: ' + key);
      if (raw.risk !== undefined && raw.risk !== parsed.risk) throw invalidImport('Board risk mismatch: ' + key);
      if (raw.key !== undefined && raw.key !== key) throw invalidImport('Board key mismatch: ' + key);
      if (!Array.isArray(raw.drops)) throw invalidImport('Board drops must be an array: ' + key);
      const drops = raw.drops.map(function (d) {
        const drop = validateDrop(d, parsed.rows);
        drop.rows = parsed.rows;
        drop.risk = parsed.risk;
        return drop;
      });
      const archive = validateArchive(raw.archive, parsed.rows);
      const totalDrops = validateInteger(raw, 'totalDrops', drops.length, archive.count + drops.length);
      if (archive.count + drops.length > totalDrops) {
        throw invalidImport('Board archive/drops exceed totalDrops: ' + key);
      }
      const anomalies = [];
      if (raw.anomalies !== undefined) {
        if (!Array.isArray(raw.anomalies)) throw invalidImport('Board anomalies must be an array');
        const boardRef = { key: key, rows: parsed.rows, risk: parsed.risk };
        for (const a of raw.anomalies) anomalies.push(validateAnomaly(a, boardRef));
      }
      const lastLevel = raw.lastLevel === undefined ? {} : raw.lastLevel;
      if (!isPlainObject(lastLevel)) throw invalidImport('Invalid lastLevel');
      const cleanLevels = {};
      for (const lk of Object.keys(lastLevel)) {
        if (!/^\d{1,5}$/.test(lk)) continue;
        if (!isLevel(lastLevel[lk])) throw invalidImport('Invalid lastLevel value');
        cleanLevels[lk] = lastLevel[lk];
      }
      let lastDropTs = null;
      if (raw.lastDropTs !== undefined && raw.lastDropTs !== null) {
        if (typeof raw.lastDropTs !== 'number' || !Number.isFinite(raw.lastDropTs) || raw.lastDropTs < 0) {
          throw invalidImport('Invalid board lastDropTs');
        }
        lastDropTs = raw.lastDropTs;
      }
      const attribution = raw.attribution === undefined ? 'manual' : raw.attribution;
      if (!isAttribution(attribution)) throw invalidImport('Invalid board attribution');
      let migrated = null;
      if (raw.migratedFromV1 !== undefined && raw.migratedFromV1 !== null) {
        if (!isPlainObject(raw.migratedFromV1)) throw invalidImport('Invalid migratedFromV1');
        migrated = cloneMigratedMeta(raw.migratedFromV1);
      }
      return {
        key: key,
        rows: parsed.rows,
        risk: parsed.risk,
        totalDrops: totalDrops,
        drops: drops,
        slotLog: readSlotLog(raw,parsed.rows,drops,archive,totalDrops),
        slotBreak: raw.slotBreak === true,
        clockLog: readClockLog(raw,drops),
        archive: archive,
        sessionArchive: validateArchive(raw.sessionArchive, parsed.rows),
        anomalies: anomalies.slice(0, options.maxAnomalies),
        gaps: validateInteger(raw, 'gaps', 0, 0),
        lastLevel: cleanLevels,
        lastDropTs: lastDropTs,
        attribution: attribution,
        migratedFromV1: migrated
      };
    }

    function validateLedger(raw, currency) {
      if (!isPlainObject(raw)) throw invalidImport('Ledger must be an object: ' + currency);
      if (raw.currency !== undefined && normalizeCurrency(raw.currency) !== currency) {
        throw invalidImport('Ledger currency mismatch: ' + currency);
      }
      const ledger = freshLedger(currency);
      ledger.adjustmentCarry = readMoney(raw,'adjustmentCarry',null,0);
      ledger.currency = currency;
      if (isPlainObject(raw.resetTotals)) {
        const r=raw.resetTotals;
        ledger.resetTotals = {wagered:readMoney(r,'wagered',0,0),returned:readMoney(r,'returned',0,0),
          net:readMoney(r,'net',null,0),pricedDrops:validateInteger(r,'pricedDrops',0,0)};
      }
      ledger.startingBalance = readMoney(raw, 'startingBalance', 0, null);
      ledger.startingBalanceSource = BALANCE_SOURCES.indexOf(raw.startingBalanceSource) >= 0
        ? raw.startingBalanceSource : 'unverified';
      if (ledger.startingBalance === null) ledger.startingBalanceSource = 'unverified';
      if (ledger.startingBalanceSource === 'unverified') ledger.startingBalance = null;
      ledger.currentBalance = readMoney(raw, 'currentBalance', 0, null);
      ledger.currentBalanceSource = BALANCE_SOURCES.indexOf(raw.currentBalanceSource) >= 0
        ? raw.currentBalanceSource : 'unverified';
      if (ledger.currentBalance === null) ledger.currentBalanceSource = 'unverified';
      if (ledger.currentBalanceSource === 'unverified') ledger.currentBalance = null;
      ledger.peakBalance = readMoney(raw, 'peakBalance', 0, null);
      ledger.currentBankrollDrawdown = readMoney(raw, 'currentBankrollDrawdown', 0, null);
      ledger.maxBankrollDrawdown = readMoney(raw, 'maxBankrollDrawdown', 0, null);
      ledger.bankrollChangePct = validateNullableNumber(raw, 'bankrollChangePct', null, null);
      ledger.sessionWagered = readMoney(raw, 'sessionWagered', 0, 0);
      ledger.sessionReturned = readMoney(raw, 'sessionReturned', 0, 0);
      ledger.sessionRealizedNet = readMoney(raw, 'sessionRealizedNet', null, 0);
      ledger.sessionPricedDrops = validateInteger(raw, 'sessionPricedDrops', 0, 0);
      ledger.sessionUnpricedDrops = validateInteger(raw, 'sessionUnpricedDrops', 0, 0);
      ledger.lifetimeWagered = readMoney(raw, 'lifetimeWagered', 0, 0);
      ledger.lifetimeReturned = readMoney(raw, 'lifetimeReturned', 0, 0);
      ledger.lifetimeRealizedNet = readMoney(raw, 'lifetimeRealizedNet', null, 0);
      ledger.lifetimePricedDrops = validateInteger(raw, 'lifetimePricedDrops', 0, 0);
      ledger.lifetimeUnpricedDrops = validateInteger(raw, 'lifetimeUnpricedDrops', 0, 0);
      ledger.sessionPeakRealizedNet = readMoney(raw, 'sessionPeakRealizedNet', null, 0);
      ledger.sessionRealizedDrawdown = readMoney(raw, 'sessionRealizedDrawdown', 0, 0);
      ledger.sessionMaxRealizedDrawdown = readMoney(raw, 'sessionMaxRealizedDrawdown', 0, 0);
      ledger.avgStake = validateNullableNumber(raw, 'avgStake', 0, null);
      ledger.maxStake = readMoney(raw, 'maxStake', 0, 0);
      ledger.stakeSum = readMoney(raw, 'stakeSum', 0, 0);
      ledger.stakeCount = validateInteger(raw, 'stakeCount', 0, 0);
      ledger.lifetimeAvgStake = validateNullableNumber(raw, 'lifetimeAvgStake', 0, null);
      ledger.lifetimeMaxStake = readMoney(raw, 'lifetimeMaxStake', 0, 0);
      ledger.lifetimeStakeSum = readMoney(raw, 'lifetimeStakeSum', 0, 0);
      ledger.lifetimeStakeCount = validateInteger(raw, 'lifetimeStakeCount', 0, 0);

      if (raw.exposureByBoard !== undefined) {
        if (!isPlainObject(raw.exposureByBoard)) throw invalidImport('Invalid exposureByBoard');
        for (const key of Object.keys(raw.exposureByBoard)) {
          if (!parseBoardKey(key)) throw invalidImport('Invalid exposure board key');
          const e = raw.exposureByBoard[key];
          if (!isPlainObject(e)) throw invalidImport('Invalid exposure entry');
          ledger.exposureByBoard[key] = {
            wagered: readMoney(e, 'wagered', 0, 0),
            returned: readMoney(e, 'returned', 0, 0),
            net: readMoney(e, 'net', null, 0),
            drops: validateInteger(e, 'drops', 0, 0),
            pricedDrops: validateInteger(e, 'pricedDrops', 0, 0)
          };
          if (e.reset !== undefined) {
            if (!isPlainObject(e.reset)) throw invalidImport('Invalid session reset');
            ledger.exposureByBoard[key].reset = {
              wagered: readMoney(e.reset, 'wagered', 0, 0),
              returned: readMoney(e.reset, 'returned', 0, 0),
              pricedDrops: validateInteger(e.reset, 'pricedDrops', 0, 0)
            };
          }
        }
      }
      if (raw.externalAdjustments !== undefined) {
        if (!Array.isArray(raw.externalAdjustments)) throw invalidImport('Invalid externalAdjustments');
        for (const a of raw.externalAdjustments) {
          if (!isPlainObject(a)) throw invalidImport('Invalid external adjustment');
          const delta = a.delta;
          if (atoms(delta) === null) throw invalidImport('Invalid adjustment delta');
          const ts = validateNumber(a, 'ts', 0, NaN);
          if (Number.isNaN(ts)) throw invalidImport('Invalid adjustment ts');
          if (ADJUSTMENT_KINDS.indexOf(a.kind) < 0) throw invalidImport('Invalid adjustment kind');
          pushExternalAdjustment(ledger, {
            ts: ts,
            delta: delta,
            kind: a.kind,
            source: sanitizeText(typeof a.source === 'string' ? a.source : 'import', 48) || 'import',
            note: sanitizeText(typeof a.note === 'string' ? a.note : '', 160)
          });
        }
      }
      if (raw.limits !== undefined) {
        if (!isPlainObject(raw.limits)) throw invalidImport('Invalid ledger limits');
        ledger.limits = {
          sessionLossLimit: readMoney(raw.limits, 'sessionLossLimit', 0, null),
          drawdownLimit: readMoney(raw.limits, 'drawdownLimit', 0, null),
          drawdownPctLimit: readMoney(raw.limits, 'drawdownPctLimit', 0, null),
          approachRatio: validateNumber(raw.limits, 'approachRatio', 0, options.approachRatio)
        };
        if (!(ledger.limits.approachRatio > 0 && ledger.limits.approachRatio <= 1)) {
          ledger.limits.approachRatio = options.approachRatio;
        }
      }
      recalcLedgerDerived(ledger);
      return ledger;
    }

    function validateSession(raw) {
      if (!isPlainObject(raw)) throw invalidImport('Invalid session');
      const ts = validateNumber(raw, 'startedAt', 0, NaN);
      if (Number.isNaN(ts)) throw invalidImport('Invalid session startedAt');
      let endedAt = null;
      if (raw.endedAt !== undefined && raw.endedAt !== null) {
        if (typeof raw.endedAt !== 'number' || !Number.isFinite(raw.endedAt)) {
          throw invalidImport('Invalid session endedAt');
        }
        endedAt = raw.endedAt;
      }
      const byCurrency = {};
      if (raw.byCurrency !== undefined) {
        if (!isPlainObject(raw.byCurrency)) throw invalidImport('Invalid session byCurrency');
        for (const key of Object.keys(raw.byCurrency)) {
          const cur = normalizeCurrency(key);
          if (!cur || cur !== key) throw invalidImport('Invalid session currency');
          const e = raw.byCurrency[key];
          if (!isPlainObject(e)) throw invalidImport('Invalid session currency entry');
          byCurrency[cur] = {
            wagered: readMoney(e, 'wagered', 0, 0),
            returned: readMoney(e, 'returned', 0, 0),
            net: readMoney(e, 'net', null, 0),
            pricedDrops: validateInteger(e, 'pricedDrops', 0, 0)
          };
        }
      }
      let priced = 0;
      for (const e of Object.values(byCurrency)) {
        if (atoms(e.net) !== atoms(e.returned) - atoms(e.wagered)) {
          throw invalidImport('Inconsistent session net');
        }
        priced += e.pricedDrops;
      }
      if (priced > (raw.dropCount ?? 0)) throw invalidImport('Too many priced drops');
      const boardsTouched = [];
      if (raw.boardsTouched !== undefined) {
        if (!Array.isArray(raw.boardsTouched)) throw invalidImport('Invalid boardsTouched');
        for (const key of raw.boardsTouched) {
          if (!parseBoardKey(key)) throw invalidImport('Invalid boardsTouched key');
          if (boardsTouched.indexOf(key) < 0) boardsTouched.push(key);
        }
      }
      return {
        id: sanitizeSessionId(raw.id) || ('s_' + Math.floor(ts).toString(36)),
        startedAt: ts,
        endedAt: endedAt,
        dropCount: validateInteger(raw, 'dropCount', 0, 0),
        gaps: validateInteger(raw, 'gaps', 0, 0),
        boardsTouched: boardsTouched,
        byCurrency: byCurrency,
        anomalyCount: validateInteger(raw, 'anomalyCount', 0, 0)
      };
    }

    function validateHealth(raw) {
      if (raw === undefined || raw === null) return freshHealth(options.stalledThresholdMs);
      if (!isPlainObject(raw)) throw invalidImport('Invalid health');
      return {
        connected: raw.connected === undefined ? true : !!raw.connected,
        lastDropTs: validateNullableNumber(raw, 'lastDropTs', 0, null),
        lastActivityTs: validateNullableNumber(raw, 'lastActivityTs', 0, null),
        gapsTotal: validateInteger(raw, 'gapsTotal', 0, 0),
        malformedCount: validateInteger(raw, 'malformedCount', 0, 0),
        duplicateCount: validateInteger(raw, 'duplicateCount', 0, 0),
        outOfOrderCount: validateInteger(raw, 'outOfOrderCount', 0, 0),
        stalledThresholdMs: validateNumber(raw, 'stalledThresholdMs', 1, options.stalledThresholdMs),
        lastGapTs: validateNullableNumber(raw, 'lastGapTs', 0, null),
        lastGapReason: sanitizeText(typeof raw.lastGapReason === 'string' ? raw.lastGapReason : '', 120)
      };
    }

    // Cross-check independent representations before touching working state.
    // Board resets deliberately retain the global ledger, so keep the exact
    // lifetime amounts removed from the board views as a separate subtotal.
    function verifySnapshot(boards,bankroll,session) {
      const ids = new Set(), totals = {};
      function requireSame(x,y) {
        if (atoms(x) !== atoms(y)) throw invalidImport('Inconsistent money totals');
      }
      function checkEntry(e) { requireSame(e.net, minus(e.returned,e.wagered)); }
      function add(cur,e) {
        checkEntry(e);
        const t = totals[cur] ||= {wagered:0,returned:0,count:0};
        t.wagered = plus(t.wagered,e.wagered);
        t.returned = plus(t.returned,e.returned);
        t.count += e.pricedDrops;
      }
      for (const b of Object.values(boards)) {
        for (const archive of [b.archive,b.sessionArchive]) {
          if (archive.slotCounts.reduce((a,n)=>a+n,0) !== archive.count && !b.migratedFromV1)
            throw invalidImport('Inconsistent archive count');
          let pairs = 0;
          for (const e of Object.values(archive.byCurrency)) {
            checkEntry(e);
            requireSame(e.stakeSum,e.wagered);
            if (e.stakeCount !== e.pricedDrops || atoms(e.maxStake) > atoms(e.wagered))
              throw invalidImport('Inconsistent archived stakes');
            pairs += e.pricedDrops;
          }
          if (pairs > archive.count) throw invalidImport('Too many archived pairs');
        }
        if (b.totalDrops !== b.archive.count+b.drops.length || b.sessionArchive.count>b.archive.count)
          throw invalidImport('Invalid board counts');
        if (b.sessionArchive.slotCounts.some((v,i) => v > b.archive.slotCounts[i]))
          throw invalidImport('Session slots exceed lifetime');
        const current = cloneArchive(b.sessionArchive,b.rows);
        for (const d of b.drops) {
          if (d.id && ids.has(d.id)) throw invalidImport('Duplicate round ID');
          if (d.id) ids.add(d.id);
          if (d.sessionId === session?.id) foldDropInto(current,d);
        }
        // A board reset drops its observations, but never erases session
        // exposure. Only the post-reset portion belongs to this sample.
        for (const cur of new Set([...Object.keys(current.byCurrency),...Object.keys(bankroll)])) {
          const e = bankroll[cur]?.exposureByBoard[b.key];
          const c = current.byCurrency[cur];
          requireSame(e?.wagered ?? 0, plus(c?.wagered ?? 0,e?.reset?.wagered ?? 0));
          requireSame(e?.returned ?? 0, plus(c?.returned ?? 0,e?.reset?.returned ?? 0));
          if ((e?.pricedDrops ?? 0) !== (c?.pricedDrops ?? 0) + (e?.reset?.pricedDrops ?? 0))
            throw invalidImport('Inconsistent session archive count');
        }
        const full = lifetimeSummary(b);
        for (const [cur,e] of Object.entries(full.byCurrency)) add(cur,e);
      }
      for (const cur of new Set([...Object.keys(totals),...Object.keys(bankroll),...Object.keys(session?.byCurrency || {})])) {
        const l = bankroll[cur], s = session?.byCurrency[cur];
        if (!l) throw invalidImport('Missing currency ledger');
        add(cur,l.resetTotals);
        const t = totals[cur];
        requireSame(l.lifetimeWagered,t.wagered);
        requireSame(l.lifetimeReturned,t.returned);
        requireSame(l.lifetimeRealizedNet,minus(t.returned,t.wagered));
        requireSame(l.stakeSum,l.sessionWagered);
        requireSame(l.lifetimeStakeSum,l.lifetimeWagered);
        if (l.stakeCount !== l.sessionPricedDrops || l.lifetimeStakeCount !== t.count ||
            atoms(l.maxStake) > atoms(l.sessionWagered) || atoms(l.lifetimeMaxStake) > atoms(t.wagered))
          throw invalidImport('Inconsistent stake totals');
        requireSame(l.sessionWagered,s?.wagered ?? 0);
        requireSame(l.sessionReturned,s?.returned ?? 0);
        requireSame(l.sessionRealizedNet,s?.net ?? 0);
        if (s) checkEntry(s);
        let wagered=0, returned=0, count=0;
        for (const e of Object.values(l.exposureByBoard)) {
          checkEntry(e); wagered=plus(wagered,e.wagered); returned=plus(returned,e.returned); count+=e.pricedDrops;
        }
        requireSame(l.sessionWagered,wagered); requireSame(l.sessionReturned,returned);
        if (count!==l.sessionPricedDrops || count!==(s?.pricedDrops ?? 0) || t.count!==l.lifetimePricedDrops)
          throw invalidImport('Inconsistent pair count');
      }
    }

    function validateImportedState(parsed) {
      if (!isPlainObject(parsed)) throw invalidImport('Import must be a JSON object');
      if (parsed.version !== SCHEMA_VERSION) throw invalidImport('Unsupported schema version');
      let src = parsed;
      if (parsed.boards === undefined && isPlainObject(parsed.state)) {
        if (parsed.state.version !== undefined && parsed.state.version !== SCHEMA_VERSION) {
          throw invalidImport('Unsupported nested schema version');
        }
        src = parsed.state;
      }
      if (!isPlainObject(src.boards)) throw invalidImport('Missing boards object');
      const boards = {};
      for (const key of Object.keys(src.boards)) {
        const canonical = parseBoardKey(key);
        if (!canonical || boardKeyOf(canonical.rows, canonical.risk) !== key) {
          throw invalidImport('Invalid board key: ' + key);
        }
        boards[key] = validateBoard(src.boards[key], key);
      }
      const bankroll = {};
      if (src.bankroll !== undefined) {
        if (!isPlainObject(src.bankroll)) throw invalidImport('Invalid bankroll object');
        for (const key of Object.keys(src.bankroll)) {
          const cur = normalizeCurrency(key);
          if (!cur || cur !== key) throw invalidImport('Invalid bankroll currency: ' + key);
          bankroll[cur] = validateLedger(src.bankroll[key], cur);
        }
      }
      let sessions = [];
      if (src.sessions !== undefined) {
        if (!Array.isArray(src.sessions)) throw invalidImport('Invalid sessions array');
        sessions = src.sessions.slice(-options.maxSessions).map(validateSession);
      }
      let currentSession = null;
      if (src.currentSession !== undefined && src.currentSession !== null) {
        currentSession = validateSession(src.currentSession);
      }
      const health = validateHealth(src.health);
      let seenRoundIds = [];
      if (src.seenRoundIds !== undefined) {
        if (!Array.isArray(src.seenRoundIds)) throw invalidImport('Invalid seenRoundIds');
        const seen = new Set();
        for (const id of src.seenRoundIds.slice(-options.maxSeenMemory)) {
          const clean = sanitizeRoundId(id);
          if (clean && !seen.has(clean)) {
            seen.add(clean);
            seenRoundIds.push(clean);
          }
        }
      }
      verifySnapshot(boards,bankroll,currentSession);
      const activeBoard = cloneActiveBoard(src.activeBoard);
      return {
        boards: boards,
        bankroll: bankroll,
        sessions: sessions,
        currentSession: currentSession,
        health: health,
        activeBoard: activeBoard,
        seenRoundIds: seenRoundIds,
        createdAt: finiteNumber(parsed.createdAt)
      };
    }

    function mergeCandidateIntoFresh(candidate, t) {
      const next = freshState(t, options.stalledThresholdMs);
      if (candidate.createdAt !== null && candidate.createdAt !== undefined) next.createdAt = candidate.createdAt;
      for (const key of Object.keys(candidate.boards)) {
        next.boards[key] = candidate.boards[key];
      }
      next.bankroll = candidate.bankroll;
      next.sessions = candidate.sessions;
      if (candidate.currentSession) next.currentSession = candidate.currentSession;
      next.health = candidate.health;
      next.activeBoard = candidate.activeBoard;
      next.seenRoundIds = candidate.seenRoundIds;
      return next;
    }

    // -------------------------------------------------------------------------
    // Bankroll helpers
    // -------------------------------------------------------------------------

    function recalcAllLedgers() {
      for (const cur of Object.keys(state.bankroll)) recalcLedgerDerived(state.bankroll[cur]);
    }

    function applyPricedDrop(ledger, drop, boardKey, session = state.currentSession) {
      const {stake,payout,cur} = drop;
      for (const prefix of ['session','lifetime']) {
        const wagered = prefix+'Wagered', returned = prefix+'Returned';
        ledger[wagered] = plus(ledger[wagered],stake);
        ledger[returned] = plus(ledger[returned],payout);
        ledger[prefix+'RealizedNet'] = minus(ledger[returned],ledger[wagered]);
        ledger[prefix+'PricedDrops']++;
      }
      ledger.stakeSum = ledger.sessionWagered;
      ledger.stakeCount++;
      ledger.maxStake = larger(stake, ledger.maxStake);
      ledger.lifetimeStakeSum = ledger.lifetimeWagered;
      ledger.lifetimeStakeCount++;
      ledger.lifetimeMaxStake = larger(stake, ledger.lifetimeMaxStake);
      const exposure = ledger.exposureByBoard[boardKey] ||= {wagered:0,returned:0,net:0,drops:0,pricedDrops:0};
      exposure.drops++;
      addPair(exposure,stake,payout);
      const sc = session.byCurrency[cur] ||= {wagered:0,returned:0,net:0,pricedDrops:0};
      addPair(sc,stake,payout);
    }

    function applyUnpricedDrop(ledger, drop, boardKey) {
      ledger.sessionUnpricedDrops += 1;
      ledger.lifetimeUnpricedDrops += 1;
      const exposure = ledger.exposureByBoard[boardKey] || (ledger.exposureByBoard[boardKey] = {
        wagered: 0, returned: 0, net: 0, drops: 0, pricedDrops: 0
      });
      exposure.drops += 1;
    }

    function sanitizeBalanceContext(context) {
      if (!isPlainObject(context)) return { ts: null, kind: null, note: '' };
      return {
        ts: finiteNonNeg(context.ts),
        kind: ADJUSTMENT_KINDS.indexOf(context.kind) >= 0 ? context.kind : null,
        note: sanitizeText(typeof context.note === 'string' ? context.note : '', 160)
      };
    }

    function invalidateBalance(l) {
      l.currentBalance = null;
      l.currentBalanceSource = 'unverified';
      recalcLedgerDerived(l);
    }

    function applyBalanceSnapshotInternal(l, observed, source, context) {
      const {kind, ts, note} = context || {};
      if (source === 'unverified') { invalidateBalance(l); return null; }
      if (l.startingBalance === null && !l.sessionPricedDrops && !l.sessionUnpricedDrops) {
        l.startingBalance = observed;
        l.startingBalanceSource = source;
      }
      l.currentBalance = observed;
      l.currentBalanceSource = source;
      let adjustment = null;
      const diff = reconcileInternal(l).discrepancy;
      // Never explain away an unexpected change. Only tagged external flows
      // can change the reconciliation baseline, never the observed balance.
      if (diff != null && diff !== 0 && kind && kind !== 'unexplained') {
        adjustment = {ts:ts ?? nowMs(),delta:diff,kind,source:'operator',note:note || ''};
        pushExternalAdjustment(l,adjustment);
      }
      recalcLedgerDerived(l);
      return adjustment;
    }

    function reconcileInternal(l) {
      const observed = l?.currentBalance ?? null;
      const expected = l && l.startingBalance !== null && l.startingBalanceSource !== 'unverified'
        ? plus(plus(l.startingBalance,sumExternalAdjustments(l)),l.sessionRealizedNet) : null;
      const discrepancy = observed === null || expected === null || l.currentBalanceSource === 'unverified'
        ? null : minus(observed,expected);
      const status = discrepancy === null ? 'unverified' : discrepancy !== 0 ? 'discrepancy'
        : l.sessionUnpricedDrops || state.currentSession.gaps ? 'unverified' : 'reconciled';
      return {status,expectedBalance:expected,observedBalance:observed,discrepancy};
    }

    function evaluateWarningsInternal(currency) {
      const l = state.bankroll[currency];
      if (!l) return [];
      const out = [], limits = l.limits;
      // Compare cross-products, including percentage limits: rounding a
      // displayed ratio must never move a one-atom boundary.
      function assess(metric, current, limit, numerator = atoms(current), denominator = UNIT) {
        if (!(limit > 0)) return;
        const lhs = numerator * UNIT, rhs = atoms(limit) * denominator;
        if (lhs * UNIT < rhs * atoms(limits.approachRatio)) return;
        const severity = lhs >= rhs ? 'exceeded' : 'approaching';
        const ratio = Number(lhs) / Number(rhs);
        out.push({metric,severity,current,limit,pct:ratio*100,ratio,currency,
          message:[currency,metric,current,severity,limit].join(' ')});
      }
      assess('sessionLoss',larger(0,minus(0,l.sessionRealizedNet)),limits.sessionLossLimit);
      const dd = larger(l.sessionRealizedDrawdown,l.currentBankrollDrawdown ?? 0);
      assess('drawdown',dd,limits.drawdownLimit);
      const basis = l.peakBalance || l.startingBalance;
      if (basis > 0) assess('drawdownPct',100*Number(dd)/Number(basis),limits.drawdownPctLimit,atoms(dd)*100n,atoms(basis));
      return out;
    }

    // -------------------------------------------------------------------------
    // Anomaly handling
    // -------------------------------------------------------------------------

    function updateSubsequentPerformance(board, drop) {
      if (!board.anomalies.length) return;
      for (const anomaly of board.anomalies) {
        if (!anomaly.subsequent || drop.seq <= anomaly.dropSeq) continue;
        const count = drop.seq - anomaly.dropSeq;
        if (!Number.isInteger(count) || count <= 0) continue;
        anomaly.subsequent.count = count;
        if (count === 10 || count === 25 || count === 50) {
          const seg = [];
          for (const d of board.drops) {
            if (d.seq > anomaly.dropSeq && d.seq <= anomaly.dropSeq + count) seg.push(d);
          }
          if (seg.length === count) {
            let sum = 0;
            for (const d of seg) sum += modeledMultiplier(d.rows, d.risk, d.slot);
            const after = { drops: count, rtp: sum / count, netUnits: sum - count };
            if (count === 10) anomaly.subsequent.after10 = after;
            else if (count === 25) anomaly.subsequent.after25 = after;
            else if (count === 50) anomaly.subsequent.after50 = after;
          }
        }
      }
    }

    function processClassification(board, drop, rawEvent, t) {
      const cls = isPlainObject(rawEvent.classification) ? rawEvent.classification
        : isPlainObject(rawEvent.anomaly) ? rawEvent.anomaly
          : isPlainObject(rawEvent.crossing) ? rawEvent.crossing
            : (rawEvent.level !== undefined ? rawEvent : null);
      if (!cls) return [];
      const levelRaw = typeof cls.level === 'string' ? cls.level.trim().toLowerCase() : null;
      if (!isLevel(levelRaw)) return [];
      const windowSize = Number.isInteger(cls.windowSize) && cls.windowSize > 0 && cls.windowSize <= 10000
        ? cls.windowSize : 50;
      const levelKey = String(windowSize);
      const prev = board.lastLevel[levelKey];
      board.lastLevel[levelKey] = levelRaw;
      if (ALERT_LEVELS.indexOf(levelRaw) < 0 || prev === levelRaw) return [];

      const tsRaw = finiteNumber(cls.ts);
      const ts = tsRaw !== null && tsRaw >= 0 ? tsRaw : drop.ts;
      const pRaw = finiteNumber(cls.pRaw !== undefined ? cls.pRaw : cls.p);
      const pAdjRaw = finiteNumber(cls.pAdjusted !== undefined ? cls.pAdjusted : (cls.pRaw !== undefined ? cls.pRaw : cls.p));
      const observedRtp = finiteNumber(cls.observedRtp !== undefined ? cls.observedRtp : cls.rtp);
      const netUnits = finiteNumber(cls.netUnits !== undefined ? cls.netUnits : cls.net);
      const assumptions = sanitizeText(
        typeof cls.assumptions === 'string' && cls.assumptions.length > 0
          ? cls.assumptions
          : 'Retrospective threshold crossing; past results do not change future odds.',
        240
      );
      const anomaly = {
        id: 'a_' + Math.floor(ts).toString(36) + '_' + (++idCounter).toString(36) +
          '_' + Math.floor(Math.random() * 0x100000).toString(36),
        ts: ts,
        boardKey: board.key,
        rows: board.rows,
        risk: board.risk,
        dropSeq: drop.seq,
        windowSize: windowSize,
        level: levelRaw,
        pRaw: pRaw,
        pAdjusted: pAdjRaw === null ? pRaw : pAdjRaw,
        observedRtp: observedRtp,
        netUnits: netUnits,
        assumptions: assumptions,
        subsequent: { count: 0, after10: null, after25: null, after50: null }
      };
      board.anomalies.unshift(anomaly);
      if (board.anomalies.length > options.maxAnomalies) {
        board.anomalies.length = options.maxAnomalies;
      }
      if (state.currentSession) {
        state.currentSession.anomalyCount = (state.currentSession.anomalyCount || 0) + 1;
      }
      return [anomaly];
    }

    // -------------------------------------------------------------------------
    // Gaps / malformed / health
    // -------------------------------------------------------------------------

    function recordGapInternal(reason, boardKey, t, isMalformed) {
      for (const l of Object.values(state.bankroll)) invalidateBalance(l);
      const key = typeof boardKey === 'string' && parseBoardKey(boardKey) ? boardKey : null;
      // A malformed result may lack a reliable board; don't bridge it.
      for (const b of Object.values(state.boards)) if (b.slotLog) b.slotBreak = true;
      state.health.gapsTotal += 1;
      state.health.lastGapTs = t;
      state.health.lastGapReason = sanitizeText(typeof reason === 'string' ? reason : 'gap', 120);
      state.health.lastActivityTs = t;
      if (isMalformed) state.health.malformedCount += 1;
      if (key) {
        const board = state.boards[key];
        if (board) board.gaps += 1;
      }
      if (state.currentSession) {
        state.currentSession.gaps = (state.currentSession.gaps || 0) + 1;
      }
    }

    // -------------------------------------------------------------------------
    // Public mutations
    // -------------------------------------------------------------------------

    function recordDrop(rawEvent) {
      const t = nowMs();
      if (!isPlainObject(rawEvent)) {
        recordGapInternal('malformed drop event', null, t, true);
        persist();
        return { accepted: false, malformed: true, duplicate: false, boardKey: null, drop: null, newAnomalies: [], warnings: [] };
      }
      const rowsRaw = rawEvent.rows !== undefined ? rawEvent.rows
        : (rawEvent.boardRows !== undefined ? rawEvent.boardRows : state.activeBoard.rows);
      const rows = normalizeRows(rowsRaw);
      const riskRaw = rawEvent.risk !== undefined ? rawEvent.risk
        : (rawEvent.riskLevel !== undefined ? rawEvent.riskLevel : state.activeBoard.risk);
      const risk = normalizeRisk(riskRaw);
      let slot = rawEvent.slot;
      if (typeof slot !== 'number' || !Number.isInteger(slot)) slot = null;
      if (rows === null || risk === null || slot === null || slot < 0 || slot > rows) {
        const key = rows !== null && risk !== null ? boardKeyOf(rows, risk) : null;
        recordGapInternal('malformed drop fields', key, t, true);
        persist();
        return { accepted: false, malformed: true, duplicate: false, boardKey: key, drop: null, newAnomalies: [], warnings: [] };
      }
      const boardKey = boardKeyOf(rows, risk);
      const board = ensureBoard(rows, risk);
      const id = sanitizeRoundId(rawEvent.id !== undefined ? rawEvent.id
        : (rawEvent.roundId !== undefined ? rawEvent.roundId : rawEvent.round_id));
      const curForWarnings = normalizeCurrency(rawEvent.cur !== undefined ? rawEvent.cur
        : (rawEvent.currency !== undefined ? rawEvent.currency : rawEvent.balance_type));

      if (id && (seenSet.has(id) || retained.has(id))) {
        state.health.duplicateCount += 1;
        state.health.lastActivityTs = t;
        state.updatedAt = t;
        persist();
        return {
          accepted: false,
          malformed: false,
          duplicate: true,
          boardKey: boardKey,
          drop: null,
          newAnomalies: [],
          warnings: curForWarnings ? evaluateWarningsInternal(curForWarnings) : []
        };
      }

      const tsRaw = finiteNonNeg(rawEvent.ts);
      const ts = tsRaw !== null && tsRaw > 0 ? tsRaw : t;
      const stake = money(rawEvent.stake ?? rawEvent.amount_currency);
      const payout = money(rawEvent.payout ?? rawEvent.amount_won);
      const mult = money(rawEvent.mult ?? rawEvent.payout_multiplier);
      const cur = curForWarnings;
      const balAfter = money(rawEvent.balAfter ?? rawEvent.balance_after);
      const attr = isAttribution(rawEvent.attr) ? rawEvent.attr
        : (isAttribution(rawEvent.attribution) ? rawEvent.attribution : 'manual');
      const sessionId = state.currentSession.id;
      const verifiedMoney = rawEvent.verifiedMoney !== false && stake > 0 && payout !== null && cur !== null;
      const seq = board.totalDrops + 1;
      const drop = {
        id: id,
        seq: seq,
        ts: ts,
        slot: slot,
        rows: rows,
        risk: risk,
        attr: attr,
        sessionId: sessionId,
        stake: stake,
        payout: payout,
        mult: mult,
        cur: cur,
        balAfter: balAfter,
        verifiedMoney: verifiedMoney
      };

      if (id) { pushSeenRoundId(id); retained.add(id); }
      if (board.lastDropTs !== null && ts < board.lastDropTs) {
        state.health.outOfOrderCount += 1;
      }
      board.drops.push(drop);
      appendSlot(board, slot, rawEvent.logBoundary === true, ts);
      board.totalDrops = seq;
      if (board.lastDropTs === null || ts > board.lastDropTs) board.lastDropTs = ts;
      board.attribution = attr;
      if (board.drops.length > options.maxDropsMemory) {
        compactBoardDrops(board, options.maxDropsMemory);
      }
      updateSubsequentPerformance(board, drop);

      const newAnomalies = Array.isArray(rawEvent.classifications)
        ? rawEvent.classifications.flatMap(classification => processClassification(board,drop,{classification},t))
        : processClassification(board,drop,rawEvent,t);

      let warnings = [];
      if (cur) {
        const ledger = ensureLedger(cur);
        if (verifiedMoney) applyPricedDrop(ledger, drop, boardKey);
        else applyUnpricedDrop(ledger, drop, boardKey);
        if (verifiedMoney && balAfter !== null) {
          applyBalanceSnapshotInternal(ledger, balAfter, 'api-balance', { ts: ts, kind: null, note: '' });
        } else invalidateBalance(ledger);
        recalcLedgerDerived(ledger);
        warnings = evaluateWarningsInternal(cur);
      } else {
        // The currency is unknown; no previous wallet observation can be
        // assumed to describe the balance after this result.
        for (const l of Object.values(state.bankroll)) invalidateBalance(l);
      }

      if (state.currentSession) {
        state.currentSession.dropCount += 1;
        if (state.currentSession.boardsTouched.indexOf(boardKey) < 0) {
          state.currentSession.boardsTouched.push(boardKey);
        }
      }
      state.health.lastDropTs = t;
      state.health.lastGapTs = null;
      state.health.lastActivityTs = t;
      state.updatedAt = t;
      persist();

      return {
        accepted: true,
        malformed: false,
        duplicate: false,
        boardKey: boardKey,
        drop: cloneDrop(drop),
        newAnomalies: newAnomalies.map(cloneAnomaly),
        warnings: warnings
      };
    }

    function recordGap(reason, boardKey) {
      const t = nowMs();
      recordGapInternal(reason, boardKey, t, false);
      state.updatedAt = t;
      persist();
      return {
        gapsTotal: state.health.gapsTotal,
        lastGapTs: state.health.lastGapTs,
        healthStatus: getHealthStatus(t)
      };
    }

    function recordBalanceSnapshot(currency, balance, source, context) {
      const cur = normalizeCurrency(currency);
      if (!cur) throw new TypeError('plinkoStore: invalid currency');
      balance = money(balance);
      if (balance === null) {
        throw new RangeError('plinkoStore: balance must be a finite non-negative number');
      }
      const src = source === undefined || source === null ? 'api-balance' : source;
      if (BALANCE_SOURCES.indexOf(src) < 0) {
        throw new TypeError('plinkoStore: invalid balance source');
      }
      const ledger = ensureLedger(cur);
      const ctx = sanitizeBalanceContext(context);
      const previousBalance = ledger.currentBalance;
      const adjustment = applyBalanceSnapshotInternal(ledger, balance, src, ctx);
      const t = nowMs();
      state.health.lastActivityTs = t;
      state.updatedAt = t;
      persist();
      return {
        currency: cur,
        previousBalance: previousBalance,
        currentBalance: ledger.currentBalance,
        source: src,
        externalAdjustment: adjustment ? cloneAdjustment(adjustment) : null,
        reconciliation: reconcileInternal(ledger),
        warnings: evaluateWarningsInternal(cur)
      };
    }

    function recordExternalAdjustment(currency, delta, kind, note) {
      const cur = normalizeCurrency(currency);
      if (!cur) throw new TypeError('plinkoStore: invalid currency');
      delta = money(delta,true);
      if (delta === null || kind === 'unexplained') {
        throw new TypeError('plinkoStore: adjustment delta must be finite');
      }
      if (ADJUSTMENT_KINDS.indexOf(kind) < 0) {
        throw new TypeError('plinkoStore: invalid adjustment kind');
      }
      const ledger = ensureLedger(cur);
      const t = nowMs();
      const entry = {
        ts: t,
        delta: delta,
        kind: kind,
        source: 'operator',
        note: sanitizeText(typeof note === 'string' ? note : '', 160)
      };
      pushExternalAdjustment(ledger, entry);
      recalcLedgerDerived(ledger);
      state.health.lastActivityTs = t;
      state.updatedAt = t;
      persist();
      return cloneAdjustment(entry);
    }

    function setBankrollLimits(currency, limits) {
      const cur = normalizeCurrency(currency);
      if (!cur) throw new TypeError('plinkoStore: invalid currency');
      if (!isPlainObject(limits)) throw new TypeError('plinkoStore: limits must be an object');
      const ledger = ensureLedger(cur);
      const current = ledger.limits;
      function readLimit(key) {
        if (!Object.prototype.hasOwnProperty.call(limits, key)) return current[key];
        const v = limits[key];
        if (v === null || v === undefined) return null;
        const amount = money(v);
        if (amount === null) throw new RangeError('Invalid amount');
        return amount;
      }
      const next = {
        sessionLossLimit: readLimit('sessionLossLimit'),
        drawdownLimit: readLimit('drawdownLimit'),
        drawdownPctLimit: readLimit('drawdownPctLimit'),
        approachRatio: current.approachRatio
      };
      if (Object.prototype.hasOwnProperty.call(limits, 'approachRatio')) {
        const r = limits.approachRatio;
        if (typeof r !== 'number' || !Number.isFinite(r) || r <= 0 || r > 1) {
          throw new RangeError('plinkoStore: approachRatio must be in (0, 1]');
        }
        next.approachRatio = r;
      }
      ledger.limits = next;
      recoilLimitsIfNeeded();
      state.updatedAt = nowMs();
      persist();
      return cloneLimits(ledger.limits);
    }

    function recoilLimitsIfNeeded() { /* reserved: limits are stored as-is */ }

    function setOperatorStartingBalance(currency, amount) {
      const cur = normalizeCurrency(currency);
      if (!cur) throw new TypeError('plinkoStore: invalid currency');
      amount = money(amount);
      if (amount === null) {
        throw new RangeError('plinkoStore: starting balance must be a finite non-negative number');
      }
      const ledger = ensureLedger(cur);
      ledger.startingBalance = amount;
      ledger.startingBalanceSource = 'operator-declared';
      recalcLedgerDerived(ledger);
      state.updatedAt = nowMs();
      state.health.lastActivityTs = nowMs();
      persist();
      return getBankroll(cur);
    }

    function setActiveBoard(rowsOrKey, risk, source) {
      let parsed = null;
      let src = source;
      if (typeof rowsOrKey === 'string') {
        parsed = parseBoardKey(rowsOrKey);
        if (!parsed) throw new TypeError('plinkoStore: invalid board key');
        if (risk !== undefined && src === undefined) src = risk;
      } else {
        const rows = normalizeRows(rowsOrKey);
        const rk = normalizeRisk(risk);
        if (rows === null || rk === null) throw new TypeError('plinkoStore: invalid board rows/risk');
        parsed = { rows: rows, risk: rk };
      }
      const key = boardKeyOf(parsed.rows, parsed.risk);
      ensureBoard(parsed.rows, parsed.risk);
      const cleanSource = typeof src === 'string' && /^[a-z0-9_-]{1,32}$/i.test(src) ? src : 'manual';
      state.activeBoard = { key: key, rows: parsed.rows, risk: parsed.risk, source: cleanSource };
      const t = nowMs();
      state.updatedAt = t;
      state.health.lastActivityTs = t;
      persist();
      return key;
    }

    function resetBoard(boardKey) {
      const parsed = parseBoardKey(boardKey);
      if (parsed) for (const [cur,e] of Object.entries(lifetimeSummary(state.boards[boardKey]).byCurrency)) {
        const t = state.bankroll[cur].resetTotals;
        const exposure = state.bankroll[cur].exposureByBoard[boardKey];
        if (exposure) exposure.reset = {
          wagered: exposure.wagered, returned: exposure.returned, pricedDrops: exposure.pricedDrops
        };
        t.wagered=plus(t.wagered,e.wagered); t.returned=plus(t.returned,e.returned);
        t.net=minus(t.returned,t.wagered); t.pricedDrops+=e.pricedDrops;
      }
      if (!parsed) return false;
      for (const d of state.boards[boardKey].drops) if (d.id) retained.delete(d.id);
      state.boards[boardKey] = freshBoard(parsed.rows, parsed.risk);
      state.updatedAt = nowMs();
      persist();
      return true;
    }

    function startNewSession() {
      const t = nowMs();
      const prev = state.currentSession || freshSession(t, String(++idCounter));
      prev.endedAt = t;
      state.sessions.push(cloneSession(prev));
      if (state.sessions.length > options.maxSessions) {
        state.sessions.splice(0, state.sessions.length - options.maxSessions);
      }
      state.currentSession = freshSession(t, String(++idCounter) + '_' + Math.floor(Math.random() * 0x100000).toString(36));
      for (const board of Object.values(state.boards)) board.sessionArchive = freshArchive(board.rows);
      for (const cur of Object.keys(state.bankroll)) {
        const ledger = state.bankroll[cur];
        if (ledger.currentBalance !== null && ledger.currentBalanceSource !== 'unverified') {
          ledger.startingBalance = ledger.currentBalance;
          ledger.startingBalanceSource = ledger.currentBalanceSource;
          ledger.peakBalance = ledger.currentBalance;
          ledger.currentBankrollDrawdown = 0;
          ledger.maxBankrollDrawdown = 0;
        } else {
          ledger.startingBalance = null;
          ledger.startingBalanceSource = 'unverified';
          ledger.peakBalance = null;
          ledger.currentBankrollDrawdown = null;
          ledger.maxBankrollDrawdown = null;
        }
        ledger.adjustmentCarry = 0;
        ledger.externalAdjustments = [];
        ledger.sessionWagered = 0;
        ledger.sessionReturned = 0;
        ledger.sessionRealizedNet = 0;
        ledger.sessionPricedDrops = 0;
        ledger.sessionUnpricedDrops = 0;
        ledger.sessionPeakRealizedNet = 0;
        ledger.sessionRealizedDrawdown = 0;
        ledger.sessionMaxRealizedDrawdown = 0;
        ledger.avgStake = null;
        ledger.maxStake = 0;
        ledger.stakeSum = 0;
        ledger.stakeCount = 0;
        ledger.exposureByBoard = {};
        recalcLedgerDerived(ledger);
      }
      state.updatedAt = t;
      state.health.lastActivityTs = t;
      persist();
      return cloneSession(state.currentSession);
    }

    function deleteAll() {
      storage.removeItem(options.storageKey);
      if (timer !== null) { clearTimeout(timer); timer = null; }
      blocked = false; lastPersistError = null; lastPersistOk = true;
      retained.clear();
      state = freshState(nowMs(), options.stalledThresholdMs);
      seenSet = new Set();
      return true;
    }

    // -------------------------------------------------------------------------
    // Export / import
    // -------------------------------------------------------------------------

    function exportJson() {
      const t = nowMs();
      const payload = serializeState(state, options.maxDropsMemory, options.maxAnomalies, {
        export: true,
        exportedAt: t,
        seenLimit: options.maxSeenPersisted
      });
      return JSON.stringify(payload);
    }

    function mergeBoardsAndLedgers(base, candidate) {
      // The UI uses replace. Programmatic merges can append identifiable
      // observations, never transplant another wallet's balance, limits or
      // external flows. Aggregates alone cannot establish non-overlap.
      const indexed = new Map();
      for (const b of Object.values(base.boards)) {
        for (const d of b.drops) if (d.id) indexed.set(d.id,d);
      }
      const seen = new Set(base.seenRoundIds);
      let boardsMerged = 0, dropsAdded = 0;
      for (const [key, incoming] of Object.entries(candidate.boards)) {
        if (!incoming.totalDrops) continue;
        const b = base.boards[key];
        if (incoming.archive.count && JSON.stringify(b.archive) !== JSON.stringify(incoming.archive))
          throw invalidImport('Cannot merge archived observations; use replace');
        let changed = false;
        for (const d of incoming.drops) {
          if (!d.id) throw invalidImport('Merge requires stable round IDs');
          const prior = indexed.get(d.id);
          if (prior) {
            if (['slot','rows','risk','cur','stake','payout','verifiedMoney'].some(k => prior[k] !== d[k]))
              throw invalidImport('Conflicting round ID');
            continue;
          }
          if (seen.has(d.id)) continue;
          if (b.drops.length >= options.maxDropsMemory) {
            const old = b.drops.shift();
            foldDropInto(b.archive,old);
            if (old.sessionId === base.currentSession.id) foldDropInto(b.sessionArchive,old);
          }
          const added = {...d, seq: ++b.totalDrops};
          b.drops.push(added);
          // Arbitrary merged histories do not establish consecutive order.
          appendSlot(b, d.slot, true, d.ts);
          b.slotBreak = true;
          b.lastDropTs = Math.max(b.lastDropTs ?? 0,d.ts);
          b.attribution = d.attr;
          seen.add(d.id);
          changed = true;
          dropsAdded++;
          const current = d.sessionId === base.currentSession.id;
          if (current) {
            base.currentSession.dropCount++;
            if (!base.currentSession.boardsTouched.includes(key)) base.currentSession.boardsTouched.push(key);
          }
          if (!d.cur) {
            for (const l of Object.values(base.bankroll)) invalidateBalance(l);
            continue;
          }
          const l = base.bankroll[d.cur] ||= freshLedger(d.cur);
          if (current) {
            if (d.verifiedMoney) applyPricedDrop(l,d,key,base.currentSession);
            else applyUnpricedDrop(l,d,key);
          } else if (d.verifiedMoney) {
            l.lifetimeStakeSum = l.lifetimeWagered = plus(l.lifetimeWagered,d.stake);
            l.lifetimeReturned = plus(l.lifetimeReturned,d.payout);
            l.lifetimeRealizedNet = minus(l.lifetimeReturned,l.lifetimeWagered);
            l.lifetimeMaxStake = larger(l.lifetimeMaxStake,d.stake);
            l.lifetimeStakeCount = ++l.lifetimePricedDrops;
          } else l.lifetimeUnpricedDrops++;
          invalidateBalance(l);
        }
        if (changed) boardsMerged++;
      }
      base.seenRoundIds = Array.from(seen).slice(-options.maxSeenMemory);
      verifySnapshot(base.boards,base.bankroll,base.currentSession);
      return {boardsMerged,dropsAdded};
    }

    function importJson(text, mode) {
      const importMode = mode === undefined ? 'merge' : mode;
      if (importMode !== 'merge' && importMode !== 'replace') {
        throw invalidImport('Unsupported import mode: ' + String(importMode));
      }
      if (typeof text !== 'string') throw invalidImport('Import data must be a JSON string');
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        throw invalidImport('Malformed JSON: ' + err.message);
      }
      const candidate = validateImportedState(parsed);
      const t = nowMs();
      let nextState;
      let summary = { boardsMerged: 0, dropsAdded: 0 };
      const pristine = !state.sessions.length && !state.currentSession.dropCount &&
        !state.health.gapsTotal && !Object.keys(state.bankroll).length &&
        Object.values(state.boards).every(b => b.totalDrops === 0);
      if (importMode === 'replace' || pristine) {
        nextState = mergeCandidateIntoFresh(candidate, t);
        if (importMode === 'merge') {
          const populated = Object.values(nextState.boards).filter(b => b.totalDrops);
          summary = {boardsMerged:populated.length, dropsAdded:populated.reduce((n,b)=>n+b.totalDrops,0)};
        }
      } else {
        // Work on a sanitized deep clone so any error leaves current state untouched.
        const baseClone = mergeCandidateIntoFresh(
          validateImportedState(JSON.parse(JSON.stringify(serializeState(state, options.maxDropsMemory, options.maxAnomalies, {
            savedAt: t, seenLimit: options.maxSeenMemory
          })))),
          state.createdAt
        );
        summary = mergeBoardsAndLedgers(baseClone, candidate);
        baseClone.createdAt = state.createdAt;
        nextState = baseClone;
      }
      nextState.updatedAt = t;
      blocked = false;
      state = nextState;
      hydrateRuntime();
      recalcAllLedgers();
      persist();
      let totalDrops = 0;
      for (const key of allBoardKeys()) totalDrops += state.boards[key].totalDrops;
      return {
        imported: true,
        mode: importMode,
        boardsMerged: summary.boardsMerged,
        dropsAdded: summary.dropsAdded,
        totalDrops: totalDrops,
        currencies: Object.keys(state.bankroll)
      };
    }

    // -------------------------------------------------------------------------
    // Legacy v1 DOM migration
    // -------------------------------------------------------------------------

    function extractLegacySlots(snapshot, rows) {
      let source = null;
      if (Array.isArray(snapshot.recent)) source = snapshot.recent;
      else if (Array.isArray(snapshot.window)) source = snapshot.window;
      else if (Array.isArray(snapshot.hist)) source = snapshot.hist;
      else if (Array.isArray(snapshot.drops)) source = snapshot.drops;
      if (!source) return [];
      const slots = [];
      for (const item of source) {
        let slot = null;
        if (typeof item === 'number' && Number.isInteger(item)) slot = item;
        else if (typeof item === 'string') {
          const m = /\bS(\d+)\b/i.exec(item) || /slot\s*[:=]?\s*(\d+)/i.exec(item) || /^\s*(\d+)\s*$/.exec(item);
          if (m) slot = Number(m[1]);
        } else if (isPlainObject(item)) {
          if (typeof item.slot === 'number' && Number.isInteger(item.slot)) slot = item.slot;
          else if (typeof item.s === 'number' && Number.isInteger(item.s)) slot = item.s;
        }
        if (slot !== null && Number.isInteger(slot) && slot >= 0 && slot <= rows) slots.push(slot);
      }
      return slots;
    }

    function migrateFromLegacyDom(snapshot) {
      if (!isPlainObject(snapshot)) {
        return { migrated: false, reason: 'invalid-snapshot', boardKey: null, dropsImported: 0 };
      }
      const rows = normalizeRows(snapshot.rows !== undefined ? snapshot.rows : state.activeBoard.rows);
      const risk = normalizeRisk(snapshot.risk !== undefined ? snapshot.risk : state.activeBoard.risk);
      if (rows === null || risk === null) {
        return { migrated: false, reason: 'invalid-board', boardKey: null, dropsImported: 0 };
      }
      const key = boardKeyOf(rows, risk);
      const board = ensureBoard(rows, risk);
      if (board.totalDrops > 0 || board.drops.length > 0 || board.archive.count > 0 || board.migratedFromV1) {
        return {
          migrated: false,
          reason: 'board-already-populated',
          boardKey: key,
          dropsImported: 0
        };
      }
      const t = nowMs();
      const thresholdRaw = finiteNumber(snapshot.threshold);
      const threshold = thresholdRaw !== null && thresholdRaw > 0 ? thresholdRaw : 0.001;
      const visibleSlots = extractLegacySlots(snapshot, rows);
      let legacyDrops = 0;
      if (typeof snapshot.drops === 'number' && Number.isFinite(snapshot.drops) && snapshot.drops >= 0) {
        legacyDrops = Math.floor(snapshot.drops);
      } else if (Array.isArray(snapshot.drops)) {
        legacyDrops = snapshot.drops.length;
      }
      const totalDrops = Math.max(legacyDrops, visibleSlots.length);
      const visibleCount = visibleSlots.length;
      const preWindowUnobserved = Math.max(0, totalDrops - visibleCount);
      const baseTs = finiteNumber(snapshot.ts);
      const ts = baseTs !== null && baseTs > 0 ? baseTs : t;

      // Archive only the unobserved pre-window count; no drops are fabricated.
      const archive = freshArchive(rows);
      archive.count = preWindowUnobserved;
      board.archive = archive;
      board.totalDrops = totalDrops;

      const firstSeq = totalDrops - visibleCount + 1;
      for (let i = 0; i < visibleCount; i++) {
        const slot = visibleSlots[i];
        appendSlot(board, slot, i === 0);
        const seq = firstSeq + i;
        board.drops.push({
          id: null,
          seq: seq,
          ts: ts,
          slot: slot,
          rows: rows,
          risk: risk,
          attr: 'migrated',
          sessionId: state.currentSession.id,
          stake: null,
          payout: null,
          mult: null,
          cur: null,
          balAfter: null,
          verifiedMoney: false
        });
      }
      board.lastDropTs = ts;
      board.attribution = 'migrated';

      let windowCounts = null;
      if (Array.isArray(snapshot.windowCounts)) {
        windowCounts = [];
        for (let i = 0; i <= rows; i++) {
          windowCounts.push(finiteIntNonNeg(snapshot.windowCounts[i]) || 0);
        }
      }

      const rawAlerts = Array.isArray(snapshot.alerts) ? snapshot.alerts
        : (Array.isArray(snapshot.alertLog) ? snapshot.alertLog : []);
      let alertsImported = 0;
      for (const raw of rawAlerts.slice(0, options.maxAnomalies)) {
        if (!isPlainObject(raw)) continue;
        const levelRaw = typeof raw.level === 'string' ? raw.level.trim().toLowerCase() : '';
        if (ALERT_LEVELS.indexOf(levelRaw) < 0) continue;
        const alertTs = finiteNumber(raw.ts);
        const dropNo = finiteIntNonNeg(raw.drop !== undefined ? raw.drop : raw.dropSeq);
        const p = finiteNumber(raw.p !== undefined ? raw.p : raw.pRaw);
        board.anomalies.push({
          id: 'a_mig_' + t.toString(36) + '_' + (++idCounter).toString(36),
          ts: alertTs !== null && alertTs >= 0 ? alertTs : ts,
          boardKey: key,
          rows: rows,
          risk: risk,
          dropSeq: dropNo !== null ? dropNo : totalDrops,
          windowSize: 50,
          level: levelRaw,
          pRaw: p,
          pAdjusted: p,
          observedRtp: null,
          netUnits: null,
          assumptions: 'Migrated from v1 overlay alert; historical retrospective observation only.',
          subsequent: { count: 0, after10: null, after25: null, after50: null }
        });
        alertsImported += 1;
      }
      if (board.anomalies.length > options.maxAnomalies) {
        board.anomalies = board.anomalies.slice(0, options.maxAnomalies);
      }

      board.migratedFromV1 = {
        legacyDrops: totalDrops,
        recentCount: visibleCount,
        windowCounts: windowCounts,
        threshold: threshold,
        alertsCount: alertsImported,
        preWindowUnobserved: preWindowUnobserved,
        migratedAt: t
      };

      state.health.lastActivityTs = t;
      state.updatedAt = t;
      persist();
      return {
        migrated: true,
        boardKey: key,
        rows: rows,
        risk: risk,
        dropsImported: visibleCount,
        legacyDrops: totalDrops,
        archivedPreWindow: preWindowUnobserved,
        alertsImported: alertsImported,
        attribution: 'migrated'
      };
    }

    // -------------------------------------------------------------------------
    // Read helpers
    // -------------------------------------------------------------------------

    function getHealthStatus(nowArg) {
      const t = typeof nowArg === 'number' && Number.isFinite(nowArg) ? nowArg : nowMs();
      const health = state.health;
      if (!health.connected) return 'disconnected';
      const stalled = health.stalledThresholdMs > 0 ? health.stalledThresholdMs : options.stalledThresholdMs;
      const liveWindow = Math.max(1000, Math.floor(stalled / 2));
      if (health.lastGapTs !== null && health.lastGapTs !== undefined) {
        const sinceGap = t - health.lastGapTs;
        const recentGap = sinceGap >= 0 && sinceGap <= stalled;
        const afterDrop = health.lastDropTs === null || health.lastGapTs >= health.lastDropTs;
        if (recentGap && afterDrop) return 'gap-detected';
      }
      if (health.lastDropTs === null || health.lastDropTs === undefined) return 'listening';
      const elapsed = t - health.lastDropTs;
      if (elapsed <= liveWindow) return 'live';
      if (elapsed <= stalled) return 'idle';
      return 'stalled';
    }

    function getState() {
      return {
        version: SCHEMA_VERSION,
        createdAt: state.createdAt,
        updatedAt: state.updatedAt,
        activeBoard: cloneActiveBoard(state.activeBoard),
        boards: (function () {
          const out = {};
          for (const key of allBoardKeys()) {
            out[key] = cloneBoard(state.boards[key]);
            out[key].lifetime = lifetimeSummary(state.boards[key]);
          }
          return out;
        })(),
        bankroll: (function () {
          const out = {};
          for (const cur of Object.keys(state.bankroll)) {
            out[cur] = cloneLedger(state.bankroll[cur]);
            out[cur].reconciliation = reconcileInternal(state.bankroll[cur]);
            out[cur].warnings = evaluateWarningsInternal(cur);
          }
          return out;
        })(),
        currentSession: cloneSession(state.currentSession),
        sessions: state.sessions.map(cloneSession),
        health: cloneHealth(state.health, options.stalledThresholdMs),
        seenRoundIds: state.seenRoundIds.slice()
      };
    }

    function getBoard(boardKey) {
      const parsed = parseBoardKey(boardKey);
      if (!parsed) return null;
      const board = state.boards[boardKey];
      if (!board) return null;
      const out = cloneBoard(board);
      out.lifetime = lifetimeSummary(board);
      return out;
    }

    function getBoardLifetime(boardKey) {
      const parsed = parseBoardKey(boardKey);
      if (!parsed) return null;
      const board = state.boards[boardKey];
      if (!board) return null;
      return lifetimeSummary(board);
    }

    function listBoards() {
      const out = [];
      for (const key of allBoardKeys()) {
        const board = state.boards[key];
        out.push({
          key: key,
          rows: board.rows,
          risk: board.risk,
          totalDrops: board.totalDrops,
          retainedDrops: board.drops.length,
          archivedDrops: board.archive.count,
          attribution: board.attribution,
          lastDropTs: board.lastDropTs,
          gaps: board.gaps,
          anomalyCount: board.anomalies.length,
          lifetime: lifetimeSummary(board)
        });
      }
      return out;
    }

    function getBankroll(currency) {
      const cur = normalizeCurrency(currency);
      if (!cur) return null;
      const ledger = state.bankroll[cur];
      if (!ledger) return null;
      const out = cloneLedger(ledger);
      out.reconciliation = reconcileInternal(ledger);
      out.warnings = evaluateWarningsInternal(cur);
      return out;
    }

    function getCurrencies() {
      return Object.keys(state.bankroll);
    }

    function reconcileCurrency(currency) {
      const cur = normalizeCurrency(currency);
      if (!cur) return { status: 'unverified', expectedBalance: null, observedBalance: null, discrepancy: null };
      return reconcileInternal(state.bankroll[cur]);
    }

    function evaluateWarnings(currency) {
      const cur = normalizeCurrency(currency);
      if (!cur) return [];
      return evaluateWarningsInternal(cur);
    }

    function getHealth() {
      const out = cloneHealth(state.health, options.stalledThresholdMs);
      out.status = getHealthStatus();
      return out;
    }

    function getCurrentSession() {
      return cloneSession(state.currentSession);
    }

    function getSessions() {
      return state.sessions.map(cloneSession);
    }

    function getActiveBoard() {
      return cloneActiveBoard(state.activeBoard);
    }

    function setConnected(flag) {
      state.health.connected = !!flag;
      const t = nowMs();
      state.health.lastActivityTs = t;
      state.updatedAt = t;
      persist();
      return getHealthStatus(t);
    }

    function getLastPersistError() {
      return lastPersistError;
    }

    function destroy() {
      if (instance) instance._destroyed = true;
    }

    function setStorage(nextStorage) {
      storage = resolveStorage(nextStorage);
      loadFromStorage();
      return instance;
    }

    function setMath(mathLib) {
      explicitMath = mathLib && typeof mathLib.board === 'function' ? mathLib : null;
      profileCache.clear();
      return instance;
    }

    function reload() {
      loadFromStorage();
      return instance;
    }

    function getOptions() {
      return {
        storageKey: options.storageKey,
        maxDropsMemory: options.maxDropsMemory,
        maxDropsPersisted: options.maxDropsPersisted,
        maxAnomalies: options.maxAnomalies,
        maxSeenMemory: options.maxSeenMemory,
        maxSeenPersisted: options.maxSeenPersisted,
        maxSessions: options.maxSessions,
        maxExternalAdjustments: options.maxExternalAdjustments,
        stalledThresholdMs: options.stalledThresholdMs
      };
    }

    // Initialize.
    loadFromStorage();

    instance = {
      recordDrop: recordDrop,
      recordGap: recordGap,
      recordBalanceSnapshot: recordBalanceSnapshot,
      recordExternalAdjustment: recordExternalAdjustment,
      setBankrollLimits: setBankrollLimits,
      setOperatorStartingBalance: setOperatorStartingBalance,
      setActiveBoard: setActiveBoard,
      startNewSession: startNewSession,
      resetBoard: resetBoard,
      deleteAll: deleteAll,
      exportJson: exportJson,
      importJson: importJson,
      migrateFromLegacyDom: migrateFromLegacyDom,
      getHealthStatus: getHealthStatus,
      getState: getState,
      getBoard: getBoard,
      getDrought(key) { return state.boards[key] ? drought(state.boards[key]) : null; },
      getBoardLifetime: getBoardLifetime,
      listBoards: listBoards,
      getBankroll: getBankroll,
      getCurrencies: getCurrencies,
      reconcileCurrency: reconcileCurrency,
      evaluateWarnings: evaluateWarnings,
      getHealth: getHealth,
      getCurrentSession: getCurrentSession,
      getSessions: getSessions,
      getActiveBoard: getActiveBoard,
      setConnected: setConnected,
      getLastPersistError: getLastPersistError,
      setStorage: setStorage,
      setMath: setMath,
      reload: reload,
      getOptions: getOptions,
      normalizeCurrency: normalizeCurrency,
      boardKey: boardKeyOf,
      parseBoardKey: parseBoardKey,
      allBoardKeys: allBoardKeys,
      flush,
      previewCounts,
      tailSlots(key,n) { return state.boards[key].drops.slice(-n).map(d=>d.slot); },
      destroy: destroy
    };
    return instance;
  }

  const API_METHODS = [
    'recordDrop', 'recordGap', 'recordBalanceSnapshot', 'recordExternalAdjustment',
    'setBankrollLimits', 'setOperatorStartingBalance', 'setActiveBoard',
    'startNewSession', 'resetBoard', 'deleteAll', 'exportJson', 'importJson',
    'migrateFromLegacyDom', 'getHealthStatus', 'getState', 'getBoard',
    'getBoardLifetime', 'listBoards', 'getBankroll', 'getCurrencies',
    'reconcileCurrency', 'evaluateWarnings', 'getHealth', 'getCurrentSession',
    'getSessions', 'getActiveBoard', 'setConnected', 'getLastPersistError',
    'setStorage', 'setMath', 'reload', 'getOptions', 'normalizeCurrency',
    'boardKey', 'parseBoardKey', 'allBoardKeys', 'destroy'
  ];

  let activeStore = createStore({});

  const api = {
    create: createStore,
    configure: function (config) {
      activeStore = createStore(config);
      return api;
    },
    normalizeCurrency: normalizeCurrency,
    boardKey: boardKeyOf,
    parseBoardKey: parseBoardKey,
    allBoardKeys: allBoardKeys,
    SCHEMA_VERSION: SCHEMA_VERSION,
    STORAGE_KEY: STORAGE_KEY,
    ALL_ROWS: ALL_ROWS,
    ALL_RISKS: ALL_RISKS,
    WINDOWS: WINDOWS,
    BASE_PUBLISHED_RTP: BASE_PUBLISHED_RTP,
    CURRENCY_ID_MAP: CURRENCY_ID_MAP
  };

  for (const name of API_METHODS) {
    if (name === 'normalizeCurrency' || name === 'boardKey' || name === 'parseBoardKey' || name === 'allBoardKeys') {
      continue;
    }
    api[name] = (function (methodName) {
      return function () {
        const fn = activeStore[methodName];
        return fn.apply(activeStore, arguments);
      };
    })(name);
  }

  return api;
})();
