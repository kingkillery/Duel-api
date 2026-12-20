"""Regression tests for the supervised minimum-stake capture flow.

These pin the boundaries the operator approved on 2026-10-08: at most one
driven wager per call, the stake is exactly the priced floor, the by-hand
fallback when the page's controls are missing, fail-closed ambiguity, session
binding, the capture ledger, and the DUEL_TRADE_CAPTURE_BET=0 opt-out.
No network, no browser: pages, cookies, and responses are synthetic.
"""

from __future__ import annotations

import json
import time
import types
from decimal import Decimal
from pathlib import Path

import pytest

from sandbox import bet_token, capture_flow

AUTH_COOKIE = "do_not_share_this_with_anyone_not_even_staff"
TOKEN = "synthetic-capture-flow-token"
QUOTE = {
    "min_stake": "0.00000013",
    "usd_per_coin": "80000",
    "quantum": "0.00000001",
    "source": "test",
}


class FakeRequest:
    def __init__(
        self,
        method: str = "POST",
        post_data: dict | None = None,
        frame: object | None = None,
    ) -> None:
        self.method = method
        self._post_data = post_data
        self.frame = frame

    @property
    def post_data_json(self) -> dict | None:
        return self._post_data


class FakeResponse:
    def __init__(
        self,
        url: str,
        body: dict,
        *,
        method: str = "POST",
        status: int = 200,
        post_data: dict | None = None,
        frame: object | None = None,
    ) -> None:
        self.url = url
        self.request = FakeRequest(method, post_data, frame)
        self.status = status
        self._body = body

    def json(self) -> dict:
        return self._body


class FakeContext:
    def __init__(self, auth: str) -> None:
        self._cookies = [{"domain": "duel.com", "name": AUTH_COOKIE, "value": auth}]

    def cookies(self) -> list[dict]:
        return self._cookies


class FakeLocator:
    def __init__(self, page: "FakePage", exists: bool) -> None:
        self._page = page
        self._exists = exists

    @property
    def first(self) -> "FakeLocator":
        return self

    def wait_for(self, **_kwargs) -> None:
        if not self._exists:
            raise RuntimeError("locator not found")

    def fill(self, value: str) -> None:
        self._page.fills.append(value)

    def click(self) -> None:
        self._page.clicks += 1


class FakePage:
    def __init__(
        self,
        *,
        auth: str = "session-a",
        stake_input: bool = True,
        bet_button: bool = True,
        url: str = "https://duel.com/dice",
    ) -> None:
        self.url = url
        self.main_frame = object()
        self.context = FakeContext(auth)
        self.fills: list[str] = []
        self.clicks = 0
        self._stake_input = stake_input
        self._bet_button = bet_button
        self._listeners: list = []
        self._queue: list[FakeResponse] = []

    def on(self, _event: str, fn) -> None:
        self._listeners.append(fn)

    def remove_listener(self, _event: str, fn) -> None:
        if fn in self._listeners:
            self._listeners.remove(fn)

    def wait_for_timeout(self, _ms: float) -> None:
        while self._queue:
            response = self._queue.pop(0)
            for fn in list(self._listeners):
                fn(response)
        time.sleep(0.001)

    def schedule(self, response: FakeResponse) -> None:
        self._queue.append(response)

    def locator(self, selector: str) -> FakeLocator:
        if selector in capture_flow.STAKE_INPUT_SELECTORS:
            return FakeLocator(self, self._stake_input)
        if selector in capture_flow.BET_BUTTON_SELECTORS:
            return FakeLocator(self, self._bet_button)
        return FakeLocator(self, False)

    def get_by_role(self, _role: str, name=None) -> FakeLocator:
        return FakeLocator(self, self._bet_button and name is not None)

    def bring_to_front(self) -> None:
        pass


def mint_response(
    frame: object, ttl: int = 120, token_type: str = "standard", status: int = 200
) -> FakeResponse:
    return FakeResponse(
        "https://duel.com/api/v2/user/security/token",
        {"success": True, "token": TOKEN, "expires_in": ttl, "token_type": token_type},
        post_data={"type": token_type},
        frame=frame,
    )


def bet_response(frame: object, stake: str = QUOTE["min_stake"]) -> FakeResponse:
    return FakeResponse(
        "https://duel.com/api/v2/dice/bet",
        {
            "data": {
                "round": {
                    "amount_currency": stake,
                    "amount_won": "0",
                    "won": False,
                    "number": 4321,
                }
            }
        },
        frame=frame,
    )


@pytest.fixture(autouse=True)
def clean_token_state(monkeypatch, tmp_path):
    bet_token.clear()
    monkeypatch.setenv(capture_flow.CAPTURE_BET_ENV, "1")
    monkeypatch.setenv(capture_flow.LEDGER_ENV, str(tmp_path / "capture-wagers.jsonl"))
    yield
    bet_token.clear()


