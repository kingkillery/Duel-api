"""Supervised minimum-stake token capture for the Duel desk.

This is the one flow that may place a wager without a per-bet confirm click.
It opens (or reuses) the dedicated Chrome window on duel.com/dice, prices the
USD 0.01 floor, and places exactly one minimum-stake wager through the page's
own UI — filling the stake input and clicking the page's bet button, exactly
like a human — so the page mints the bet token itself. It never calls the mint
or bet endpoints directly; the listeners only hold tokens and settlement data
from responses the page actually received.

Operator-approved boundaries (2026-10-08):

* at most one capture wager per call; no automatic retry after ambiguity;
* the stake is exactly the priced USD 0.01 floor, never higher;
* the wager is visible in the window and stoppable by hand;
* every capture wager is appended to the local capture ledger;
* if the page's controls cannot be found, the flow falls back to asking the
  operator to place the minimum bet by hand rather than guessing selectors.

The desk-driven wager requires live mode on the server process. Set
``DUEL_TRADE_CAPTURE_BET=0`` to disable the driven wager, leaving only the
by-hand fallback. The captured token is held by ``sandbox.bet_token`` under
the same rules as passive capture: bound to the profile fingerprint, of a
reusable type, with a verified finite expiry, never returned to the browser.
"""

from __future__ import annotations

import json
import os
import re
import time
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

from sandbox.bet_token import (
    CONNECT_TIMEOUT_MS,
    SITE,
    TOKEN_POST_MARK,
    TokenCaptureError,
    _capture_lock,
    _cookie_map,
    _duel_pages,
    _https_duel,
    _parse_response,
    assert_loopback_cdp,
    cdp_url,
    note_failure,
    profile_fingerprint,
    public_state,
    remember,
)

CAPTURE_BET_ENV = "DUEL_TRADE_CAPTURE_BET"
LEDGER_ENV = "DUEL_TRADE_CAPTURE_LEDGER"
DEFAULT_LEDGER = Path(".cache/capture-wagers.jsonl")
BET_POST_MARK = "/api/v2/dice/bet"
CAPTURE_SOURCE = "supervised-min-bet"
DESK_WAIT_SECONDS = 120.0
OPERATOR_WAIT_SECONDS = 300.0
# The dice page's own controls, verified against the live bundle: the stake
# input has no name/id (placeholder "0.00"), and the wager button is
# #manual-bet-button ("Place Bet"). Each list is tried in order; if none match,
# the flow falls back to the operator instead of guessing.
STAKE_INPUT_SELECTORS = ("input[placeholder='0.00']", "input[name='amount']")
BET_BUTTON_SELECTORS = ("#manual-bet-button",)
BET_BUTTON_NAME = re.compile(r"\bbet\b", re.IGNORECASE)


class CaptureFlowError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def capture_bet_enabled() -> bool:
    """Whether the desk may drive the capture wager. On by default."""
    return os.environ.get(CAPTURE_BET_ENV, "1").strip().lower() not in {
        "0",
        "false",
        "off",
    }


def _parse_bet_response(response: Any) -> dict[str, Any] | None:
    """Read one successful dice-bet response into a settlement record, or None."""
    try:
        if response.request.method != "POST":
            return None
        if urlsplit(response.url).path != BET_POST_MARK or not _https_duel(
            response.url
        ):
            return None
        if response.status < 200 or response.status >= 300:
            return None
        body = response.json()
    except Exception:
        return None
    if not isinstance(body, dict) or not isinstance(body.get("data"), dict):
        return None
    round_data = body["data"].get("round")
    if not isinstance(round_data, dict):
        return None
    try:
        stake = Decimal(str(round_data["amount_currency"]))
    except (KeyError, InvalidOperation, ValueError):
        return None
    if not stake.is_finite() or stake <= 0:
        return None
    record: dict[str, Any] = {
        "observed_stake": format(stake, "f"),
        "won": round_data.get("won"),
    }
    for key in ("multiplier", "win_chance"):
        if key in round_data:
            record[key] = str(round_data[key])
    return record


