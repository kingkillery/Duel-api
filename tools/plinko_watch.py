"""Observe future Plinko drops in the operator's browser through IX Bridge.

``overlay`` shows a passive, locally persisted tracker in an existing Duel Plinko tab.
It needs no ``install``, polling, or file. Rerun it after a reload; use
``overlay-remove`` to detach it. Neither mode places bets.

The separate legacy ``install`` hook queues Plinko responses and WebSocket
messages. ``poll`` drains the queue once; ``watch`` saves drops as JSONL for
``plinko_slots.py``:

    py -3.13 tools/plinko_watch.py install
    py -3.13 tools/plinko_watch.py watch --out .cache/plinko-drops.jsonl
    py -3.13 plinko_slots.py .cache/plinko-drops.jsonl --rows 12 \\
        --config .cache/plinko-config.json --risk medium

The hook lives in the page, so it is lost on navigation; re-run ``install``
after reloading the page. A hook can only see bets made after it is installed.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from ix_bridge import DEFAULT_LANE, DEFAULT_SESSION, BridgeError, command

import plinko_slots

HOOK_JS = r"""
(() => {
  if (window.__duelPlinkoHooked) return "already-hooked";
  window.__duelPlinkoHooked = true;
  window.__duelPlinko = window.__duelPlinko || [];
  const wanted = (u) => typeof u === "string" && /\/games\/plinko\/bet/.test(u);
  const record = (url, body) => {
    try {
      window.__duelPlinko.push({ url: String(url), body: body, at: Date.now() });
      if (window.__duelPlinko.length > 500) {
        window.__duelPlinko.splice(0, window.__duelPlinko.length - 500);
      }
    } catch (e) {}
  };
  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__duelPlinkoUrl = url;
    return open.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (body) {
    if (wanted(this.__duelPlinkoUrl)) {
      this.addEventListener("load", () => {
        let parsed = this.responseText;
        try { parsed = JSON.parse(parsed); } catch (e) {}
        record(this.__duelPlinkoUrl, parsed);
      });
    }
    return send.call(this, body);
  };
  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const response = await originalFetch.apply(this, args);
    try {
      const url = typeof args[0] === "string" ? args[0] : (args[0] && args[0].url) || "";
      if (wanted(url)) {
        response.clone().text().then((text) => {
          let parsed = text;
          try { parsed = JSON.parse(text); } catch (e) {}
          record(url, parsed);
        });
      }
    } catch (e) {}
    return response;
  };
  const OriginalWebSocket = window.WebSocket;
  if (OriginalWebSocket) {
    window.WebSocket = function (...args) {
      const socket = new OriginalWebSocket(...args);
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string" && /final_slot|plinko/.test(event.data)) {
          record("ws:" + args[0], event.data);
        }
      });
      return socket;
    };
    window.WebSocket.prototype = OriginalWebSocket.prototype;
  }
  return "hooked";
})()
"""

DRAIN_JS = "return JSON.stringify((window.__duelPlinko || []).splice(0));"

# Only these tracker states may appear in CLI output.
OVERLAY_LEVELS = frozenset(
    {"waiting", "insufficient_data", "normal", "watch", "rare", "extreme"}
)
# Match the final path segment, including localized game routes.
_DUEL_PLINKO_PATH = re.compile(r"^/(?:[^/]+/)*plinko/?$")
# The UI needs all four modules in its lexical scope, in dependency order.
_OVERLAY_JS = (
    "plinko_math.js",
    "plinko_dwell.js",
    "plinko_models.js",
    "plinko_model_view.js",
    "plinko_model_panel.js",
    "plinko_stop.js",
    "plinko_store.js",
    "plinko_observe.js",
    "plinko_overlay.js",
)

# IX prepends const args, so strict mode needs its own function body.
_OVERLAY_START = r"""return (() => {
  "use strict";
  function isPlinkoPage() {
    try {
      const loc = new URL(window.location.href);
      return loc.protocol === "https:" &&
        (loc.hostname === "duel.com" || loc.hostname === "www.duel.com") &&
        (loc.port === "" || loc.port === "443") &&
        !loc.username && !loc.password &&
        /^\/(?:[^/]+\/)*plinko\/?$/.test(loc.pathname);
    } catch {
      return false;
    }
  }
  try {
    if (!isPlinkoPage()) return { installed: false, removed: false };"""

# Do not send exception messages or page stacks back through the bridge.
_OVERLAY_END = """  } catch {
    return { installed: false, removed: false };
  }
})();"""

# Allowlist status fields in the page before they cross the bridge.
_OVERLAY_STATUS_FILTER_JS = r"""function __duelSafeOverlayStatus(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { installed: false };
  }
  const has = (key) => Object.prototype.hasOwnProperty.call(raw, key);
  if (!has("installed") || raw.installed !== true) {
    return { installed: false };
  }
  const out = { installed: true };
  const setInt = (key, low, high) => {
    if (!has(key)) return;
    const value = raw[key];
    out[key] = typeof value === "number" && Number.isSafeInteger(value) &&
      value >= low && value <= high ? value : null;
  };
  const setEnum = (key, allowed) => {
    if (!has(key)) return;
    const value = raw[key];
    out[key] = typeof value === "string" && allowed.includes(value) ? value : null;
  };
  const setBool = (key) => {
    if (!has(key)) return;
    const value = raw[key];
    out[key] = typeof value === "boolean" ? value : null;
  };
  setInt("drops", 0, Number.MAX_SAFE_INTEGER);
  setInt("rows", 8, 16);
  setEnum("risk", ["low", "medium", "high"]);
  if (has("threshold")) {
    const value = raw.threshold;
    out.threshold = typeof value === "number" &&
      (value === 0.01 || value === 0.001 || value === 0.0001) ? value : null;
  }
  if (has("p")) {
    const value = raw.p;
    out.p = typeof value === "number" && Number.isFinite(value) &&
      value >= 0 && value <= 1 ? value : null;
  }
  setEnum("level", ["waiting", "insufficient_data", "normal", "watch", "rare", "extreme"]);
  setInt("version", 1, 100);
  setInt("boardsTracked", 0, 27);
  setInt("sessionDrops", 0, Number.MAX_SAFE_INTEGER);
  setInt("lifetimeDrops", 0, Number.MAX_SAFE_INTEGER);
  setInt("gaps", 0, Number.MAX_SAFE_INTEGER);
  setEnum("health", ["listening", "live", "idle", "stalled", "gap-detected", "disconnected"]);
  setEnum("bankrollWarning", ["none", "approaching", "exceeded"]);
  setBool("expanded");
  setBool("migratedV1");
  return out;
}"""

# Read-only status query; never installs or mutates the tracker.
_OVERLAY_STATUS_JS = (
    "const __duelStatusRaw = window.__duelPlinkoOverlay ? "
    "window.__duelPlinkoOverlay.status() : { installed: false };\n"
    "return __duelSafeOverlayStatus(__duelStatusRaw);"
)

_SLOT_KEYS = ("final_slot", "bucket_index", "bucketIndex", "slot")
_STAKE_KEYS = ("amount", "stake", "bet")
_PAYOUT_KEYS = ("amount_won", "payout", "paid")
_MULT_KEYS = ("multiplier", "mult")


class WatchError(RuntimeError):
    """The page could not be hooked, or its recorded drops could not be read."""


def _coerce(value: object) -> float | None:
    """Accept a real number or a numeric string; a bool is never a number."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        try:
            return float(value.strip())
        except ValueError:
            return None
    return None


