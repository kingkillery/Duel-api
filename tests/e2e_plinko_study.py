"""Offline Chromium acceptance for the prospective Plinko model study.

Audits only watch.study_source("study-start" | "study-report") through the
legacy DOM fixture, with an independent Python reference evaluator for the
persisted 16 High protocol. No live tab, bridge, network or game control.
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

from playwright.sync_api import BrowserContext, sync_playwright

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))
if str(HERE.parent / "tools") not in sys.path:
    sys.path.insert(0, str(HERE.parent / "tools"))

import plinko_watch as watch
from e2e_plinko_log import LegacyHarness, assert_num, ix

KEY = "duel_plinko_streak_v1"
REPORT_FIELDS = {"n", "breaks", "counts", "loss", "gain", "trace", "signals"}
ALLOWED_STORAGE_KEYS = {"v", "slots", "last", "clockLog", "lastTs", "study"}
FORBIDDEN_STORAGE_KEYS = {
    "stake",
    "payout",
    "balance",
    "token",
    "cookie",
    "account",
    "currency",
}
EMPTY_REPORT = {
    "n": 0,
    "breaks": 0,
    "counts": [0] * 7,
    "loss": [0] * 5,
    "gain": [0] * 5,
    "trace": [[0, 0, 0, 0, 0, 0]],
    "signals": [[0, 0] for _ in range(4)],
}


def _bucket_probabilities() -> list[float]:
    p = [0.0] * 7
    for slot in range(17):
        j = min(slot, 16 - slot, 6)
        p[j] += math.comb(16, slot) / (2**16)
    assert abs(sum(p) - 1.0) < 1e-12, p
    return p


P = _bucket_probabilities()


def bucket_of(slot: int) -> int:
    return min(slot, 16 - slot, 6)


def reference_eval(log: str) -> dict:
    """Independent Protocol 1 evaluator for the pure aggregate fields."""
    if any(ch not in "ABCDEFGHIJKLMNOPQabcdefghijklmnopq" for ch in log):
        raise ValueError("outside A-Qa-q")
    counts = [0] * 7
    learned = [0] * 7
    recent = [0] * 7
    window: list[int] = []
    totals = [0.0] * 5
    trace = [[0, 0.0, 0.0, 0.0, 0.0, 0.0]]
    events = 0
    nonlow_events = 0
    breaks = 0
    prior = 0
    p6 = P[6]
    for i, ch in enumerate(log):
        if i and ch.islower():
            breaks += 1
            learned = [0] * 7
            recent = [0] * 7
            window = []
            prior = 0
        slot = ord(ch.lower()) - ord("a")
        j = bucket_of(slot)
        base = P[j]
        shift = 0.0 if len(window) < 50 else (recent[6] / 50.0 - p6) / 4.0
        delta = shift if j == 6 else -shift * base / (1.0 - p6)
        probabilities = (
            base,
            (200.0 * base + learned[j]) / (200.0 + prior),
            (200.0 * base + recent[j]) / (200.0 + len(window)),
            base + delta,
            base - delta,
        )
        for m, q in enumerate(probabilities):
            totals[m] += math.log(q)
        if len(window) == 50:
            events += 1
            if j != 6:
                nonlow_events += 1
            old = window.pop(0)
            recent[bucket_of(old)] -= 1
        counts[j] += 1
        learned[j] += 1
        recent[j] += 1
        prior += 1
        window.append(slot)
        if (i + 1) % 250 == 0 or i + 1 == len(log):
            trace.append([i + 1] + [totals[m] - totals[0] for m in range(5)])
    gain = [totals[m] - totals[0] for m in range(5)]
    n = len(log)
    loss = [(-v / n if n else 0.0) for v in totals]
    return {
        "n": n,
        "breaks": breaks,
        "counts": counts,
        "loss": loss,
        "gain": gain,
        "trace": trace,
        "signals": [[0, 0] for _ in range(4)],
        "_events": events,
        "_nonlow": nonlow_events,
    }


def assert_report_shape(report: object) -> None:
    assert isinstance(report, dict), report
    assert set(report) == REPORT_FIELDS, sorted(report)
    n = report["n"]
    assert type(n) is int and 0 <= n <= 30000, report
    breaks = report["breaks"]
    assert type(breaks) is int and 0 <= breaks <= max(0, n - 1), report
    counts = report["counts"]
    assert isinstance(counts, list) and len(counts) == 7, counts
    assert all(type(x) is int and 0 <= x <= n for x in counts), counts
    assert sum(counts) == n, (n, counts)
    loss = report["loss"]
    gain = report["gain"]
    for label, vec in (("loss", loss), ("gain", gain)):
        assert isinstance(vec, list) and len(vec) == 5, (label, vec)
        assert all(
            type(x) in (int, float) and math.isfinite(x) for x in vec
        ), (label, vec)
    assert all(x >= 0 for x in loss), loss
    assert gain[0] == 0, gain
    for x, g in zip(loss, gain, strict=True):
        assert math.isclose((loss[0] - x) * n, g, rel_tol=1e-9, abs_tol=1e-7), (
            n,
            loss,
            gain,
        )
    trace = report["trace"]
    expected_rows = 1 + (n + 249) // 250
    assert isinstance(trace, list) and len(trace) == expected_rows, trace
    for i, row in enumerate(trace):
        assert isinstance(row, list) and len(row) == 6, row
        k = min(250 * i, n)
        assert type(row[0]) is int and row[0] == k, (i, k, row)
        assert row[1] == 0, row
        assert all(type(x) in (int, float) and math.isfinite(x) for x in row[1:]), row
    assert trace[-1][1:] == gain or all(
        math.isclose(a, b, rel_tol=1e-9, abs_tol=1e-7)
        for a, b in zip(trace[-1][1:], gain, strict=True)
    ), (trace[-1], gain)
    signals = report["signals"]
    assert isinstance(signals, list) and len(signals) == 4, signals
    for row in signals:
        assert isinstance(row, list) and len(row) == 2, row
        assert all(type(x) is int and 0 <= x <= n for x in row), row
        assert row[1] <= row[0], row
    assert sum(row[0] for row in signals) <= max(0, n - 50), signals
    if n == 0:
        assert report == EMPTY_REPORT, report


def assert_matches_reference(
    report: object, log: str, *, signals: list[list[int]] | None = None
) -> None:
    assert_report_shape(report)
    ref = reference_eval(log)
    assert report["n"] == ref["n"] == len(log), (report["n"], len(log))
    assert report["breaks"] == ref["breaks"], (report["breaks"], ref["breaks"])
    assert report["counts"] == ref["counts"], (report["counts"], ref["counts"])
    for label in ("loss", "gain"):
        for i, (actual, expected) in enumerate(zip(report[label], ref[label], strict=True)):
            assert_num(actual, expected, label=f"{label}[{i}]")
    assert len(report["trace"]) == len(ref["trace"]), (report["trace"], ref["trace"])
    for i, (row, expected_row) in enumerate(zip(report["trace"], ref["trace"], strict=True)):
        assert row[0] == expected_row[0], (i, row, expected_row)
        for m in range(5):
            assert_num(row[1 + m], expected_row[1 + m], label=f"trace[{i}][{m}]")
    if signals is not None:
        assert report["signals"] == signals, (report["signals"], signals)
    else:
        assert ref["_events"] == 0, "provide expected signals for 50+ sequences"
        assert report["signals"] == [[0, 0] for _ in range(4)], report["signals"]


def call_study(h: LegacyHarness, command: str) -> object:
    return h.page.evaluate(ix(watch.study_source(command)))


def start_study(h: LegacyHarness) -> dict:
    result = call_study(h, "study-start")
    assert isinstance(result, dict), result
    if result.get("installed") is False:
        assert result.get("removed") is False, result
        return result
    assert "running" in result and type(result["running"]) is bool, result
    for key, kind in (
        ("logged", int),
        ("current", int),
        ("longest", int),
    ):
        assert key in result and type(result[key]) is kind, result
    assert 0 <= result["current"] <= result["longest"] <= result["logged"] <= 50000, result
    return result


def assert_running_study(result: dict, *, saved: bool = True) -> None:
    assert result["running"] is True, result
    assert result.get("study") is True, result
    if saved:
        assert result.get("saved") is True, result


def report(h: LegacyHarness, *, required: bool = False) -> dict | None:
    result = call_study(h, "study-report")
    if result is None:
        assert not required, "expected a study report, got null"
        return None
    assert isinstance(result, dict), result
    if result.get("installed") is False and result.get("removed") is False:
        assert not required, f"study-report failed closed: {result}"
        return None
    assert_report_shape(result)
    return result


def storage(h: LegacyHarness) -> dict:
    data = h.storage()
    assert isinstance(data, dict), data
    assert set(data) <= ALLOWED_STORAGE_KEYS, set(data)
    assert not (set(data) & FORBIDDEN_STORAGE_KEYS), set(data)
    assert data.get("v") == 1, data
    return data


def stored_study_log(h: LegacyHarness, expected: str) -> None:
    data = storage(h)
    study = data.get("study")
    assert isinstance(study, dict), data
    assert set(study) == {"v", "log"}, study
    assert study["v"] == 1 and type(study["log"]) is str, study
    assert len(study["log"]) <= 30000, len(study["log"])
    assert study["log"] == expected, (len(study["log"]), len(expected), expected[-20:])
    assert not any(ch not in "ABCDEFGHIJKLMNOPQabcdefghijklmnopq" for ch in study["log"])


def raw_storage(h: LegacyHarness) -> str | None:
    return h.page.evaluate("localStorage.getItem('duel_plinko_streak_v1')")


def seed_storage(h: LegacyHarness, payload: object) -> str:
    text = payload if isinstance(payload, str) else json.dumps(payload, separators=(",", ":"))
    h.page.evaluate("([k, v]) => localStorage.setItem(k, v)", [KEY, text])
    return text


def scenario_study_start_flow(context: BrowserContext) -> None:
    """No backfill, idempotence, slot order, empty/small aggregates, no control."""
    for bad in ("study-bogus", "streak-log", "", None, 7, True):
        try:
            watch.study_source(bad)  # type: ignore[arg-type]
            raise AssertionError(f"invalid study command accepted: {bad!r}")
        except watch.WatchError:
            pass

    h = LegacyHarness(context)
    h.clear_storage()
    h.set_leaves([(3, 9), (2, 6), (1, 4)], drops=3)
    native = h.page.evaluate_handle(
        "[window.fetch, XMLHttpRequest.prototype.open,"
        " XMLHttpRequest.prototype.send, window.WebSocket]"
    )
    h.page.evaluate(
        """() => {
            window.__studyEvents = [];
            for (const type of ['click', 'pointerdown', 'keydown', 'submit']) {
                document.addEventListener(type, () => window.__studyEvents.push(type), true);
            }
        }"""
    )
    before_children = h.page.evaluate("window.__legacyBox.childElementCount")

    # Absent study: report returns null and does not install/mutate anything.
    assert call_study(h, "study-report") is None
    assert h.page.evaluate("typeof window.__duelPlinkoStreak") == "undefined"
    assert h.storage() is None
    assert h.page.evaluate("window.__legacyBoard.drops") == 3

    started = start_study(h)
    assert_running_study(started)
    assert (started["logged"], started["current"], started["longest"]) == (3, 3, 3), started
    stored_study_log(h, "")
    data = storage(h)
    assert data["slots"] == [4, 6, 9], data["slots"]
    assert data["last"] == 3, data
    empty = report(h, required=True)
    assert empty == EMPTY_REPORT, empty
    print("PASS study-start excludes preexisting leaves; empty report shape")

    # Idempotent reinjection: same handle, same status, same storage bytes.
    handle = h.page.evaluate_handle("window.__duelPlinkoStreak")
    raw_before = raw_storage(h)
    repeat = start_study(h)
    assert_running_study(repeat)
    assert (repeat["logged"], repeat["current"], repeat["longest"]) == (3, 3, 3), repeat
    assert h.page.evaluate("h => window.__duelPlinkoStreak === h", handle)
    assert raw_storage(h) == raw_before
    assert report(h, required=True) == EMPTY_REPORT
    assert h.page.evaluate("window.__legacyBox.childElementCount") == before_children

    # Only a newly observed leaf enters the study; first char is lowercase.
    h.add_leaf(4, 8)
    h.wait_logged(4)
    stored_study_log(h, "i")
    rep = report(h, required=True)
    assert_matches_reference(rep, "i")
    assert rep["n"] == 1 and rep["counts"] == [0, 0, 0, 0, 0, 0, 1], rep
    print("PASS no backfill and lowercase first study observation")

    # Bulk leaves are prepended newest-first in the DOM, but must be logged in
    # ascending drop-number order across all 17 slots.
    slots = [16, 0, 7, 1, 15, 2, 14, 3, 13, 4, 12, 5, 11, 6, 10, 9, 8]
    h.page.evaluate(
        "([start, slots]) => { for (let i = 0; i < slots.length; i++) window.__addLeaf(start + i, slots[i]); }",
        [5, slots],
    )
    h.wait_logged(21)
    expected_log = "i" + "".join(chr(65 + s) for s in slots)
    stored_study_log(h, expected_log)
    rep = report(h, required=True)
    assert_matches_reference(rep, expected_log)
    assert rep["n"] == 18 and rep["breaks"] == 0, rep
    assert rep["counts"] == [2, 2, 2, 2, 2, 2, 6], rep["counts"]

    # No game/network hooks, clicks, extra nodes, or state mutation.
    assert h.page.evaluate(
        "([fetch, open, send, ws]) => window.fetch === fetch &&"
        " XMLHttpRequest.prototype.open === open &&"
        " XMLHttpRequest.prototype.send === send && window.WebSocket === ws",
        native,
    )
    assert h.page.evaluate("window.__studyEvents") == []
    assert h.page.evaluate("window.__legacyBoard.drops") == 21
    assert h.page.evaluate("window.__legacyBox.childElementCount") == before_children + 18
    assert h.page.evaluate("document.querySelectorAll('button,input,form').length") == 0
    print("PASS exact slot order, idempotence, aggregate and output shape, no control")
    h.finish()


def scenario_gaps_and_resets(context: BrowserContext) -> None:
    """Gap and counter-reset boundaries lowercase the next slot and reset memory."""
    h = LegacyHarness(context)
    h.clear_storage()
    h.set_leaves([(5, 8)], drops=5)
    started = start_study(h)
    assert_running_study(started)
    assert started["logged"] == 1, started
    stored_study_log(h, "")

    # First observation after baseline, delivered via a counter gap.
    h.add_leaf(7, 0)
    h.wait_logged(2)
    stored_study_log(h, "a")
    rep = report(h, required=True)
    assert_matches_reference(rep, "a")
    assert rep["n"] == 1 and rep["breaks"] == 0 and rep["counts"][0] == 1, rep
    print("PASS first lowercase excluded from breaks even at a gap")

    h.add_leaf(8, 9)
    h.wait_logged(3)
    stored_study_log(h, "aJ")
    rep = report(h, required=True)
    assert_matches_reference(rep, "aJ")
    assert rep["breaks"] == 0, rep

    # Counter jump: new segment begins lowercase and increments breaks.
    h.add_leaf(10, 16)
    h.wait_logged(4)
    stored_study_log(h, "aJq")
    rep = report(h, required=True)
    assert_matches_reference(rep, "aJq")
    assert rep["breaks"] == 1 and rep["counts"] == [2, 0, 0, 0, 0, 0, 1], rep

    # Counter reset: boundary + newly displayed leaves become a new segment.
    h.set_leaves([(2, 8), (1, 4)], drops=2)
    h.wait_logged(6)
    stored_study_log(h, "aJqeI")
    rep = report(h, required=True)
    assert_matches_reference(rep, "aJqeI")
    assert rep["breaks"] == 2, rep
    assert rep["counts"] == [2, 0, 0, 0, 1, 0, 2], rep["counts"]
    print("PASS gap/reset boundaries, lowercase breaks, and segment memory resets")
    h.finish()


def scenario_existing_logger(context: BrowserContext) -> None:
    """study-start upgrades an already running streak logger without backfill."""
    h = LegacyHarness(context)
    h.clear_storage()
    h.set_leaves([(2, 6), (1, 4)], drops=2)
    first = h.call("streak-log")
    assert first["running"] is True and first["logged"] == 2, first
    assert "study" not in storage(h)
    assert call_study(h, "study-report") is None
    h.add_leaf(3, 8)
    h.wait_logged(3)
    assert call_study(h, "study-report") is None

    handle = h.page.evaluate_handle("window.__duelPlinkoStreak")
    started = start_study(h)
    assert_running_study(started)
    assert (started["logged"], started["current"], started["longest"]) == (3, 3, 3), started
    assert h.page.evaluate("h => window.__duelPlinkoStreak === h", handle)
    stored_study_log(h, "")
    assert report(h, required=True) == EMPTY_REPORT

    h.add_leaf(4, 9)
    h.wait_logged(4)
    stored_study_log(h, "j")
    assert_matches_reference(report(h, required=True), "j")
    print("PASS study-start upgrades existing logger and excludes visible leaves")
    h.finish()


def scenario_restart_reload(context: BrowserContext) -> None:
    """Stop/restart and reload preserve the baseline and saved study prefix."""
    h = LegacyHarness(context)
    h.clear_storage()
    h.set_leaves([(2, 8), (1, 7)], drops=2)
    assert_running_study(start_study(h))
    h.add_leaf(3, 6)
    h.wait_logged(3)
    stored_study_log(h, "g")
    assert_matches_reference(report(h, required=True), "g")

    stopped = h.call("streak-stop")
    assert stopped["running"] is False and stopped["removed"] is True, stopped
    stored_study_log(h, "g")
    # Leaves arriving while detached are visible baseline on restart.
    h.add_leaf(4, 8)
    h.add_leaf(5, 5)
    restarted = start_study(h)
    assert_running_study(restarted)
    assert (restarted["logged"], restarted["current"], restarted["longest"]) == (
        3,
        0,
        3,
    ), restarted
    stored_study_log(h, "g")
    assert_matches_reference(report(h, required=True), "g")

    h.add_leaf(6, 9)
    h.wait_logged(4)
    stored_study_log(h, "gj")
    rep = report(h, required=True)
    assert_matches_reference(rep, "gj")
    assert rep["n"] == 2 and rep["breaks"] == 1, rep
    print("PASS stop/restart preserves baseline without backfilling visible leaves")

    h.page.reload(wait_until="load")
    h.setup_page()
    h.set_leaves([(6, 9), (5, 5)], drops=6)
    reloaded = start_study(h)
    assert_running_study(reloaded)
    assert (reloaded["logged"], reloaded["current"], reloaded["longest"]) == (
        4,
        0,
        3,
    ), reloaded
    stored_study_log(h, "gj")
    assert_matches_reference(report(h, required=True), "gj")
    reloaded_raw = raw_storage(h)
    # Reinjection on reload is also idempotent.
    reloaded_handle = h.page.evaluate_handle("window.__duelPlinkoStreak")
    again = start_study(h)
    assert_running_study(again)
    assert h.page.evaluate("h => window.__duelPlinkoStreak === h", reloaded_handle)
    assert raw_storage(h) == reloaded_raw

    h.add_leaf(7, 0)
    h.wait_logged(5)
    stored_study_log(h, "gja")
    rep = report(h, required=True)
    assert_matches_reference(rep, "gja")
    assert rep["breaks"] == 2 and rep["counts"] == [1, 0, 0, 0, 0, 0, 2], rep
    print("PASS reload preserves saved study prefix and starts baseline at next segment")
    h.finish()


def scenario_report_reference(context: BrowserContext) -> None:
    """Persisted evaluation: break window resets, thresholds, trace spacing."""
    h = LegacyHarness(context)
    h.clear_storage()

    # 260 observations across 3 segments (two lowercase breaks; first
    # lowercase is excluded). Windows after 50 previous are all center weight.
    long_log = "i" + "J" * 54 + "k" + "J" * 52 + "k" + "J" * 151
    assert len(long_log) == 260 and long_log.count("k") == 2
    seed_storage(
        h,
        {"v": 1, "slots": [], "last": None, "study": {"v": 1, "log": long_log}},
    )
    raw = raw_storage(h)
    rep = report(h, required=True)
    assert_matches_reference(rep, long_log, signals=[[0, 0], [0, 0], [0, 0], [110, 0]])
    assert rep["n"] == 260 and rep["breaks"] == 2, rep
    assert [row[0] for row in rep["trace"]] == [0, 250, 260], rep["trace"]
    assert h.page.evaluate("typeof window.__duelPlinkoStreak") == "undefined"
    assert raw_storage(h) == raw
    print("PASS persisted report evaluates breaks, trace spacing, Extreme signals")

    # Normal at the 51st drop because prior 50 include a high-weight hit;
    # then Extreme; final observed non-low bucket increments signals[row][1].
    signal_log = "B" + "J" * 52 + "F"
    assert len(signal_log) == 54
    seed_storage(
        h,
        {"v": 1, "slots": [], "last": None, "study": {"v": 1, "log": signal_log}},
    )
    raw = raw_storage(h)
    rep = report(h, required=True)
    assert_matches_reference(
        rep, signal_log, signals=[[1, 0], [0, 0], [0, 0], [3, 1]]
    )
    assert raw_storage(h) == raw
    assert h.page.evaluate("typeof window.__duelPlinkoStreak") == "undefined"
    print("PASS Normal/Extreme threshold rows and non-low signal counting")
    h.finish()


def scenario_missing_invalid(context: BrowserContext) -> None:
    """Missing host/logger, wrong board, foreign handle, corrupt/invalid data."""
    h = LegacyHarness(context)
    h.clear_storage()

    # Missing host: study-start fails closed, installs nothing, report stays null.
    h.page.evaluate("document.getElementById('duel-plinko-tracker-host').remove()")
    missing = start_study(h)
    assert missing["running"] is False and missing.get("study") is not True, missing
    assert h.page.evaluate("typeof window.__duelPlinkoStreak") == "undefined"
    assert h.storage() is None
    assert call_study(h, "study-report") is None
    print("PASS missing host fails closed without installing or storing")

    # Wrong board configuration fails closed too.
    h.setup_page()
    h.page.evaluate("window.__legacyBoard.rows = 12; window.__legacyBoard.risk = 'low';")
    h.set_leaves([(2, 8), (1, 7)], drops=2)
    wrong = start_study(h)
    assert wrong["running"] is False and wrong.get("study") is not True, wrong
    assert h.page.evaluate("typeof window.__duelPlinkoStreak") == "undefined"
    assert h.storage() is None
    assert call_study(h, "study-report") is None
    print("PASS wrong board fails closed")

    # Foreign handle is never overwritten or adopted.
    h.setup_page()
    h.page.evaluate("window.__duelPlinkoStreak = Object.freeze({foreign: true});")
    foreign = start_study(h)
    assert foreign.get("running") is not True and foreign.get("study") is not True, foreign
    assert h.page.evaluate("window.__duelPlinkoStreak.foreign") is True
    assert h.storage() is None
    assert call_study(h, "study-report") is None
    h.page.evaluate("delete window.__duelPlinkoStreak")
    print("PASS foreign logger handle fails closed")

    # Corrupt JSON snapshot is protected and never overwritten.
    corrupt = "{bad"
    raw = seed_storage(h, corrupt)
    bad_report = call_study(h, "study-report")
    assert not (isinstance(bad_report, dict) and set(bad_report) == REPORT_FIELDS), bad_report
    bad_start = start_study(h)
    assert bad_start.get("running") is not True and bad_start.get("study") is not True, bad_start
    assert raw_storage(h) == raw and raw_storage(h) == corrupt
    assert h.page.evaluate("typeof window.__duelPlinkoStreak") == "undefined"
    print("PASS unreadable snapshot protects storage and fails closed")

    # Invalid study payloads: bad character, oversize, missing study field.
    for label, payload in (
        ("bad-char", {"v": 1, "slots": [], "last": None, "study": {"v": 1, "log": "AZ"}}),
        ("oversize", {"v": 1, "slots": [], "last": None, "study": {"v": 1, "log": "A" * 30001}}),
        ("study-version", {"v": 1, "slots": [], "last": None, "study": {"v": 2, "log": ""}}),
    ):
        raw = seed_storage(h, payload)
        result = call_study(h, "study-report")
        assert not (isinstance(result, dict) and set(result) == REPORT_FIELDS), (label, result)
        started = start_study(h)
        assert started.get("running") is not True and started.get("study") is not True, (label, started)
        assert raw_storage(h) == raw, label
        assert h.page.evaluate("typeof window.__duelPlinkoStreak") == "undefined", label
    print("PASS invalid stored study data fails closed without mutation")

    # Valid logger storage without study: report is null; explicit start adds
    # an empty study prefix without backfilling existing logged slots.
    raw = seed_storage(h, {"v": 1, "slots": [8], "last": 1})
    assert call_study(h, "study-report") is None
    assert raw_storage(h) == raw
    h.set_leaves([(1, 8)], drops=1)
    started = start_study(h)
    assert_running_study(started)
    assert (started["logged"], started["current"], started["longest"]) == (1, 0, 1), started
    stored_study_log(h, "")
    assert report(h, required=True) == EMPTY_REPORT
    print("PASS explicit study-start on pre-study storage starts empty without backfill")
    stopped = h.call("streak-stop")
    assert stopped["running"] is False, stopped

    # Valid stored study reports even while no logger handle exists.
    valid = {"v": 1, "slots": [8, 9], "last": 2, "study": {"v": 1, "log": "aJ"}}
    raw = seed_storage(h, valid)
    rep = report(h, required=True)
    assert_matches_reference(rep, "aJ")
    assert h.page.evaluate("typeof window.__duelPlinkoStreak") == "undefined"
    assert raw_storage(h) == raw
    print("PASS stopped/absent logger still reports persisted study read-only")
    h.finish()


def scenario_cap_30000(context: BrowserContext) -> None:
    """Preseed near 30,000; freeze the exact first 30,000 bytes via DOM."""
    h = LegacyHarness(context)
    h.clear_storage()
    baseline_log = "A" * 29998
    baseline_slots = [0] * 29998
    seed_payload = {
        "v": 1,
        "slots": baseline_slots,
        "last": 29998,
        "study": {"v": 1, "log": baseline_log},
    }
    raw_seed = seed_storage(h, seed_payload)
    h.set_leaves([(29998, 0)], drops=29998)

    # Persisted near-cap report works without a logger and is read-only.
    before = report(h, required=True)
    assert_matches_reference(
        before, baseline_log, signals=[[29948, 29948], [0, 0], [0, 0], [0, 0]]
    )
    assert before["n"] == 29998, before["n"]
    assert raw_storage(h) == raw_seed
    assert h.page.evaluate("typeof window.__duelPlinkoStreak") == "undefined"
    print("PASS near-30k snapshot reports read-only")

    started = start_study(h)
    assert_running_study(started)
    assert started["logged"] == 29998, started
    stored_study_log(h, baseline_log)
    assert report(h, required=True) == before

    # Two more DOM drops fill exactly to 30,000; lowercase boundary first.
    h.add_leaf(29999, 8)
    h.wait_logged(29999)
    stored_study_log(h, baseline_log + "i")
    rep_29999 = report(h, required=True)
    assert_matches_reference(
        rep_29999, baseline_log + "i", signals=[[29948, 29948], [0, 0], [0, 0], [0, 0]]
    )
    h.add_leaf(30000, 8)
    h.wait_logged(30000)
    frozen_log = baseline_log + "iI"
    assert len(frozen_log) == 30000
    stored_study_log(h, frozen_log)
    frozen = report(h, required=True)
    assert_matches_reference(
        frozen, frozen_log, signals=[[29948, 29948], [0, 0], [0, 0], [0, 0]]
    )
    assert frozen["n"] == 30000 and frozen["breaks"] == 1, frozen
    assert frozen["counts"] == [29998, 0, 0, 0, 0, 0, 2], frozen["counts"]
    print("PASS exactly 30,000 observations captured and evaluated")

    # Further drops advance the streak log but never change the frozen study.
    h.add_leaf(30001, 0)
    h.wait_logged(30001)
    stored_study_log(h, frozen_log)
    assert report(h, required=True) == frozen
    h.add_leaf(30002, 5)
    h.wait_logged(30002)
    stored_study_log(h, frozen_log)
    assert report(h, required=True) == frozen
    assert len(storage(h)["slots"]) > 30000, len(storage(h)["slots"])
    print("PASS first 30,000 frozen; later drops do not roll or alter study")
    h.finish()


def main() -> int:
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            headless=True,
            args=[
                "--disable-background-networking",
                "--host-resolver-rules=MAP * ~NOTFOUND",
            ],
        )
        try:
            for label, scenario in (
                ("study/start-flow", scenario_study_start_flow),
                ("study/gaps-resets", scenario_gaps_and_resets),
                ("study/existing-logger", scenario_existing_logger),
                ("study/restart-reload", scenario_restart_reload),
                ("study/report-reference", scenario_report_reference),
                ("study/missing-invalid", scenario_missing_invalid),
                ("study/cap-30000", scenario_cap_30000),
            ):
                context = browser.new_context(offline=True, service_workers="block")
                try:
                    scenario(context)
                finally:
                    context.close()
                print(f"PASS scenario: {label}")
        finally:
            browser.close()
    print("PASS e2e_plinko_study")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
