"""Offline Chromium acceptance for the manual Plinko stop reminder.

Covers the legacy synthetic tracker mount through watch.study_source("stop-panel")
and the auto-installed v2 reminder. No live tab, bridge, network or game control.
"""

from __future__ import annotations

import sys
from pathlib import Path

from playwright.sync_api import BrowserContext, expect, sync_playwright

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "tools"))

import plinko_watch as watch
from e2e_plinko_log import LegacyHarness, V2Harness, ix

SITE_KEY = "duel_plinko_stop_v1"
STOP = "[data-stop-bar]"
LEGACY_AUGMENT = r"""
(() => {
  const root = document.getElementById('duel-plinko-tracker-host').shadowRoot;
  const section = document.createElement('section');
  section.appendChild(document.createElement('header'));
  root.appendChild(section);
  window.__legacyBoard.level = 'normal';
  const overlay = window.__duelPlinkoOverlay;
  const status = overlay.status;
  overlay.status = () => ({...status(), level: window.__legacyBoard.level});
})()
"""


def legacy_drop(
    h: LegacyHarness,
    n: int,
    level: str,
    *,
    rows: int = 16,
    risk: str = "high",
    slot: int = 6,
) -> None:
    h.page.evaluate(
        """async ([n, level, rows, risk, slot]) => {
            Object.assign(window.__legacyBoard, {rows, risk, level});
            window.__setLeaves([[n, slot]], n);
            await Promise.resolve();
            await new Promise(resolve => setTimeout(resolve, 0));
        }""",
        [n, level, rows, risk, slot],
    )


def scenario_legacy(context: BrowserContext) -> None:
    """Legacy dynamic signal mount, 11-Watch threshold, ack, rare, config, reload."""
    h = LegacyHarness(context)
    h.clear_storage()
    h.set_leaves([(1, 6), (2, 7)], drops=2)
    h.page.evaluate(LEGACY_AUGMENT)
    native = h.page.evaluate_handle(
        "[window.fetch, XMLHttpRequest.prototype.open, XMLHttpRequest.prototype.send, window.WebSocket]"
    )
    mounted = h.page.evaluate(ix(watch.study_source("stop-panel")))
    assert mounted == {"mounted": True}, mounted
    stop = h.page.locator(STOP)
    alert = stop.locator("[data-stop-alert]")
    count = stop.locator("[data-stop-count]")
    expect(count).to_have_text("Watch 0 / 11 · Rare+")
    expect(alert).to_be_hidden()

    # Old/backfilled leaves and same-counter redraws never step.
    legacy_drop(h, 2, "normal", slot=7)
    expect(count).to_have_text("Watch 0 / 11 · Rare+")
    for n in range(3, 13):
        legacy_drop(h, n, "watch")
        if n == 3:
            expect(count).to_have_text("Watch 1 / 11 · Rare+")
    expect(count).to_have_text("Watch 10 / 11 · Rare+")
    expect(alert).to_be_hidden()
    legacy_drop(h, 13, "watch")
    expect(count).to_have_text("Watch 11 / 11 · Rare+")
    expect(alert).to_be_visible()
    expect(alert).to_contain_text("STOP")
    expect(alert).to_contain_text("16 high")
    expect(alert).to_contain_text("11 consecutive Watch rolls")
    legacy_drop(h, 13, "watch", slot=8)
    expect(count).to_have_text("Watch 11 / 11 · Rare+")
    expect(alert).to_contain_text("11 consecutive Watch rolls")

    # Acknowledge suppresses repeat Watch alerts until the level clears or escalates.
    stop.locator("[data-stop-ack]").click()
    expect(alert).to_be_hidden()
    legacy_drop(h, 14, "watch")
    expect(alert).to_be_hidden()
    legacy_drop(h, 15, "rare")
    expect(alert).to_be_visible()
    expect(alert).to_contain_text("RARE")
    expect(count).to_have_text("Watch 0 / 11 · Rare+")
    stop.locator("[data-stop-ack]").click()
    legacy_drop(h, 16, "normal")
    legacy_drop(h, 17, "extreme")
    expect(alert).to_be_visible()
    expect(alert).to_contain_text("EXTREME")
    stop.locator("[data-stop-ack]").click()
    expect(alert).to_be_hidden()

    # Custom rules: validation, save, persistence, disabled Rare, threshold, skips/board switch.
    stop.locator("[data-stop-rules]").click()
    limit = stop.locator("[data-stop-limit]")
    watch_box = stop.locator("[data-stop-watch]")
    rare_box = stop.locator("[data-stop-rare]")
    editor = stop.locator("[data-stop-editor]")
    expect(editor).to_be_visible()
    expect(limit).to_have_value("10")
    assert watch_box.is_checked() and rare_box.is_checked()
    limit.fill("2.5")
    stop.locator("[data-stop-save]").click()
    expect(stop.locator("[data-stop-error]")).to_contain_text("whole number")
    assert h.page.evaluate("localStorage.getItem('duel_plinko_stop_v1')") is None
    limit.fill("2")
    rare_box.uncheck()
    stop.locator("[data-stop-save]").click()
    expect(editor).to_be_hidden()
    assert h.page.evaluate("JSON.parse(localStorage.getItem('duel_plinko_stop_v1'))") == {
        "watch": True,
        "limit": 2,
        "rare": False,
    }, "bad stop config"
    expect(count).to_have_text("Watch 0 / 3")
    legacy_drop(h, 18, "watch")
    legacy_drop(h, 19, "watch")
    expect(count).to_have_text("Watch 2 / 3")
    expect(alert).to_be_hidden()
    legacy_drop(h, 20, "watch")
    expect(alert).to_be_visible()
    expect(alert).to_contain_text("3 consecutive Watch rolls")
    stop.locator("[data-stop-ack]").click()
    legacy_drop(h, 21, "rare")
    expect(alert).to_be_hidden()
    expect(count).to_have_text("Watch 0 / 3")

    # Counter skip resets before applying the observed level; board switch clears counts.
    legacy_drop(h, 22, "watch")
    legacy_drop(h, 23, "watch")
    expect(count).to_have_text("Watch 2 / 3")
    legacy_drop(h, 25, "watch")
    expect(count).to_have_text("Watch 1 / 3")
    expect(alert).to_be_hidden()
    legacy_drop(h, 26, "watch", rows=12, risk="low")
    expect(count).to_have_text("Watch 0 / 3")
    legacy_drop(h, 27, "watch", rows=12, risk="low")
    expect(count).to_have_text("Watch 1 / 3")

    assert h.page.evaluate("localStorage.getItem('duel_plinko_streak_v1')") is None
    assert h.page.evaluate("Object.keys(localStorage)") == [SITE_KEY]
    assert h.page.evaluate(
        "([fetch, open, send, ws]) => window.fetch === fetch &&"
        " XMLHttpRequest.prototype.open === open && XMLHttpRequest.prototype.send === send &&"
        " window.WebSocket === ws",
        native,
    )

    # Reload remounts settings from the separate stop key only.
    h.page.reload(wait_until="load")
    h.setup_page()
    h.set_leaves([(1, 6)], drops=1)
    h.page.evaluate(LEGACY_AUGMENT)
    remounted = h.page.evaluate(ix(watch.study_source("stop-panel")))
    assert remounted == {"mounted": True}, remounted
    expect(stop).to_be_visible()
    expect(count).to_have_text("Watch 0 / 3")
    expect(alert).to_be_hidden()
    stop.locator("[data-stop-rules]").click()
    expect(stop.locator("[data-stop-limit]")).to_have_value("2")
    assert stop.locator("[data-stop-watch]").is_checked()
    assert not stop.locator("[data-stop-rare]").is_checked()
    h.finish()