def _find(node: object, keys: tuple[str, ...], depth: int = 0) -> float | None:
    if depth > 6:
        return None
    if isinstance(node, dict):
        for key in keys:
            number = _coerce(node.get(key))
            if number is not None:
                return number
        for value in node.values():
            found = _find(value, keys, depth + 1)
            if found is not None:
                return found
    elif isinstance(node, list):
        for value in node[:50]:
            found = _find(value, keys, depth + 1)
            if found is not None:
                return found
    return None


def extract(entry: object) -> plinko_slots.Drop | None:
    """Turn one recorded payload into a drop, or ``None`` when it names no slot."""
    body = entry.get("body") if isinstance(entry, dict) and "body" in entry else entry
    if isinstance(body, str):
        try:
            body = json.loads(body)
        except json.JSONDecodeError:
            return None
    slot = _find(body, _SLOT_KEYS)
    if slot is None or not float(slot).is_integer() or not 0 <= int(slot) <= 64:
        return None

    stake = _find(body, _STAKE_KEYS)
    payout = _find(body, _PAYOUT_KEYS)
    multiplier = _find(body, _MULT_KEYS)
    if payout is None and multiplier is not None and stake is not None:
        payout = stake * multiplier

    won: bool | None = None
    if payout is not None and stake is not None:
        won = payout > stake
    elif multiplier is not None:
        won = multiplier > 1.0
    return plinko_slots.Drop(slot=int(slot), stake=stake, payout=payout, won=won)


def _value(response: dict) -> str:
    data = response.get("data") if isinstance(response, dict) else None
    if not isinstance(data, dict) or data.get("success") is False:
        raise WatchError("bridge command failed")
    value = data.get("value")
    if not isinstance(value, str):
        raise WatchError("bridge returned no value")
    return value


def is_duel_plinko_url(url: object) -> bool:
    """True only for an https Duel origin on a path ending in ``/plinko``."""
    if not isinstance(url, str) or not url:
        return False
    try:
        parts = urlsplit(url)
        host = (parts.hostname or "").lower()
        port = parts.port
    except ValueError:
        return False
    if parts.scheme.lower() != "https":
        return False
    if "@" in parts.netloc:
        return False
    if host not in ("duel.com", "www.duel.com"):
        return False
    if port not in (None, 443):
        return False
    return _DUEL_PLINKO_PATH.match(parts.path) is not None


def _normalize_tab_id(tab_id: object) -> int | None:
    """Limit tab IDs to positive signed 32-bit integers before routing."""
    if isinstance(tab_id, str):
        text = tab_id.strip()
        if not re.fullmatch(r"[0-9]{1,10}", text):
            return None
        tab_id = int(text)
    return tab_id if type(tab_id) is int and 0 < tab_id < 2**31 else None


def _tab_id(tab: dict) -> int | None:
    """Accept the tab list's two ID spellings, never an active-tab sentinel."""
    return _normalize_tab_id(tab.get("tabId", tab.get("id")))


def _owned_by_other_session(tab: dict, session: str | None) -> bool:
    """Exclude tabs with a foreign or malformed session owner."""
    owner = tab.get("session")
    if owner is None:
        return False
    if not isinstance(owner, str):
        return True
    owner = owner.strip()
    return bool(owner) and owner != session


