"""Freeze a verified public exchange-rate payload for a bounded window.

The desk refuses a wager when the public rate GET is challenged and no
``https://duel.com`` tab is open. That refusal is correct, but a transient
outage should not block every wager when the desk *recently* held a rate it
verified end to end.

This module stores the raw ``/api/v2/metadata/exchange-rates`` payload that
``sandbox.trade_rates`` successfully parsed, keyed by the exact URL it came
from. A cached payload is reused only when:

* the entry is well-formed and its provenance is intact (a SHA-256 of the
  stored payload text, so a hand-edited file is rejected rather than trusted);
* the payload still satisfies the verified EUR contract when re-parsed;
* it is younger than ``DUEL_TRADE_RATE_MAX_AGE`` (default 900s = 15 min).

A payload older than that is not deleted, but it is never *usable*: callers
get an explicit ``stale`` result and the desk keeps refusing, exactly as it
does today. Nothing here opens a tab, navigates, mints a token, or bets; this
is a file cache of a read-only GET.

Set ``DUEL_TRADE_RATE_NO_CACHE=1`` to ignore any stored payload.
"""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
import threading
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

DEFAULT_MAX_AGE_SECONDS = 900
DEFAULT_CACHE_PATH = ".cache/trade-rate.json"
MAX_AGE_ENV = "DUEL_TRADE_RATE_MAX_AGE"
CACHE_PATH_ENV = "DUEL_TRADE_RATE_CACHE"
NO_CACHE_ENV = "DUEL_TRADE_RATE_NO_CACHE"
SCHEMA = "trade-rate-cache/v1"


class CacheError(Exception):
    """The stored payload is unusable and must not be trusted."""


@dataclass(frozen=True)
class CachedRate:
    """One stored payload plus whether it is still inside the trust window."""

    payload: dict[str, Any]
    source_url: str
    verified_at: datetime
    age_seconds: float
    stale: bool

    @property
    def label(self) -> str:
        stamp = self.verified_at.astimezone(timezone.utc).isoformat(timespec="seconds")
        return f"cache:{self.source_url}@{stamp}"

    def age_note(self) -> str:
        minutes = self.age_seconds / 60
        return f"{minutes:.1f} min old, max {_max_age_seconds() / 60:.0f} min"

    def is_usable(self) -> bool:
        return not self.stale


# Provenance for the call currently being served. ``quote_minimum`` reads
# this after ``_fetch`` returns so it labels a quote only when that specific
# call fell back to the cache. A threading.local keeps concurrent desk
# requests from mislabelling each other's quotes.
_local = threading.local()


def _record_provenance(cached: CachedRate | None) -> None:
    _local.cached = cached


def loaded_from_cache() -> CachedRate | None:
    """The cache entry this call was priced from, or None if it was live."""
    return getattr(_local, "cached", None)


def _max_age_seconds() -> int:
    raw = os.environ.get(MAX_AGE_ENV, "").strip()
    if not raw:
        return DEFAULT_MAX_AGE_SECONDS
    try:
        value = int(raw)
    except ValueError as exc:
        raise CacheError(f"{MAX_AGE_ENV} is not an integer number of seconds") from exc
    if value <= 0:
        raise CacheError(f"{MAX_AGE_ENV} must be positive")
    return value


def cache_path() -> Path:
    raw = os.environ.get(CACHE_PATH_ENV, "").strip()
    return Path(raw) if raw else Path(DEFAULT_CACHE_PATH)


def cache_disabled() -> bool:
    return os.environ.get(NO_CACHE_ENV, "").strip() not in ("", "0", "false", "False")


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def store(source_url: str, payload_text: str, *, path: Path | None = None) -> Path:
    """Persist a payload that was parsed successfully. Returns the file path."""
    now = datetime.now(timezone.utc)
    record = {
        "schema": SCHEMA,
        "source_url": str(source_url),
        "verified_at": now.isoformat(timespec="seconds"),
        "sha256": _digest(payload_text),
        "payload": payload_text,
    }
    target = path or cache_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    # Atomic replace: a concurrent desk read never sees a half-written file.
    fd, temp = tempfile.mkstemp(dir=str(target.parent), prefix=".rate-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(record, handle)
            handle.write("\n")
        os.replace(temp, target)
    except BaseException:
        Path(temp).unlink(missing_ok=True)
        raise
    return target


def load(*, path: Path | None = None, now: datetime | None = None) -> CachedRate:
    """Return the stored rate, flagging whether it is stale.

    Raises ``CacheError`` when the file is absent, corrupt, from another
    schema, tampered with, or does not carry a usable payload. A stale entry
    is returned (not raised) so the caller can downgrade with a warning.
    """
    _record_provenance(None)
    target = path or cache_path()
    if cache_disabled():
        raise CacheError(f"{NO_CACHE_ENV} is set; the stored rate is ignored")
    try:
        raw = target.read_text(encoding="utf-8")
    except FileNotFoundError as exc:
        raise CacheError("no calibrated rate is stored") from exc
    try:
        record = json.loads(raw)
    except (ValueError, json.JSONDecodeError) as exc:
        raise CacheError("the stored rate is not JSON") from exc
    if not isinstance(record, dict) or record.get("schema") != SCHEMA:
        raise CacheError("the stored rate is not a recognized calibration record")
    text = record.get("payload")
    if not isinstance(text, str) or not text.strip():
        raise CacheError("the stored rate has no payload")
    if record.get("sha256") != _digest(text):
        raise CacheError("the stored rate payload does not match its checksum")
    source_url = str(record.get("source_url") or "")
    if not source_url:
        raise CacheError("the stored rate has no source URL")
    verified_at = _timestamp(record.get("verified_at"))
    current = now or datetime.now(timezone.utc)
    age = (current - verified_at).total_seconds()
    if age < 0:
        raise CacheError("the stored rate is timestamped in the future")
    try:
        payload = json.loads(text)
    except (ValueError, json.JSONDecodeError) as exc:
        raise CacheError("the stored rate payload is not JSON") from exc
    if not isinstance(payload, dict):
        raise CacheError("the stored rate payload has an unexpected shape")
    cached = CachedRate(
        payload=payload,
        source_url=source_url,
        verified_at=verified_at,
        age_seconds=age,
        stale=age > _max_age_seconds(),
    )
    _record_provenance(cached)
    return cached


def _timestamp(value: Any) -> datetime:
    text = str(value or "").strip()
    if not text:
        raise CacheError("the stored rate has no verification time")
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError as exc:
        raise CacheError("the stored rate has an unreadable verification time") from exc
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def clear(*, path: Path | None = None) -> bool:
    """Remove the stored rate. Returns whether a file was removed."""
    target = path or cache_path()
    try:
        target.unlink()
    except FileNotFoundError:
        return False
    return True
