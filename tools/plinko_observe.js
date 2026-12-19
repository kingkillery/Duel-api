// Observe only completed Plinko HTTP results. Never inspect request bodies,
// headers, cookies, or accounts. Default mode projects strictly slot/rows/risk.
// Extended mode adds allowlisted monetary fields (exact decimal wire), bounded
// duplicate suppression, passive config GET projection, and request contexts.
function observePlinko(onDrop, onGap, checkPage, options) {
  'use strict';
  const onPage = checkPage ?? defaultPageCheck;
  const opts = options && typeof options === 'object' ? options : {};
  const extended = opts.extended === true;
  const getContext = extended && typeof opts.getContext === 'function' ? opts.getContext : null;
  const hasContext = !!getContext;
  const storeDedup = extended && opts.storeDedup === true;
  const onDuplicate = extended && typeof opts.onDuplicate === 'function' ? opts.onDuplicate : null;
  const configEnabled = extended && opts.onConfig !== false;
  const onConfig = extended && typeof opts.onConfig === 'function' ? opts.onConfig : null;
  const GAP = Symbol('unreadable');
  const INVALID = Symbol('invalid field');
  const originalFetch = window.fetch;
  const xhr = window.XMLHttpRequest?.prototype;
  const originalOpen = xhr?.open;
  const originalSend = xhr?.send;
  const requests = new WeakMap();
  const listeners = window.AbortController && new window.AbortController();
  const pending = [];
  const stats = { emittedDrops: 0, gaps: 0, duplicates: 0 };
  const seenRoundIds = new Set();
  const seenRoundOrder = [];
  const MAX_PENDING = 512;
  const MAX_SEEN_ROUNDS = 2048;
  const MAX_PASSIVE_PENDING = 16;
  const CLONE_TIMEOUT_MS = 10000;
  const DECIMALS = 18;
  const SCALE = 10n ** 18n;
  const MAX_DECIMAL_TEXT = 80;
  const RISKS = ['low', 'medium', 'high'];
  const CURRENCY_BY_ID = {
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
  };
  let active = true;
  let generation = 0;
  let passivePending = 0;

  function duel(url) {
    return (url.origin === 'https://duel.com' || url.origin === 'https://www.duel.com') &&
      !url.username && !url.password;
  }

  function defaultPageCheck() {
    try {
      const href = window.location?.href;
      if (typeof href !== 'string' || !href) return false;
      const page = new URL(href);
      return page.protocol === 'https:' && duel(page) &&
        /^\/(?:[^/]+\/)*plinko\/?$/.test(page.pathname);
    } catch (_) {
      return false;
    }
  }

  function safePage() {
    try {
      return !!onPage();
    } catch (_) {
      return false;
    }
  }

  function urlFromInput(input) {
    try {
      let raw = null;
      if (typeof input === 'string') {
        raw = input;
      } else if (input && typeof input === 'object') {
        if (typeof input.url === 'string') raw = input.url;
        else if (typeof input.href === 'string') raw = input.href;
      }
      if (typeof raw !== 'string' || !raw || raw.length > 4096) return null;
      const base = window.location?.href;
      if (typeof base !== 'string' || !base) return null;
      const url = new URL(raw, base);
      if (url.protocol !== 'https:') return null;
      return { url, raw };
    } catch (_) {
      return null;
    }
  }

  function exactDuelPath(input, pathname) {
    const parsed = urlFromInput(input);
    if (!parsed) return false;
    const { url, raw } = parsed;
    if (!duel(url) || url.pathname !== pathname) return false;
    if (url.search || url.hash) return false;
    if (raw.indexOf('?') !== -1 || raw.indexOf('#') !== -1) return false;
    return true;
  }

  function endpoint(input) {
    return exactDuelPath(input, '/api/v2/games/plinko/bet');
  }

  function configEndpoint(input) {
    return exactDuelPath(input, '/api/v2/games/plinko/config');
  }

  function responseMatchesRoute(route, rawUrl) {
    if (!rawUrl) return true;
    if (route === 'bet') return endpoint(rawUrl);
    if (route === 'config') return configEndpoint(rawUrl);
    return false;
  }

  function classify(method, input) {
    if (!active || typeof method !== 'string') return null;
    const upper = method.toUpperCase();
    if (upper === 'POST') {
      return endpoint(input) && safePage() ? 'bet' : null;
    }
    if (!configEnabled || upper !== 'GET' || !safePage()) return null;
    try {
      if (configEndpoint(input)) return 'config';
    } catch (_) { /* Leave nonstandard inputs alone. */ }
    return null;
  }

  function fetchMethod(input, init) {
    try {
      if (init && typeof init === 'object' && init.method !== undefined) return init.method;
      if (input && typeof input === 'object' && typeof input.method === 'string') return input.method;
    } catch (_) { /* Leave nonstandard inputs alone. */ }
    return 'GET';
  }

  function normalizeRisk(value) {
    if (Number.isInteger(value) && value >= 1 && value <= 3) return RISKS[value - 1];
    if (typeof value === 'string' && RISKS.includes(value.toLowerCase())) {
      return value.toLowerCase();
    }
    return INVALID;
  }

  function isRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value);
  }

  // Some responses nest the round. Conflicting copies are a gap, not a guess.
  function field(data, key, normalize) {
    let result = null;
    for (const source of [data, data.round]) {
      if (!isRecord(source) || !Object.hasOwn(source, key)) continue;
      if (source[key] == null && key !== 'final_slot') continue;
      const value = normalize(source[key]);
      if (value === INVALID || (result !== null && result !== value)) return INVALID;
      result = value;
    }
    return result;
  }

  function canonicalDecimal(units) {
    const negative = units < 0n;
    const abs = negative ? -units : units;
    const whole = abs / SCALE;
    const frac = (abs % SCALE).toString().padStart(DECIMALS, '0').replace(/0+$/, '');
    const body = frac ? whole.toString() + '.' + frac : whole.toString();
    return negative ? '-' + body : body;
  }

  // Parse numeric or canonical decimal string into exact 18-decimal BigInt units.
  // Rejects malformed values and values requiring more than 18 decimal places.
  function decimalFromValue(value, options) {
    const allowNegative = !!(options && options.allowNegative);
    const positive = !!(options && options.positive);
    let text;
    let negative = false;
    let fromNumber = false;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return null;
      negative = value < 0;
      if (negative && !allowNegative) return null;
      text = String(Math.abs(value));
      fromNumber = true;
    } else if (typeof value === 'string') {
      if (!value || value.length > MAX_DECIMAL_TEXT) return null;
      if (value.charCodeAt(0) === 45) {
        if (!allowNegative) return null;
        negative = true;
        text = value.slice(1);
      } else if (value.charCodeAt(0) === 43) {
        return null;
      } else {
        text = value;
      }
      if (!text || text.length > MAX_DECIMAL_TEXT) return null;
    } else {
      return null;
    }
    const match = /^(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
    if (!match) return null;
    const fracPart = match[2] || '';
    const expText = match[3];
    const exp = expText ? Number(expText) : 0;
    if (!Number.isSafeInteger(exp) || Math.abs(exp) > 40) return null;
    let mantissa;
    try {
      mantissa = BigInt(match[1] + fracPart);
    } catch (_) {
      return null;
    }
    const shift = exp - fracPart.length + DECIMALS;
    if (Math.abs(shift) > 60) return null;
    let absUnits;
    if (shift >= 0) {
      if (mantissa.toString().length + shift > 64) return null;
      absUnits = mantissa * (10n ** BigInt(shift));
    } else {
      const divisor = 10n ** BigInt(-shift);
      if (mantissa % divisor !== 0n) return null;
      absUnits = mantissa / divisor;
    }
    if (positive && absUnits === 0n) return null;
    const units = negative && absUnits !== 0n ? -absUnits : absUnits;
    const canonical = canonicalDecimal(units);
    let wire;
    if (fromNumber) {
      wire = value === 0 ? 0 : value;
    } else {
      const numeric = Number(canonical);
      if (Number.isFinite(numeric) && String(numeric) === canonical) wire = numeric;
      else wire = canonical;
    }
    return { units, wire, canonical };
  }

  function jsonNumberToken(token) {
    const numeric = Number(token);
    if (!Number.isFinite(numeric)) return token;
    const tokenParsed = decimalFromValue(token, { allowNegative: true });
    if (!tokenParsed) return token;
    const numericParsed = decimalFromValue(numeric, { allowNegative: true });
    if (numericParsed && numericParsed.units === tokenParsed.units) return numeric;
    return tokenParsed.canonical;
  }

  // Parse response JSON while preserving raw numeric literals whose precision
  // would be lost through IEEE-754 Number conversion (kept as exact strings).
  function parseJsonExact(text) {
    if (typeof text !== 'string' || !text) throw new SyntaxError('invalid json');
    let i = 0;
    const len = text.length;
    function fail() { throw new SyntaxError('invalid json'); }
    function ws() {
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c === 32 || c === 10 || c === 13 || c === 9) i += 1;
        else break;
      }
    }
    function parseString() {
      i += 1;
      let out = '';
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c === 34) {
          i += 1;
          return out;
        }
        if (c === 92) {
          i += 1;
          if (i >= len) fail();
          const esc = text[i++];
          if (esc === '"') out += '"';
          else if (esc === '\\') out += '\\';
          else if (esc === '/') out += '/';
          else if (esc === 'b') out += '\b';
          else if (esc === 'f') out += '\f';
          else if (esc === 'n') out += '\n';
          else if (esc === 'r') out += '\r';
          else if (esc === 't') out += '\t';
          else if (esc === 'u') {
            const hex = text.slice(i, i + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail();
            out += String.fromCharCode(parseInt(hex, 16));
            i += 4;
          } else {
            fail();
          }
          continue;
        }
        if (c < 0x20) fail();
        out += text[i];
        i += 1;
      }
      return fail();
    }
    function isDigit(ch) {
      return ch >= '0' && ch <= '9';
    }
    function parseNumber() {
      const start = i;
      if (text[i] === '-') i += 1;
      if (text[i] === '0') {
        i += 1;
      } else if (text[i] >= '1' && text[i] <= '9') {
        i += 1;
        while (i < len && isDigit(text[i])) i += 1;
      } else {
        fail();
      }
      if (text[i] === '.') {
        i += 1;
        if (!isDigit(text[i])) fail();
        while (i < len && isDigit(text[i])) i += 1;
      }
      if (text[i] === 'e' || text[i] === 'E') {
        i += 1;
        if (text[i] === '+' || text[i] === '-') i += 1;
        if (!isDigit(text[i])) fail();
        while (i < len && isDigit(text[i])) i += 1;
      }
      return jsonNumberToken(text.slice(start, i));
    }
    function parseArray() {
      i += 1;
      const out = [];
      ws();
      if (text[i] === ']') {
        i += 1;
        return out;
      }
      for (;;) {
        out.push(parseValue());
        ws();
        if (text[i] === ',') {
          i += 1;
          continue;
        }
        if (text[i] === ']') {
          i += 1;
          return out;
        }
        fail();
      }
    }
    function parseObject() {
      i += 1;
      const out = Object.create(null);
      ws();
      if (text[i] === '}') {
        i += 1;
        return out;
      }
      for (;;) {
        ws();
        if (text[i] !== '"') fail();
        const key = parseString();
        ws();
        if (text[i] !== ':') fail();
        i += 1;
        if (Object.hasOwn(out, key)) fail();
        out[key] = parseValue();
        ws();
        if (text[i] === ',') {
          i += 1;
          continue;
        }
        if (text[i] === '}') {
          i += 1;
          return out;
        }
        fail();
      }
    }
    function parseValue() {
      ws();
      if (i >= len) fail();
      const c = text[i];
      if (c === '"') return parseString();
      if (c === '{') return parseObject();
      if (c === '[') return parseArray();
      if (c === 't') {
        if (text.slice(i, i + 4) !== 'true') fail();
        i += 4;
        return true;
      }
      if (c === 'f') {
        if (text.slice(i, i + 5) !== 'false') fail();
        i += 5;
        return false;
      }
      if (c === 'n') {
        if (text.slice(i, i + 4) !== 'null') fail();
        i += 4;
        return null;
      }
      return parseNumber();
    }
    const value = parseValue();
    ws();
    if (i !== len) fail();
    return value;
  }

  function normalizeRoundId(value) {
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value) || value < 0) return INVALID;
      const text = String(value);
      return text.length <= 64 ? text : INVALID;
    }
    if (typeof value === 'string') {
      return /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : INVALID;
    }
    return INVALID;
  }

  function normalizeCurrency(value) {
    if (typeof value === 'number') {
      return Number.isInteger(value) && Object.hasOwn(CURRENCY_BY_ID, value)
        ? CURRENCY_BY_ID[value]
        : INVALID;
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return INVALID;
      if (/^\d+$/.test(trimmed)) {
        const id = Number(trimmed);
        return Number.isSafeInteger(id) && Object.hasOwn(CURRENCY_BY_ID, id)
          ? CURRENCY_BY_ID[id]
          : INVALID;
      }
      const upper = trimmed.toUpperCase();
      return /^[A-Z0-9]{2,10}$/.test(upper) ? upper : INVALID;
    }
    return INVALID;
  }

  function extractScalar(data, keys, normalize) {
    let found = false;
    let value = null;
    for (const key of keys) {
      for (const source of [data, data.round]) {
        if (!isRecord(source) || !Object.hasOwn(source, key)) continue;
        const raw = source[key];
        if (raw == null) continue;
        const normalized = normalize(raw);
        if (normalized === INVALID) return { present: true, valid: false, value: null };
        if (!found) {
          found = true;
          value = normalized;
        } else if (value !== normalized) {
          return { present: true, valid: false, value: null };
        }
      }
    }
    return found
      ? { present: true, valid: true, value }
      : { present: false, valid: true, value: null };
  }

  function extractDecimal(data, keys, opts) {
    let found = false;
    let value = null;
    for (const key of keys) {
      for (const source of [data, data.round]) {
        if (!isRecord(source) || !Object.hasOwn(source, key)) continue;
        const raw = source[key];
        if (raw == null) continue;
        // XHR responseType=json has erased the original numeric spelling.
        // Even an integer could have been rounded by one atom.
        const normalized = opts.predecoded && typeof raw === 'number'
          ? null : decimalFromValue(raw, opts);
        if (!normalized) return { present: true, valid: false, conflict: false, value: null };
        if (!found) {
          found = true;
          value = normalized;
        } else if (value.units !== normalized.units) {
          return { present: true, valid: false, conflict: true, value: null };
        } else if (typeof normalized.wire === 'string' && typeof value.wire === 'number') {
          value = normalized;
        }
      }
    }
    return found
      ? { present: true, valid: true, conflict: false, value }
      : { present: false, valid: true, conflict: false, value: null };
  }

  function approxMultMatches(stakeUnits, payoutUnits, multUnits) {
    if (stakeUnits <= 0n) return false;
    const expected = (stakeUnits * multUnits) / SCALE;
    const diff = payoutUnits >= expected ? payoutUnits - expected : expected - payoutUnits;
    const tolerance = expected / 1000000n + 1n;
    return diff <= tolerance;
  }

  function baseProject(payload) {
    if (!isRecord(payload)) return GAP;
    if (payload.success === false || (payload.success !== true && payload.error)) return null;
    if (payload.success !== true || !isRecord(payload.data)) return GAP;
    const data = payload.data;
    const slot = field(data, 'final_slot', v => Number.isInteger(v) && v >= 0 && v <= 16 ? v : INVALID);
    const rows = field(data, 'rows', v => Number.isInteger(v) && v >= 8 && v <= 16 ? v : INVALID);
    const risk = field(data, 'risk_level', normalizeRisk);
    if (slot == null || slot === INVALID || rows === INVALID || risk === INVALID ||
        (rows !== null && slot > rows)) return GAP;
    return { data, slot, rows, risk };
  }

  function project(payload, predecoded = false) {
    const base = baseProject(payload);
    if (base === GAP || base === null) return base;
    if (!extended) return { slot: base.slot, rows: base.rows, risk: base.risk };
    const { data, slot, rows, risk } = base;
    const roundIdRes = extractScalar(data, ['id', 'round_id'], normalizeRoundId);
    if (roundIdRes.present && !roundIdRes.valid) return GAP;
    const stakeRes = extractDecimal(data, ['amount_currency', 'stake'], { positive: true, predecoded });
    const payoutRes = extractDecimal(data, ['amount_won', 'payout'], { predecoded });
    const profitRes = extractDecimal(data, ['profit'], { allowNegative: true, predecoded });
    const multRes = extractDecimal(data, ['payout_multiplier', 'multiplier', 'mult'], {});
    const curRes = extractScalar(data, ['currency', 'balance_type', 'balance_type_name'], normalizeCurrency);
    const balRes = extractDecimal(data, ['balance_after'], { predecoded });
    const roundId = roundIdRes.valid ? roundIdRes.value : null;
    const stake = stakeRes.valid ? stakeRes.value : null;
    let payout = payoutRes.valid ? payoutRes.value : null;
    let mult = multRes.valid ? multRes.value : null;
    const cur = curRes.valid ? curRes.value : null;
    const balAfter = balRes.valid ? balRes.value : null;
    let invalidatePayout = false;
    if (!payoutRes.valid) {
      invalidatePayout = true;
      mult = null;
    }
    if (multRes.present && !multRes.valid) {
      mult = null;
      invalidatePayout = true;
    }
    if (profitRes.present && !profitRes.valid) invalidatePayout = true;
    if (stake && payout && profitRes.valid && profitRes.value) {
      if (payout.units - stake.units !== profitRes.value.units) {
        invalidatePayout = true;
      }
    }
    if (stake && payout && mult && !approxMultMatches(stake.units, payout.units, mult.units)) {
      invalidatePayout = true;
    }
    if (invalidatePayout) {
      payout = null;
      mult = null;
    }
    const verifiedMoney = !!(stake && payout && cur);
    return {
      slot,
      rows,
      risk,
      roundId,
      stake: stake ? stake.wire : null,
      payout: payout ? payout.wire : null,
      mult: mult ? mult.wire : null,
      cur,
      balAfter: balAfter ? balAfter.wire : null,
      verifiedMoney,
      ts: Date.now()
    };
  }

  function normalizeConfigArray(raw, rows) {
    if (!Array.isArray(raw) || raw.length !== rows + 1) return null;
    const out = [];
    for (const item of raw) {
      const parsed = decimalFromValue(item, {});
      if (!parsed || typeof parsed.wire !== 'number' || !Number.isFinite(parsed.wire)) return null;
      out.push(parsed.wire);
    }
    return out;
  }

  function addConfigTable(out, rowsValue, riskValue, raw) {
    const rows = typeof rowsValue === 'string' && /^\d+$/.test(rowsValue) ? Number(rowsValue) : rowsValue;
    if (!Number.isInteger(rows) || rows < 8 || rows > 16) return;
    if (typeof riskValue !== 'string') return;
    const risk = riskValue.toLowerCase();
    if (!RISKS.includes(risk)) return;
    const arr = normalizeConfigArray(raw, rows);
    if (!arr) return;
    const key = String(rows);
    if (!out[key]) out[key] = {};
    out[key][risk] = arr;
  }

  function projectRiskTables(raw) {
    if (!isRecord(raw) && !Array.isArray(raw)) return null;
    const out = {};
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (!isRecord(entry)) continue;
        const risk = normalizeRisk(entry.risk ?? entry.risk_level);
        if (risk === INVALID) continue;
        const arr = entry.multipliers ?? entry.payouts ?? entry.payout_table ?? entry.table ??
          entry.probabilities ?? entry.probability;
        addConfigTable(out, entry.rows, risk, arr);
      }
    } else {
      for (let rows = 8; rows <= 16; rows++) {
        const key = String(rows);
        if (!Object.hasOwn(raw, key)) continue;
        const rowEntry = raw[key];
        if (!isRecord(rowEntry)) continue;
        for (const riskKey of Object.keys(rowEntry)) {
          const risk = riskKey.toLowerCase();
          if (!RISKS.includes(risk)) continue;
          addConfigTable(out, rows, risk, rowEntry[riskKey]);
        }
      }
    }
    return Object.keys(out).length ? out : null;
  }

  function projectConfig(payload) {
    if (!isRecord(payload) || payload.success === false) return null;
    if (payload.success !== undefined && payload.success !== true) return null;
    const data = isRecord(payload.data) ? payload.data : payload;
    if (!isRecord(data)) return null;
    const source = isRecord(data.config) ? data.config : data;
    const payoutRaw = source.payout_tables ?? source.payoutTables ??
      data.payout_tables ?? data.payoutTables;
    const probRaw = source.probabilities ?? data.probabilities;
    const payoutTables = projectRiskTables(payoutRaw);
    const probabilities = projectRiskTables(probRaw);
    if (!payoutTables && !probabilities) return null;
    return {
      payoutTables: payoutTables || {},
      probabilities: probabilities || null
    };
  }

  function handleConfig(payload) {
    try {
      if (!active || !safePage()) return;
      const projected = projectConfig(payload);
      if (projected && onConfig) onConfig(projected);
    } catch (_) { /* Observer failures must not propagate to the page. */ }
  }

  function discardPending() {
    generation++;
    for (const entry of pending) window.clearTimeout?.(entry.timer);
    pending.length = 0;
  }

  function rememberRoundId(roundId) {
    if (seenRoundIds.has(roundId)) return true;
    seenRoundIds.add(roundId);
    seenRoundOrder.push(roundId);
    if (seenRoundOrder.length > MAX_SEEN_ROUNDS) {
      const oldest = seenRoundOrder.shift();
      seenRoundIds.delete(oldest);
    }
    return false;
  }

  function captureContext() {
    if (!hasContext) return undefined;
    try {
      return getContext();
    } catch (_) {
      return undefined;
    }
  }

  function emit(result, context) {
    try {
      if (!active || !result || !safePage()) return;
      if (result === GAP) {
        stats.gaps += 1;
        if (hasContext) onGap(undefined, context);
        else onGap();
        return;
      }
      if (extended && !storeDedup && typeof result.roundId === 'string') {
        if (rememberRoundId(result.roundId)) {
          stats.duplicates += 1;
          try {
            if (onDuplicate) onDuplicate(result.roundId);
          } catch (_) { /* Observer failures must not propagate. */ }
          return;
        }
      }
      stats.emittedDrops += 1;
      if (hasContext) onDrop(result, context);
      else onDrop(result);
    } catch (_) { /* Observer failures must not propagate to the page. */ }
  }

  // Reserve the response's position before decoding a fetch clone. XHR and
  // faster clones cannot overtake it. A stuck clone cannot stall the run forever.
  function drainReady() {
    while (pending[0]?.ready) {
      const ready = pending.shift();
      emit(ready.result, ready.context);
    }
  }

  function enqueue(result, context) {
    if (pending.length >= MAX_PENDING) {
      // Evict the oldest blocking entry as one gap, but keep the epoch alive
      // and flush any already-ready entries behind it in response order.
      const head = pending[0];
      if (head && !head.ready) {
        head.ready = true;
        head.result = GAP;
        window.clearTimeout?.(head.timer);
      }
      drainReady();
    }
    const entry = { ready: false, context };
    pending.push(entry);
    const epoch = generation;
    function finish(outcome) {
      if (!active || epoch !== generation || entry.ready) return;
      entry.ready = true;
      entry.result = outcome;
      window.clearTimeout?.(entry.timer);
      drainReady();
    }
    if (result && typeof result.then === 'function') {
      entry.timer = window.setTimeout?.(() => finish(GAP), CLONE_TIMEOUT_MS);
      result.then(finish, () => finish(GAP));
    } else {
      finish(result);
    }
  }

  function readFetchPayload(clone) {
    if (extended && typeof clone.text === 'function') {
      return clone.text().then(text => parseJsonExact(text));
    }
    return clone.json();
  }

  function observeResponse(response, epoch, context) {
    if (!active || epoch !== generation || !safePage() || !(response.status >= 200 && response.status < 300)) return;
    if (response.redirected || (response.url && !endpoint(response.url))) return;
    try {
      const clone = response.clone();
      const predecoded = extended && typeof clone.text !== 'function';
      enqueue(readFetchPayload(clone).then(payload => project(payload, predecoded)), context);
    } catch (_) {
      enqueue(GAP, context);
    }
  }

  function observePassiveResponse(response, epoch, route) {
    try {
      if (!active || epoch !== generation || !safePage() ||
          !(response.status >= 200 && response.status < 300)) return;
      if (response.redirected || (response.url && !responseMatchesRoute(route, response.url))) return;
    } catch (_) {
      return;
    }
    if (passivePending >= MAX_PASSIVE_PENDING) return;
    let decoded;
    try {
      decoded = readFetchPayload(response.clone());
    } catch (_) {
      return;
    }
    if (!decoded || typeof decoded.then !== 'function') return;
    passivePending += 1;
    decoded.then(payload => {
      passivePending = Math.max(0, passivePending - 1);
      if (!active || epoch !== generation || !safePage()) return;
      handleConfig(payload);
    }, () => {
      passivePending = Math.max(0, passivePending - 1);
    });
  }

  function wrappedFetch(input, init) {
    let route = null;
    const epoch = generation;
    let context;
    try {
      route = classify(fetchMethod(input, init), input);
      if (route === 'bet') context = captureContext();
    } catch (_) {
      route = null;
    }
    const promise = originalFetch.apply(this, arguments);
    try {
      if (route) {
        // Register before returning the original promise, so the page can still
        // consume the original immediately. Never wait on the clone here.
        if (route === 'bet') {
          promise.then(response => observeResponse(response, epoch, context)).catch(() => {});
        } else {
          promise.then(response => observePassiveResponse(response, epoch, route)).catch(() => {});
        }
      }
    } catch (_) { /* Leave nonstandard fetch inputs alone. */ }
    return promise;
  }

  function wrappedOpen(method, url) {
    const result = originalOpen.apply(this, arguments);
    try {
      requests.get(this)?.cleanup?.();
      requests.delete(this);
      const route = classify(method, url);
      if (route) requests.set(this, { epoch: generation, route, context: undefined });
    } catch (_) { /* Leave nonstandard XHR inputs alone. */ }
    return result;
  }

  function parseXhrText(text) {
    return extended ? parseJsonExact(text) : JSON.parse(text);
  }

  function readXhr(req) {
    if (req.responseType === 'json') return project(req.response, true);
    if (!req.responseType || req.responseType === 'text') return project(parseXhrText(req.responseText));
    return GAP;
  }

  function readPassiveXhr(req) {
    if (req.responseType === 'json') {
      handleConfig(req.response);
      return;
    }
    if (!req.responseType || req.responseType === 'text') {
      let payload;
      try {
        payload = parseJsonExact(req.responseText);
      } catch (_) {
        return;
      }
      handleConfig(payload);
    }
  }

  function wrappedSend() {
    const state = requests.get(this);
    if (!active || !state || state.epoch !== generation || state.cleanup || !safePage()) {
      return originalSend.apply(this, arguments);
    }
    const route = state.route || 'bet';
    if (route === 'bet' && hasContext) state.context = captureContext();
    const cleanup = () => {
      this.removeEventListener('load', load);
      this.removeEventListener('loadend', cleanup);
      if (requests.get(this) === state) requests.delete(this);
    };
    const load = () => {
      if (requests.get(this) !== state) return;
      cleanup();
      if (!active || state.epoch !== generation || !safePage()) return;
      try {
        if (!(this.status >= 200 && this.status < 300)) return;
        if (route === 'bet') {
          if (this.responseURL && !endpoint(this.responseURL)) return;
          enqueue(readXhr(this), state.context);
        } else if (route === 'config') {
          if (this.responseURL && !responseMatchesRoute(route, this.responseURL)) return;
          readPassiveXhr(this);
        }
      } catch (_) {
        if (route === 'bet') enqueue(GAP, state.context);
      }
    };
    state.cleanup = cleanup;
    const options = listeners ? { signal: listeners.signal } : undefined;
    try {
      this.addEventListener('load', load, options);
      this.addEventListener('loadend', cleanup, options);
    } catch (_) {
      cleanup();
    }
    try {
      return originalSend.apply(this, arguments);
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  function stop() {
    if (!active) return;
    active = false;
    discardPending();
    listeners?.abort();
    // Do not overwrite any later wrappers installed by the page.
    if (window.fetch === wrappedFetch) window.fetch = originalFetch;
    if (xhr?.open === wrappedOpen) xhr.open = originalOpen;
    if (xhr?.send === wrappedSend) xhr.send = originalSend;
  }

  function getStats() {
    let connected = false;
    try {
      if (active) {
        const fetchInstalled = typeof originalFetch === 'function';
        const xhrInstalled = !!(xhr && typeof originalOpen === 'function' && typeof originalSend === 'function');
        const fetchIntact = !fetchInstalled || window.fetch === wrappedFetch;
        const currentXhr = window.XMLHttpRequest?.prototype;
        const xhrIntact = !xhrInstalled ||
          (currentXhr === xhr && currentXhr.open === wrappedOpen && currentXhr.send === wrappedSend);
        connected = (fetchInstalled || xhrInstalled) && fetchIntact && xhrIntact;
      }
    } catch (_) {
      connected = false;
    }
    return {
      active,
      pendingCount: pending.length,
      emittedDrops: stats.emittedDrops,
      gaps: stats.gaps,
      duplicates: stats.duplicates,
      connected
    };
  }

  stop.discardPending = discardPending;
  stop.getStats = getStats;
  try {
    if (typeof originalFetch === 'function') window.fetch = wrappedFetch;
    if (typeof originalOpen === 'function' && typeof originalSend === 'function') {
      xhr.open = wrappedOpen;
      xhr.send = wrappedSend;
    }
    if (window.fetch !== wrappedFetch && xhr?.send !== wrappedSend) throw new Error('No observer available');
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
};