def _overlay_command(
    action: str, args: dict, *, lane: str, session: str | None
) -> dict:
    """Keep transport errors and malformed replies out of overlay diagnostics."""
    try:
        response = command(action, args, lane=lane, session=session)
    except (BridgeError, OSError, ValueError, RecursionError):
        raise WatchError("bridge request failed") from None
    data = response.get("data") if isinstance(response, dict) else None
    if not isinstance(data, dict) or data.get("success") is not True:
        raise WatchError(f"bridge {action} failed")
    return data


def list_tabs(
    *, lane: str = DEFAULT_LANE, session: str | None = DEFAULT_SESSION
) -> list[dict]:
    """Read the requested lane's tab list without claiming any tabs."""
    data = _overlay_command("list_tabs", {}, lane=lane, session=session)
    tabs = data.get("tabs")
    if not isinstance(tabs, list):
        raise WatchError("bridge did not return a tab list")
    return tabs


def select_duel_tab(
    tabs: object,
    tab_id: object = None,
    *,
    session: str | None = DEFAULT_SESSION,
) -> int:
    """Pick the single Duel Plinko tab, or the explicitly requested valid one."""
    if not isinstance(tabs, (list, tuple)):
        raise WatchError("bridge did not return a tab list")
    wanted: int | None = None
    if tab_id is not None:
        wanted = _normalize_tab_id(tab_id)
        if wanted is None:
            raise WatchError("invalid tab id")
    matches: list[int] = []
    for tab in tabs:
        if not isinstance(tab, dict):
            continue
        candidate = _tab_id(tab)
        if candidate is None:
            continue
        if _owned_by_other_session(tab, session):
            continue
        if not is_duel_plinko_url(tab.get("url")):
            continue
        if wanted is not None and candidate != wanted:
            continue
        matches.append(candidate)
    if not matches:
        if wanted is not None:
            raise WatchError("no matching Duel Plinko tab for the requested tab id")
        raise WatchError("no Duel Plinko tab is open")
    if len(matches) > 1:
        ids = ", ".join(str(value) for value in sorted(set(matches)))
        raise WatchError(
            f"multiple Duel Plinko tabs match ({ids}); rerun with --tab-id ID"
        )
    return matches[0]


def _execute_script(
    tab_id: int, code: str, *, lane: str, session: str | None
) -> object:
    """Execute in the selected tab and reject mismatched reply metadata."""
    args = {"code": code, "mode": "script", "tabId": tab_id, "includeLogs": False}
    data = _overlay_command("browser_execute", args, lane=lane, session=session)
    tab = data.get("tab")
    if "tab" in data and (not isinstance(tab, dict) or _tab_id(tab) != tab_id):
        raise WatchError("bridge executed in an unexpected tab")
    if "tabId" in data and _normalize_tab_id(data["tabId"]) != tab_id:
        raise WatchError("bridge executed in an unexpected tab")
    if "value" in data:
        value = data["value"]
    elif "result" in data:
        value = data["result"]
    else:
        raise WatchError("bridge returned no result")
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except (ValueError, RecursionError):
            raise WatchError("bridge returned an unreadable result") from None
    return value


_V2_INT_FIELDS = {
    "version": (1, 100),
    "boardsTracked": (0, 27),
    "sessionDrops": (0, 2**53 - 1),
    "lifetimeDrops": (0, 2**53 - 1),
    "gaps": (0, 2**53 - 1),
}
_V2_ENUM_FIELDS = {
    "health": frozenset(
        {"listening", "live", "idle", "stalled", "gap-detected", "disconnected"}
    ),
    "bankrollWarning": frozenset({"none", "approaching", "exceeded"}),
}
_V2_BOOL_FIELDS = ("expanded", "migratedV1")


def _bounded_int(value: object, low: int, high: int) -> int | None:
    """Accept only a real int (never a bool) inside ``low..high`` inclusive."""
    if type(value) is not int or not low <= value <= high:
        return None
    return value


def _bounded_probability(value: object) -> int | float | None:
    if type(value) in (int, float) and 0 <= value <= 1:
        return value
    return None


def _safe_overlay_status(value: object) -> dict:
    """Allow only known labels and bounded tracker numbers into CLI output."""
    if not isinstance(value, dict) or value.get("installed") is not True:
        raise WatchError("overlay did not report installed")
    risk = value.get("risk")
    threshold = value.get("threshold")
    level = value.get("level")
    status = {
        "installed": True,
        "drops": _bounded_int(value.get("drops"), 0, 2**53 - 1),
        "rows": _bounded_int(value.get("rows"), 8, 16),
        "risk": risk if risk in ("low", "medium", "high") else None,
        "threshold": threshold if threshold in (0.01, 0.001, 0.0001) else None,
        "p": _bounded_probability(value.get("p")),
        "level": level if isinstance(level, str) and level in OVERLAY_LEVELS else None,
    }
    for key, (low, high) in _V2_INT_FIELDS.items():
        if key in value:
            status[key] = _bounded_int(value.get(key), low, high)
    for key, allowed in _V2_ENUM_FIELDS.items():
        if key in value:
            raw = value.get(key)
            status[key] = raw if isinstance(raw, str) and raw in allowed else None
    for key in _V2_BOOL_FIELDS:
        if key in value:
            raw = value.get(key)
            status[key] = raw if type(raw) is bool else None
    return status


