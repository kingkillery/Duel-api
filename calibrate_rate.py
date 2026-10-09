"""Freeze a verified public rate for the local trade desk. Read-only.

Reads ``GET /api/v2/metadata/exchange-rates`` once and stores the payload for
``sandbox.trade_rates`` to reuse when a live fetch is challenged. This never
opens a tab, navigates, mints a security token, or places a wager: it is the
same read-only GET the desk already performs, written to a file.

Usage:
    py -3.13 calibrate_rate.py --symbol SOL
    py -3.13 calibrate_rate.py --symbol SOL --show
    py -3.13 calibrate_rate.py --clear
"""

from __future__ import annotations

import argparse
import json
import sys

from sandbox import trade_rate_cache, trade_rates


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--symbol", default="SOL", help="currency to price (default: SOL)")
    parser.add_argument(
        "--show",
        action="store_true",
        help="print the stored rate without fetching a new one",
    )
    parser.add_argument("--clear", action="store_true", help="delete the stored rate")
    args = parser.parse_args()

    if args.clear:
        removed = trade_rate_cache.clear()
        print("removed the stored rate" if removed else "no stored rate to remove")
        return 0

    if args.show:
        return _show()

    symbol = str(args.symbol).strip().upper()
    try:
        payload = trade_rates._fetch_cdp()
    except trade_rates.QuoteError as exc:
        print(f"calibration failed: {exc}", file=sys.stderr)
        print(
            "open an exact https://duel.com tab and confirm the loopback "
            "DevTools endpoint, then retry",
            file=sys.stderr,
        )
        return 1

    trade_rate_cache.store(trade_rates.RATE_URL, json.dumps(payload, default=str))
    try:
        quote = trade_rates.quote_minimum("duel", symbol)
    except trade_rates.QuoteError as exc:
        print(f"stored a rate, but {symbol} could not be priced: {exc}", file=sys.stderr)
        return 1
    path = trade_rate_cache.cache_path()
    print(f"calibrated from {trade_rates.RATE_URL}")
    print(f"stored at {path}")
    print(json.dumps(quote, indent=2))
    return 0


def _show() -> int:
    try:
        cached = trade_rate_cache.load()
    except trade_rate_cache.CacheError as exc:
        print(f"no usable stored rate: {exc}", file=sys.stderr)
        return 1
    print(f"source:  {cached.source_url}")
    print(f"verified: {cached.verified_at.isoformat(timespec='seconds')}")
    print(f"age:     {cached.age_note()}")
    print(f"usable:  {'no (stale)' if cached.stale else 'yes'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