class _ResponseWatcher:
    """Listen on one page for the first successful mint and bet responses."""

    def __init__(self, page: Any) -> None:
        self.page = page
        self.token: dict[str, Any] | None = None
        self.bet: dict[str, Any] | None = None

    def on_response(self, response: Any) -> None:
        try:
            if response.request.frame != self.page.main_frame:
                return
        except Exception:
            return
        if self.token is None:
            try:
                if (
                    response.request.method == "POST"
                    and _https_duel(response.url)
                    and urlsplit(response.url).path == TOKEN_POST_MARK
                    and 200 <= response.status < 300
                ):
                    self.token = _parse_response(response)
            except Exception:
                pass
        if self.bet is None:
            self.bet = _parse_bet_response(response)


def _first_visible(page: Any, selectors: tuple[str, ...]) -> Any | None:
    for selector in selectors:
        locator = page.locator(selector).first
        try:
            locator.wait_for(state="visible", timeout=2000)
        except Exception:
            continue
        return locator
    return None


def _place_min_bet_via_ui(page: Any, stake: str) -> None:
    """Fill the dice stake input and click the page's own bet button, once."""
    box = _first_visible(page, STAKE_INPUT_SELECTORS)
    if box is None:
        raise CaptureFlowError("ui", "the dice stake input was not found in the window")
    button = _first_visible(page, BET_BUTTON_SELECTORS)
    if button is None:
        button = page.get_by_role("button", name=BET_BUTTON_NAME).first
        try:
            button.wait_for(state="visible", timeout=2000)
        except Exception as exc:
            raise CaptureFlowError(
                "ui", "the dice bet button was not found in the window"
            ) from exc
    box.fill(stake)
    button.click()


def _require_fingerprint(page: Any, fingerprint: str) -> str:
    cookies = _cookie_map(page.context.cookies())
    current = profile_fingerprint(cookies)
    if fingerprint and current != fingerprint:
        raise CaptureFlowError(
            "session",
            "the logged-in window is a different Duel session than the configured profile",
        )
    return current


def _listen(
    page: Any, watcher: _ResponseWatcher, *, want_bet: bool, seconds: float
) -> None:
    """Wait for the armed watcher to see the responses, then detach it."""
    try:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if watcher.token is not None and (not want_bet or watcher.bet is not None):
                break
            page.wait_for_timeout(200)
    finally:
        page.remove_listener("response", watcher.on_response)


def _wager_record(
    watcher: _ResponseWatcher,
    *,
    floor: Decimal,
    quote: dict[str, str],
    mode: str,
    currency: str,
) -> dict[str, Any]:
    record: dict[str, Any] = {
        "recorded_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "source": CAPTURE_SOURCE,
        "mode": mode,
        "currency": str(currency).strip().upper(),
        "min_stake": format(floor, "f"),
        "bet_observed": watcher.bet is not None,
        "floor_confirmed": False,
    }
    if watcher.bet is not None:
        record.update(watcher.bet)
        observed = Decimal(watcher.bet["observed_stake"])
        try:
            tolerance = Decimal(quote.get("quantum", "0"))
        except InvalidOperation:
            tolerance = Decimal("0")
        record["floor_confirmed"] = observed == floor or (
            tolerance > 0 and abs(observed - floor) <= tolerance
        )
    return record


def _append_ledger(record: dict[str, Any]) -> None:
    raw = os.environ.get(LEDGER_ENV, "").strip()
    path = Path(raw) if raw else DEFAULT_LEDGER
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(record, default=str) + "\n")
    except OSError as exc:
        raise CaptureFlowError(
            "ledger",
            "the capture wager could not be recorded; the token is held, but write the wager down by hand",
        ) from exc