def overlay_source(base_dir: Path | None = None) -> str:
    """Compose the browser_execute script body for the passive overlay."""
    directory = (
        Path(base_dir) if base_dir is not None else Path(__file__).resolve().parent
    )
    try:
        snippets = [
            (directory / name).read_text(encoding="utf-8").strip()
            for name in _OVERLAY_JS
        ]
    except (OSError, UnicodeError):
        raise WatchError("overlay assets are unavailable") from None
    if not all(snippets):
        raise WatchError("overlay assets are unavailable")
    status = (
        f"{_OVERLAY_STATUS_FILTER_JS}\n"
        "const __duelStatusRaw = window.__duelPlinkoOverlay.status();\n"
        "return __duelSafeOverlayStatus(__duelStatusRaw);"
    )
    return "\n".join((_OVERLAY_START, *snippets, status, _OVERLAY_END))


def overlay_remove_source() -> str:
    """Compose the browser_execute script body that detaches the overlay."""
    remove = """const overlay = window.__duelPlinkoOverlay;
if (overlay !== undefined) overlay.destroy();
if (window.__duelPlinkoOverlay !== undefined) return { installed: false, removed: false };
return { removed: true };"""
    return f"{_OVERLAY_START}\n{remove}\n{_OVERLAY_END}"


def overlay_status_source() -> str:
    """Compose the read-only script body for querying tracker status."""
    body = f"{_OVERLAY_STATUS_FILTER_JS}\n{_OVERLAY_STATUS_JS}"
    return f"{_OVERLAY_START}\n{body}\n{_OVERLAY_END}"


def install(*, lane: str = DEFAULT_LANE, session: str | None = DEFAULT_SESSION) -> str:
    return _value(
        command(
            "browser_execute",
            {"code": HOOK_JS, "mode": "expression"},
            lane=lane,
            session=session,
        )
    )


def drain(*, lane: str = DEFAULT_LANE, session: str | None = DEFAULT_SESSION) -> list[object]:
    raw = _value(
        command(
            "browser_execute",
            {"code": DRAIN_JS, "mode": "script"},
            lane=lane,
            session=session,
        )
    )
    try:
        entries = json.loads(raw)
    except json.JSONDecodeError:
        raise WatchError("page returned unreadable drops") from None
    return entries if isinstance(entries, list) else [entries]


def overlay(
    tab_id: object = None,
    *,
    lane: str = DEFAULT_LANE,
    session: str | None = DEFAULT_SESSION,
) -> dict:
    """Install the in-tab tracker and return its sanitized status only."""
    tabs = list_tabs(lane=lane, session=session)
    target = select_duel_tab(tabs, tab_id, session=session)
    source = overlay_source()
    result = _execute_script(target, source, lane=lane, session=session)
    summary = {"tabId": target}
    summary.update(_safe_overlay_status(result))
    return summary


def overlay_status(
    tab_id: object = None,
    *,
    lane: str = DEFAULT_LANE,
    session: str | None = DEFAULT_SESSION,
) -> dict:
    """Read the tracker status without installing or mutating anything."""
    tabs = list_tabs(lane=lane, session=session)
    target = select_duel_tab(tabs, tab_id, session=session)
    result = _execute_script(
        target, overlay_status_source(), lane=lane, session=session
    )
    if isinstance(result, dict) and result.get("installed") is False:
        return {"tabId": target, "installed": False}
    summary = {"tabId": target}
    summary.update(_safe_overlay_status(result))
    return summary


def overlay_remove(
    tab_id: object = None,
    *,
    lane: str = DEFAULT_LANE,
    session: str | None = DEFAULT_SESSION,
) -> dict:
    """Detach the tracker without touching the legacy queue."""
    tabs = list_tabs(lane=lane, session=session)
    target = select_duel_tab(tabs, tab_id, session=session)
    result = _execute_script(
        target, overlay_remove_source(), lane=lane, session=session
    )
    if result is not True and not (
        isinstance(result, dict) and result.get("removed") is True
    ):
        raise WatchError("overlay did not confirm removal")
    return {"tabId": target, "removed": True}


_STREAK_COMMANDS = frozenset(
    {"streak-log", "streak-status", "streak-stop", "streak-delete", "streak-time", "study-start"}
)
_STREAK_MAX = 50000

_STREAK_FILTER_JS = r"""function __duelWatchSafeStreakStatus(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { installed: false, removed: false };
  }
  const has = (key) => Object.prototype.hasOwnProperty.call(raw, key);
  if (!has("running") || typeof raw.running !== "boolean") {
    return { installed: false, removed: false };
  }
  const out = { running: raw.running };
  for (const key of ["logged", "current", "longest"]) {
    const value = raw[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) ||
        value < 0 || value > 50000) {
      return { installed: false, removed: false };
    }
    out[key] = value;
  }
  if (out.current > out.longest || out.longest > out.logged) {
    return { installed: false, removed: false };
  }
  for (const key of ["removed", "deleted", "paused", "saved", "study"]) {
    if (has(key)) out[key] = typeof raw[key] === "boolean" ? raw[key] : null;
  }
  return out;
}"""