def fingerprint_for(auth: str) -> str:
    return bet_token.profile_fingerprint({AUTH_COOKIE: auth})


def test_desk_mode_places_exactly_one_minimum_wager_and_holds_token(tmp_path):
    page = FakePage()
    page.schedule(mint_response(page.main_frame))
    page.schedule(bet_response(page.main_frame))
    result = capture_flow.capture_token_via_min_bet(
        "BTC", mode="desk", page=page, quote=QUOTE, timeout_s=1.0
    )
    assert result["token"]["token_state"] == "held"
    assert result["mode"] == "desk"
    assert page.fills == [QUOTE["min_stake"]], (
        "the driven stake must be exactly the priced floor"
    )
    assert page.clicks == 1, "exactly one bet click"
    wager = result["capture_wager"]
    assert wager["bet_observed"] is True
    assert wager["floor_confirmed"] is True
    assert wager["min_stake"] == QUOTE["min_stake"]
    assert TOKEN not in json.dumps(result)
    lines = (tmp_path / "capture-wagers.jsonl").read_text(encoding="utf-8").splitlines()
    assert len(lines) == 1
    recorded = json.loads(lines[0])
    assert recorded["min_stake"] == QUOTE["min_stake"] and recorded["mode"] == "desk"
    assert TOKEN not in lines[0]
    assert bet_token.current_token(fingerprint_for("session-a")) == TOKEN


def test_capture_bet_env_zero_falls_back_to_operator_mode():
    import os

    os.environ[capture_flow.CAPTURE_BET_ENV] = "0"
    page = FakePage()
    page.schedule(mint_response(page.main_frame))
    result = capture_flow.capture_token_via_min_bet(
        "BTC", page=page, quote=QUOTE, timeout_s=1.0
    )
    assert result["mode"] == "operator"
    assert page.clicks == 0 and page.fills == []
    assert capture_flow.CAPTURE_BET_ENV in result["mode_note"]
    assert result["token"]["token_state"] == "held"


def test_missing_page_controls_fall_back_to_operator_mode():
    page = FakePage(stake_input=False)
    page.schedule(mint_response(page.main_frame))
    result = capture_flow.capture_token_via_min_bet(
        "BTC", mode="desk", page=page, quote=QUOTE, timeout_s=1.0
    )
    assert result["mode"] == "operator"
    assert "by hand" in result["mode_note"]
    assert page.clicks == 0


def test_wager_without_token_response_is_ambiguous_and_fail_closed():
    page = FakePage()
    with pytest.raises(capture_flow.CaptureFlowError) as err:
        capture_flow.capture_token_via_min_bet(
            "BTC", mode="desk", page=page, quote=QUOTE, timeout_s=0.3
        )
    assert err.value.code == "ambiguous-capture"
    assert "do not retry" in err.value.message
    assert page.clicks == 1, "the wager was attempted exactly once"
    assert bet_token.public_state()["token_state"] == err.value.code


def test_token_without_wager_response_is_held_and_flagged():
    page = FakePage()
    page.schedule(mint_response(page.main_frame))
    result = capture_flow.capture_token_via_min_bet(
        "BTC", mode="desk", page=page, quote=QUOTE, timeout_s=0.3
    )
    assert result["token"]["token_state"] == "held"
    assert result["capture_wager"]["bet_observed"] is False
    assert result["capture_wager"]["floor_confirmed"] is False
    assert "wager response was not observed" in result["mode_note"]


def test_operator_mode_with_no_response_fails_closed():
    page = FakePage()
    with pytest.raises(capture_flow.CaptureFlowError) as err:
        capture_flow.capture_token_via_min_bet(
            "BTC", mode="operator", page=page, quote=QUOTE, timeout_s=0.3
        )
    assert err.value.code == "operator-action-required"
    assert page.clicks == 0


def test_observed_stake_above_floor_is_recorded_not_confirmed():
    page = FakePage()
    page.schedule(mint_response(page.main_frame))
    page.schedule(bet_response(page.main_frame, stake="0.00000050"))
    result = capture_flow.capture_token_via_min_bet(
        "BTC", mode="desk", page=page, quote=QUOTE, timeout_s=1.0
    )
    assert result["token"]["token_state"] == "held"
    wager = result["capture_wager"]
    assert wager["observed_stake"] == "0.00000050"
    assert wager["floor_confirmed"] is False


def test_session_mismatch_is_refused_before_the_token_is_held():
    page = FakePage(auth="session-b")
    page.schedule(mint_response(page.main_frame))
    with pytest.raises(capture_flow.CaptureFlowError) as err:
        capture_flow.capture_token_via_min_bet(
            "BTC",
            mode="desk",
            page=page,
            fingerprint=fingerprint_for("session-a"),
            quote=QUOTE,
            timeout_s=1.0,
        )
    assert err.value.code == "session"
    assert bet_token.public_state()["token_state"] == "session"


