"""Offline acceptance: py -3.13 tests/e2e_plinko_replay.py [--screenshots DIR].

Two headless Chromium launches share a disposable directory for the restart
test. A third launch isolates the combined probability and warning scenario.
No operator browser, IX connection, account, cookies or network access required.
The site fixture alone emits requests. Never forward a request to a server.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
import tempfile
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from decimal import Decimal
from fractions import Fraction
from pathlib import Path

from playwright.sync_api import (
    Locator,
    Page,
    Playwright,
    Route,
    expect,
    sync_playwright,
)
from playwright.sync_api import (
    TimeoutError as PlaywrightTimeout,
)

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import plinko_watch as watch

# The tracker requires a recognizable origin. All URLs below are fulfilled offline.
SITE = "https://duel.com/games/plinko"
ENDPOINT = "https://duel.com/api/v2/games/plinko/bet"
HOST = "#duel-plinko-tracker-host"
# Independent fixture: reduced integer ratios of the public config's rounded
# multipliers, outside to center. Neither .cache nor tracker math is read at runtime.
RISKS = ("low", "medium", "high")
RATIOS = {
    8: ((56, 21, 11, 10, 5), (130, 30, 13, 7, 4), (290, 40, 15, 3, 2)),
    9: ((56, 20, 16, 10, 7), (180, 40, 17, 9, 5), (215, 35, 10, 3, 1)),
    10: ((89, 30, 14, 11, 10, 5), (110, 25, 10, 7, 3, 2), (760, 100, 30, 9, 3, 2)),
    11: ((84, 30, 19, 13, 10, 7), (240, 60, 30, 18, 7, 5), (600, 70, 26, 7, 2, 1)),
    12: (
        (100, 30, 16, 14, 11, 10, 5),
        (330, 110, 40, 20, 11, 6, 3),
        (1700, 240, 81, 20, 7, 2, 2),
    ),
    13: (
        (81, 40, 30, 19, 12, 9, 7),
        (430, 130, 60, 30, 13, 7, 4),
        (1300, 185, 55, 20, 5, 1, 1),
    ),
    14: (
        (71, 40, 19, 14, 13, 11, 10, 5),
        (580, 150, 70, 40, 19, 10, 5, 2),
        (4200, 560, 180, 50, 19, 3, 2, 2),
    ),
    15: (
        (150, 80, 30, 20, 15, 11, 10, 7),
        (880, 180, 110, 50, 30, 13, 5, 3),
        (6200, 830, 270, 80, 30, 5, 2, 2),
    ),
    16: (
        (160, 90, 20, 14, 14, 12, 11, 10, 5),
        (1100, 410, 100, 50, 30, 15, 10, 5, 3),
        (5000, 650, 130, 45, 20, 10, 1, 1, 1),
    ),
}


@dataclass(frozen=True)
class Drop:
    """Reference record in response-arrival order, not a tracker export."""

    # Sequence gives a stable synthetic round ID across process restarts.
    seq: int
    # Board identity and observed slot drive the unit-return reference only.
    rows: int
    risk: str
    slot: int
    # Explicit financial results intentionally disagree with the normalized model.
    currency: str
    stake: str
    paid: str | None
    balance: str | None = None

    @property
    def key(self) -> str:
        """Identify a board regardless of which one is currently selected."""
        return f"{self.rows}:{self.risk}"

    def payload(self) -> dict:
        """Generate a projected-result fixture with misleading extra fields."""
        data = {
            "id": f"r{self.seq}",
            "rows": self.rows,
            "risk_level": 1 + RISKS.index(self.risk),
            "final_slot": self.slot,
            "currency": {"SOL": 109, "BTC": 101, "USDC": 106}[self.currency],
            "amount_currency": self.stake,
            "ignored": {"memo": "fixture-private-marker"},
        }
        if self.paid is not None:
            data["amount_won"] = self.paid
        else:
            data.update(profit=99, multiplier=100, amount_coins=98, win_amount=97)
        if self.balance is not None:
            data["balance_after"] = self.balance
        return data


def session() -> list[Drop]:
    """Cover all boards, then reach exactly 50 minimum results and recover."""
    drops = [
        Drop(1, 12, "medium", 6, "SOL", "1", "2", "11"),
        Drop(2, 12, "medium", 6, "SOL", "3", "0", "8"),
        Drop(3, 12, "medium", 6, "SOL", "2", "0", "6"),
        Drop(4, 12, "medium", 6, "SOL", "1", "6", "11"),
    ]
    others = [(r, k) for r in RATIOS for k in RISKS if (r, k) != (12, "medium")]
    for i, (rows, risk) in enumerate(others + others[:23], 5):
        drops.append(
            Drop(
                i,
                rows,
                risk,
                (i * 7) % (rows + 1),
                "BTC" if i % 2 else "USDC",
                f"0.{i:018d}",
                None if i % 7 == 0 else f"0.{i * 3 % 53:018d}",
            )
        )
    for i in range(54, 101):
        drops.append(
            Drop(
                i,
                12,
                "medium",
                6 if i < 100 else 12,
                "USDC",
                "1.25",
                None if i % 11 == 0 else f"{i % 4}.015",
            )
        )
    assert len(drops) == 100 and len({d.key for d in drops}) == 27
    return drops


def check_model(row: Locator, drops: list[Drop]) -> None:
    """Compare visible analytics with exact binomial weights and rational sums."""
    rows, risk = drops[0].rows, drops[0].risk
    half = RATIOS[rows][RISKS.index(risk)]
    weights = [half[min(i, rows - i)] for i in range(rows + 1)]
    mean = Fraction(sum(math.comb(rows, i) * w for i, w in enumerate(weights)), 2**rows)
    returned = sum(weights[d.slot] for d in drops) / mean
    expect(row).to_have_attribute("data-n", str(len(drops)))
    for attr, ref in (("rtp", returned / len(drops)), ("net", returned - len(drops))):
        actual = float(row.get_attribute(f"data-{attr}") or "nan")
        assert math.isclose(actual, float(ref), rel_tol=1e-10, abs_tol=1e-10), (
            drops[0].key,
            attr,
            actual,
            ref,
        )


def reconcile(snapshot: str, drops: list[Drop]) -> None:
    """Reconcile every stored round, currency, and priced-only financial total."""
    assert "fixture-private-marker" not in snapshot
    state = json.loads(snapshot, parse_float=Decimal)
    assert (
        state["metadata"]["totalDrops"] == state["currentSession"]["dropCount"] == 100
    )
    assert len(state["boards"]) == 27
    for key, board in state["boards"].items():
        records = [d for d in drops if d.key == key]
        assert board["totalDrops"] == len(records) > 0
        for d, observed in zip(records, board["drops"], strict=True):
            assert (observed["id"], observed["slot"], observed["cur"]) == (
                f"r{d.seq}",
                d.slot,
                d.currency,
            )
            assert observed["verifiedMoney"] is (d.paid is not None)
            if d.paid is not None:
                # Either decimal strings or JSON numbers may carry exact amounts.
                assert Decimal(observed["stake"]) == Decimal(d.stake), (d, observed)
                assert Decimal(observed["payout"]) == Decimal(d.paid), (d, observed)
    check_ledgers(state, drops)
    sol = state["bankroll"]["SOL"]
    assert Decimal(sol["sessionMaxRealizedDrawdown"]) == 5
    # The malformed result could belong to any currency. Do not show an old
    # snapshot as current once observation coverage is incomplete.
    assert sol["currentBalance"] is None and sol["currentBalanceSource"] == "unverified"
    assert state["bankroll"]["BTC"]["currentBalance"] is None
    events = state["boards"]["12:medium"]["anomalies"]
    for n in (10, 25, 50):
        crossing = next(e for e in events if e["windowSize"] == n and e["dropSeq"] == n)
        assert math.isclose(crossing["pRaw"], (math.comb(12, 6) / 4096) ** n)
        assert crossing["subsequent"]["count"] == 51 - n


def check_ledgers(state: dict, drops: list[Drop]) -> None:
    """Rebuild both scopes from explicit pairs, excluding unpriced records."""
    assert set(state["bankroll"]) == {d.currency for d in drops}
    for cur, ledger in state["bankroll"].items():
        group = [d for d in drops if d.currency == cur]
        pairs = [d for d in group if d.paid is not None]
        wagered = sum(Decimal(d.stake) for d in pairs)
        returned = sum(Decimal(d.paid) for d in pairs)
        for scope in ("session", "lifetime"):
            assert ledger[scope + "PricedDrops"] == len(pairs)
            assert ledger[scope + "UnpricedDrops"] == len(group) - len(pairs)
            assert Decimal(ledger[scope + "Wagered"]) == wagered, (cur, ledger, wagered)
            assert Decimal(ledger[scope + "Returned"]) == returned, (
                cur,
                ledger,
                returned,
            )
            assert Decimal(ledger[scope + "RealizedNet"]) == returned - wagered, cur


# Synthetic POSTs include only a fixture reference, never wager parameters.
DOCUMENT = """<!doctype html><meta charset=utf-8><title>Offline replay</title>
<style>body{background:#101722;color:#a4b4c9;font:14px system-ui;padding:20px}</style>
Offline fixture · Synthetic observations only
<script>
const native = [fetch, XMLHttpRequest.prototype.open, XMLHttpRequest.prototype.send];
window.fixture = (url, key, xhr) => {
  if (!xhr) return fetch(url, {method: 'POST', body: key}).then(r => r.json());
  return new Promise((resolve, reject) => {
    const req = new XMLHttpRequest();
    req.open('POST', url);
    req.responseType = 'json';
    req.onload = () => resolve(req.response);
    req.onerror = reject;
    req.send(key);
  });
};
</script>"""


class Replay:
    """Block unexpected traffic while retaining real fetch/XHR and response clones."""

    def __init__(self, page: Page, screenshots: Path | None) -> None:
        """Set up page routing before the first synthetic navigation."""
        self.page = page
        self.host = page.locator(HOST)
        self.screenshots = screenshots
        self.pending: dict[str, dict | None] = {}
        self.held: list[Route] = []
        self.errors: list[str] = []
        self.install = (
            f"(async () => {{ const args=null;\n{watch.overlay_source()}\n}})()"
        )
        page.context.route("**/*", self.intercept)
        page.on("pageerror", lambda exc: self.errors.append(str(exc)))
        page.on("websocket", lambda _: self.errors.append("unexpected websocket"))
        page.set_default_timeout(8000)
        page.goto(SITE)
        self.inject()

    def intercept(self, route: Route) -> None:
        """Never continue a request, including requests outside the fixture."""
        req = route.request
        key = req.post_data or ""
        if req.url == SITE and req.method == "GET" and req.is_navigation_request():
            route.fulfill(content_type="text/html; charset=utf-8", body=DOCUMENT)
        elif req.url == ENDPOINT and req.method == "POST" and key in self.pending:
            data = self.pending.pop(key)
            if data is None:
                self.held.append(route)
            else:
                route.fulfill(json={"success": True, "data": data})
        else:
            self.errors.append(f"unexpected {req.method} {req.resource_type}")
            route.abort()

    def inject(self) -> None:
        """Exercise exactly the launcher's script without calling IX."""
        state = self.page.evaluate(self.install)
        assert state["installed"] and state["version"] == 2, state
        expect(self.host).to_have_count(1)

    def check(self, **expected: object) -> dict:
        """Allow asynchronous clones to finish, but require the exact checkpoint."""
        assert not self.errors, self.errors
        try:
            handle = self.page.wait_for_function(
                """expected => {
                    const state = window.__duelPlinkoOverlay.status();
                    return Object.keys(expected).every(k => state[k] === expected[k]) && state;
                }""",
                arg=expected,
            )
            try:
                return handle.json_value()
            finally:
                handle.dispose()
        except PlaywrightTimeout as exc:
            actual = self.page.evaluate("window.__duelPlinkoOverlay.status()")
            raise AssertionError((expected, actual, self.errors)) from exc

    def send(self, *records: dict, xhr: bool = False) -> None:
        """Stress batches concurrently; require every caller's original response."""
        planned = {f"fixture:{i}": d for i, d in enumerate(records)}
        self.pending.update(planned)
        actual = self.page.evaluate(
            """([url, keys, xhr]) =>
            Promise.all(keys.map(k => fixture(url, k, xhr)))""",
            [ENDPOINT, list(planned), xhr],
        )
        assert actual == [{"success": True, "data": d} for d in records]
        assert not self.pending

    def delay(self) -> None:
        """Start a real fetch but keep its response pending across another action."""
        self.pending["delayed"] = None
        self.page.evaluate(
            "url => {window.delayed = fixture(url, 'delayed', false)}", ENDPOINT
        )

    def release(self, drop: Drop, *, with_board: bool = True) -> None:
        """Finish the delayed request and check the caller still gets the result."""
        data = drop.payload()
        if not with_board:
            del data["rows"], data["risk_level"]
        expected = {"success": True, "data": data}
        self.held.pop().fulfill(json=expected)
        assert self.page.evaluate("window.delayed") == expected

    def ui(self, name: str) -> Locator:
        """Confine all control interactions to the tracker shadow tree."""
        return self.host.locator(f"[data-{name}]")

    def tab(self, name: str) -> None:
        """Navigate through the visible analysis controls."""
        if not self.check()["expanded"]:
            self.ui("expand").click()
        self.ui(f"tab='{name}'").click()

    def compact(self) -> None:
        """Return to the non-expanded panel for board controls."""
        if self.check()["expanded"]:
            self.ui("expand").click()
        self.check(expanded=False)

    def shot(self, name: str) -> None:
        """Write synthetic-only screenshots when explicitly requested."""
        if self.screenshots:
            self.page.screenshot(
                path=self.screenshots / f"{name}.png", animations="disabled"
            )

    def export(self) -> str:
        """Read the explicit user-facing export, not internal store objects."""
        self.tab("data")
        self.ui("export").click()
        return self.ui("json").input_value()


@contextmanager
def chromium(pw: Playwright, root: str, screenshots: Path | None) -> Iterator[Replay]:
    """Use a persistent context only to test real process restarts on fresh data."""
    context = pw.chromium.launch_persistent_context(
        root,
        headless=True,
        offline=True,
        service_workers="block",
        viewport={"width": 1366, "height": 900},
        args=[
            "--disable-background-networking",
            "--host-resolver-rules=MAP * ~NOTFOUND",
        ],
    )
    try:
        test = Replay(context.pages[0], screenshots)
        try:
            yield test
            assert not test.pending and not test.held and not test.errors, test.errors
        finally:
            for route in test.held:
                route.fulfill(json={"success": False})
    finally:
        context.close()


def warnings(test: Replay, drops: list[Drop]) -> None:
    """Finish #2 before #3; isolate loss, drawdown, and percentage triggers."""
    test.send(drops[0].payload())
    test.check(sessionDrops=1, bankrollWarning="none")
    test.tab("bankroll")
    test.ui("currency").select_option("SOL")
    test.delay()
    test.send(drops[1].payload(), xhr=True)
    for n in (2, 3, 4):
        if n == 3:
            test.release(drops[2])
        if n == 4:
            test.send(drops[3].payload())
        test.check(sessionDrops=n)
        balances = [int(d.balance) for d in drops[:n] if d.balance is not None]
        assert len(balances) == n
        balance, peak = balances[-1], max(balances)
        # Opening balance = 10. Peak = 11. Recovery is not a permanent warning.
        ratios = {
            "loss": (10 - balance) / 4,
            "dd": (peak - balance) / 4,
            "pct": 100 * (peak - balance) / peak / 36,
        }
        for metric, ratio in ratios.items():
            for field in ratios:
                test.ui(field + "-limit").fill(
                    ("36" if field == "pct" else "4") if field == metric else ""
                )
            test.ui("save-limits").click()
            expect(test.ui("message")).to_contain_text("saved")
            severity = (
                "exceeded" if ratio >= 1 else "approaching" if ratio >= 0.75 else "none"
            )
            test.check(bankrollWarning=severity)
            if severity != "none":
                expect(test.ui("warning").first).to_be_visible()
        if n == 3:
            test.shot("warning")
    test.compact()


def play(test: Replay, drops: list[Drop]) -> None:
    """Exercise delayed metadata, manual changes, duplicate IDs and a bad stream."""
    test.check(
        lifetimeDrops=0, sessionDrops=0, level="insufficient_data", expanded=False
    )
    warnings(test, drops)
    test.delay()
    test.ui("rows").select_option("16")
    test.ui("risk").select_option("high")
    test.release(drops[4])
    test.check(lifetimeDrops=5)
    for d in drops[5:]:
        test.send(d.payload(), xhr=d.seq % 4 == 0)
        test.check(lifetimeDrops=d.seq, sessionDrops=d.seq, rows=d.rows, risk=d.risk)
        if d.seq == 99:
            state = test.check(drops=50, level="extreme")
            assert math.isclose(state["p"], (math.comb(12, 6) / 4096) ** 50)
            test.shot("extreme")
    test.send(drops[-1].payload(), xhr=True)
    test.send({"id": "bad-slot", "rows": 12, "risk_level": 2, "final_slot": 13})
    test.check(lifetimeDrops=100, sessionDrops=100, drops=51, gaps=1, level="normal")
    for _ in range(2):
        for rows, risk in ((16, "high"), (12, "high"), (16, "low"), (12, "medium")):
            test.ui("rows").select_option(str(rows))
            test.ui("risk").select_option(risk)
            count = sum(d.rows == rows and d.risk == risk for d in drops)
            test.check(rows=rows, risk=risk, drops=count, lifetimeDrops=100)
            expect(test.ui("drops")).to_have_text(str(count))
    test.shot("compact")
    test.inject()
    test.check(lifetimeDrops=100, drops=51)
    test.page.reload()
    test.inject()
    test.check(lifetimeDrops=100, sessionDrops=100, drops=51)
    reconcile(test.export(), drops)
    print(
        "PASS 100 drops, 27 boards, 3 currencies, 3 warning types, delayed/duplicate/malformed, reload"
    )


def dashboard(test: Replay, drops: list[Drop]) -> None:
    """Verify chart keyboard interaction, analytical outputs and narrow layouts."""
    test.tab("overview")
    test.ui("currency").select_option("SOL")
    center = test.ui("hist").get_by_role("img").nth(6)
    for scope, count in (("10", 9), ("lifetime", 50), ("50", 49)):
        test.ui("scope").select_option(scope)
        expect(center).to_have_attribute(
            "aria-label", re.compile(rf"Slot 6 .* {count} observed")
        )
    for attr in ("trend", "drawdown"):
        chart = test.host.locator(f"svg[data-{attr}]:visible")
        expect(chart).to_be_visible()
        chart.press("Home")
        start = chart.get_attribute("aria-valuetext")
        chart.press("ArrowRight")
        assert start and chart.get_attribute("aria-valuetext") not in (None, start)
        chart.press("End")
    test.shot("overview")
    test.page.set_viewport_size({"width": 390, "height": 780})
    expect(test.ui("close")).to_be_in_viewport()
    test.shot("narrow")
    test.page.set_viewport_size({"width": 1366, "height": 900})
    test.tab("windows")
    active = [d for d in drops if d.key == "12:medium"]
    for w in (10, 25, 50, 100, 250, "session", "lifetime"):
        check_model(
            test.ui(f"window='{w}'"), active[-w:] if isinstance(w, int) else active
        )
    for cur in ("SOL", "USDC"):
        test.ui("currency").select_option(cur)
        pairs = [d for d in active if d.currency == cur and d.paid is not None]
        returned = sum(Decimal(d.paid) for d in pairs)
        wagered = sum(Decimal(d.stake) for d in pairs)
        expect(test.ui("window='lifetime'")).to_contain_text(
            f"{100 * returned / wagered:.2f}% · {len(pairs)}/{len(active)}"
        )
    test.shot("windows")
    for tab in ("bankroll", "history", "boards"):
        test.tab(tab)
        test.shot(tab)
    expect(test.ui("compare")).to_have_count(27)
    for key in sorted({d.key for d in drops}):
        check_model(test.ui(f"compare='{key}'"), [d for d in drops if d.key == key])


def lifecycle(test: Replay, drops: list[Drop]) -> None:
    """Verify browser restart, hook cleanup, reset fences and confirmed actions."""
    test.check(lifetimeDrops=100, sessionDrops=100, drops=51)
    test.send(drops[-1].payload())
    dashboard(test, drops)
    snapshot = test.export()
    reconcile(snapshot, drops)
    test.ui("close").click()
    expect(test.host).to_have_count(0)
    assert test.page.evaluate("""!window.__duelPlinkoOverlay && native.every((fn,i) =>
        fn === [fetch, XMLHttpRequest.prototype.open, XMLHttpRequest.prototype.send][i])""")
    test.inject()
    test.compact()
    test.delay()
    test.ui("reset").click()
    test.check(drops=51)
    test.ui("reset").click()
    test.check(drops=0, lifetimeDrops=49)
    test.release(Drop(101, 12, "medium", 6, "SOL", "1", "7"))
    test.send(Drop(102, 12, "medium", 4, "SOL", "1", "1").payload())
    test.check(drops=1, lifetimeDrops=50)
    assert [
        d["slot"] for d in json.loads(test.export())["boards"]["12:medium"]["drops"]
    ] == [4]
    test.ui("json").fill(snapshot)
    test.ui("import").click()
    test.check(lifetimeDrops=50)
    test.ui("import").click()
    test.check(lifetimeDrops=100)
    reconcile(test.export(), drops)
    test.ui("new-session").click()
    test.check(sessionDrops=100)
    test.ui("new-session").click()
    test.check(sessionDrops=0, lifetimeDrops=100, bankrollWarning="none")
    # A delayed, boardless result belongs to the manual selection at request
    # start, not to the new tracker selection when the response completes.
    test.delay()
    test.ui("rows").select_option("16")
    test.ui("risk").select_option("high")
    test.release(Drop(103, 12, "medium", 5, "SOL", "1", "1"), with_board=False)
    test.check(sessionDrops=1, lifetimeDrops=101)
    fresh = json.loads(test.export())
    last = fresh["boards"]["12:medium"]["drops"][-1]
    assert last["id"] == "r103" and last["attr"] == "manual"
    assert (
        fresh["sessions"][-1]["dropCount"] == 100
        and fresh["currentSession"]["dropCount"] == 1
    )
    test.ui("delete").click()
    test.check(lifetimeDrops=101)
    test.ui("delete").click()
    test.check(lifetimeDrops=0, sessionDrops=0)
    test.page.reload()
    test.inject()
    test.check(lifetimeDrops=0, sessionDrops=0)
    print(
        "PASS process restart, charts, 7 windows, comparison, close, reset, import/export, session, delete"
    )


def stress(test: Replay) -> None:
    """Time a collapsed replay; enforce counts and bounded rendering, not host speed."""
    test.compact()
    test.ui("collapse").click()
    expect(test.ui("rows")).to_be_hidden()
    test.host.evaluate("""host => {
        window.repaints = 0;
        window.audit = new MutationObserver(changes => {
            for (const c of changes) if (c.target.closest?.('[data-trend], [data-hist]')) ++repaints;
        });
        audit.observe(host.shadowRoot, {subtree: true, childList: true, attributes: true});
    }""")
    started = time.monotonic()
    samples = []
    for i in range(0, 1024, 32):
        batch = [
            Drop(1000 + j, 12, "medium", 5 + (i // 32) % 3, "SOL", "0.02", "0.01")
            for j in range(i, i + 32)
        ]
        samples.extend(batch)
        test.send(*(d.payload() for d in batch), xhr=i % 64 == 0)
        test.check(lifetimeDrops=i + 32, drops=i + 32, gaps=0)
    elapsed = time.monotonic() - started
    assert test.page.evaluate("() => {audit.disconnect(); return repaints}") == 0
    test.shot("collapsed")
    test.ui("collapse").click()
    test.tab("windows")
    check_model(test.ui("window='250'"), samples[-250:])
    check_model(test.ui("window='lifetime'"), samples)
    state = json.loads(test.export(), parse_float=Decimal)
    assert Decimal(state["bankroll"]["SOL"]["lifetimeRealizedNet"]) == Decimal("-10.24")
    print(
        f"PASS 1024 concurrent-batch drops collapsed in {elapsed:.2f}s, no hidden chart mutations"
    )


def withheld(test: Replay) -> None:
    """A prior edge can suppress a local signal, never a financial warning."""
    test.check(lifetimeDrops=0, sessionDrops=0, bankrollWarning="none")
    tiny = "0.000000000000000001"
    stake = "0.100000000000000001"
    # The edge gives a +1 SOL high-water mark. Forty-seven paired centers
    # each lose 0.08 SOL; two unpriced records and BTC cannot change SOL P&L.
    drops = [
        Drop(1, 12, "medium", 0, "SOL", stake, "1.100000000000000001"),
        Drop(2, 12, "medium", 6, "SOL", "98", None),
        Drop(3, 12, "medium", 6, "BTC", tiny, "2.000000000000000002"),
        Drop(4, 12, "medium", 6, "BTC", "99", None),
        *(
            Drop(i, 12, "medium", 6, "SOL", stake, "0.020000000000000001")
            for i in range(5, 52)
        ),
    ]
    test.send(drops[0].payload())
    test.check(drops=1)
    test.tab("bankroll")
    test.ui("currency").select_option("SOL")
    test.ui("loss-limit").fill("2.75")
    test.ui("dd-limit").fill("3.75")
    test.ui("save-limits").click()
    expect(test.ui("message")).to_contain_text("saved")
    test.compact()
    for d in drops[1:-1]:
        test.send(d.payload())
        test.check(drops=d.seq)
    test.check(bankrollWarning="approaching", level="normal")
    test.send(drops[-1].payload(), xhr=True)
    status = test.check(
        drops=51,
        sessionDrops=51,
        lifetimeDrops=51,
        gaps=0,
        level="normal",
        bankrollWarning="exceeded",
    )
    local = (math.comb(12, 6) / 4096) ** 50
    assert math.isclose(status["p"], local) and local * 3 * 27 < 0.0001
    expect(test.ui("level")).to_have_text("NORMAL")
    expect(test.ui("gate")).to_contain_text("withheld")
    # 51 observations on this board: one edge + 50 centers has a lower-tail
    # probability of 45.71%, unlike the tiny probability for 50 centers alone.
    expect(test.ui("gate")).to_contain_text("Overall 45.71%")
    expect(test.ui("warning")).to_contain_text(
        "SOL session loss exceeded · 2.76 / 2.75"
    )
    expect(test.ui("warning")).to_contain_text("SOL drawdown exceeded · 3.76 / 3.75")
    expect(test.ui("alerts")).to_be_empty()
    test.shot("withheld")
    state = json.loads(test.export(), parse_float=Decimal)
    board = state["boards"]["12:medium"]
    assert [d["slot"] for d in board["drops"]] == [0] + [6] * 50
    assert not board["anomalies"] and state["currentSession"]["anomalyCount"] == 0
    check_ledgers(state, drops)
    sol = state["bankroll"]["SOL"]
    assert Decimal(sol["sessionRealizedDrawdown"]) == Decimal("3.76")
    print(
        "PASS overall gate withheld, no crossings, both SOL warnings, exact SOL/BTC pairs"
    )


def main() -> None:
    """Run the restart and independent warning scenarios in separate profiles."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--screenshots", type=Path, metavar="DIR")
    shots = parser.parse_args().screenshots
    if shots:
        shots.mkdir(parents=True, exist_ok=True)
    drops = session()
    with (
        tempfile.TemporaryDirectory(prefix="plinko-replay-") as root,
        sync_playwright() as pw,
    ):
        with chromium(pw, root, shots) as test:
            play(test, drops)
        with chromium(pw, root, shots) as test:
            lifecycle(test, drops)
            stress(test)
        with (
            tempfile.TemporaryDirectory(prefix="plinko-withheld-") as isolated,
            chromium(pw, isolated, shots) as test,
        ):
            withheld(test)


if __name__ == "__main__":
    main()