_DWELL_FILTER_JS = r"""
const tracker = window.__duelPlinkoStreak;
if (tracker?.__duelStreakOwn !== true || typeof tracker.dwell !== 'function') return null;
const sample = tracker.dwell(options);
const number = x => Number.isFinite(x) && Math.abs(x) <= 1200000000 ? x : null;
const cur = sample.current;
return {
  timed:number(sample.timed), band:number(sample.band), ageMs:number(sample.ageMs),
  visits:number(sample.visits), matched:number(sample.matched), medianMs:number(sample.medianMs),
  current:cur ? {band:number(cur.band), net:number(cur.net), ageMs:number(cur.ageMs),
    drops:number(cur.drops), partial:cur.partial === true} : null,
  outcomes:[10,25,50].map((k,i) => {
    const row = sample.outcomes[i];
    return {k,n:number(row.n),positive:number(row.positive),meanNet:number(row.meanNet),
      meanRolling:number(row.meanRolling)};
  })
};
"""


def streak_source(
    command: str,
    base_dir: Path | None = None,
    *,
    band: int | None = None,
    age_ms: int | None = None,
) -> str:
    """Compose the optional v1 DOM-only streak logger body for one command."""
    if not isinstance(command, str) or command not in _STREAK_COMMANDS:
        raise WatchError("unknown streak command")
    if command == "streak-time":
        options = {}
        if band is not None:
            if type(band) is not int or not -50 <= band <= 51000:
                raise WatchError("net band must be a whole number from -50 to 51000")
            options["band"] = band
        if age_ms is not None:
            if type(age_ms) is not int or not 0 <= age_ms <= 1_200_000_000:
                raise WatchError("elapsed time outside retained history")
            options["ageMs"] = age_ms
        query = f"const options = {json.dumps(options)};\n{_DWELL_FILTER_JS}"
        return f"{_OVERLAY_START}\n{query}\n{_OVERLAY_END}"
    directory = (
        Path(base_dir) if base_dir is not None else Path(__file__).resolve().parent
    )
    try:
        body = (directory / "plinko_streak.js").read_text(encoding="utf-8").strip()
        dwell = (directory / "plinko_dwell.js").read_text(encoding="utf-8")
        if not body or not dwell.strip():
            raise WatchError("streak assets are unavailable")
        body = f"{dwell}\n{body}"
        if command in {"streak-log", "study-start"}:
            math = (directory / "plinko_math.js").read_text(encoding="utf-8")
            if not math.strip():
                raise WatchError("streak assets are unavailable")
            body = f"{math}\n{body}"
    except (OSError, UnicodeError):
        raise WatchError("streak assets are unavailable") from None
    dispatch = (
        f"const __duelWatchStreakRaw = __duelStreakRun({json.dumps(command)});\n"
        "return __duelWatchSafeStreakStatus(__duelWatchStreakRaw);"
    )
    return f"{_OVERLAY_START}\n{body}\n{_STREAK_FILTER_JS}\n{dispatch}\n{_OVERLAY_END}"


def _safe_dwell(value: object) -> dict:
    """Allow only the numerical comparison and bounded horizon rows through IX."""
    error = WatchError("no timing report; check the 16 High streak logger")

    def numbers(src: object, keys: str, nullable: tuple = ()) -> dict:
        if not isinstance(src, dict):
            raise error
        out = {}
        for key in keys.split():
            n = src.get(key)
            if n is None and key in nullable:
                out[key] = None
            elif type(n) in (int, float) and -1_200_000_000 <= n <= 1_200_000_000:
                if key in {"timed", "visits", "matched", "drops", "n", "positive", "k"}:
                    if type(n) is not int or not 0 <= n <= 10_000:
                        raise error
                elif key in {"ageMs", "medianMs"}:
                    if n < 0 or (key == "ageMs" and type(n) is not int):
                        raise error
                elif not -50 <= n <= 51_000 or (key == "band" and type(n) is not int):
                    raise error
                out[key] = n
            else:
                raise error
        return out

    if not isinstance(value, dict):
        raise error
    report = numbers(value, "timed band ageMs visits matched medianMs", ("band", "medianMs"))
    if not report["matched"] <= report["visits"] <= report["timed"]:
        raise error
    if bool(report["visits"]) != (report["medianMs"] is not None):
        raise error
    current = value.get("current")
    report["current"] = None
    if current is not None:
        report["current"] = numbers(current, "band net ageMs drops")
        if not 1 <= report["current"]["drops"] <= report["timed"] - 49:
            raise error
        if type(current.get("partial")) is not bool:
            raise error
        report["current"]["partial"] = current.get("partial") is True
    rows = value.get("outcomes")
    if not isinstance(rows, list) or len(rows) != 3:
        raise error
    report["outcomes"] = []
    available = report["matched"]
    for k, row in zip((10, 25, 50), rows, strict=True):
        result = numbers(row, "k n positive meanNet meanRolling", ("meanNet", "meanRolling"))
        if result["k"] != k or not 0 <= result["positive"] <= result["n"] <= available:
            raise error
        available = result["n"]
        if any((result[key] is not None) != bool(available) for key in ("meanNet", "meanRolling")):
            raise error
        report["outcomes"].append(result)
    return report


def _safe_streak_status(value: object) -> dict:
    """Allow only bounded numeric streak counters and boolean status fields."""
    if not isinstance(value, dict) or value.get("installed") is False:
        raise WatchError("streak logger is not available on this page")
    running = value.get("running")
    logged = _bounded_int(value.get("logged"), 0, _STREAK_MAX)
    current = _bounded_int(value.get("current"), 0, _STREAK_MAX)
    longest = _bounded_int(value.get("longest"), 0, _STREAK_MAX)
    if (
        type(running) is not bool
        or logged is None
        or current is None
        or longest is None
        or current > longest
        or longest > logged
    ):
        raise WatchError("streak logger returned invalid status")
    status = {
        "running": running,
        "logged": logged,
        "current": current,
        "longest": longest,
    }
    for key in ("removed", "deleted", "paused", "saved", "study"):
        if key in value:
            raw = value.get(key)
            status[key] = raw if type(raw) is bool else None
    return status