def test_unusable_mint_response_is_not_held():
    page = FakePage()
    page.schedule(mint_response(page.main_frame, ttl=0))
    page.schedule(bet_response(page.main_frame))
    with pytest.raises(capture_flow.CaptureFlowError) as err:
        capture_flow.capture_token_via_min_bet(
            "BTC", mode="desk", page=page, quote=QUOTE, timeout_s=1.0
        )
    assert err.value.code == "ambiguous-capture"


def test_invalid_mode_is_rejected_before_any_wager():
    with pytest.raises(capture_flow.CaptureFlowError) as err:
        capture_flow.capture_token_via_min_bet(
            "BTC", mode="auto", page=FakePage(), quote=QUOTE
        )
    assert err.value.code == "mode"


def test_unpriceable_floor_refuses_before_the_window_opens(monkeypatch):
    import sandbox.trade_rates as trade_rates

    def boom(*_args, **_kwargs):
        raise trade_rates.QuoteError("no verified rate")

    monkeypatch.setattr(trade_rates, "quote_minimum", boom)
    with pytest.raises(capture_flow.CaptureFlowError) as err:
        capture_flow.capture_token_via_min_bet("BTC", mode="desk", page=FakePage())
    assert err.value.code == "rate"


def test_concurrent_capture_is_refused():
    assert bet_token._capture_lock.acquire(blocking=False)
    try:
        with pytest.raises(capture_flow.CaptureFlowError) as err:
            capture_flow.capture_token_via_min_bet(
                "BTC", mode="desk", page=FakePage(), quote=QUOTE
            )
        assert err.value.code == "busy"
    finally:
        bet_token._capture_lock.release()


def test_ledger_failure_is_reported_but_token_stays_held(tmp_path):
    page = FakePage()
    page.schedule(mint_response(page.main_frame))
    page.schedule(bet_response(page.main_frame))
    import os

    os.environ[capture_flow.LEDGER_ENV] = str(tmp_path)  # a directory: open() must fail
    with pytest.raises(capture_flow.CaptureFlowError) as err:
        capture_flow.capture_token_via_min_bet(
            "BTC", mode="desk", page=page, quote=QUOTE, timeout_s=1.0
        )
    assert err.value.code == "ledger"
    assert bet_token.public_state()["token_state"] == "held", (
        "the verified token stays held"
    )


def test_second_response_pair_does_not_trigger_a_second_wager():
    page = FakePage()
    page.schedule(mint_response(page.main_frame))
    page.schedule(bet_response(page.main_frame))
    result = capture_flow.capture_token_via_min_bet(
        "BTC", mode="desk", page=page, quote=QUOTE, timeout_s=1.0
    )
    assert page.clicks == 1 and result["token"]["token_state"] == "held"
    # A late duplicate mint does not replace the held token mid-call, and the
    # loop exits without another click.
    page.schedule(mint_response(page.main_frame))
    page.wait_for_timeout(1)
    assert page.clicks == 1


class _FakeBrowser:
    def __init__(self, page: FakePage) -> None:
        self._page = page

    @property
    def contexts(self):
        return [types.SimpleNamespace(pages=[self._page])]


class _FakePlaywright:
    """Minimal sync_playwright() double: connect_over_cdp returns a fake browser."""

    def __init__(self, browser: _FakeBrowser) -> None:
        self._browser = browser

    def __enter__(self) -> "_FakePlaywright":
        return self

    def __exit__(self, *_exc) -> bool:
        return False

    @property
    def chromium(self):
        browser = self._browser

        class _Chromium:
            def connect_over_cdp(self, _url, timeout=None):
                return browser

        return _Chromium()


def test_browser_path_opens_window_before_pricing(monkeypatch):
    """The floor is priced AFTER the window opens, so an open duel.com tab can
    serve as the rate fallback when the direct public GET is challenged."""
    order: list[str] = []
    page = FakePage()
    page.schedule(mint_response(page.main_frame))
    page.schedule(bet_response(page.main_frame))

    def fake_prepare(_url, _profile):
        order.append("window")
        return fingerprint_for("session-a")

    monkeypatch.setattr("sandbox.browser_connect.prepare_session", fake_prepare)
    monkeypatch.setattr(
        "playwright.sync_api.sync_playwright",
        lambda: _FakePlaywright(_FakeBrowser(page)),
    )

    import sandbox.trade_rates as trade_rates

    def fake_quote(_provider, _currency, *, transport=None):
        order.append("price")
        return dict(QUOTE)

    monkeypatch.setattr(trade_rates, "quote_minimum", fake_quote)
    result = capture_flow.capture_token_via_min_bet(
        "BTC", mode="desk", profile=Path("session.json"), timeout_s=1.0
    )
    assert order == ["window", "price"]
    assert result["token"]["token_state"] == "held"
