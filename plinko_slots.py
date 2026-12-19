"""``duel-api plinko-slots`` - count plinko drops and wins per slot.

A plinko ball falls through a board of ``rows`` rows and lands in one of
``rows + 1`` slots; the payout multiplier is fixed per slot, so the only thing
a player controls or observes is *where the ball lands*. This tool counts those
landings per slot from a local log.

Offline: it reads local files, makes no request, opens no browser, and cannot
place a bet. ``site_spec.json`` documents no plinko endpoint and no
bet-history endpoint, so this tool never pretends to fetch your history - you
supply the log.

Accepted input (auto-detected per file)
---------------------------------------
* JSONL - one object per drop, e.g. ``{"slot": 6, "stake": 0.01, "payout": 0.02}``
  (a whole-file JSON array of such objects is accepted too)
* CSV with a header row - the same field names (``.tsv`` is tab-separated)
* plain text - one slot index per line, ``#`` comments allowed

Slot field, first present wins: ``slot``, ``bin``, ``bucket``, ``position``,
``slot_index``.

Money fields are optional: stake ``stake`` / ``amount`` / ``bet`` / ``wager``;
payout ``payout`` / ``amount_won`` / ``paid``; or ``multiplier`` / ``mult``
applied to the stake. A drop is a win when ``payout > stake`` (positive net),
the same rule ``autobet`` uses for a round.

The slot alone answers "where do my balls land"; money fields only add win,
net, and RTP columns. A drop with a slot but no payout is counted as a drop,
never inferred as a win or a loss. Nothing here is evidence of a live balance.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import math
import sys
from dataclasses import dataclass, field
from pathlib import Path

import theme

__all__ = [
    "Drop",
    "DropError",
    "OddsError",
    "Report",
    "SlotCount",
    "drop_from_row",
    "load_config",
    "load_odds",
    "main",
    "positive_int",
    "read_drops",
    "render",
    "summarise",
    "to_dict",
]

_SLOT_KEYS = ("slot", "bin", "bucket", "position", "slot_index")
_STAKE_KEYS = ("stake", "amount", "bet", "wager")
_PAYOUT_KEYS = ("payout", "amount_won", "paid")
_MULT_KEYS = ("multiplier", "mult", "payout_multiplier")


class DropError(ValueError):
    """A record that cannot be read as one plinko drop."""


class OddsError(ValueError):
    """A posted-multiplier table that cannot be used as one."""


@dataclass(frozen=True)
class Drop:
    slot: int
    stake: float | None = None
    payout: float | None = None
    won: bool | None = None
    derived_payout: bool = False


@dataclass
class SlotCount:
    slot: int
    drops: int = 0
    wins: int = 0
    decided: int = 0
    priced: int = 0
    staked: float = 0.0
    paid: float = 0.0
    derived_payouts: int = 0

    def add(self, drop: Drop) -> None:
        self.drops += 1
        if drop.won is not None:
            self.decided += 1
            self.wins += 1 if drop.won else 0
        # Money is only paired when both sides are known: a lone stake would
        # otherwise read as a total loss and invent a net that never happened.
        if drop.stake is not None and drop.payout is not None:
            self.priced += 1
            self.derived_payouts += int(drop.derived_payout)
            self.staked += drop.stake
            self.paid += drop.payout

    @property
    def net(self) -> float:
        return self.paid - self.staked

    @property
    def rtp(self) -> float | None:
        return self.paid / self.staked if self.staked > 0 else None

    @property
    def win_rate(self) -> float | None:
        return self.wins / self.decided if self.decided else None


@dataclass
class Report:
    slots: list[SlotCount]
    rows: int | None = None
    odds: list[float] | None = None
    probabilities: list[float] | None = None
    errors: list[str] = field(default_factory=list)

    @property
    def total_drops(self) -> int:
        return sum(s.drops for s in self.slots)

    @property
    def total_wins(self) -> int:
        return sum(s.wins for s in self.slots)

    @property
    def total_decided(self) -> int:
        return sum(s.decided for s in self.slots)

    @property
    def priced(self) -> int:
        return sum(s.priced for s in self.slots)

    @property
    def staked(self) -> float:
        return sum(s.staked for s in self.slots)

    @property
    def paid(self) -> float:
        return sum(s.paid for s in self.slots)

    @property
    def net(self) -> float:
        return self.paid - self.staked

    @property
    def rtp(self) -> float | None:
        return self.paid / self.staked if self.staked > 0 else None

    def expected_share(self, slot: int) -> float:
        """Expected share of drops in ``slot``: posted probability, else binomial."""
        if self.probabilities is not None and slot < len(self.probabilities):
            return self.probabilities[slot]
        assert self.rows is not None
        return math.comb(self.rows, slot) / 2**self.rows

    @property
    def posted_rtp(self) -> float | None:
        """Return implied by the posted multipliers under a fair board."""
        if not self.odds or self.rows is None or len(self.odds) != self.rows + 1:
            return None
        return sum(self.expected_share(slot) * m for slot, m in enumerate(self.odds))

    def z_score(self, slot: int) -> float | None:
        """How many standard errors the observed share sits from the fair share."""
        if self.rows is None or slot > self.rows or not self.total_drops:
            return None
        expected = self.expected_share(slot)
        se = math.sqrt(expected * (1 - expected) / self.total_drops)
        if se == 0:
            return None
        observed = next((s.drops for s in self.slots if s.slot == slot), 0) / self.total_drops
        return (observed - expected) / se


def _first(row: dict, keys: tuple[str, ...]) -> object:
    for key in keys:
        value = row.get(key)
        if value is not None and str(value).strip() != "":
            return value
    return None


def _number(value: object) -> float | None:
    if value is None:
        return None
    try:
        number = float(str(value).strip().replace(",", ""))
    except ValueError:
        raise DropError(f"{value!r} is not a number") from None
    if not math.isfinite(number):
        raise DropError(f"{value!r} is not a finite number")
    return number


def _slot(value: object) -> int:
    if value is None:
        raise DropError(
            "no slot field (looked for slot, bin, bucket, position, slot_index)"
        )
    try:
        number = float(str(value).strip())
    except ValueError:
        raise DropError(f"slot {value!r} is not a number") from None
    if not number.is_integer():
        raise DropError(f"slot {value!r} is not a whole number")
    slot = int(number)
    if slot < 0:
        raise DropError(f"slot {slot} is negative")
    return slot


def _explicit_bool(value: object) -> bool | None:
    """Only a real bool decides a winner; ``bool("false")`` is true."""
    return value if isinstance(value, bool) else None


def drop_from_row(row: dict) -> Drop:
    """Build one :class:`Drop` from a decoded record."""
    slot = _slot(_first(row, _SLOT_KEYS))
    stake = _number(_first(row, _STAKE_KEYS))
    payout = _number(_first(row, _PAYOUT_KEYS))
    multiplier = _number(_first(row, _MULT_KEYS))
    derived = False
    if payout is None and multiplier is not None and stake is not None:
        derived = True
        payout = stake * multiplier

    won = _explicit_bool(row.get("won"))
    if won is None and payout is not None and stake is not None:
        won = payout > stake
    if won is None and multiplier is not None:
        won = multiplier > 1.0
    return Drop(slot=slot, stake=stake, payout=payout, won=won, derived_payout=derived)


def _read_jsonl(text: str) -> tuple[list[Drop], list[str]]:
    drops: list[Drop] = []
    errors: list[str] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        line = line.strip()
        if not line:
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError as exc:
            errors.append(f"line {lineno}: not JSON ({exc.msg})")
            continue
        if not isinstance(row, dict):
            errors.append(f"line {lineno}: expected a JSON object, got {type(row).__name__}")
            continue
        try:
            drops.append(drop_from_row(row))
        except DropError as exc:
            errors.append(f"line {lineno}: {exc}")
    return drops, errors


def _read_csv(text: str, delimiter: str) -> tuple[list[Drop], list[str]]:
    reader = csv.DictReader(io.StringIO(text), delimiter=delimiter)
    fields = reader.fieldnames or []
    if not any(key in _SLOT_KEYS for key in fields):
        return [], [
            "no slot column (accepted: " + ", ".join(_SLOT_KEYS) + ")"
        ]
    drops: list[Drop] = []
    errors: list[str] = []
    for row in reader:
        try:
            drops.append(drop_from_row(row))
        except DropError as exc:
            errors.append(f"line {reader.line_num}: {exc}")
    return drops, errors


def _read_plain(text: str) -> tuple[list[Drop], list[str]]:
    drops: list[Drop] = []
    errors: list[str] = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        line = line.split("#", 1)[0].strip()
        if not line:
            continue
        try:
            drops.append(Drop(slot=_slot(line)))
        except DropError as exc:
            errors.append(f"line {lineno}: {exc}")
    return drops, errors


def _read_json_array(text: str) -> tuple[list[Drop], list[str]]:
    try:
        rows = json.loads(text)
    except json.JSONDecodeError as exc:
        return [], [f"not a JSON array ({exc.msg})"]
    if not isinstance(rows, list):
        return [], [f"expected a JSON array, got {type(rows).__name__}"]
    drops: list[Drop] = []
    errors: list[str] = []
    for index, row in enumerate(rows, start=1):
        if not isinstance(row, dict):
            errors.append(f"item {index}: expected an object, got {type(row).__name__}")
            continue
        try:
            drops.append(drop_from_row(row))
        except DropError as exc:
            errors.append(f"item {index}: {exc}")
    return drops, errors


def read_drops(path: str | Path) -> tuple[list[Drop], list[str]]:
    """Read one log file into drops plus per-record errors.

    Errors are reported, never raised: one malformed line must not hide the
    counts from every other line.
    """
    path = Path(path)
    if not path.is_file():
        return [], [f"{path}: not found"]
    text = path.read_text(encoding="utf-8", errors="replace")
    stripped = text.lstrip()
    if not stripped:
        return [], []

    suffix = path.suffix.lower()
    first_line = stripped.splitlines()[0]
    if suffix in (".csv", ".tsv"):
        return _read_csv(text, "\t" if suffix == ".tsv" else ",")
    if suffix == ".json":
        return _read_json_array(text)
    if suffix == ".jsonl" or stripped.startswith(("{", "[")):
        if stripped.startswith("["):
            return _read_json_array(text)
        return _read_jsonl(text)
    if "," in first_line:
        return _read_csv(text, ",")
    return _read_plain(text)


def summarise(
    drops: list[Drop],
    *,
    rows: int | None = None,
    odds: list[float] | None = None,
    probabilities: list[float] | None = None,
) -> Report:
    counters: dict[int, SlotCount] = {}
    for drop in drops:
        counters.setdefault(drop.slot, SlotCount(slot=drop.slot)).add(drop)
    return Report(
        slots=[counters[slot] for slot in sorted(counters)],
        rows=rows,
        odds=odds,
        probabilities=probabilities,
    )


def _pct(value: float | None) -> str:
    return "-" if value is None else f"{value * 100:.1f}%"


def _rate(value: float | None) -> str:
    return "-" if value is None else f"{value:.3f}"


def _money(value: float, *, priced: bool, signed: bool = False) -> str:
    if not priced:
        return "-"
    return f"{value:+.8f}" if signed else f"{value:.8f}"


def render(report: Report) -> str:
    out: list[str] = [theme.bold("duel-api plinko-slots"), theme.dim(theme.rule(66)), ""]
    total = report.total_drops
    if not total:
        out.append("no drops parsed - supply one slot index per line, or a slot field per record")
        if report.errors:
            out.append("")
            out.extend(theme.dim(f"  {err}") for err in report.errors[:10])
        return "\n".join(out)

    board = f"{len(report.slots)} of {report.rows + 1} on a {report.rows}-row board" if report.rows else str(len(report.slots))
    out.append(theme.kv("drops", total))
    out.append(theme.kv("slot", board))
    if report.priced:
        derived = sum(s.derived_payouts for s in report.slots)
        out.append(theme.kv("priced", f"{report.priced} ({derived} multiplier-derived)"))
        out.append(theme.dim("  Offline estimates only: one assumed unit, not verified settlements."))
    if report.total_decided < total:
        out.append(theme.kv("unsettled", f"{total - report.total_decided} (slot only, win or loss not inferred)"))
    out.append("")

    headers = ["slot", "drops", "share"]
    if report.rows:
        headers.extend(["expected", "z"])
    if report.odds:
        headers.append("odds")
    headers.extend(["wins", "win rate", "staked", "paid", "net"])
    aligns = ["right"] * len(headers)

    def _z(value: float | None) -> str:
        return "-" if value is None else f"{value:+.2f}"

    rows: list[list[str]] = []
    for count in report.slots:
        cells = [
            str(count.slot),
            str(count.drops),
            _pct(count.drops / total),
        ]
        if report.rows:
            in_board = count.slot <= report.rows
            cells.append(_pct(report.expected_share(count.slot)) if in_board else "off-board")
            cells.append(_z(report.z_score(count.slot)) if in_board else "-")
        if report.odds:
            cells.append(f"{report.odds[count.slot]:g}x" if report.rows and count.slot <= report.rows else "-")
        cells.extend(
            [
                str(count.wins) if count.decided else "-",
                _rate(count.win_rate),
                _money(count.staked, priced=bool(count.priced)),
                _money(count.paid, priced=bool(count.priced)),
                _money(count.net, priced=bool(count.priced), signed=True),
            ]
        )
        rows.append(cells)

    priced = bool(report.priced)
    total_cells = [
        "total",
        str(total),
        "100.0%",
    ]
    if report.rows:
        total_cells.extend(["100.0%", "-"])
    if report.odds:
        total_cells.append("-")
    total_cells.extend(
        [
            str(report.total_wins) if report.total_decided else "-",
            _rate(report.total_wins / report.total_decided if report.total_decided else None),
            _money(report.staked, priced=priced),
            _money(report.paid, priced=priced),
            _money(report.net, priced=priced, signed=True),
        ]
    )
    rows.append(total_cells)

    out.append(theme.table(headers, rows, aligns=aligns))
    out.append("")
    if priced:
        rtp = report.rtp
        out.append(theme.kv("net", f"{report.net:+.8f} over {report.priced} priced drops"))
        out.append(theme.kv("return", _pct(rtp) + " of everything staked"))
    else:
        out.append(theme.dim("  slot counts only - no stake/payout fields, so no win rate, net, or RTP is claimed"))

    if report.posted_rtp is not None:
        line = f"posted {_pct(report.posted_rtp)} at the supplied multipliers"
        if priced and report.rtp is not None:
            line += f" (observed {_pct(report.rtp)}, {(report.rtp - report.posted_rtp) * 100:+.1f} pp)"
        out.append(theme.kv("odds", line))
        out.append(
            theme.dim(
                "  z is the fair-board share check: |z| > 2 is a slot landing more or less "
                "often than the board implies"
            )
        )

    if report.rows and report.slots and report.slots[-1].slot > report.rows:
        out.append(
            theme.warn(
                f"  slot {report.slots[-1].slot} is outside a {report.rows}-row board "
                f"(slots 0-{report.rows}); check --rows or the log's numbering"
            )
        )
    if report.errors:
        out.append("")
        out.append(theme.yellow(f"  {len(report.errors)} unreadable record(s)"))
        out.extend(theme.dim(f"    {err}") for err in report.errors[:5])
    out.append("")
    out.append(theme.dim("  a win is payout > stake; a slot-only drop is counted, never guessed"))
    return "\n".join(out)


def to_dict(report: Report) -> dict:
    return {
        "rows": report.rows,
        "board_slots": None if report.rows is None else report.rows + 1,
        "total_drops": report.total_drops,
        "total_wins": report.total_wins,
        "decided": report.total_decided,
        "priced": report.priced,
        "derived_payouts": sum(s.derived_payouts for s in report.slots),
        "money_basis": "offline inputs, one assumed unit; not verified settlements",
        "staked": round(report.staked, 12),
        "paid": round(report.paid, 12),
        "net": round(report.net, 12),
        "rtp": None if report.rtp is None else round(report.rtp, 8),
        "multipliers": report.odds,
        "probabilities": report.probabilities,
        "posted_rtp": None if report.posted_rtp is None else round(report.posted_rtp, 8),
        "slots": [
            {
                "slot": s.slot,
                "drops": s.drops,
                "share": round(s.drops / report.total_drops, 8) if report.total_drops else None,
                "expected_share": None
                if report.rows is None or s.slot > report.rows
                else round(report.expected_share(s.slot), 8),
                "z": None if report.z_score(s.slot) is None else round(report.z_score(s.slot), 4),
                "multiplier": report.odds[s.slot]
                if report.odds and report.rows is not None and s.slot <= report.rows
                else None,
                "wins": s.wins,
                "win_rate": None if s.win_rate is None else round(s.win_rate, 6),
                "staked": round(s.staked, 12),
                "paid": round(s.paid, 12),
                "net": round(s.net, 12),
            }
            for s in report.slots
        ],
        "errors": list(report.errors),
    }


def _float_list(values: object, label: str) -> list[float]:
    if not isinstance(values, list) or not values:
        raise OddsError(f"{label} must be a non-empty list")
    out: list[float] = []
    for index, raw in enumerate(values):
        try:
            value = float(raw)
        except (TypeError, ValueError):
            raise OddsError(f"{label} entry {index} is not a number: {raw!r}") from None
        if not math.isfinite(value) or value < 0:
            raise OddsError(f"{label} entry {index} must be finite and non-negative, got {raw!r}")
        out.append(value)
    return out


def load_config(
    path: str | Path, rows: int, risk: str = "medium"
) -> tuple[int, list[float], list[float] | None]:
    """Read the site's own plinko config (``GET /api/v2/games/plinko/config``).

    The config posts a payout table *and* a probability table per rows/risk
    pairing. When probabilities are present they replace the fair-board
    binomial, so the comparison is against the game's published model rather
    than an assumption about it.
    """
    try:
        doc = json.loads(Path(path).read_text(encoding="utf-8"))
    except OSError as exc:
        raise OddsError(f"cannot read {path}: {exc}") from None
    except json.JSONDecodeError as exc:
        raise OddsError(f"{path} is not JSON: {exc.msg}") from None

    data = doc.get("data", doc) if isinstance(doc, dict) else doc
    if not isinstance(data, dict):
        raise OddsError(f"{path} does not look like a plinko config")
    tables = data.get("payout_tables")
    if not isinstance(tables, dict) or not tables:
        raise OddsError(f"{path} has no payout_tables")
    key = str(rows)
    per_risk = tables.get(key)
    if not isinstance(per_risk, dict):
        raise OddsError(f"config has no payout table for {rows} rows (has {sorted(tables)})")
    if risk not in per_risk:
        raise OddsError(f"no {risk!r} payout table for {rows} rows (has {sorted(per_risk)})")

    multipliers = _float_list(per_risk[risk], f"{rows}/{risk} payout")
    if len(multipliers) != rows + 1:
        raise OddsError(f"{len(multipliers)} multipliers for a {rows}-row board (need {rows + 1})")

    probabilities: list[float] | None = None
    posted = data.get("probabilities")
    if isinstance(posted, dict) and isinstance(posted.get(key), dict) and risk in posted[key]:
        probabilities = _float_list(posted[key][risk], f"{rows}/{risk} probabilities")
        if len(probabilities) != len(multipliers):
            raise OddsError(
                f"{len(probabilities)} probabilities against {len(multipliers)} multipliers"
            )
        total = sum(probabilities)
        if abs(total - 1.0) > 0.05:
            raise OddsError(f"posted probabilities sum to {total:.4f}, not 1")
    return rows, multipliers, probabilities


def load_odds(path: str | Path) -> tuple[int, list[float]]:
    """Read a posted multiplier table: a bare list, or ``{rows, multipliers}``."""
    try:
        doc = json.loads(Path(path).read_text(encoding="utf-8"))
    except OSError as exc:
        raise OddsError(f"cannot read {path}: {exc}") from None
    except json.JSONDecodeError as exc:
        raise OddsError(f"{path} is not JSON: {exc.msg}") from None

    rows: object = None
    if isinstance(doc, dict):
        rows = doc.get("rows")
        multipliers = doc.get("multipliers", doc.get("odds"))
    else:
        multipliers = doc
    if not isinstance(multipliers, list) or not multipliers:
        raise OddsError('odds must be a list of multipliers, or {"rows": N, "multipliers": [...]}')

    values: list[float] = []
    for index, raw in enumerate(multipliers):
        try:
            value = float(raw)
        except (TypeError, ValueError):
            raise OddsError(f"multiplier {index} is not a number: {raw!r}") from None
        if not math.isfinite(value) or value < 0:
            raise OddsError(f"multiplier {index} must be finite and non-negative, got {raw!r}")
        values.append(value)

    if rows is None:
        rows = len(values) - 1
    if not isinstance(rows, int) or isinstance(rows, bool) or rows < 1:
        raise OddsError(f"rows must be a positive integer, got {rows!r}")
    if len(values) != rows + 1:
        raise OddsError(f"{len(values)} multipliers for a {rows}-row board (need {rows + 1})")
    return rows, values


def positive_int(value: str) -> int:
    try:
        parsed = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError(f"{value!r} is not an integer") from None
    if parsed < 1:
        raise argparse.ArgumentTypeError(f"must be at least 1, got {parsed}")
    return parsed


def main(argv: list[str] | None = None) -> int:
    theme.configure()
    parser = argparse.ArgumentParser(
        description="Count plinko drops and wins per slot from a local log. Offline; never bets."
    )
    parser.add_argument("files", nargs="+", help="JSONL, CSV/TSV, JSON array, or one slot index per line")
    parser.add_argument(
        "--rows",
        type=positive_int,
        default=None,
        help="board rows, to compare each slot with the fair-board binomial share",
    )
    parser.add_argument(
        "--odds",
        default=None,
        help=(
            "posted multipliers: a JSON list by slot, or {rows, multipliers}; "
            "adds posted RTP and a per-slot z against the fair board"
        ),
    )
    parser.add_argument(
        "--config",
        default=None,
        help=("duel.com plinko config JSON (GET /api/v2/games/plinko/config); "
              "uses its payout and probability tables for --rows"),
    )
    parser.add_argument(
        "--risk",
        default="medium",
        choices=("low", "medium", "high"),
        help="risk level to read from --config (default: medium)",
    )
    parser.add_argument("--json", action="store_true", help="machine-readable results")
    args = parser.parse_args(argv)

    drops: list[Drop] = []
    errors: list[str] = []
    for name in args.files:
        found, problems = read_drops(name)
        drops.extend(found)
        errors.extend(f"{Path(name).name}: {err}" for err in problems)

    report = summarise(drops, rows=args.rows)
    report.errors = errors
    if args.odds and args.config:
        print("error: --odds and --config both supply a table; pass one", file=sys.stderr)
        return 2
    if args.config:
        if args.rows is None:
            print(
                "error: --config carries every row count; pass --rows (8-16) to pick one",
                file=sys.stderr,
            )
            return 2
        try:
            rows, multipliers, probabilities = load_config(args.config, args.rows, args.risk)
        except OddsError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2
        report.rows = rows
        report.odds = multipliers
        report.probabilities = probabilities
    if args.odds:
        try:
            rows, multipliers = load_odds(args.odds)
        except OddsError as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 2
        if report.rows is not None and report.rows != rows:
            print(
                f"error: --rows {report.rows} disagrees with {len(multipliers)} multipliers "
                f"({rows} rows)",
                file=sys.stderr,
            )
            return 2
        report.rows = rows
        report.odds = multipliers
    if args.json:
        print(json.dumps(to_dict(report), indent=1, sort_keys=True))
    else:
        print(render(report))
    return 0 if drops else 1


if __name__ == "__main__":
    raise SystemExit(main())