def study_source(command: str) -> str:
    """Arm the prospective prefix or evaluate a saved one inside its origin."""
    if command == "study-start":
        return streak_source(command)
    if command not in ("study-panel", "study-report", "stop-panel"):
        raise WatchError("unknown study command")
    directory = Path(__file__).resolve().parent
    try:
        if command == "stop-panel":
            stops = (directory / "plinko_stop.js").read_text(encoding="utf-8")
            return f"{_OVERLAY_START}\n{stops}\nreturn plinkoStop.mountLegacy();\n{_OVERLAY_END}"
        math = (directory / "plinko_math.js").read_text(encoding="utf-8")
        models = (directory / "plinko_models.js").read_text(encoding="utf-8")
        if command == "study-panel":
            dwell = (directory / "plinko_dwell.js").read_text(encoding="utf-8")
            view = (directory / "plinko_model_view.js").read_text(encoding="utf-8")
            panel = (directory / "plinko_model_panel.js").read_text(encoding="utf-8")
            return (
                f"{_OVERLAY_START}\n{math}\n{models}\n{dwell}\n{view}\n{panel}\n"
                f"return plinkoModelPanel.mountLegacy();\n{_OVERLAY_END}"
            )
    except (OSError, UnicodeError):
        raise WatchError("study assets are unavailable") from None
    # The evaluator constructs only fixed-size numerical aggregates. Never
    # return the storage snapshot, individual slots, or page-controlled fields.
    query = r"""
    const saved = JSON.parse(localStorage.getItem('duel_plinko_streak_v1'));
    if (saved?.v !== 1 || saved.study?.v !== 1) return null;
    return plinkoModels.evaluate(saved.study.log);
    """
    return f"{_OVERLAY_START}\n{math}\n{models}\n{query}\n{_OVERLAY_END}"


def _safe_study(value: object) -> dict:
    """Accept only internally consistent bounded scores, counts and chart points."""
    error = WatchError("no valid stored study; check study-start and the selected tab")
    if not isinstance(value, dict):
        raise error
    n = _bounded_int(value.get("n"), 0, 30_000)
    if n is None:
        raise error
    breaks = _bounded_int(value.get("breaks"), 0, max(0, n - 1))
    if breaks is None:
        raise error

    def vector(
        data: object, size: int, low: int, high: int, *, integer: bool = False
    ) -> list:
        """Validate one fixed-width numeric row before chart generation."""
        if not isinstance(data, list) or len(data) != size:
            raise error
        for x in data:
            if (
                type(x) not in (int, float)
                or not low <= x <= high
                or (integer and type(x) is not int)
            ):
                raise error
        return data

    counts = vector(value.get("counts"), 7, 0, n, integer=True)
    gain = vector(value.get("gain"), 5, -20 * n, 20 * n)
    loss = vector(value.get("loss"), 5, 0, 20)
    if (
        sum(counts) != n
        or gain[0]
        or any(
            abs((loss[0] - x) * n - g) > 1e-6 for x, g in zip(loss, gain, strict=True)
        )
    ):
        raise error
    trace = value.get("trace")
    if not isinstance(trace, list) or len(trace) != 1 + (n + 249) // 250:
        raise error
    for i, row in enumerate(trace):
        k = min(250 * i, n)
        vector(row, 6, -20 * k, 20 * k)
        if type(row[0]) is not int or row[0] != k or row[1] != 0:
            raise error
    if trace[-1][1:] != gain:
        raise error
    signals = value.get("signals")
    if not isinstance(signals, list) or len(signals) != 4:
        raise error
    for row in signals:
        vector(row, 2, 0, n, integer=True)
        if row[1] > row[0]:
            raise error
    if sum(row[0] for row in signals) > max(0, n - 50):
        raise error
    return {
        "n": n,
        "breaks": breaks,
        "counts": counts,
        "loss": loss,
        "gain": gain,
        "trace": trace,
        "signals": signals,
    }


def _study(args: argparse.Namespace, *, minimum: int = 0) -> dict:
    """Use the selected Plinko tab only; the HTML report is a local snapshot."""
    from plinko_model_chart import render, verdict

    tabs = list_tabs(lane=args.lane, session=args.session)
    tab = select_duel_tab(tabs, args.tab_id, session=args.session)
    raw = _execute_script(
        tab, study_source(args.cmd), lane=args.lane, session=args.session
    )
    if args.cmd in {"study-panel", "stop-panel"}:
        if not isinstance(raw, dict) or raw.get("mounted") is not True:
            if args.cmd == "stop-panel":
                raise WatchError("no compatible legacy tracker for manual stop alerts")
            raise WatchError("no running 16 High study or compatible tracker header")
        return {"tabId": tab, "mounted": True}
    if args.cmd == "study-start":
        status = _safe_streak_status(raw)
        if not all(status.get(k) is True for k in ("running", "saved", "study")):
            raise WatchError(
                "study not confirmed; requires a visible 16 High legacy tracker and storage"
            )
        return {"tabId": tab, **status}
    report = _safe_study(raw)
    if report["n"] < minimum:
        raise WatchError("study prefix shortened; report refresh stopped")
    output = ROOT / ".cache" / "plinko-models.html"
    try:
        output.parent.mkdir(exist_ok=True)
        output.write_text(render(report), encoding="utf-8")
    except OSError:
        raise WatchError("could not save the local comparison graph") from None
    return {
        "tabId": tab,
        "n": report["n"],
        "breaks": report["breaks"],
        "verdict": verdict(report),
        "chart": str(output),
    }


