"""Offline Chromium acceptance for the longer Plinko log and legacy v1 streak companion.

Run: py -3.13 tests/e2e_plinko_log.py

Headless isolated Chromium only. No IX Bridge, operator profile, credentials,
live site traffic, real tabs, or network. Every request is fulfilled by this
synthetic fixture or answered by an in-page synthetic fetch for the legacy
companion fixture.
"""

from __future__ import annotations

import json
import math
import re
import sys
import time
from collections import deque
from pathlib import Path

from playwright.sync_api import BrowserContext, Route, expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import plinko_watch as watch

SITE = "https://duel.com/games/plinko"
ENDPOINT = "https://duel.com/api/v2/games/plinko/bet"
HOST = "#duel-plinko-tracker-host"
R16H_WEIGHTS = [5000, 650, 130, 45, 20, 10, 1, 1, 1, 1, 1, 10, 20, 45, 130, 650, 5000]
R16H_PATHS = [math.comb(16, i) for i in range(17)]
R16H_DENOM = sum(p * w for p, w in zip(R16H_PATHS, R16H_WEIGHTS))
R16H_MULT = [w * (2**16) / R16H_DENOM for w in R16H_WEIGHTS]
R16H_CENTER = 9  # 0.202068x, net -0.797932 u
R16H_HIT = 1  # 131.344388x, net +130.344388 u


def ix(body: str) -> str:
    """Mirror browser_execute's async script wrapper without calling the bridge."""
    return f"(async () => {{\nconst args=null;\n{body}\n}})()"


INSTALL = ix(watch.overlay_source())


