"""Calibration-cache tests: provenance, staleness, and the degrade path.

These pin the safety properties the cache must never break:

* a payload outside the max-age is never priced from (it raises instead);
* a tampered or malformed file is rejected rather than trusted;
* a live fetch is never labelled as cached, and vice versa;
* an injected transport still bypasses the cache entirely.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import httpx
import pytest

from sandbox import trade_rate_cache, trade_rates

# A payload matching the verified contract: base EUR, rates.USD, and SOL at
# balance-type id 109 as coins-per-EUR.
PAYLOAD = {
    "base": "EUR",
    "rates": {"USD": "1.08"},
    "crypto_rates": {"109": {"rate": "0.0062", "unreliable": False}},
}


@pytest.fixture()
def cache_file(tmp_path, monkeypatch):
    path = tmp_path / "rate.json"
    monkeypatch.setenv(trade_rate_cache.CACHE_PATH_ENV, str(path))
    monkeypatch.delenv(trade_rate_cache.NO_CACHE_ENV, raising=False)
    monkeypatch.delenv(trade_rate_cache.MAX_AGE_ENV, raising=False)
    return path


def _store(path, payload=None, *, age_seconds=0, text=None):
    body = text if text is not None else json.dumps(payload or PAYLOAD)
    trade_rate_cache.store(trade_rates.RATE_URL, body, path=path)
    if age_seconds:
        record = json.loads(path.read_text(encoding="utf-8"))
        stamp = datetime.now(timezone.utc) - timedelta(seconds=age_seconds)
        record["verified_at"] = stamp.isoformat(timespec="seconds")
        path.write_text(json.dumps(record), encoding="utf-8")


def test_fresh_entry_is_usable(cache_file) -> None:
    _store(cache_file)
    cached = trade_rate_cache.load()
    assert cached.stale is False
    assert cached.is_usable() is True


def test_entry_past_max_age_is_stale_not_usable(cache_file, monkeypatch) -> None:
    monkeypatch.setenv(trade_rate_cache.MAX_AGE_ENV, "60")
    _store(cache_file, age_seconds=3600)
    cached = trade_rate_cache.load()
    assert cached.stale is True
    assert cached.is_usable() is False


def test_default_max_age_is_fifteen_minutes() -> None:
    assert trade_rate_cache.DEFAULT_MAX_AGE_SECONDS == 900


def test_tampered_payload_is_rejected(cache_file) -> None:
    _store(cache_file)
    record = json.loads(cache_file.read_text(encoding="utf-8"))
    record["payload"] = json.dumps({"base": "USD"})
    cache_file.write_text(json.dumps(record), encoding="utf-8")
    with pytest.raises(trade_rate_cache.CacheError, match="checksum"):
        trade_rate_cache.load()


def test_missing_file_is_rejected(cache_file) -> None:
    with pytest.raises(trade_rate_cache.CacheError, match="no calibrated rate"):
        trade_rate_cache.load()


def test_future_timestamp_is_rejected(cache_file) -> None:
    _store(cache_file)
    record = json.loads(cache_file.read_text(encoding="utf-8"))
    stamp = datetime.now(timezone.utc) + timedelta(hours=1)
    record["verified_at"] = stamp.isoformat(timespec="seconds")
    cache_file.write_text(json.dumps(record), encoding="utf-8")
    with pytest.raises(trade_rate_cache.CacheError, match="future"):
        trade_rate_cache.load()


def test_no_cache_env_disables_reading(cache_file, monkeypatch) -> None:
    _store(cache_file)
    monkeypatch.setenv(trade_rate_cache.NO_CACHE_ENV, "1")
    with pytest.raises(trade_rate_cache.CacheError, match="ignored"):
        trade_rate_cache.load()


def test_clear_reports_whether_a_file_existed(cache_file) -> None:
    assert trade_rate_cache.clear() is False
    _store(cache_file)
    assert trade_rate_cache.clear() is True


# --- degrade path -----------------------------------------------------------


def test_live_fetch_is_not_labelled_as_cached(cache_file) -> None:
    _store(cache_file)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=json.dumps(PAYLOAD))

    transport = httpx.MockTransport(handler)
    quote = trade_rates.quote_minimum("duel", "SOL", transport=transport)
    assert "cache:" not in quote["source"]
    assert "stale" not in quote


def test_injected_transport_does_not_read_the_cache(cache_file) -> None:
    """The mock is the whole network: a 403 must raise, not degrade to cache."""
    _store(cache_file)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, text="blocked")

    transport = httpx.MockTransport(handler)
    with pytest.raises(trade_rates.QuoteError):
        trade_rates.quote_minimum("duel", "SOL", transport=transport)


def test_stale_cache_raises_rather_than_pricing(cache_file, monkeypatch) -> None:
    monkeypatch.setenv(trade_rate_cache.MAX_AGE_ENV, "60")
    _store(cache_file, age_seconds=3600)
    monkeypatch.setattr(trade_rates, "_fetch_http", _blocked)
    monkeypatch.setattr(trade_rates, "_fetch_cdp", _blocked)
    with pytest.raises(trade_rates.QuoteError, match="stale"):
        trade_rates.quote_minimum("duel", "SOL")


def test_fresh_cache_degrades_with_visible_label(cache_file) -> None:
    _store(cache_file)
    calls = iter([_blocked, _cached_payload])

    def http(transport):
        return next(calls)()

    monkeypatch_cdp = _blocked
    original_http = trade_rates._fetch_http
    original_cdp = trade_rates._fetch_cdp
    trade_rates._fetch_http = http  # type: ignore[assignment]
    trade_rates._fetch_cdp = monkeypatch_cdp  # type: ignore[assignment]
    try:
        quote = trade_rates.quote_minimum("duel", "SOL")
    finally:
        trade_rates._fetch_http = original_http  # type: ignore[assignment]
        trade_rates._fetch_cdp = original_cdp  # type: ignore[assignment]
    assert "cache:" in quote["source"]
    assert quote["stale"] == "false"
    assert "not a live fetch" in quote["warning"]


def _blocked(*_args, **_kwargs):
    raise trade_rates.QuoteError("HTTP 403 from Cloudflare+")


def _cached_payload():
    return trade_rate_cache.load().payload