def _follow_study(args: argparse.Namespace) -> dict:
    """Refresh the graph until complete; never start, restart or drive a tab."""
    if args.cmd != "study-report" or args.tab_id is None:
        raise WatchError("--follow requires study-report and a specific --tab-id")
    started = changed = time.monotonic()
    result = _study(args)
    while result["n"] < 30_000:
        if time.monotonic() - started >= 21600 or time.monotonic() - changed >= 1800:
            return {**result, "refresh": "stopped at time or inactivity limit"}
        time.sleep(120)
        status = streak_status(args.tab_id, lane=args.lane, session=args.session)
        if not status["running"] or status.get("saved") is not True:
            raise WatchError(
                "logger stopped or storage interrupted; report refresh stopped"
            )
        previous = result["n"]
        result = _study(args, minimum=previous)
        if result["n"] > previous:
            changed = time.monotonic()
    return result


def _streak_run(
    command: str,
    tab_id: object = None,
    *,
    lane: str = DEFAULT_LANE,
    session: str | None = DEFAULT_SESSION,
) -> dict:
    tabs = list_tabs(lane=lane, session=session)
    target = select_duel_tab(tabs, tab_id, session=session)
    result = _execute_script(
        target, streak_source(command), lane=lane, session=session
    )
    summary = {"tabId": target}
    summary.update(_safe_streak_status(result))
    return summary


def streak_log(
    tab_id: object = None,
    *,
    lane: str = DEFAULT_LANE,
    session: str | None = DEFAULT_SESSION,
) -> dict:
    """Start the optional 16 High DOM logger, or report its current status."""
    return _streak_run("streak-log", tab_id, lane=lane, session=session)


def streak_status(
    tab_id: object = None,
    *,
    lane: str = DEFAULT_LANE,
    session: str | None = DEFAULT_SESSION,
) -> dict:
    """Read the v1 streak logger status without installing or mutating anything."""
    return _streak_run("streak-status", tab_id, lane=lane, session=session)


def streak_stop(
    tab_id: object = None,
    *,
    lane: str = DEFAULT_LANE,
    session: str | None = DEFAULT_SESSION,
) -> dict:
    """Detach the v1 streak logger without deleting its saved slots."""
    return _streak_run("streak-stop", tab_id, lane=lane, session=session)


def streak_delete(
    tab_id: object = None,
    *,
    confirm: bool = False,
    lane: str = DEFAULT_LANE,
    session: str | None = DEFAULT_SESSION,
) -> dict:
    """Detach the v1 streak logger and delete its separate localStorage key."""
    if confirm is not True:
        raise WatchError("streak-delete requires --confirm")
    summary = _streak_run("streak-delete", tab_id, lane=lane, session=session)
    if summary.get("deleted") is not True:
        raise WatchError("streak history was not deleted")
    return summary


def watch(
    out: Path,
    interval: float,
    duration: float | None,
    *,
    lane: str = DEFAULT_LANE,
    session: str | None = DEFAULT_SESSION,
) -> int:
    out.parent.mkdir(parents=True, exist_ok=True)
    seen: list[plinko_slots.Drop] = []
    started = time.monotonic()
    print(f"watching; appending drops to {out} (Ctrl-C to stop)", flush=True)
    try:
        while True:
            for entry in drain(lane=lane, session=session):
                drop = extract(entry)
                if drop is None:
                    continue
                with out.open("a", encoding="utf-8") as handle:
                    handle.write(
                        json.dumps(
                            {
                                "slot": drop.slot,
                                "stake": drop.stake,
                                "payout": drop.payout,
                                "won": drop.won,
                            }
                        )
                        + "\n"
                    )
                seen.append(drop)
                print(f"drop {len(seen)}: slot {drop.slot}", flush=True)
            if duration is not None and time.monotonic() - started >= duration:
                break
            time.sleep(interval)
    except KeyboardInterrupt:
        pass
    report = plinko_slots.summarise(seen)
    print(f"{len(seen)} drop(s) recorded to {out}", flush=True)
    if seen:
        print(plinko_slots.render(report), flush=True)
    return 0 if seen else 1


def _tab_id_arg(value: str) -> int:
    """Report a fixed usage error rather than echoing invalid input."""
    normalized = _normalize_tab_id(value)
    if normalized is None:
        raise argparse.ArgumentTypeError("tab id must be a positive integer")
    return normalized