def _run_capture(
    page: Any,
    fingerprint: str,
    *,
    floor: Decimal,
    quote: dict[str, str],
    mode: str,
    mode_note: str,
    currency: str,
    timeout_s: float | None,
    driver: Callable[[Any, str], None] | None = None,
) -> dict[str, Any]:
    limit = DESK_WAIT_SECONDS if mode == "desk" else OPERATOR_WAIT_SECONDS
    if timeout_s is not None:
        limit = min(timeout_s, limit)
    watcher = _ResponseWatcher(page)
    # Arm the listener BEFORE any click: the page's fetches must never beat it.
    page.on("response", watcher.on_response)
    placed = False
    if mode == "desk":
        try:
            (driver or _place_min_bet_via_ui)(page, format(floor, "f"))
            placed = True
        except CaptureFlowError as exc:
            if exc.code != "ui":
                raise
            mode = "operator"
            mode_note = (
                (mode_note + "; " if mode_note else "")
                + "the dice controls were not found in the window; place the minimum bet by hand"
            )
            limit = min(limit, OPERATOR_WAIT_SECONDS)
    note_failure(
        "listening",
        "listening for the page's token and wager responses; no second wager will be sent",
        listen_seconds=limit,
    )
    _listen(page, watcher, want_bet=placed, seconds=limit)
    if watcher.token is None:
        if placed:
            raise CaptureFlowError(
                "ambiguous-capture",
                "the page was asked to wager but no token response was observed; check the window by hand and do not retry automatically",
            )
        raise CaptureFlowError(
            "operator-action-required",
            "no token response was observed; place the minimum bet in the window while capture listens",
        )
    _require_fingerprint(page, fingerprint)
    try:
        remember(
            watcher.token["token"],
            fingerprint=fingerprint,
            expires_at=watcher.token["expires_at"],
            token_type=watcher.token["token_type"],
            source=CAPTURE_SOURCE,
        )
    except TokenCaptureError as exc:
        raise CaptureFlowError(exc.code, exc.message) from exc
    wager = _wager_record(
        watcher, floor=floor, quote=quote, mode=mode, currency=currency
    )
    _append_ledger(wager)
    result: dict[str, Any] = {
        "token": public_state(),
        "capture_wager": wager,
        "mode": mode,
    }
    if mode_note:
        result["mode_note"] = mode_note
    if placed and not watcher.bet:
        result["mode_note"] = (
            result.get("mode_note", "") + "; " if result.get("mode_note") else ""
        ) + "the wager response was not observed; check the window by hand"
    return result


def _resolve_quote(
    currency: str, transport: Any, quote: dict[str, str] | None
) -> dict[str, str]:
    """Price the USD 0.01 floor, or pass through a supplied quote."""
    if quote is not None:
        return quote
    from sandbox.trade_rates import QuoteError, quote_minimum

    try:
        return quote_minimum("duel", currency, transport=transport)
    except QuoteError as exc:
        raise CaptureFlowError(
            "rate", f"the minimum stake could not be priced: {exc}"
        ) from exc


def _floor_of(quote: dict[str, str]) -> Decimal:
    try:
        floor = Decimal(quote["min_stake"])
    except (KeyError, InvalidOperation) as exc:
        raise CaptureFlowError(
            "rate", "the priced minimum stake is missing or invalid"
        ) from exc
    if not floor.is_finite() or floor <= 0:
        raise CaptureFlowError("rate", "the priced minimum stake is not positive")
    return floor