def flat(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()

def assert_num(actual: object, expected: float, *, label: str = "", rel: float = 1e-6) -> None:
    assert isinstance(actual, (int, float)), (label, actual, expected)
    assert math.isclose(float(actual), expected, rel_tol=rel, abs_tol=1e-9), (
        label,
        actual,
        expected,
    )


DWELL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"


def dwell_stamp(ms: int | None) -> str:
    """Independent 3-char clock interval stamp per timing contract."""
    code = ms + 1 if isinstance(ms, int) and 0 <= ms <= 120000 else 0
    return (
        DWELL_ALPHABET[code >> 12]
        + DWELL_ALPHABET[(code >> 6) & 63]
        + DWELL_ALPHABET[code & 63]
    )



def slot_letter(slot: int, *, lower: bool = False) -> str:
    return chr((97 if lower else 65) + slot)


def expect_drought(text: str, *, current: int, longest: int, logged: int) -> None:
    value = flat(text)
    assert re.search(rf"\bCurrent\s+{current}\b", value), value
    assert re.search(rf"\bLongest\s+{longest}\b", value), value
    assert re.search(rf"\b{logged}\s+logged\b", value), value


class V2Harness:
    """One isolated synthetic v2 page with an offline fetch fixture."""

    def __init__(self, context: BrowserContext) -> None:
        self.context = context
        self.replies: deque[dict[str, object]] = deque()
        self.errors: list[str] = []
        self.seq = 0
        context.route("**/*", self.intercept)
        self.page = context.new_page()
        self.page.set_default_timeout(30000)
        self.page.on("pageerror", lambda exc: self.errors.append(str(exc)))
        self.page.on("websocket", lambda _: self.errors.append("unexpected websocket"))
        self.page.goto(SITE)
        self.host = self.page.locator(HOST)
        initial = self.page.evaluate(INSTALL)
        assert initial["installed"] is True and initial["version"] == 2, initial
        self.select_board(16, "high")

    def intercept(self, route: Route) -> None:
        req = route.request
        if req.url == SITE and req.method == "GET":
            route.fulfill(content_type="text/html", body="<!doctype html><body>Fixture")
        elif req.url == ENDPOINT and req.method == "POST" and req.post_data == "fixture":
            if not self.replies:
                self.errors.append("unexpected fixture POST")
                route.abort()
                return
            route.fulfill(json=self.replies.popleft())
        else:
            self.errors.append(f"unexpected {req.method} {req.resource_type}")
            route.abort()

    def board_payloads(
        self, slots: list[int], *, rows: int = 16, risk_level: int = 3
    ) -> list[dict[str, object]]:
        out: list[dict[str, object]] = []
        for slot in slots:
            self.seq += 1
            out.append(
                {
                    "success": True,
                    "data": {
                        "id": f"r{self.seq}",
                        "rows": rows,
                        "risk_level": risk_level,
                        "final_slot": slot,
                    },
                }
            )
        return out

    def send(self, payloads: list[dict[str, object]]) -> None:
        self.replies.extend(payloads)
        got = self.page.evaluate(
            """async ([url, count]) => {
                const out = [];
                for (let i = 0; i < count; i++) {
                    const r = await fetch(url, {method: 'POST', body: 'fixture'});
                    out.push(await r.json());
                }
                return out;
            }""",
            [ENDPOINT, len(payloads)],
        )
        assert got == payloads and not self.replies

    def post(self, slots: list[int], *, rows: int = 16, risk_level: int = 3) -> None:
        self.send(self.board_payloads(slots, rows=rows, risk_level=risk_level))

    def control_clock(self) -> float:
        """Override Date.now with a mutable synthetic clock at the current instant."""
        base = self.page.evaluate("Date.now()")
        self.page.evaluate(
            "base => { window.__clock = base; Date.now = () => window.__clock; }", base
        )
        return base

    def post_timed(
        self, slots: list[int], *, step_ms: int = 1000, rows: int = 16, risk_level: int = 3
    ) -> None:
        batch = self.board_payloads(slots, rows=rows, risk_level=risk_level)
        self.replies.extend(batch)
        got = self.page.evaluate(
            """async ([url, count, step]) => {
                const out = [];
                for (let i = 0; i < count; i++) {
                    window.__clock += step;
                    const r = await fetch(url, {method: 'POST', body: 'fixture'});
                    const body = await r.json();
                    out.push(body.data.final_slot);
                    await new Promise(resolve => setTimeout(resolve, 0));
                }
                return out;
            }""",
            [ENDPOINT, len(slots), step_ms],
        )
        assert got == slots and not self.replies, (len(got), len(slots), len(self.replies))
    def wait_status(
        self,
        drops: int,
        *,
        rows: int | None = None,
        risk: str | None = None,
        gaps: int | None = None,
    ) -> dict:
        self.page.wait_for_function(
            """([drops, rows, risk, gaps]) => {
                const s = window.__duelPlinkoOverlay && window.__duelPlinkoOverlay.status();
                return s && s.installed === true && s.version === 2 && s.drops === drops &&
                    (rows === null || s.rows === rows) &&
                    (risk === null || s.risk === risk) &&
                    (gaps === null || s.gaps === gaps);
            }""",
            arg=[drops, rows, risk, gaps],
            timeout=45000,
        )
        state = self.page.evaluate("window.__duelPlinkoOverlay.status()")
        assert state["installed"] is True and state["version"] == 2, state
        assert state["drops"] == drops, state
        if rows is not None:
            assert state["rows"] == rows, state
        if risk is not None:
            assert state["risk"] == risk, state
        if gaps is not None:
            assert state["gaps"] == gaps, state
        return state

    def select_board(self, rows: int, risk: str) -> dict:
        self.host.locator("[data-rows]").select_option(str(rows))
        self.host.locator("[data-risk]").select_option(risk)
        state = self.page.evaluate("window.__duelPlinkoOverlay.status()")
        assert (state["rows"], state["risk"]) == (rows, risk), state
        return state

    def ensure_expanded(self) -> None:
        button = self.host.locator("[data-expand]")
        if button.inner_text().strip().lower() == "analyze":
            button.click()
        expect(button).to_have_text("Compact")

    def ensure_compact(self) -> None:
        button = self.host.locator("[data-expand]")
        if button.inner_text().strip().lower() == "compact":
            button.click()
        expect(button).to_have_text("Analyze")

    def tab(self, name: str) -> None:
        self.ensure_expanded()
        self.host.locator(f'[data-tab="{name}"]').click()

    def drought_text(self) -> str:
        node = self.host.locator("[data-drought]")
        expect(node).to_have_count(1)
        expect(node.first).to_be_visible()
        return node.first.inner_text()

    def compact_drought(self) -> str:
        self.ensure_compact()
        return self.drought_text()

    def history_drought(self) -> str:
        self.tab("history")
        view = self.host.locator("[data-view]")
        expect(view).to_contain_text("History")
        expect(view).to_contain_text("16 high")
        return self.drought_text()

    def export_json(self) -> dict:
        self.tab("data")
        self.host.locator("[data-export]").click()
        text = self.host.locator("[data-json]").input_value()
        return json.loads(text)

    def import_json(self, state: dict | str) -> None:
        text = state if isinstance(state, str) else json.dumps(state, separators=(",", ":"))
        self.tab("data")
        self.host.locator("[data-json]").fill(text)
        button = self.host.locator("[data-import]")
        button.click()
        button.click()
        expect(self.host.locator("[data-message]")).to_contain_text(
            "Replaced with local records"
        )

    def reload_install(self, drops: int, *, rows: int = 16, risk: str = "high") -> dict:
        time.sleep(0.35)  # allow debounced persistence flush
        self.page.reload(wait_until="load")
        expect(self.page.locator(HOST)).to_have_count(0)
        self.host = self.page.locator(HOST)
        initial = self.page.evaluate(INSTALL)
        assert initial["installed"] is True and initial["version"] == 2, initial
        return self.wait_status(drops, rows=rows, risk=risk)

    def assert_thresholds_unchanged(self) -> None:
        threshold = self.host.locator("[data-threshold]")
        expect(threshold).to_have_value("0.001")
        values = threshold.locator("option").evaluate_all(
            "opts => opts.map(o => o.value)"
        )
        assert values == ["0.01", "0.001", "0.0001"], values
        state = self.page.evaluate("window.__duelPlinkoOverlay.status()")
        assert state["threshold"] == 0.001, state
        self.tab("windows")
        text = self.host.locator("[data-view]").inner_text()
        assert "Rare ≤ 0.1%" in text, text
        assert "Extreme ≤ 0.01%" in text, text

    def finish(self) -> None:
        assert not self.errors, self.errors
        assert not self.replies, self.replies
        self.page.close()


def scenario_v2_flow(context: BrowserContext) -> None:
    h = V2Harness(context)
    h.wait_status(0, rows=16, risk="high")
    initial = h.export_json()
    assert initial["boards"]["16:high"]["slotLog"] == ""

    # Slots 1, 2, 14, 15 reset the 16 High drought; slots 0 and 16 do not.
    # Run [0,3,16,4] peaks at 4, then hit 1 resets. Later hits split runs.
    slots = [0, 3, 16, 4, 1, 8, 9, 2, 14, 15, 0, 16, 5]
    h.post(slots)
    h.wait_status(13)
    expected_log = "ADQEBIJCOPAQF"  # A=0 ... Q=16, uppercase contiguous segment
    expect_drought(h.compact_drought(), current=3, longest=4, logged=13)
    expect_drought(h.history_drought(), current=3, longest=4, logged=13)
    exported = h.export_json()
    board = exported["boards"]["16:high"]
    assert board["slotLog"] == expected_log, board["slotLog"]
    assert board["totalDrops"] == 13
    print("PASS v2 16 High drought accounting, compact/expanded History and export log")

    # Session changes continue the same log and drought without a gap.
    h.tab("data")
    new_session = h.host.locator("[data-new-session]")
    new_session.click()
    new_session.click()
    expect_drought(h.compact_drought(), current=3, longest=4, logged=13)
    h.post([0, 0, 5])
    h.wait_status(16)
    expect_drought(h.history_drought(), current=6, longest=6, logged=16)
    expected_log += "AAF"
    assert h.export_json()["boards"]["16:high"]["slotLog"] == expected_log
    print("PASS v2 session change continues drought and ordered log")

    # A gap resets current immediately, adds no marker, then lowercases the
    # first post-gap observed result and keeps the rest uppercase.
    gap_payload = {
        "success": True,
        "data": {"id": "gap-1", "rows": 16, "risk_level": 3},
    }
    h.send([gap_payload])
    h.wait_status(16, gaps=1)
    expect_drought(h.compact_drought(), current=0, longest=6, logged=16)
    assert h.export_json()["boards"]["16:high"]["slotLog"] == expected_log
    h.post([6, 5])
    h.wait_status(18, gaps=1)
    expected_log += slot_letter(6, lower=True) + slot_letter(5)
    expect_drought(h.history_drought(), current=2, longest=6, logged=18)
    board = h.export_json()["boards"]["16:high"]
    assert board["slotLog"] == expected_log, board["slotLog"]
    assert board["slotLog"].endswith("gF")
    print("PASS v2 gap resets current and lowercases first post-gap slot in export")

    # Another board is independent: its one drop does not enter or split 16 High.
    h.post([6], rows=12, risk_level=2)
    h.wait_status(1, rows=12, risk="medium")
    h.tab("history")
    expect(h.host.locator("[data-drought]")).to_have_count(0)
    medium_log = h.export_json()["boards"]["12:medium"]["slotLog"]
    assert medium_log == "G", medium_log
    h.select_board(16, "high")
    h.wait_status(18, rows=16, risk="high")
    expect_drought(h.history_drought(), current=2, longest=6, logged=18)
    assert h.export_json()["boards"]["16:high"]["slotLog"] == expected_log
    print("PASS v2 boards keep independent ordered logs")

    # Reload preserves current until the next result, then begins a segment.
    h.reload_install(18)
    h.select_board(16, "high")
    h.wait_status(18, rows=16, risk="high")
    expect_drought(h.compact_drought(), current=2, longest=6, logged=18)
    expect_drought(h.history_drought(), current=2, longest=6, logged=18)
    assert h.export_json()["boards"]["16:high"]["slotLog"] == expected_log
    h.post([4])
    h.wait_status(19)
    expected_log += slot_letter(4, lower=True)
    expect_drought(h.compact_drought(), current=1, longest=6, logged=19)
    expect_drought(h.history_drought(), current=1, longest=6, logged=19)
    board = h.export_json()["boards"]["16:high"]
    assert board["slotLog"] == expected_log, board["slotLog"]
    assert board["slotLog"].endswith("e")
    print("PASS v2 reload preserves current, next drop starts lowercase segment")

    h.assert_thresholds_unchanged()
    print("PASS v2 thresholds unchanged")
    h.finish()


def scenario_v2_timing(context: BrowserContext) -> None:
    """Timed 50-drop net-band visits, UI inspection and persistence in v2."""
    h = V2Harness(context)
    h.wait_status(0, rows=16, risk="high")
    h.control_clock()
    # 50 centers -> drop 50 forms band -40 (partial first visit).
    # Drop 51 is a 131x hit -> rolling window jumps to +91 and stays for 50
    # observations; drop 101 leaves to -40 and stays open through drop 130.
    sequence = [R16H_CENTER] * 50 + [R16H_HIT] + [R16H_CENTER] * 79
    h.post_timed(sequence, step_ms=1000)
    h.wait_status(130, rows=16, risk="high")

    center_profit = R16H_MULT[R16H_CENTER] - 1.0
    hit_profit = R16H_MULT[R16H_HIT] - 1.0
    all_center_net = 50.0 * center_profit
    hit_window_net = hit_profit + 49.0 * center_profit

    h.ensure_compact()
    dw = h.host.locator("[data-dwell]")
    expect(dw).to_have_count(1)
    expect(dw).to_have_attribute("data-selected", "-40")
    expect(dw).to_have_attribute("data-age-ms", "29000")
    expect(dw).to_have_attribute("data-visits", "0")
    expect(dw).to_have_attribute("data-matched", "0")
    expect(dw).to_have_attribute("data-timed", "130")
    compact_text = flat(dw.inner_text())
    assert "50-drop band" in compact_text, compact_text
    assert "-40 u" in compact_text and "29 s" in compact_text, compact_text
    assert "0 completed" in compact_text, compact_text

    h.tab("history")
    dw = h.host.locator("[data-dwell]")
    band_input = h.host.locator("[data-dwell-band]")
    age_input = h.host.locator("[data-dwell-age]")
    apply_button = h.host.locator("[data-dwell-apply]")
    follow_button = h.host.locator("[data-dwell-follow]")
    for control in (band_input, age_input, apply_button, follow_button):
        expect(control).to_be_visible()
    expect(follow_button).to_have_text("Follow current")
    expect(dw).to_have_attribute("data-selected", "-40")
    expect(dw).to_have_attribute("data-age-ms", "29000")
    expect(dw).to_have_attribute("data-visits", "0")
    expect(dw).to_have_attribute("data-matched", "0")
    expect(dw).to_have_attribute("data-timed", "130")
    history_text = flat(dw.inner_text()).lower()
    for phrase in (
        "completed visits",
        "median time",
        "matched visits",
        "next-drop net uses only those drops",
        "latest 10,000 observation times",
        "first visit after a break are excluded",
    ):
        assert phrase in history_text, (phrase, history_text)
    band_row = dw.locator('[data-band="91"]')
    expect(band_row).to_have_attribute("data-visits", "1")
    expect(band_row).to_have_attribute("data-median-ms", "50000")
    band_text = flat(band_row.inner_text())
    assert "+91 u" in band_text and "50 s" in band_text, band_text
    for k in (10, 25, 50):
        row = dw.locator(f'[data-horizon="{k}"]')
        expect(row).to_have_attribute("data-n", "0")
        expect(row).to_have_attribute("data-positive", "0")
        assert row.get_attribute("data-mean-net") is None
        assert row.get_attribute("data-mean-rolling") is None
    print("PASS v2 timed dwell compact/History current band, median and completed band row")

    # Signed band and elapsed-time inspection with exact expected outcomes.
    band_input.fill("91")
    age_input.fill("20")
    apply_button.click()
    expect(dw).to_have_attribute("data-selected", "91")
    expect(dw).to_have_attribute("data-age-ms", "20000")
    expect(dw).to_have_attribute("data-visits", "1")
    expect(dw).to_have_attribute("data-matched", "1")
    expected_outcomes = (
        (10, 10.0 * center_profit, hit_window_net),
        (25, 25.0 * center_profit, hit_window_net),
        (50, 50.0 * center_profit, all_center_net),
    )
    for k, mean_net, mean_rolling in expected_outcomes:
        row = dw.locator(f'[data-horizon="{k}"]')
        expect(row).to_have_attribute("data-n", "1")
        expect(row).to_have_attribute("data-positive", "0")
        assert_num(
            float(row.get_attribute("data-mean-net") or "nan"),
            mean_net,
            label=f"horizon {k} meanNet",
        )
        assert_num(
            float(row.get_attribute("data-mean-rolling") or "nan"),
            mean_rolling,
            label=f"horizon {k} meanRolling",
        )
        row_text = flat(row.inner_text())
        assert "0 / 1" in row_text and "0.00%" in row_text, row_text

    for entered, canonical in (("+20", "20"), ("−20", "-20"), ("-20", "-20")):
        band_input.fill(entered)
        age_input.fill("")
        apply_button.click()
        expect(dw).to_have_attribute("data-selected", canonical)
        expect(dw).to_have_attribute("data-age-ms", "0")
        expect(dw).to_have_attribute("data-visits", "0")
        expect(dw).to_have_attribute("data-matched", "0")
    band_input.fill("1.5")
    apply_button.click()
    expect(h.host.locator("[data-dwell-error]")).to_contain_text("whole number")
    assert band_input.evaluate("el => el.getRootNode().activeElement === el")
    expect(dw).to_have_attribute("data-selected", "-20")

    # Preserve controls and focus across a new result; follow current updates age.
    band_input.fill("91")
    age_input.fill("20")
    apply_button.click()
    expect(dw).to_have_attribute("data-selected", "91")
    band_input.focus()
    assert band_input.evaluate("el => el.getRootNode().activeElement === el")
    h.control_clock()
    h.post_timed([R16H_CENTER], step_ms=1000)
    h.wait_status(131, rows=16, risk="high")
    expect(dw).to_have_attribute("data-selected", "91")
    expect(dw).to_have_attribute("data-age-ms", "20000")
    expect(dw).to_have_attribute("data-matched", "1")
    expect(band_input).to_have_value("91")
    expect(age_input).to_have_value("20")
    assert band_input.evaluate("el => el.getRootNode().activeElement === el")
    follow_button.click()
    expect(dw).to_have_attribute("data-selected", "-40")
    expect(dw).to_have_attribute("data-age-ms", "30000")
    expect(band_input).to_have_value("")
    expect(age_input).to_have_value("")
    print("PASS v2 signed band/elapsed inspection, exact outcomes, focus/form retention")

    exported = h.export_json()["boards"]["16:high"]
    clock_log = exported["clockLog"]
    assert len(clock_log) == 3 * len(exported["slotLog"]) == 393
    assert clock_log[:3] == "AAA"
    assert clock_log[3:6] != "AAA"
    h.reload_install(131)
    dw = h.host.locator("[data-dwell]")
    expect(dw).to_have_attribute("data-selected", "-40")
    expect(dw).to_have_attribute("data-age-ms", "30000")
    expect(dw).to_have_attribute("data-timed", "131")
    text = flat(dw.inner_text())
    assert "50-drop band" in text and "-40 u" in text and "30 s" in text, text
    assert h.export_json()["boards"]["16:high"]["clockLog"] == clock_log
    h.tab("history")
    dw = h.host.locator("[data-dwell]")
    expect(dw).to_have_attribute("data-selected", "-40")
    expect(dw).to_have_attribute("data-age-ms", "30000")
    expect(dw).to_have_attribute("data-visits", "0")
    expect(dw.locator('[data-band="91"]')).to_have_attribute("data-median-ms", "50000")
    assert h.host.locator("[data-drought]").count() == 1
    print("PASS v2 clockLog persistence through reload and History recompute")

    # Gap interrupts the open band; lowercase post-gap result resets timing.
    h.send([{"success": True, "data": {"id": "timing-gap", "rows": 16, "risk_level": 3}}])
    h.wait_status(131, gaps=1)
    dw = h.host.locator("[data-dwell]")
    assert dw.get_attribute("data-selected") is None
    expect(dw).to_have_attribute("data-age-ms", "0")
    expect(dw).to_have_attribute("data-timed", "131")
    expect(dw).to_have_attribute("data-visits", "0")
    assert "Waiting for 50 consecutive timed drops" in dw.inner_text()
    h.post([R16H_CENTER])
    h.wait_status(132, gaps=1)
    dw = h.host.locator("[data-dwell]")
    assert dw.get_attribute("data-selected") is None
    expect(dw).to_have_attribute("data-age-ms", "0")
    expect(dw).to_have_attribute("data-timed", "132")
    assert "Waiting for 50 consecutive timed drops" in dw.inner_text()
    board = h.export_json()["boards"]["16:high"]
    assert board["slotLog"].endswith("j")
    assert len(board["clockLog"]) == 3 * len(board["slotLog"]) == 396
    assert board["clockLog"].endswith("AAA")
    print("PASS v2 gap interrupts open dwell and lowercase drop resets timing")
    h.finish()


def compact_import_state(baseline: dict) -> dict:
    """Expand a valid v2 export into a 50,000-slot archived 16 High history."""
    state = json.loads(json.dumps(baseline))
    state["activeBoard"] = {"rows": 16, "risk": "high", "source": "manual"}
    board = state["boards"]["16:high"]
    log = slot_letter(1) + slot_letter(0) * 49999  # one oldest hit then 49,999 non-hits
    assert len(log) == 50000
    slot_counts = [0] * 17
    for ch in log:
        slot_counts[(ord(ch) & 31) - 1] += 1
    profile = R16H_MULT
    total_net = sum(slot_counts[i] * (profile[i] - 1.0) for i in range(17))
    published_factor = 0.999
    board["slotLog"] = log
    board["slotBreak"] = False
    board["drops"] = []
    board["totalDrops"] = 50000
    board["gaps"] = 0
    board["anomalies"] = []
    board["lastLevel"] = {}
    board["archive"] = {
        "count": 50000,
        "sumModeledMult": sum(
            slot_counts[i] * profile[i] for i in range(17)
        ),
        "sumPublishedMult": sum(
            slot_counts[i] * round(profile[i] * published_factor, 8)
            for i in range(17)
        ),
        "slotCounts": slot_counts,
        "maxLossStreak": 1,
        "endLossStreak": 0,
        "maxDrawdownUnits": 0,
        "peakNetUnits": 0,
        "endNetUnits": total_net,
        "byCurrency": {},
    }
    empty_archive = json.loads(json.dumps(board["sessionArchive"]))
    empty_archive["count"] = 0
    empty_archive["sumModeledMult"] = 0
    empty_archive["sumPublishedMult"] = 0
    empty_archive["slotCounts"] = [0] * 17
    empty_archive["maxLossStreak"] = 0
    empty_archive["endLossStreak"] = 0
    empty_archive["maxDrawdownUnits"] = 0
    empty_archive["peakNetUnits"] = 0
    empty_archive["endNetUnits"] = 0
    empty_archive["byCurrency"] = {}
    board["sessionArchive"] = empty_archive
    assert board["archive"]["slotCounts"] == slot_counts
    # No current-session drops in the seeded archive.
    state["currentSession"]["dropCount"] = 0
    state["currentSession"]["boardsTouched"] = []
    state["currentSession"]["gaps"] = 0
    state["currentSession"]["anomalyCount"] = 0
    state["currentSession"].setdefault("byCurrency", {})
    return state


def scenario_v2_compaction_import(context: BrowserContext) -> None:
    h = V2Harness(context)
    h.wait_status(0, rows=16, risk="high")
    baseline = h.export_json()
    seeded = compact_import_state(baseline)

    # Import a valid 50,000-entry history and render its drought.
    h.import_json(seeded)
    h.wait_status(50000, rows=16, risk="high")
    expect_drought(h.compact_drought(), current=49999, longest=49999, logged=50000)
    expect_drought(h.history_drought(), current=49999, longest=49999, logged=50000)
    exported = h.export_json()["boards"]["16:high"]
    assert exported["slotLog"] == slot_letter(1) + slot_letter(0) * 49999

    # The next result is a new segment after import and trims the oldest slot.
    h.post([5])
    h.wait_status(50001, rows=16, risk="high")
    expect_drought(h.compact_drought(), current=1, longest=49999, logged=50000)
    expect_drought(h.history_drought(), current=1, longest=49999, logged=50000)
    exported = h.export_json()["boards"]["16:high"]
    expected_log = slot_letter(0) * 49999 + slot_letter(5, lower=True)
    assert len(exported["slotLog"]) == 50000, len(exported["slotLog"])
    assert exported["slotLog"] == expected_log
    assert exported["totalDrops"] == 50001
    print("PASS v2 import of 50,000 log, oldest-slot trim and post-import lowercase segment")

    # Reload must preserve the compacted ordered log and drought.
    h.reload_install(50001)
    h.select_board(16, "high")
    h.wait_status(50001, rows=16, risk="high")
    expect_drought(h.compact_drought(), current=1, longest=49999, logged=50000)
    expect_drought(h.history_drought(), current=1, longest=49999, logged=50000)
    exported = h.export_json()["boards"]["16:high"]
    assert exported["slotLog"] == expected_log
    h.assert_thresholds_unchanged()
    print("PASS v2 compaction persists through reload; thresholds unchanged")

    # Invalid ordered history fails closed without replacing current records.
    bad = json.loads(json.dumps(baseline))
    bad["boards"]["16:high"]["totalDrops"] = 1
    bad["boards"]["16:high"]["archive"]["count"] = 1
    bad["boards"]["16:high"]["archive"]["slotCounts"] = [0] * 17
    bad["boards"]["16:high"]["archive"]["slotCounts"][0] = 1
    bad["boards"]["16:high"]["slotLog"] = "Z"
    bad["boards"]["16:high"]["slotBreak"] = False
    h.tab("data")
    h.host.locator("[data-json]").fill(json.dumps(bad, separators=(",", ":")))
    button = h.host.locator("[data-import]")
    button.click()
    button.click()
    expect(h.host.locator("[data-message]")).to_contain_text("Change not accepted")
    h.wait_status(50001, rows=16, risk="high")
    assert h.export_json()["boards"]["16:high"]["slotLog"] == expected_log
    print("PASS v2 malformed slotLog import fails closed")
    h.finish()


LEGACY_SETUP_JS = r"""
(() => {
  for (const id of ['duel-plinko-tracker-host']) {
    const old = document.getElementById(id);
    if (old) old.remove();
  }
  window.__legacyBoard = {rows: 16, risk: 'high', installed: true, drops: 0};
  const host = document.createElement('div');
  host.id = 'duel-plinko-tracker-host';
  const root = host.attachShadow({mode: 'open'});
  const box = document.createElement('div');
  box.id = 'leaves';
  root.appendChild(box);
  document.documentElement.appendChild(host);
  window.__legacyBox = box;
  window.__duelPlinkoOverlay = {
    status() {
      return {
        installed: window.__legacyBoard.installed,
        rows: window.__legacyBoard.rows,
        risk: window.__legacyBoard.risk,
        drops: window.__legacyBoard.drops,
        level: 'normal',
        p: null,
        threshold: 0.001
      };
    }
  };
  window.__setLeaves = (leaves, drops) => {
    box.replaceChildren(...leaves.map(([n, slot]) => {
      const leaf = document.createElement('span');
      leaf.textContent = `#${n} S${slot}`;
      return leaf;
    }));
    window.__legacyBoard.drops = drops === undefined
      ? (leaves.length ? leaves[0][0] : 0) : drops;
  };
  window.__addLeaf = (n, slot) => {
    const leaf = document.createElement('span');
    leaf.textContent = `#${n} S${slot}`;
    box.prepend(leaf);
    window.__legacyBoard.drops = n;
    return leaf;
  };
})()
"""


class LegacyHarness:
    """Isolated v1 page fixture: status() plus a shadow root of numbered leaves."""

    def __init__(self, context: BrowserContext) -> None:
        self.context = context
        self.errors: list[str] = []
        context.route("**/*", self.intercept)
        self.page = context.new_page()
        self.page.set_default_timeout(10000)
        self.page.on("pageerror", lambda exc: self.errors.append(str(exc)))
        self.page.on("websocket", lambda _: self.errors.append("unexpected websocket"))
        self.page.goto(SITE)
        self.setup_page()

    def intercept(self, route: Route) -> None:
        req = route.request
        if req.url == SITE and req.method == "GET":
            route.fulfill(content_type="text/html", body="<!doctype html><body>Fixture")
        else:
            self.errors.append(f"unexpected {req.method} {req.resource_type}")
            route.abort()

    def setup_page(self) -> None:
        self.page.evaluate(LEGACY_SETUP_JS)

    def call(self, command: str) -> dict:
        result = self.page.evaluate(ix(watch.streak_source(command)))
        assert isinstance(result, dict), result
        for key, kind in (
            ("running", bool),
            ("logged", int),
            ("current", int),
            ("longest", int),
        ):
            assert key in result and type(result[key]) is kind, (command, result)
        assert 0 <= result["current"] <= result["longest"] <= result["logged"] <= 50000
        return result
    def wait_logged(self, logged: int) -> None:
        self.page.wait_for_function(
            """n => {
                const h = window.__duelPlinkoStreak;
                if (!h || typeof h.status !== 'function') return false;
                const s = h.status();
                return s && s.running === true && s.logged === n;
            }""",
            arg=logged,
            timeout=10000,
        )

    def raw_dwell(self, options: dict | None = None) -> dict:
        return self.page.evaluate(
            "opts => window.__duelPlinkoStreak.dwell(opts)", options or {}
        )

    def streak_time(self, **kwargs: object) -> dict | None:
        return self.page.evaluate(ix(watch.streak_source("streak-time", **kwargs)))


    def status_via_command(self) -> dict:
        return self.call("streak-status")

    def wait_live(self, *, logged: int, current: int, longest: int) -> dict:
        self.page.wait_for_function(
            """([logged, current, longest]) => {
                const h = window.__duelPlinkoStreak;
                if (!h || typeof h.status !== 'function') return false;
                const s = h.status();
                return s && s.running === true && s.logged === logged &&
                    s.current === current && s.longest === longest;
            }""",
            arg=[logged, current, longest],
            timeout=5000,
        )
        state = self.call("streak-status")
        assert state["running"] is True, state
        assert (state["logged"], state["current"], state["longest"]) == (
            logged,
            current,
            longest,
        ), state
        return state

    def set_leaves(self, leaves: list[tuple[int, int]], drops: int | None = None) -> None:
        self.page.evaluate(
            "([leaves, drops]) => window.__setLeaves(leaves, drops)",
            [list(leaves), drops],
        )

    def add_leaf(self, n: int, slot: int) -> None:
        self.page.evaluate("([n, slot]) => window.__addLeaf(n, slot)", [n, slot])

    def storage(self) -> dict | None:
        return self.page.evaluate(
            "(() => { const raw = localStorage.getItem('duel_plinko_streak_v1');"
            " return raw === null ? null : JSON.parse(raw); })()"
        )

    def clear_storage(self) -> None:
        self.page.evaluate("localStorage.removeItem('duel_plinko_streak_v1')")

    def finish(self) -> None:
        assert not self.errors, self.errors
        self.page.close()


def assert_storage_slots(storage: dict | None, slots: list[int], last: int | None) -> None:
    assert storage is not None, storage
    allowed = {"v", "slots", "last", "clockLog", "lastTs"}
    assert set(storage) <= allowed, storage
    assert storage["v"] == 1, storage
    assert storage["slots"] == slots, storage["slots"]
    if "last" in storage:
        assert storage["last"] == last, storage
    if "clockLog" in storage:
        clock = storage["clockLog"]
        assert isinstance(clock, str) and len(clock) % 3 == 0 and len(clock) <= 30000
        assert not clock or clock.startswith("AAA"), clock
    if "lastTs" in storage:
        last_ts = storage["lastTs"]
        assert last_ts is None or (type(last_ts) is int and last_ts >= 0), last_ts
    forbidden = {"stake", "payout", "balance", "token", "cookie", "account", "currency"}
    assert not (set(storage) & forbidden), storage

def scenario_legacy(context: BrowserContext) -> None:
    """Legacy v1 DOM-only streak companion, independent of v2 storage."""
    # Python guard checks need no browser or bridge.
    try:
        watch.streak_source("not-a-command")
        raise AssertionError("unknown streak command accepted")
    except watch.WatchError:
        pass
    try:
        watch.streak_delete(confirm=False)
        raise AssertionError("streak_delete accepted missing confirmation")
    except watch.WatchError:
        pass

    h = LegacyHarness(context)
    # Newest first: contiguous 10,9,8 then an older non-contiguous pair 6,5.
    # Only 8..10 may backfill, oldest-to-newest, for 6,7,8 (none are hit slots).
    h.set_leaves([(10, 8), (9, 7), (8, 6), (6, 3), (5, 2)], drops=10)
    native = h.page.evaluate_handle(
        "[window.fetch, XMLHttpRequest.prototype.open, XMLHttpRequest.prototype.send, window.WebSocket]"
    )
    started = h.call("streak-log")
    assert started["running"] is True, started
    assert (started["logged"], started["current"], started["longest"]) == (3, 3, 3), started
    assert_storage_slots(h.storage(), [6, 7, 8], 10)
    handle = h.page.evaluate_handle("window.__duelPlinkoStreak")
    again = h.call("streak-log")
    assert again["running"] is True and (again["logged"], again["current"], again["longest"]) == (
        3,
        3,
        3,
    ), again
    assert h.page.evaluate("h => window.__duelPlinkoStreak === h", handle)
    assert h.page.evaluate(
        "([fetch, open, send, ws]) => window.fetch === fetch &&"
        " XMLHttpRequest.prototype.open === open && XMLHttpRequest.prototype.send === send &&"
        " window.WebSocket === ws",
        native,
    )
    print("PASS legacy contiguous backfill, idempotent reinjection and no network hooks")

    # Slots 1, 2, 14, 15 reset; slots 0 and 16 increment; updates are ordered.
    h.add_leaf(11, 16)
    h.wait_live(logged=4, current=4, longest=4)
    h.add_leaf(12, 1)
    h.wait_live(logged=5, current=0, longest=4)
    h.add_leaf(13, 14)
    h.wait_live(logged=6, current=0, longest=4)
    h.add_leaf(14, 15)
    h.wait_live(logged=7, current=0, longest=4)
    h.add_leaf(15, 2)
    h.wait_live(logged=8, current=0, longest=4)
    h.add_leaf(16, 0)
    h.wait_live(logged=9, current=1, longest=4)
    h.add_leaf(17, 16)
    h.wait_live(logged=10, current=2, longest=4)
    h.add_leaf(18, 5)
    h.wait_live(logged=11, current=3, longest=4)
    expected_slots = [6, 7, 8, 16, 1, 14, 15, 2, 0, 16, 5]
    assert_storage_slots(h.storage(), expected_slots, 18)
    print("PASS legacy live DOM updates and exact reset-slot rules")

    # Counter jump: new segment, no joined run.
    h.add_leaf(20, 8)
    h.wait_live(logged=12, current=1, longest=4)
    expected_slots += [-1, 8]
    assert_storage_slots(h.storage(), expected_slots, 20)
    assert expected_slots[-2] == -1

    # Counter reset: new segment with all newly displayed contiguous leaves.
    h.set_leaves([(3, 9), (2, 6), (1, 4)], drops=3)
    h.wait_live(logged=15, current=3, longest=4)
    expected_slots += [-1, 4, 6, 9]
    assert_storage_slots(h.storage(), expected_slots, 3)
    print("PASS legacy counter gap and counter reset split without joining")

    # Stop detaches observer and preserves the last count/storage unchanged.
    stopped = h.call("streak-stop")
    assert stopped["running"] is False, stopped
    assert stopped["removed"] is True, stopped
    assert (stopped["logged"], stopped["current"], stopped["longest"]) == (15, 3, 4), stopped
    assert_storage_slots(h.storage(), expected_slots, 3)
    h.add_leaf(4, 8)
    h.page.wait_for_timeout(120)
    detached = h.call("streak-status")
    assert detached["running"] is False, detached
    assert (detached["logged"], detached["current"], detached["longest"]) == (15, 3, 4), detached
    assert h.storage()["slots"] == expected_slots

    # Restart after detach takes the next result as a new streak and does not
    # double-count visible leaves.
    restarted = h.call("streak-log")
    assert restarted["running"] is True, restarted
    assert (restarted["logged"], restarted["current"], restarted["longest"]) == (15, 0, 4), restarted
    expected_slots += [-1]
    assert h.storage()["slots"] == expected_slots
    h.add_leaf(5, 8)
    h.wait_live(logged=16, current=1, longest=4)
    expected_slots += [8]
    assert_storage_slots(h.storage(), expected_slots, 5)
    print("PASS legacy stop preserves count; restart avoids duplicates and splits segment")

    # Reload: persisted storage loads but visible leaves only become baseline.
    h.page.reload(wait_until="load")
    h.setup_page()
    h.set_leaves([(5, 8), (4, 8)], drops=5)
    reloaded = h.call("streak-log")
    assert reloaded["running"] is True, reloaded
    assert (reloaded["logged"], reloaded["current"], reloaded["longest"]) == (16, 0, 4), reloaded
    expected_slots += [-1]
    assert h.storage()["slots"] == expected_slots
    h.add_leaf(6, 8)
    h.wait_live(logged=17, current=1, longest=4)
    expected_slots += [8]
    assert_storage_slots(h.storage(), expected_slots, 6)
    print("PASS legacy reload preserves storage, starts new segment and avoids duplicates")

    # Board change away from 16 High pauses/breaks; mutations are not logged.
    h.page.evaluate(
        "window.__legacyBoard.rows = 12; window.__legacyBoard.risk = 'low';"
    )
    h.add_leaf(7, 8)
    h.page.wait_for_timeout(80)
    paused = h.status_via_command()
    assert paused["logged"] == 17 and paused["current"] == 0, paused
    h.add_leaf(8, 8)
    h.page.wait_for_timeout(80)
    still_paused = h.status_via_command()
    assert still_paused["logged"] == 17 and still_paused["current"] == 0, still_paused
    # Returning to 16 High baselines visible leaves first; only newer drops log.
    h.page.evaluate(
        "window.__legacyBoard.rows = 16; window.__legacyBoard.risk = 'high';"
    )
    h.set_leaves([(9, 8), (8, 8), (7, 8), (6, 8)], drops=9)
    h.page.wait_for_timeout(100)
    h.add_leaf(10, 8)
    h.wait_live(logged=18, current=1, longest=4)
    expected_slots += [-1, 8]
    assert_storage_slots(h.storage(), expected_slots, 10)
    print("PASS legacy invalid board fails closed, re-baselines without joining")

    # Delete removes the separate storage key and observer; status reports zero.
    deleted = h.call("streak-delete")
    assert deleted["running"] is False and deleted["deleted"] is True, deleted
    assert (deleted["logged"], deleted["current"], deleted["longest"]) == (0, 0, 0), deleted
    assert h.page.evaluate("localStorage.getItem('duel_plinko_streak_v1')") is None
    assert h.page.evaluate("typeof window.__duelPlinkoStreak === 'undefined'")
    after_delete = h.status_via_command()
    assert after_delete["running"] is False, after_delete
    assert (after_delete["logged"], after_delete["current"], after_delete["longest"]) == (0, 0, 0)
    print("PASS legacy delete clears storage and detaches")

    # Missing shadow root and wrong board fail closed without fabricating data.
    h.page.evaluate("document.getElementById('duel-plinko-tracker-host').remove()")
    no_host = h.call("streak-log")
    assert no_host["running"] is False and no_host["logged"] == 0, no_host
    assert h.page.evaluate("typeof window.__duelPlinkoStreak === 'undefined'")
    h.setup_page()
    h.page.evaluate(
        "window.__legacyBoard.rows = 12; window.__legacyBoard.risk = 'low';"
    )
    h.set_leaves([(2, 8), (1, 7)], drops=2)
    invalid = h.call("streak-log")
    assert invalid["logged"] == 0 and invalid["current"] == 0 and invalid["longest"] == 0, invalid
    h.add_leaf(3, 8)
    h.page.wait_for_timeout(100)
    invalid_after = h.status_via_command()
    assert invalid_after["logged"] == 0 and invalid_after["current"] == 0, invalid_after
    stored = h.storage()
    assert stored is None or stored.get("slots", []) in ([], []), stored
    print("PASS legacy missing host and wrong board fail closed")
    h.finish()

def scenario_legacy_timing(context: BrowserContext) -> None:
    """Legacy DOM logger clockLog/handle.dwell/streak-time acceptance."""
    h = LegacyHarness(context)
    h.clear_storage()
    h.set_leaves([(2, 8), (1, 7)], drops=2)
    base = h.page.evaluate("Date.now()")
    h.page.evaluate(
        "base => { window.__clock = base; Date.now = () => window.__clock; }", base
    )
    started = h.call("streak-log")
    assert started["running"] is True and started["logged"] == 2, started
    storage = h.storage()
    assert storage["slots"] == [7, 8]
    assert storage["clockLog"] == "" and storage["lastTs"] is None, storage

    raw = h.raw_dwell()
    assert raw["timed"] == 0 and raw["current"] is None and raw["band"] is None, raw
    assert raw["ageMs"] == 0 and raw["visits"] == 0 and raw["matched"] == 0, raw
    assert raw["medianMs"] is None and raw["bands"] == [], raw
    assert [(r["k"], r["n"], r["positive"]) for r in raw["outcomes"]] == [
        (10, 0, 0),
        (25, 0, 0),
        (50, 0, 0),
    ], raw["outcomes"]
    follow = h.streak_time()
    assert follow["timed"] == 0 and follow["current"] is None, follow
    assert follow["band"] is None and follow["medianMs"] is None, follow
    assert h.storage() == storage, "dwell reads mutated the legacy snapshot"
    print("PASS legacy backfill has no fabricated times; dwell/streak-time read-only")

    # Same sequence as v2 timing, now appended as 130 individual fresh leaves.
    sequence = [R16H_CENTER] * 50 + [R16H_HIT] + [R16H_CENTER] * 79
    h.page.evaluate(
        """async ([start, slots]) => {
            for (let i = 0; i < slots.length; i++) {
                window.__clock += 1000;
                window.__addLeaf(start + i, slots[i]);
                await new Promise(resolve => setTimeout(resolve, 0));
            }
        }""",
        [3, sequence],
    )
    h.wait_logged(132)
    center_profit = R16H_MULT[R16H_CENTER] - 1.0
    hit_profit = R16H_MULT[R16H_HIT] - 1.0
    all_center_net = 50.0 * center_profit
    hit_window_net = hit_profit + 49.0 * center_profit
    storage = h.storage()
    expected_slots = [7, 8] + sequence
    assert storage["slots"] == expected_slots
    assert storage["clockLog"] == dwell_stamp(None) + dwell_stamp(1000) * 129
    assert storage["lastTs"] == base + 130000, (storage["lastTs"], base + 130000)

    raw = h.raw_dwell()
    assert raw["timed"] == 130, raw
    current = raw["current"]
    assert current is not None, raw
    assert current["band"] == -40 and current["ageMs"] == 29000, current
    assert current["drops"] == 30 and current["partial"] is False, current
    assert_num(current["net"], all_center_net, label="legacy current net")
    assert raw["band"] == -40 and raw["ageMs"] == 29000, raw
    assert raw["visits"] == 0 and raw["matched"] == 0 and raw["medianMs"] is None, raw
    assert raw["bands"] == [
        {"band": 91, "visits": 1, "medianMs": 50000, "medianDrops": 50}
    ], raw["bands"]
    for row in raw["outcomes"]:
        assert row["n"] == 0 and row["positive"] == 0, row
        assert row["meanNet"] is None and row["meanRolling"] is None, row

    before = json.dumps(h.storage(), sort_keys=True)
    selected = h.raw_dwell({"band": 91, "ageMs": 20000})
    assert selected["band"] == 91 and selected["ageMs"] == 20000, selected
    assert selected["visits"] == 1 and selected["matched"] == 1, selected
    assert selected["medianMs"] == 50000, selected
    assert selected["current"]["band"] == -40, selected
    expected_outcomes = (
        (10, 10.0 * center_profit, hit_window_net),
        (25, 25.0 * center_profit, hit_window_net),
        (50, 50.0 * center_profit, all_center_net),
    )
    for row, (k, mean_net, mean_rolling) in zip(selected["outcomes"], expected_outcomes):
        assert row["k"] == k and row["n"] == 1 and row["positive"] == 0, row
        assert_num(row["meanNet"], mean_net, label=f"legacy raw k={k} meanNet")
        assert_num(row["meanRolling"], mean_rolling, label=f"legacy raw k={k} meanRolling")
    assert json.dumps(h.storage(), sort_keys=True) == before

    aggregate = h.streak_time(band=91, age_ms=20000)
    assert set(aggregate) == {
        "timed",
        "current",
        "band",
        "ageMs",
        "visits",
        "matched",
        "medianMs",
        "outcomes",
    }, aggregate
    assert aggregate["timed"] == 130 and aggregate["band"] == 91, aggregate
    assert aggregate["ageMs"] == 20000 and aggregate["visits"] == 1, aggregate
    assert aggregate["matched"] == 1 and aggregate["medianMs"] == 50000, aggregate
    assert aggregate["current"]["band"] == -40, aggregate
    assert aggregate["current"]["ageMs"] == 29000, aggregate
    for row, (k, mean_net, mean_rolling) in zip(
        aggregate["outcomes"], expected_outcomes
    ):
        assert row["k"] == k and row["n"] == 1 and row["positive"] == 0, row
        assert_num(row["meanNet"], mean_net, label=f"legacy time k={k} meanNet")
        assert_num(row["meanRolling"], mean_rolling, label=f"legacy time k={k} meanRolling")
    follow = h.streak_time()
    assert follow["timed"] == 130 and follow["band"] == -40, follow
    assert follow["ageMs"] == 29000 and follow["visits"] == 0, follow
    assert follow["matched"] == 0 and follow["medianMs"] is None, follow
    assert follow["current"]["band"] == -40, follow
    for kwargs in ({"band": 60000}, {"band": 1.5}, {"age_ms": -1}, {"age_ms": 1.5}):
        try:
            watch.streak_source("streak-time", **kwargs)
            raise AssertionError(f"invalid streak-time options accepted: {kwargs}")
        except watch.WatchError:
            pass
    print("PASS legacy handle.dwell raw and streak-time bounded aggregates match v2")

    # Counter reset adds -1 to slots; dwell converts it to lowercase boundary
    # and excludes the new <50-drop segment from the current visit.
    batch_clock_before = h.page.evaluate("window.__clock")
    h.set_leaves([(4, 8), (3, 7), (2, 6), (1, 5)], drops=4)
    h.wait_logged(136)
    storage = h.storage()
    assert storage["slots"] == expected_slots + [-1, 5, 6, 7, 8], storage["slots"]
    assert storage["clockLog"] == (
        dwell_stamp(None)
        + dwell_stamp(1000) * 129
        + dwell_stamp(None)
        + dwell_stamp(0) * 3
    ), storage["clockLog"]
    assert storage["lastTs"] == batch_clock_before
    raw = h.raw_dwell()
    assert raw["timed"] == 134, raw
    assert raw["current"] is None and raw["band"] is None, raw
    assert raw["ageMs"] == 0 and raw["matched"] == 0, raw
    assert raw["bands"][0]["band"] == 91, raw["bands"]
    assert h.streak_time()["timed"] == 134
    assert h.streak_time()["current"] is None
    print("PASS legacy slots -1/lowercase reset dwell segment; prior bands retained")

    # Stop keeps clock history; streak-time has no installed handle to read.
    stopped = h.call("streak-stop")
    assert stopped["running"] is False, stopped
    assert h.storage()["clockLog"] == storage["clockLog"]
    assert h.page.evaluate(ix(watch.streak_source("streak-time"))) is None

    # Batch semantics: all fresh leaves in one paint share scan time; the first
    # is a boundary, later batch members get zero delta; next single leaf deltas.
    h.call("streak-delete")
    h.setup_page()
    h.clear_storage()
    h.set_leaves([(2, 8), (1, 7)], drops=2)
    batch_start = h.page.evaluate("(() => { window.__clock += 5000; return window.__clock; })()")
    logged = h.call("streak-log")
    assert logged["running"] is True and logged["logged"] == 2, logged
    h.page.evaluate(
        "slots => { for (let i = 0; i < slots.length; i++) window.__addLeaf(3 + i, slots[i]); }",
        [9, 10, 11],
    )
    h.wait_logged(5)
    storage = h.storage()
    assert storage["slots"] == [7, 8, 9, 10, 11], storage
    batch_clock = dwell_stamp(None) + dwell_stamp(0) * 2
    assert storage["clockLog"] == batch_clock, storage["clockLog"]
    assert storage["lastTs"] == batch_start, (storage["lastTs"], batch_start)
    raw = h.raw_dwell()
    assert raw["timed"] == 3 and raw["current"] is None, raw
    assert h.streak_time()["timed"] == 3
    h.page.evaluate("window.__clock += 2500")
    h.add_leaf(6, 9)
    h.wait_logged(6)
    storage = h.storage()
    assert storage["clockLog"] == batch_clock + dwell_stamp(2500), storage["clockLog"]
    assert storage["lastTs"] == batch_start + 2500, storage
    assert h.raw_dwell()["timed"] == 4
    assert h.streak_time()["timed"] == 4
    print("PASS legacy same-paint batch uses shared coarse time and zero deltas")
    h.finish()


def scenario_legacy_blocked_storage(context: BrowserContext) -> None:
    """Blocked or externally changed legacy storage must not break or overwrite."""
    h = LegacyHarness(context)
    h.clear_storage()
    h.set_leaves([(3, 7), (2, 3), (1, 5)], drops=3)

    # Reads and writes throwing: run in memory, report saved:false, no crash.
    h.page.evaluate(
        """() => {
            window.__origStorage = {
                get: Storage.prototype.getItem,
                set: Storage.prototype.setItem,
                remove: Storage.prototype.removeItem
            };
            Storage.prototype.getItem = function () { throw new Error('blocked'); };
            Storage.prototype.setItem = function () { throw new Error('blocked'); };
            Storage.prototype.removeItem = function () { throw new Error('blocked'); };
        }"""
    )
    started = h.call("streak-log")
    assert started["running"] is True and started["saved"] is False, started
    assert (started["logged"], started["current"], started["longest"]) == (3, 3, 3), started
    h.add_leaf(4, 1)
    h.page.wait_for_timeout(100)
    blocked = h.call("streak-status")
    assert blocked["running"] is True and blocked["saved"] is False, blocked
    assert (blocked["logged"], blocked["current"], blocked["longest"]) == (4, 0, 3), blocked
    stopped = h.call("streak-stop")
    assert stopped["running"] is False and stopped["removed"] is True, stopped
    h.page.evaluate(
        """() => {
            Storage.prototype.getItem = window.__origStorage.get;
            Storage.prototype.setItem = window.__origStorage.set;
            Storage.prototype.removeItem = window.__origStorage.remove;
            delete window.__origStorage;
        }"""
    )
    assert h.page.evaluate("localStorage.getItem('duel_plinko_streak_v1')") is None
    print("PASS legacy blocked storage runs memory-only with saved:false")

    # Another writer changes the key: updates must not overwrite it.
    h.page.reload(wait_until="load")
    h.setup_page()
    h.clear_storage()
    h.set_leaves([(2, 6), (1, 4)], drops=2)
    first = h.call("streak-log")
    assert first["running"] is True and first["saved"] is True, first
    assert_storage_slots(h.storage(), [4, 6], 2)
    external = '{"v":1,"slots":[7],"last":1}'
    h.page.evaluate(
        "([key, value]) => localStorage.setItem(key, value)",
        ["duel_plinko_streak_v1", external],
    )
    h.add_leaf(3, 8)
    h.page.wait_for_timeout(100)
    conflict = h.call("streak-status")
    assert conflict["running"] is True and conflict["saved"] is False, conflict
    assert conflict["logged"] == 3, conflict
    assert h.page.evaluate("localStorage.getItem('duel_plinko_streak_v1')") == external
    h.call("streak-stop")
    print("PASS legacy other-writer conflict preserves external storage and marks saved:false")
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
                ("v2/flow", scenario_v2_flow),
                ("v2/timing", scenario_v2_timing),
                ("v2/compaction/import", scenario_v2_compaction_import),
                ("legacy/v1-streak", scenario_legacy),
                ("legacy/blocked-storage", scenario_legacy_blocked_storage),
                ("legacy/timing", scenario_legacy_timing),
            ):
                context = browser.new_context(offline=True, service_workers="block")
                try:
                    scenario(context)
                finally:
                    context.close()
                print(f"PASS scenario: {label}")
        finally:
            browser.close()
    print("PASS e2e_plinko_log")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
