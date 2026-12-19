"""Offline Chromium acceptance for the combined local/overall Plinko gate.

Run: py -3.13 tests/e2e_plinko_gate.py

Isolated headless Chromium only. No IX Bridge, operator profile, credentials,
live site traffic, or real tabs. The synthetic fixture fulfills every request.
"""

from __future__ import annotations

import math
import re
import sys
import time
from collections import deque
from fractions import Fraction
from pathlib import Path

from playwright.sync_api import BrowserContext, Route, expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import plinko_watch as watch

SITE = "https://duel.com/games/plinko"
ENDPOINT = "https://duel.com/api/v2/games/plinko/bet"
HOST = "#duel-plinko-tracker-host"
ROWS = 12
RISK_LEVEL = 2  # medium
WINDOWS = ("10", "25", "50", "100", "250")

# Independent 12 Medium integer payoff weights (edge -> center) and path counts.
WEIGHTS = [330, 110, 40, 20, 11, 6, 3, 6, 11, 20, 40, 110, 330]
PATHS = [math.comb(12, i) for i in range(13)]
P_CENTER = math.comb(12, 6) / 2**12
P50_CENTERS = P_CENTER**50
P51_CENTERS = P_CENTER**51


def exact_lower_tail(slots: list[int]) -> float:
    """Exact IID lower-tail probability for an observed slot sequence."""
    threshold = sum(WEIGHTS[s] for s in slots)
    outcomes = [(WEIGHTS[i], PATHS[i]) for i in range(13) if WEIGHTS[i] <= threshold]
    dist: dict[int, int] = {0: 1}
    for _ in slots:
        nxt: dict[int, int] = {}
        for total, count in dist.items():
            for weight, paths in outcomes:
                target = total + weight
                if target <= threshold:
                    nxt[target] = nxt.get(target, 0) + count * paths
        dist = nxt
    return float(Fraction(sum(dist.values()), 4096 ** len(slots)))


def ix(body: str) -> str:
    """Mirror browser_execute's async script wrapper without calling the bridge."""
    return f"(async () => {{\nconst args=null;\n{body}\n}})()"


INSTALL = ix(watch.overlay_source())


def assert_close(actual: float | None, expected: float, *, rel: float = 1e-6, label: str = "") -> None:
    assert isinstance(actual, (int, float)), f"{label}: expected numeric, got {actual!r}"
    assert math.isclose(actual, expected, rel_tol=rel, abs_tol=0.0), (
        label,
        actual,
        expected,
    )