def main(argv: list[str] | None = None) -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, OSError):
        pass
    parser = argparse.ArgumentParser(
        description="Observe Plinko drops in your browser. Neither mode places bets."
    )
    parser.add_argument("--lane", default=DEFAULT_LANE)
    parser.add_argument("--session", default=DEFAULT_SESSION)
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser(
        "install", help="start the legacy payload queue (lost on navigation)"
    )
    sub.add_parser("poll", help="drain the legacy queue once and print slots")
    p = sub.add_parser("watch", help="drain the legacy queue and append drops to JSONL")
    p.add_argument("--out", default=".cache/plinko-drops.jsonl")
    p.add_argument("--interval", type=float, default=2.0)
    p.add_argument(
        "--duration",
        type=float,
        default=None,
        help="seconds to watch (default: until Ctrl-C)",
    )
    for name, help_text in (
        (
            "overlay",
            "show the local-history Plinko tracker; no install or polling required",
        ),
        ("overlay-remove", "detach the tracker without touching the legacy queue"),
        (
            "overlay-status",
            "read the in-tab tracker status without installing or changing anything",
        ),
    ):
        p = sub.add_parser(name, help=help_text, description=help_text)
        p.add_argument(
            "--tab-id",
            type=_tab_id_arg,
            metavar="ID",
            help="numeric tab ID (required if multiple Duel Plinko tabs match)",
        )

    p = sub.add_parser("streak-time", help="compare 16 High rolling 50 net visits")
    p.add_argument("--tab-id", type=_tab_id_arg)
    p.add_argument("--band", type=int, help="signed net units, default current band")
    p.add_argument("--seconds", type=int, help="elapsed seconds at the comparison point")
    for name, help_text in (
        ("study-start", "start or resume passive collection of 30,000 new 16 High results"),
        ("study-panel", "add Models to an existing 16 High tracker without replacing it"),
        ("stop-panel", "add configurable manual stop alerts to the existing legacy tracker"),
        ("study-report", "graph the saved 16 High prospective model comparison"),
        (
            "streak-log",
            "start or report the optional 16 High DOM-only v1 streak logger",
        ),
        (
            "streak-status",
            "read the v1 streak logger status without installing or changing anything",
        ),
        (
            "streak-stop",
            "detach the v1 streak logger without deleting its saved slots",
        ),
    ):
        p = sub.add_parser(name, help=help_text, description=help_text)
        if name == "study-report":
            p.add_argument("--follow", action="store_true",
                           help="refresh every two minutes for up to six hours; requires --tab-id")
        p.add_argument(
            "--tab-id",
            type=_tab_id_arg,
            metavar="ID",
            help="numeric tab ID (required if multiple Duel Plinko tabs match)",
        )
    p = sub.add_parser(
        "streak-delete",
        help="detach the v1 streak logger and delete its saved slots",
    )
    p.add_argument(
        "--tab-id",
        type=_tab_id_arg,
        metavar="ID",
        help="numeric tab ID (required if multiple Duel Plinko tabs match)",
    )
    p.add_argument(
        "--confirm",
        action="store_true",
        help="confirm deletion of the duel_plinko_streak_v1 localStorage key",
    )

    args = parser.parse_args(argv)
    try:
        if args.cmd == "install":
            print(install(lane=args.lane, session=args.session))
            return 0
        if args.cmd == "poll":
            entries = drain(lane=args.lane, session=args.session)
            for entry in entries:
                drop = extract(entry)
                print(json.dumps({"drop": None if drop is None else drop.slot}))
            print(f"{len(entries)} recorded payload(s)")
            return 0
        if args.cmd == "overlay":
            summary = overlay(args.tab_id, lane=args.lane, session=args.session)
            print(json.dumps(summary, sort_keys=True))
            return 0
        if args.cmd == "overlay-status":
            summary = overlay_status(args.tab_id, lane=args.lane, session=args.session)
            print(json.dumps(summary, sort_keys=True))
            return 0
        if args.cmd == "overlay-remove":
            summary = overlay_remove(args.tab_id, lane=args.lane, session=args.session)
            print(json.dumps(summary, sort_keys=True))
            return 0
        if args.cmd in {"study-start", "study-panel", "study-report", "stop-panel"}:
            result = _follow_study(args) if getattr(args, "follow", False) else _study(args)
            print(json.dumps(result, sort_keys=True))
            return 0
        if args.cmd == "streak-time":
            ms = None if args.seconds is None else args.seconds * 1000
            source = streak_source("streak-time", band=args.band, age_ms=ms)
            tabs = list_tabs(lane=args.lane, session=args.session)
            tab = select_duel_tab(tabs, args.tab_id, session=args.session)
            raw = _execute_script(tab, source, lane=args.lane, session=args.session)
            print(json.dumps(_safe_dwell(raw), sort_keys=True))
            return 0
        if args.cmd == "streak-log":
            summary = streak_log(args.tab_id, lane=args.lane, session=args.session)
            print(json.dumps(summary, sort_keys=True))
            return 0
        if args.cmd == "streak-status":
            summary = streak_status(args.tab_id, lane=args.lane, session=args.session)
            print(json.dumps(summary, sort_keys=True))
            return 0
        if args.cmd == "streak-stop":
            summary = streak_stop(args.tab_id, lane=args.lane, session=args.session)
            print(json.dumps(summary, sort_keys=True))
            return 0
        if args.cmd == "streak-delete":
            summary = streak_delete(
                args.tab_id,
                confirm=args.confirm,
                lane=args.lane,
                session=args.session,
            )
            print(json.dumps(summary, sort_keys=True))
            return 0
        return watch(
            Path(args.out),
            args.interval,
            args.duration,
            lane=args.lane,
            session=args.session,
        )
    except WatchError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    except BridgeError:
        print("error: bridge request failed", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