def scenario_v2(context: BrowserContext) -> None:
    """V2 combined-gate veto, extreme all-center run, collapsed alert and ack."""
    h = V2Harness(context)
    h.select_board(12, "medium")
    def post(slots: list[int]) -> None:
        h.post(slots, rows=12, risk_level=2)
    stop = h.host.locator(STOP)
    expect(stop).to_have_count(1)
    alert = stop.locator("[data-stop-alert]")
    count = stop.locator("[data-stop-count]")
    gate = h.host.locator('[data-gate="50"]')
    expect(count).to_have_text("Watch 0 / 11 · Rare+")
    expect(alert).to_be_hidden()

    # 12 Medium: one edge then 49 centers => 50 drops at NORMAL.
    post([0] + [6] * 49)
    h.wait_status(50, rows=12, risk="medium")
    expect(gate).to_contain_text("NORMAL")
    expect(alert).to_be_hidden()

    # Ten more centers: raw local tail is EXTREME, but the session/lifetime gate vetoes it.
    post([6] * 10)
    h.wait_status(60, rows=12, risk="medium")
    assert h.page.evaluate("window.__duelPlinkoOverlay.status().level") == "normal"
    expect(gate).to_contain_text("NORMAL")
    expect(gate).to_contain_text("stronger alert withheld")
    expect(alert).to_be_hidden()
    expect(count).to_have_text("Watch 0 / 11 · Rare+")

    # All centers: 7 Watch rolls then RARE at 92; EXTREME at 97.
    post([6] * 31)
    h.wait_status(91, rows=12, risk="medium")
    expect(count).to_have_text("Watch 7 / 11 · Rare+")
    expect(alert).to_be_hidden()
    post([6])
    h.wait_status(92, rows=12, risk="medium")
    expect(alert).to_be_visible()
    expect(alert).to_contain_text("STOP")
    expect(alert).to_contain_text("RARE")
    post([6] * 5)
    h.wait_status(97, rows=12, risk="medium")
    expect(alert).to_be_visible()
    expect(alert).to_contain_text("12 medium")
    expect(alert).to_contain_text("EXTREME")
    expect(count).to_have_text("Watch 0 / 11 · Rare+")

    # Alert remains visible when the tracker body is collapsed; ack holds same level.
    h.host.locator("[data-collapse]").click()
    expect(h.host.locator("[data-body]")).to_be_hidden()
    expect(alert).to_be_visible()
    stop.locator("[data-stop-ack]").click()
    expect(alert).to_be_hidden()
    post([6])
    h.wait_status(98, rows=12, risk="medium")
    expect(alert).to_be_hidden()
    assert h.page.evaluate("localStorage.getItem('duel_plinko_stop_v1')") is None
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
                ("legacy/stop", scenario_legacy),
                ("v2/stop", scenario_v2),
            ):
                context = browser.new_context(offline=True, service_workers="block")
                try:
                    scenario(context)
                finally:
                    context.close()
                print(f"PASS scenario: {label}")
        finally:
            browser.close()
    print("PASS e2e_plinko_stop")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