def _capture_with_browser(
    profile: Path | None,
    fingerprint: str,
    *,
    currency: str,
    transport: Any,
    quote: dict[str, str] | None,
    mode: str,
    mode_note: str,
    timeout_s: float | None,
) -> dict[str, Any]:
    from sandbox.browser_connect import prepare_session

    url = assert_loopback_cdp(cdp_url())
    if profile is not None:
        fingerprint = prepare_session(url, profile)
    elif not fingerprint:
        raise CaptureFlowError(
            "session", "no profile session is available to bind a token to"
        )
    # Price AFTER the window is open: the public rate GET is often Cloudflare-
    # challenged, and an already-open exact https://duel.com tab is the
    # documented fallback that unblocks it.
    quote = _resolve_quote(currency, transport, quote)
    floor = _floor_of(quote)
    try:
        from playwright.sync_api import sync_playwright
    except ImportError as exc:
        raise CaptureFlowError(
            "cdp", "playwright is required to open the capture window"
        ) from exc
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.connect_over_cdp(url, timeout=CONNECT_TIMEOUT_MS)
            pages = _duel_pages(browser)
            if not pages:
                raise CaptureFlowError(
                    "cdp", f"no logged-in https://{SITE} tab is open"
                )
            page = next(
                (item for item in pages if "/dice" in urlsplit(item.url).path), pages[0]
            )
            page.bring_to_front()
            return _run_capture(
                page,
                fingerprint,
                floor=floor,
                quote=quote,
                mode=mode,
                mode_note=mode_note,
                currency=currency,
                timeout_s=timeout_s,
            )
    except CaptureFlowError:
        raise
    except Exception as exc:
        raise CaptureFlowError(
            "cdp", f"could not attach to Chrome: {type(exc).__name__}"
        ) from exc


def capture_token_via_min_bet(
    currency: str,
    *,
    mode: str | None = None,
    profile: Path | None = None,
    transport: Any = None,
    page: Any = None,
    fingerprint: str = "",
    quote: dict[str, str] | None = None,
    timeout_s: float | None = None,
) -> dict[str, Any]:
    """Obtain a bet token by opening the window and placing one minimum wager.

    ``mode`` is ``desk`` (drive the page's own UI; the default when
    ``DUEL_TRADE_CAPTURE_BET`` is on) or ``operator`` (wait for a hand-placed
    minimum bet). Returns the token state and the capture-wager record; the
    token value itself is never included. At most one wager is placed per
    call, and only after this server enabled live mode.
    """
    requested = (mode or "").strip().lower()
    if requested not in {"", "operator", "desk"}:
        raise CaptureFlowError("mode", "mode must be operator or desk")
    desk_allowed = capture_bet_enabled()
    effective = requested or ("desk" if desk_allowed else "operator")
    mode_note = ""
    if not desk_allowed:
        if effective == "desk":
            effective = "operator"
        if requested != "operator":
            mode_note = (
                f"{CAPTURE_BET_ENV}=0 on the server; place the minimum bet by hand"
            )
    if not _capture_lock.acquire(blocking=False):
        raise CaptureFlowError("busy", "a token capture is already running")
    try:
        note_failure(
            "connecting",
            "opening the capture window; at most one minimum-stake wager will be placed through the page",
        )
        if page is None:
            return _capture_with_browser(
                profile,
                fingerprint,
                currency=currency,
                transport=transport,
                quote=quote,
                mode=effective,
                mode_note=mode_note,
                timeout_s=timeout_s,
            )
        resolved = _resolve_quote(currency, transport, quote)
        return _run_capture(
            page,
            _require_fingerprint(page, fingerprint),
            floor=_floor_of(resolved),
            quote=resolved,
            mode=effective,
            mode_note=mode_note,
            currency=currency,
            timeout_s=timeout_s,
        )
    except CaptureFlowError as exc:
        # A ledger failure must not drop a verified token: the wager already
        # happened, and wiping the holder would force another wager to recover.
        if exc.code != "ledger":
            note_failure(exc.code, exc.message)
        raise
    except TokenCaptureError as exc:
        note_failure(exc.code, exc.message)
        raise CaptureFlowError(exc.code, exc.message) from exc
    except Exception as exc:
        note_failure("cdp", f"the capture window failed: {type(exc).__name__}")
        raise CaptureFlowError(
            "cdp", f"the capture window failed: {type(exc).__name__}"
        ) from exc
    finally:
        _capture_lock.release()
