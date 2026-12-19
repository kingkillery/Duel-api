"""Offline Chromium acceptance: py -3.13 tests/e2e_plinko_overlay.py

No IX, operator profile, credentials or external traffic. Only the page fixture
issues requests; an offline context intercepts every one before navigation.
"""

from __future__ import annotations

import math
import sys
from collections import deque
from pathlib import Path

from playwright.sync_api import BrowserContext, Route, expect, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import plinko_watch as watch


def ix(body: str) -> str:
    """Mirror browser_execute's async script wrapper without calling the bridge."""
    return f"(async () => {{\nconst args=null;\n{body}\n}})()"


def drive(context: BrowserContext) -> None:
    """Exercise the shipped script through a real page's fetch, XHR and shadow DOM."""
    install = ix(watch.overlay_source())
    site = "https://duel.com/games/plinko"
    other = "https://duel.com.invalid/games/plinko"
    endpoint = "https://duel.com/api/v2/games/plinko/bet"
    documents = deque([site, other])
    replies: deque[dict[str, object] | None] = deque()
    pending: list[Route] = []
    errors: list[str] = []

    def intercept(route: Route) -> None:
        """Fulfill only planned documents and fixture POSTs, never forward."""
        req = route.request
        if documents and req.url == documents[0] and req.method == "GET":
            documents.popleft()
            route.fulfill(content_type="text/html", body="<!doctype html><body>Fixture")
        elif (
            replies
            and req.url == endpoint
            and req.method == "POST"
            and req.post_data == "fixture"
        ):
            reply = replies.popleft()
            if reply is None:
                pending.append(route)
            else:
                route.fulfill(json=reply)
        else:
            errors.append(f"unexpected {req.method} {req.resource_type}")
            route.abort()

    context.route("**/*", intercept)
    page = context.new_page()
    page.set_default_timeout(5000)
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.on("websocket", lambda _: errors.append("unexpected websocket"))
    page.goto(site)
    host = page.locator("#duel-plinko-tracker-host")
    native = "[fetch, XMLHttpRequest.prototype.open, XMLHttpRequest.prototype.send]"
    originals = page.evaluate_handle(native)

    def post(*, count: int = 1, xhr: bool = False, **data: object) -> None:
        """Simulate completed drops and verify the page can still read each reply."""
        expected = [{"success": True, "data": data}] * count
        replies.extend(expected)
        actual = page.evaluate(
            """async ([url, count, xhr]) => {
                const results = [];
                for (let i = 0; i < count; ++i) {
                    if (xhr) {
                        results.push(await new Promise((resolve, reject) => {
                            const req = new XMLHttpRequest();
                            req.open('POST', url);
                            req.responseType = 'json';
                            req.onload = () => resolve(req.response);
                            req.onerror = reject;
                            req.send('fixture');
                        }));
                    } else {
                        const r = await fetch(url, {method: 'POST', body: 'fixture'});
                        results.push(await r.json());
                    }
                }
                return results;
            }""",
            [endpoint, count, xhr],
        )
        assert actual == expected and not replies

    def check(drops: int, level: str = "insufficient_data", **board: object) -> dict:
        """Wait for asynchronous response clones, then check the public status."""
        expect(host.locator("[data-drops]")).to_have_text(str(drops))
        expect(host.get_by_role("progressbar")).to_have_attribute(
            "aria-valuenow", str(min(drops, 50))
        )
        state = page.evaluate("window.__duelPlinkoOverlay.status()")
        expected = {
            "installed": True,
            "rows": 12,
            "risk": "medium",
            "threshold": 0.001,
            "drops": drops,
            "level": level,
            "p": None if drops < 50 else state["p"],
            **board,
        }
        assert state['version'] == 2 and expected.items() <= state.items(), state
        return state

    def detached() -> None:
        """A dismissed or refused overlay must leave the page untouched."""
        expect(host).to_have_count(0)
        assert page.evaluate("!window.__duelPlinkoOverlay")
        assert page.evaluate(f"a => a.every((fn,i) => fn === {native}[i])", originals)

    initial = page.evaluate(install)
    pill = host.locator("[data-level]")
    alerts = host.locator("[data-alerts] .adrop")
    expect(pill).to_be_visible()
    expect(pill).to_have_text("INSUFFICIENT DATA")
    assert host.evaluate("el => !!el.shadowRoot")
    assert initial == check(0) and not errors, errors
    post(final_slot=0)
    post(final_slot=6, count=48)
    warm = check(49)
    again = page.evaluate(install)
    assert again == warm, (warm, again)
    expect(host).to_have_count(1)
    print("PASS passive install, 49-drop warmup and reinjection")

    # At 51 the edge expires locally but remains in both broader histories.
    # An extreme local probability alone must not raise a level or a crossing.
    post(final_slot=6)
    recovered = check(50, "normal")["p"]
    assert 0.01 < recovered <= 1
    toggle = host.locator("[data-collapse]")
    rows = host.locator("[data-rows]")
    toggle.click()
    expect(rows).to_be_hidden()
    bar = host.locator('[data-hist] .bar').first.element_handle()
    post(final_slot=6)
    rare = check(51, "normal")["p"]
    assert math.isclose(rare, (math.comb(12, 6) / 4096) ** 50)
    expect(pill).to_have_text("NORMAL")
    assert bar and bar.evaluate('el => el.isConnected')  # No hidden rebuild.
    toggle.click()
    expect(rows).to_be_visible()
    assert not bar.evaluate('el => el.isConnected')  # Redrawn on expansion.
    expect(pill).to_have_text("NORMAL")
    expect(alerts).to_have_count(0)
    gate = host.locator('[data-gate="50"]')
    for value in ("Local n=50", "Session n=51", "Lifetime n=51", "×27 boards"):
        expect(gate).to_contain_text(value)
    post(xhr=True, round={"final_slot": 12})
    assert check(52, "normal")["p"] == recovered
    expect(pill).to_have_text("NORMAL")
    expect(alerts).to_have_count(0)
    print("PASS collapsed gate, withheld local signal and XHR recovery")

    rows.select_option("8")
    check(0, rows=8)
    expect(alerts).to_have_count(0)
    post(final_slot=4)
    check(1, rows=8)
    risk = host.locator("[data-risk]")
    risk.select_option("high")
    check(0, rows=8, risk="high")
    post(final_slot=4, count=2)
    check(2, rows=8, risk="high")
    post(final_slot=9, rows=10, risk_level=1)
    check(1, rows=10, risk="low")
    expect(rows).to_have_value("10")
    reset = host.locator("[data-reset]")
    reset.click()
    check(1, rows=10, risk="low")
    reset.click()
    check(0, rows=10, risk="low")
    host.locator("[data-threshold]").select_option("0.01")
    check(0, rows=10, risk="low", threshold=0.01)
    print("PASS manual and automatic board changes, reset and threshold")

    host.locator("[data-close]").click()
    detached()
    assert page.evaluate(install)['lifetimeDrops'] == 55
    rows.select_option('12')

    risk.select_option("high")
    post(final_slot=6, count=2)
    check(2, risk="high")
    post(final_slot=5, rows=10)
    check(1, rows=10, risk="high")
    expect(rows).to_have_value("10")
    rows.select_option("8")
    post(final_slot=4, count=2)
    check(4, rows=8, risk="high")
    post(final_slot=3, risk_level=1)
    check(1, rows=8, risk="low")
    expect(risk).to_have_value("low")
    post(final_slot=9)  # Valid for some boards, but not our manual eight rows.
    expect(host.locator('[data-warning]')).to_contain_text('1 gap')
    assert check(1, rows=8, risk="low")['gaps'] == 1
    post(final_slot=4)
    check(2, rows=8, risk="low")
    post(xhr=True)  # Successful response without a slot.
    expect(host.locator('[data-warning]')).to_contain_text('2 gaps')
    assert check(2, rows=8, risk="low")['gaps'] == 2
    print("PASS partial hints, off-board slot and malformed success")

    assert page.evaluate(ix(watch.overlay_remove_source()))["removed"] is True
    detached()

    # Hold a real fixture fetch across the two-click reset, then let the page
    # consume it. Only the subsequent drop should enter the new window.
    assert page.evaluate(install)['gaps'] == 2
    rows.select_option('12')
    risk.select_option('medium')
    check(52, 'normal')
    reset.click()
    reset.click()
    post(final_slot=6)
    check(1)
    replies.append(None)
    with page.expect_request(endpoint):
        late = page.evaluate_handle(
            """url => ({reply: fetch(url, {method: 'POST', body: 'fixture'})
                .then(r => r.json())})""",
            endpoint,
        )
    reset.click()
    reset.click()
    check(0)
    result = {"success": True, "data": {"final_slot": 5}}
    pending.pop().fulfill(json=result)
    assert late.evaluate("p => p.reply") == result
    post(xhr=True, final_slot=3)
    expect(host.locator("[data-recent] [role=listitem]")).to_contain_text("S3")
    check(1)
    print("PASS late fetch ignored after confirmed reset")

    # Positive control: the same local tail, now supported by both other scopes.
    reset.click(click_count=2)
    post(final_slot=6, count=50)
    assert check(50, "extreme")["p"] == rare
    expect(pill).to_have_text("EXTREME")
    expect(alerts).to_have_text("Drop #50")
    expand = host.locator("[data-expand]")
    expand.click()
    host.locator('[data-tab="windows"]').click()
    primary = host.locator('[data-window="50"]')
    expect(primary).to_have_attribute("data-gated-level", "extreme")
    assert math.isclose(float(primary.get_attribute("data-adjusted")), rare * 3 * 27)
    host.locator('[data-tab="history"]').click()
    crossing = host.locator('[data-crossing="50"]')
    expect(crossing).to_contain_text("Session n=50")
    expect(crossing).to_contain_text("Lifetime n=50")
    host.locator('[data-tab="data"]').click()
    host.locator("[data-new-session]").click(click_count=2)
    assert check(50)["p"] == rare  # Session reset does not erase the local tail.
    expect(pill).to_have_text("INSUFFICIENT DATA")
    expand.click()
    expect(gate).to_contain_text("Session n=0")
    expect(host.locator("[data-alerts]")).to_contain_text("Historical crossing")
    print("PASS supported signal, gated matrix, crossing history and session restart")

    toggle.click()
    expect(rows).to_be_hidden()
    panel = host.get_by_role("region")
    width, height = page.evaluate("[innerWidth, innerHeight]")
    host.locator("[data-drag]").hover(position={"x": 20, "y": 20})
    page.mouse.down()
    page.mouse.move(width // 2, height // 2)
    assert panel.evaluate("el => el.getBoundingClientRect().top < innerHeight / 2")
    page.mouse.move(width - 1, height - 1)
    page.mouse.up()
    corner = panel.bounding_box()
    assert corner and corner["x"] + corner["width"] >= width - 32
    assert corner["y"] + corner["height"] >= height - 32
    toggle.click()
    expect(rows).to_be_visible()
    expect(panel).to_be_in_viewport(ratio=1)
    print("PASS expansion stays on-screen after a collapsed drag")

    page.evaluate("history.pushState(null, '', '/games/dice')")
    detached()
    page.go_back()
    expect(page).to_have_url(site)
    detached()
    print("PASS automatic teardown on pushState, no revival on Back")

    page.evaluate("history.replaceState(null, '', '/games/dice')")
    assert page.evaluate(install)["installed"] is False
    detached()
    page.goto(other)
    originals = page.evaluate_handle(native)
    assert page.evaluate(install)["installed"] is False
    detached()
    assert not documents and not errors, errors
    print("PASS teardown and wrong-tab rejection; no unexpected traffic")


def main() -> int:
    """Block network access independently of the route handler."""
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            headless=True,
            args=[
                "--disable-background-networking",
                "--host-resolver-rules=MAP * ~NOTFOUND",
            ],
        )
        try:
            drive(browser.new_context(offline=True, service_workers="block"))
        finally:
            browser.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