def flat_text(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def ui_prob(value: float) -> str:
    """Match the overlay's 4-significant-digit percentage formatting."""
    return f"{100 * value:.4g}%"


def assert_gate(
    text: str,
    local: int,
    session: int,
    lifetime: int,
    *,
    level: str | None = None,
    exact: bool = False,
    bound: bool = False,
) -> None:
    flat = flat_text(text)
    low = flat.lower()
    assert re.search(rf"\blocal\s+n\s*=\s*{local}\b", low), flat
    assert re.search(rf"\bsession\s+n\s*=\s*{session}\b", low), flat
    assert re.search(rf"\blifetime\s+n\s*=\s*{lifetime}\b", low), flat
    assert "×27" in flat or "27×" in flat or re.search(r"[x*]\s*27\b", low), flat
    assert "not corrected for repeated looks" in low, flat
    if level is not None:
        assert level.lower() in low, flat
    if exact:
        assert "exact" in low, flat
    if bound:
        assert "bound" in low or "≤" in flat, flat


class Harness:
    """One isolated synthetic page with an offline fetch/XHR fixture."""

    def __init__(self, context: BrowserContext) -> None:
        self.context = context
        self.replies: deque[dict[str, object] | None] = deque()
        self.pending: list[Route] = []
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

    def intercept(self, route: Route) -> None:
        req = route.request
        if req.url == SITE and req.method == "GET":
            route.fulfill(content_type="text/html", body="<!doctype html><body>Fixture")
        elif req.url == ENDPOINT and req.method == "POST" and req.post_data == "fixture":
            if not self.replies:
                self.errors.append("unexpected fixture POST")
                route.abort()
                return
            reply = self.replies.popleft()
            if reply is None:
                self.pending.append(route)
            else:
                route.fulfill(json=reply)
        else:
            self.errors.append(f"unexpected {req.method} {req.resource_type} {req.url}")
            route.abort()

    def payloads(
        self, slots: list[int], *, rows: int = ROWS, risk_level: int = RISK_LEVEL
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

    def post(self, slots: list[int], *, rows: int = ROWS, risk_level: int = RISK_LEVEL) -> None:
        batch = self.payloads(slots, rows=rows, risk_level=risk_level)
        self.replies.extend(batch)
        got = self.page.evaluate(
            """async ([url, count]) => {
                const out = [];
                for (let i = 0; i < count; i++) {
                    const r = await fetch(url, {method: 'POST', body: 'fixture'});
                    out.push(await r.json());
                }
                return out;
            }""",
            [ENDPOINT, len(batch)],
        )
        assert got == batch and not self.replies

    def wait_status(self, drops: int, level: str | None = None) -> dict:
        self.page.wait_for_function(
            """([drops, level]) => {
                const s = window.__duelPlinkoOverlay && window.__duelPlinkoOverlay.status();
                return s && s.installed && s.version === 2 && s.drops === drops &&
                    (level === null || s.level === level);
            }""",
            arg=[drops, level],
            timeout=45000,
        )
        state = self.page.evaluate("window.__duelPlinkoOverlay.status()")
        assert state["installed"] is True and state["version"] == 2
        assert state["drops"] == drops, state
        if level is not None:
            assert state["level"] == level, state
            pill = self.host.locator("[data-level]")
            expect(pill).to_have_attribute("data-level", level)
            expect(pill).to_have_text(level.replace("_", " ").upper())
        return state

    def ensure_expanded(self) -> None:
        button = self.host.locator("[data-expand]")
        expect(button).to_be_visible()
        if button.inner_text().strip().lower() == "analyze":
            button.click()
        expect(button).to_have_text("Compact")

    def ensure_compact(self) -> None:
        button = self.host.locator("[data-expand]")
        expect(button).to_be_visible()
        if button.inner_text().strip().lower() == "compact":
            button.click()
        expect(button).to_have_text("Analyze")

    def tab(self, name: str) -> None:
        self.ensure_expanded()
        self.host.locator(f'[data-tab="{name}"]').click()

    def gate_text(self) -> str:
        node = self.host.locator("[data-gate]").first
        expect(node).to_be_visible()
        return node.inner_text()

    def matrix(self) -> dict[str, object]:
        self.tab("windows")
        rows = {}
        for window in (*WINDOWS, "session", "lifetime"):
            row = self.host.locator(f'[data-window="{window}"]').first
            expect(row).to_be_visible()
            rows[window] = row
        return rows

    def history(self) -> None:
        self.tab("history")
        expect(self.host.locator("[data-view]")).to_contain_text("Crossings")

    def crossings(self, window: str) -> object:
        return self.host.locator(f'[data-crossing="{window}"]').first

    def start_new_session(self) -> None:
        self.tab("data")
        button = self.host.locator("[data-new-session]")
        button.click()
        button.click()

    def reset_board(self) -> None:
        button = self.host.locator("[data-reset]")
        button.click()
        button.click()

    def reload_and_install(self, drops: int, level: str | None = None) -> dict:
        time.sleep(0.25)  # allow the debounced persistence flush
        self.page.reload(wait_until="load")
        expect(self.page.locator(HOST)).to_have_count(0)
        self.host = self.page.locator(HOST)
        initial = self.page.evaluate(INSTALL)
        assert initial["installed"] is True and initial["version"] == 2, initial
        return self.wait_status(drops, level)

    def finish(self) -> None:
        assert not self.errors, self.errors
        assert not self.replies, self.replies
        assert not self.pending, len(self.pending)
        self.page.close()


def journey_critical_session_reload(context: BrowserContext) -> None:
    h = Harness(context)
    # --- Insufficient data warmup -------------------------------------------
    state = h.wait_status(0, "insufficient_data")
    assert state["p"] is None, state
    gate = h.gate_text()
    assert_gate(gate, 0, 0, 0, level="insufficient data")
    print("PASS initial insufficient_data and gate evidence")

    # --- Critical case: one edge then 50 centers on 12 Medium ---------------
    # Local last-50 is all centers (raw p ~4.63e-33) but session/lifetime
    # include the edge (p ~0.457); 27x cap => gate must remain normal.
    h.post([0] + [6] * 50)
    state = h.wait_status(51, "normal")
    assert_close(state["p"], P50_CENTERS, label="raw local 50 p")
    gate = h.gate_text()
    assert_gate(gate, 50, 51, 51, level="normal", exact=True)
    assert "×3" in flat_text(gate), gate
    assert "withheld" in gate.lower(), gate

    rows = h.matrix()
    for window in ("10", "25", "50"):
        row = rows[window]
        assert row.get_attribute("data-n") == window
        assert row.get_attribute("data-rtp") is not None
        assert row.get_attribute("data-net") is not None
        assert row.get_attribute("data-gated-level") == "normal", window
        adjusted = row.get_attribute("data-adjusted")
        assert adjusted is not None, window
        assert_close(float(adjusted), 1.0, rel=1e-9, label=f"window {window} adjusted")
        assert "NORMAL" in row.inner_text().upper(), window
    for window in ("100", "250"):
        row = rows[window]
        assert row.get_attribute("data-n") == "51"
        assert row.get_attribute("data-gated-level") == "insufficient_data", window
        assert row.get_attribute("data-adjusted") is None, window
    for scope in ("session", "lifetime"):
        row = rows[scope]
        assert row.get_attribute("data-n") == "51"
        assert row.get_attribute("data-rtp") is not None
        assert row.get_attribute("data-net") is not None

    h.history()
    assert h.host.locator("[data-crossing]").count() == 0
    assert "no recorded crossings" in h.host.locator("[data-view]").inner_text().lower()
    h.ensure_compact()
    assert h.host.locator("[data-alerts]").inner_text().strip() == ""
    print("PASS critical edge+50 centers: local extreme, combined normal, no crossing")

    # --- Collapsed level update and restore ---------------------------------
    h.host.locator("[data-collapse]").click()
    expect(h.host.locator("[data-body]")).to_be_hidden()
    h.post([6])
    state = h.wait_status(52, "normal")
    assert_close(state["p"], P50_CENTERS, label="raw local 50 p while collapsed")
    expect(h.host.locator("[data-level]")).to_have_attribute("data-level", "normal")
    h.host.locator("[data-collapse]").click()
    expect(h.host.locator("[data-body]")).to_be_visible()
    print("PASS collapsed pill tracks gated classification")

    # --- Session split: session 0 => insufficient_data ----------------------
    h.start_new_session()
    state = h.wait_status(52, "insufficient_data")
    assert_close(state["p"], P50_CENTERS, label="raw local 50 p after session split")
    h.tab("overview")
    gate = h.gate_text()
    assert_gate(gate, 50, 0, 52, level="insufficient data")
    assert "need 50 session drops" in gate.lower(), gate
    print("PASS session split with incomplete session gate")

    # --- Collapsed transition to true combined extreme ----------------------
    # New session receives 50 centers: session p ~4.63e-33, lifetime includes
    # the original edge (p ~3.28e-7); 27x still yields extreme (~8.85e-6).
    h.host.locator("[data-collapse]").click()
    expect(h.host.locator("[data-body]")).to_be_hidden()
    h.post([6] * 50)
    state = h.wait_status(102, "extreme")
    assert_close(state["p"], P50_CENTERS, label="raw local 50 p at extreme")
    expect(h.host.locator("[data-level]")).to_have_attribute("data-level", "extreme")
    h.host.locator("[data-collapse]").click()
    expect(h.host.locator("[data-body]")).to_be_visible()
    h.tab("overview")
    gate = h.gate_text()
    assert_gate(gate, 50, 50, 102, level="extreme", exact=True)
    assert "×4" in flat_text(gate), gate

    overall_102 = max(P50_CENTERS, exact_lower_tail([0] + [6] * 101))
    rows = h.matrix()
    for window in ("10", "25", "50"):
        row = rows[window]
        assert row.get_attribute("data-gated-level") == "extreme", window
        adjusted = row.get_attribute("data-adjusted")
        assert adjusted is not None, window
        local_window_p = P_CENTER ** int(window)
        expected_window = min(1.0, 27 * max(local_window_p * 4, overall_102))
        assert_close(
            float(adjusted), expected_window, rel=1e-4, label=f"102 {window} adjusted"
        )
        assert "EXTREME" in row.inner_text().upper(), window
    for window in ("100", "250"):
        row = rows[window]
        assert row.get_attribute("data-gated-level") == "insufficient_data", window
        assert row.get_attribute("data-adjusted") is None, window

    h.history()
    view_text = h.host.locator("[data-view]").inner_text()
    assert h.host.locator('[data-crossing="50"]').count() >= 1
    assert "historical signals only" in view_text.lower(), view_text
    crossing = h.crossings("50").inner_text()
    low_cross = flat_text(crossing).lower()
    assert "extreme" in low_cross and "session" in low_cross and "lifetime" in low_cross, crossing
    assert "27" in low_cross, crossing
    print("PASS collapsed extreme, 27x gate values and gated crossings")

    # --- Reload persistence while extreme -----------------------------------
    state = h.reload_and_install(102, "extreme")
    assert_close(state["p"], P50_CENTERS, label="raw local 50 p after reload")
    gate = h.gate_text()
    assert_gate(gate, 50, 50, 102, level="extreme", exact=True)
    h.history()
    assert h.host.locator('[data-crossing="50"]').count() >= 1
    print("PASS reload persistence of extreme state and history")

    # --- Recover above mean: old crossing must be historical, not current ---
    h.post([0] * 50)
    state = h.wait_status(152, "normal")
    assert state["p"] is None or state["p"] > 0.5, state
    h.tab("overview")
    gate = h.gate_text()
    assert_gate(gate, 50, 100, 152, level="normal")
    h.ensure_compact()
    alerts = h.host.locator("[data-alerts]").inner_text()
    assert "historical" in alerts.lower(), alerts
    assert "drop #102" in alerts.lower(), alerts
    h.history()
    assert h.host.locator('[data-crossing="50"]').count() >= 1
    print("PASS recovery keeps old crossing historical, current level normal")

    state = h.reload_and_install(152, "normal")
    assert state["level"] == "normal"
    assert_gate(h.gate_text(), 50, 100, 152, level="normal")
    h.history()
    assert h.host.locator('[data-crossing="50"]').count() >= 1
    print("PASS reload persistence after recovery")
    h.finish()


def scenario_all_centers_stress(context: BrowserContext) -> None:
    h = Harness(context)
    h.wait_status(0, "insufficient_data")
    # --- All centers: both local and broader evidence support extreme -------
    h.post([6] * 51)
    state = h.wait_status(51, "extreme")
    assert_close(state["p"], P50_CENTERS, label="raw local 50 p at 51 centers")
    gate = h.gate_text()
    assert_gate(gate, 50, 51, 51, level="extreme", exact=True)
    assert "×3" in flat_text(gate), gate

    expected_51 = min(1.0, 27 * max(P50_CENTERS * 3, P51_CENTERS))
    row50 = h.matrix()["50"]
    assert row50.get_attribute("data-gated-level") == "extreme"
    adjusted = row50.get_attribute("data-adjusted")
    assert adjusted is not None
    assert_close(float(adjusted), expected_51, rel=1e-4, label="51 centers adjusted")
    print("PASS all centers extreme gate and formula")

    # --- >250 stress: longer windows use a rigorous bound, not exact CDF ----
    h.post([6] * 249)
    state = h.wait_status(300, "extreme")
    assert_close(state["p"], P50_CENTERS, label="raw local 50 p at 300")
    h.tab("overview")
    gate = h.gate_text()
    assert_gate(gate, 50, 300, 300, level="extreme", exact=True, bound=True)
    assert "×5" in flat_text(gate), gate
    rows = h.matrix()
    life = rows["lifetime"]
    assert life.get_attribute("data-n") == "300"
    life_text = life.inner_text()
    assert "≤" in life_text or "bound" in life_text.lower(), life_text
    row250 = rows["250"]
    assert row250.get_attribute("data-n") == "250"
    assert row250.get_attribute("data-gated-level") == "extreme"
    print("PASS >250 window conservative bound and extreme gate")

    # --- Archived history after persist/reload at 400 drops ----------------
    h.post([6] * 100)
    state = h.wait_status(400, "extreme")
    assert_close(state["p"], P50_CENTERS, label="raw local 50 p at 400")
    state = h.reload_and_install(400, "extreme")
    assert_close(state["p"], P50_CENTERS, label="raw local 50 p after 400 reload")
    expect(h.host.locator("[data-attribution]")).to_contain_text("archived")
    gate = h.gate_text()
    assert_gate(gate, 50, 400, 400, level="extreme", exact=True, bound=True)
    rows = h.matrix()
    assert rows["lifetime"].get_attribute("data-n") == "400"
    assert rows["250"].get_attribute("data-n") == "250"
    assert rows["250"].get_attribute("data-gated-level") == "extreme"
    h.history()
    assert h.host.locator("[data-crossing]").count() >= 1
    print("PASS 400-drop archive/reload persistence and gated history")
    h.finish()


def scenario_adverse_above_mean_and_late(context: BrowserContext) -> None:
    h = Harness(context)
    h.wait_status(0, "insufficient_data")
    # --- 50 edges: above mean => normal, never an excessive-win alert ------
    h.post([0] * 50)
    state = h.wait_status(50, "normal")
    assert state["p"] is None or state["p"] > 0.5, state
    gate = h.gate_text()
    assert_gate(gate, 50, 50, 50, level="normal")
    print("PASS above-mean 50 edges stays normal")

    # --- Local extreme under an above-mean session/lifetime must stay gated -
    h.post([6] * 50)
    state = h.wait_status(100, "normal")
    assert_close(state["p"], P50_CENTERS, label="raw local 50 p with above-mean overall")
    gate = h.gate_text()
    assert_gate(gate, 50, 100, 100, level="normal")
    assert "withheld" in gate.lower(), gate
    h.history()
    assert h.host.locator("[data-crossing]").count() == 0
    print("PASS local extreme suppressed by above-mean broader evidence")

    # --- Late response across confirmed board reset is ignored --------------
    h.replies.append(None)
    with h.page.expect_request(ENDPOINT):
        late = h.page.evaluate_handle(
            """url => ({reply: fetch(url, {method: 'POST', body: 'fixture'})
                .then(r => r.json())})""",
            ENDPOINT,
        )
    h.reset_board()
    h.wait_status(0, "insufficient_data")
    result = {
        "success": True,
        "data": {"id": "late-1", "rows": ROWS, "risk_level": RISK_LEVEL, "final_slot": 6},
    }
    h.pending.pop().fulfill(json=result)
    assert late.evaluate("p => p.reply") == result
    time.sleep(0.2)
    state = h.wait_status(0, "insufficient_data")
    assert state["p"] is None
    h.post([6])
    state = h.wait_status(1, "insufficient_data")
    assert state["p"] is None
    expect(h.host.locator("[data-drops]")).to_have_text("1")
    print("PASS late response across reset does not corrupt gated state")
    h.finish()


def scenario_veto_lifetime(context: BrowserContext) -> None:
    """Local 50 and current session extreme, but prior-session edge vetoes lifetime."""
    h = Harness(context)
    h.wait_status(0, "insufficient_data")
    h.post([0])
    h.wait_status(1, "insufficient_data")
    h.start_new_session()
    h.wait_status(1, "insufficient_data")

    h.host.locator("[data-collapse]").click()
    expect(h.host.locator("[data-body]")).to_be_hidden()
    h.post([6] * 50)
    state = h.wait_status(51, "normal")
    assert_close(state["p"], P50_CENTERS, label="veto-lifetime raw local p")
    expect(h.host.locator("[data-level]")).to_have_attribute("data-level", "normal")
    h.host.locator("[data-collapse]").click()
    expect(h.host.locator("[data-body]")).to_be_visible()

    h.tab("overview")
    gate = h.gate_text()
    assert_gate(gate, 50, 50, 51, level="normal", exact=True)
    flat = flat_text(gate)
    assert ui_prob(P50_CENTERS) in flat, gate
    assert ui_prob(exact_lower_tail([0] + [6] * 50)) in flat, gate
    assert "×3" in flat, gate
    assert "withheld" in gate.lower(), gate

    rows = h.matrix()
    row50 = rows["50"]
    assert row50.get_attribute("data-n") == "50"
    assert row50.get_attribute("data-gated-level") == "normal"
    assert_close(float(row50.get_attribute("data-adjusted")), 1.0, rel=1e-9)
    assert "NORMAL" in row50.inner_text().upper()
    assert rows["session"].get_attribute("data-n") == "50"
    assert rows["lifetime"].get_attribute("data-n") == "51"
    h.history()
    assert h.host.locator("[data-crossing]").count() == 0
    assert "no recorded crossings" in h.host.locator("[data-view]").inner_text().lower()
    h.ensure_compact()
    assert h.host.locator("[data-alerts]").inner_text().strip() == ""
    print("PASS veto lifetime: local/session extreme suppressed by lifetime edge, no 50 crossing")
    h.finish()


def scenario_veto_session(context: BrowserContext) -> None:
    """140 prior centers plus session edge+50 centers: session vetoes lifetime."""
    h = Harness(context)
    h.wait_status(0, "insufficient_data")
    h.post([6] * 140)
    h.wait_status(140, "extreme")
    h.history()
    prior_50_count = h.host.locator('[data-crossing="50"]').count()
    assert prior_50_count >= 1
    prior_all_count = h.host.locator("[data-crossing]").count()

    h.start_new_session()
    h.wait_status(140, "insufficient_data")
    h.host.locator("[data-collapse]").click()
    expect(h.host.locator("[data-body]")).to_be_hidden()
    h.post([0] + [6] * 50)
    state = h.wait_status(191, "normal")
    assert_close(state["p"], P50_CENTERS, label="veto-session raw local p")
    expect(h.host.locator("[data-level]")).to_have_attribute("data-level", "normal")
    h.host.locator("[data-collapse]").click()
    expect(h.host.locator("[data-body]")).to_be_visible()

    session_p = exact_lower_tail([0] + [6] * 50)
    lifetime_p = exact_lower_tail([6] * 140 + [0] + [6] * 50)
    h.tab("overview")
    gate = h.gate_text()
    assert_gate(gate, 50, 51, 191, level="normal", exact=True)
    flat = flat_text(gate)
    assert ui_prob(P50_CENTERS) in flat, gate
    assert ui_prob(session_p) in flat, gate
    assert ui_prob(lifetime_p) in flat, gate
    assert "×4" in flat, gate
    assert "withheld" in gate.lower(), gate

    rows = h.matrix()
    row50 = rows["50"]
    assert row50.get_attribute("data-n") == "50"
    assert row50.get_attribute("data-gated-level") == "normal"
    assert_close(float(row50.get_attribute("data-adjusted")), 1.0, rel=1e-9)
    assert "NORMAL" in row50.inner_text().upper()
    assert rows["session"].get_attribute("data-n") == "51"
    assert rows["lifetime"].get_attribute("data-n") == "191"

    h.history()
    assert h.host.locator('[data-crossing="50"]').count() == prior_50_count
    assert h.host.locator("[data-crossing]").count() == prior_all_count
    h.ensure_compact()
    alerts = h.host.locator("[data-alerts]").inner_text()
    if alerts.strip():
        assert "historical" in alerts.lower(), alerts
    print("PASS veto session: local/lifetime extreme suppressed by session edge+50 centers, no new crossing")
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
                ("critical/session/reload", journey_critical_session_reload),
                ("all-centers/stress/archive", scenario_all_centers_stress),
                ("above-mean/late", scenario_adverse_above_mean_and_late),
                ("veto-lifetime", scenario_veto_lifetime),
                ("veto-session", scenario_veto_session),
            ):
                context = browser.new_context(offline=True, service_workers="block")
                try:
                    scenario(context)
                finally:
                    context.close()
                print(f"PASS scenario: {label}")
        finally:
            browser.close()
    print("PASS e2e_plinko_gate")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
