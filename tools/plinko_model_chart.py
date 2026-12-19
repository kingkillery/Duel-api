"""Local, script-free charts for the fixed 16 High prospective comparison."""

from __future__ import annotations

import math
from datetime import UTC, datetime

# The order is part of the v1 study protocol in plinko_models.js.
MODELS = (
    ("Independent", "#b9c9e1", "Fixed 16-row binomial odds"),
    ("Learned mix", "#6fe4d4", "All earlier results in this segment"),
    ("Recent mix", "#f8c274", "Up to the preceding 50 results"),
    (
        "Persistence",
        "#c7a1ff",
        "One quarter of the recent low-bucket deviation persists",
    ),
    ("Reversal", "#fc8da9", "One quarter of that deviation reverses"),
)
# Binomial mass in slots 6 through 10; the five slots pay the same low multiple.
LOW = sum(math.comb(16, i) for i in range(6, 11)) / 65536
# Symmetric outer pairs, then the five central slots. These are not cash payouts.
BUCKETS = ("1009×", "131×", "26×", "9×", "4×", "2×", "0.2×")


def verdict(report: dict) -> str:
    """Withhold a result until a completed sample separates the top two models."""
    if report["n"] < 30_000:
        return f"Collecting · {30_000 - report['n']:,} observations remaining"
    scores = report["gain"]
    first, second = sorted(range(5), key=scores.__getitem__, reverse=True)[:2]
    if scores[first] - scores[second] < math.log(80):
        result = "Inconclusive · insufficient separation"
    else:
        result = f"Best fit among five · {MODELS[first][0]}"
    return result + (" · interrupted sample" if report["breaks"] else "")


def _plot(points: list, label: str, *, example: bool = False) -> str:
    """Chart the five series on a common scale, including zero and the origin."""
    limit = points[-1][0] or 1
    values = [v for point in points for v in point[1:]]
    low, high = (
        (0, 45)
        if example
        else (min(-1, math.floor(min(values))), max(1, math.ceil(max(values))))
    )
    suffix = "%" if example else ""

    def xy(x: float, y: float) -> str:
        """Map plot data to viewport coordinates."""
        return f"{84 + 760 * x / limit:.2f},{220 - 196 * (y - low) / (high - low):.2f}"

    svg = [
        f'<svg role="img" aria-label="{label}" viewBox="0 0 882 267"><title>{label}</title>'
    ]
    for i in range(6):
        y = 220 - 196 * i / 5
        v = low + (high - low) * i / 5
        svg.append(
            f'<path d="M84 {y}H844" stroke="#304258"/><text x="72" y="{y + 5}" text-anchor="end">{v:,.1f}{suffix}</text>'
        )
    for x in sorted({round(limit * i / 5) for i in range(6)}):
        svg.append(
            f'<text x="{84 + 760 * x / limit}" y="248" text-anchor="middle">{x:,}</text>'
        )
    for i, (name, color, _) in enumerate(MODELS):
        path = " ".join(xy(row[0], row[i + 1]) for row in points)
        dash = ("6 5", "0", "10 4", "3 4", "0")[i]
        svg.append(
            f'<polyline points="{path}" stroke="{color}" stroke-width="2.7" stroke-dasharray="{dash}" fill="none"><title>{name}: {points[-1][i + 1]:+.3f}{suffix}</title></polyline>'
        )
    return "".join(svg) + "</svg>"


def _hypotheses() -> str:
    """Illustrate model responses using the same explicitly hypothetical prefix."""
    points = []
    for k in range(51):
        shift = (k / 50 - LOW) / 4
        lows = [
            LOW,
            (200 * LOW + 750 + k) / 1200,
            (200 * LOW + k) / 250,
            LOW + shift,
            LOW - shift,
        ]
        points.append([k, *(100 * (1 - q) for q in lows)])
    return _plot(
        points, "Chance of a noncentral payout by recent low count", example=True
    )


def _legend() -> str:
    """Associate labels with the same series colors throughout the report."""
    return "".join(
        f'<span style="color:{color}">{name}</span>' for name, color, _ in MODELS
    )


def _frequency(report: dict) -> str:
    """Pair observed counts with theoretical expectations, including rare outcomes."""
    rows = []
    n = report["n"]
    for j, label in enumerate(BUCKETS):
        p = LOW if j == 6 else math.comb(16, j) / 32768
        actual = report["counts"][j]
        delta = f"{actual - p * n:+,.1f}" if n else "—"
        rows.append(
            f"<tr><td>{label}</td><td>{100 * p:.4f}%</td><td>{p * n:,.2f}</td><td>{actual:,}</td><td>{delta}</td></tr>"
        )
    return "".join(rows)


def render(report: dict) -> str:
    """Build a portable report without page data, individual results or external assets."""
    n = report["n"]
    stamp = datetime.now(UTC).strftime("%Y-%m-%d %H:%M UTC")
    progress = 100 * n / 30000
    chart = (
        _plot(
            report["trace"], "Log evidence versus the independent model by observation"
        )
        if n
        else '<p class="empty">No prospective observations yet. No fitted scores.</p>'
    )
    scores = []
    for i, (name, color, description) in enumerate(MODELS):
        gain = f"{report['gain'][i]:+,.3f}" if n else "—"
        loss = f"{report['loss'][i]:.6f}" if n else "—"
        scores.append(
            f'<tr><td style="color:{color}">{name}</td><td class="left">{description}</td><td>{loss}</td><td>{gain}</td></tr>'
        )
    signals = []
    for name, (total, hits) in zip(
        ("Normal", "Watch", "Rare", "Extreme"), report["signals"], strict=True
    ):
        rate = f"{100 * hits / total:.2f}%" if total else "—"
        signals.append(
            f"<tr><td>{name}</td><td>{total:,}</td><td>{hits:,}</td><td>{rate}</td></tr>"
        )
    return f"""<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'">
<title>16 High · Prospective comparison</title>
<style>
*{{box-sizing:border-box}} body{{background:#091321;color:#e8eff9;font:16px/1.5 system-ui;margin:0;font-variant-numeric:tabular-nums}}
main{{max-width:1050px;margin:auto;padding:4vw 2.5vw}}section{{border:1px solid #2a4057;background:#101f31;border-radius:18px;padding:clamp(14px,3vw,32px);margin:22px 0}}
h1,h2,h3,p{{margin:0 0 10px}}h1{{font-size:clamp(26px,4vw,42px);line-height:1.16;letter-spacing:-.03em}}h2{{font-size:21px}}
p,small,text{{color:#b4c5db;fill:#b4c5db;font-size:14px}}b,.tag{{color:#6fe4d4}}.tag{{letter-spacing:.13em;font-size:12px;font-weight:700;margin-bottom:14px}}
.legend{{display:flex;gap:6px 20px;flex-wrap:wrap;font-size:14px;font-weight:650;margin:16px 0}}
.track{{height:6px;background:#26384e;margin:13px 0;border-radius:4px}}.track div{{height:100%;background:#6fe4d4}}
.scroll{{overflow-x:auto}}svg{{width:100%;min-width:585px;display:block}}.empty{{text-align:center;padding:32px 0}}
table{{width:100%;border-collapse:collapse;font-size:14px;margin:10px 0}}td,th{{text-align:right;padding:10px 6px;white-space:nowrap;border-bottom:1px solid #283a50}}th{{color:#b7c9df;font-size:13px}}td:first-child,th:first-child,.left{{text-align:left}}.left{{white-space:normal;min-width:150px}}
</style><main><div class="tag">PLINKO &nbsp; / &nbsp; 16 HIGH &nbsp; / &nbsp; PROTOCOL 01</div>
<h1>Which model fits the observed rolls?</h1><p>Local report · {stamp} · snapshot, not a live feed</p>
<b>{verdict(report)}</b><div class="track"><div style="width:{progress:.4f}%"></div></div>
<p>{n:,} / 30,000 new observations · {progress:.2f}% · {report["breaks"]:,} detected breaks</p>
<section><h2>Observed fit</h2><p>Cumulative log evidence vs independent odds, in nats. Above zero fits better; below zero fits worse. Horizontal axis: observations.</p>
<div class="legend">{_legend()}</div><div class="scroll">{chart}<table><tr><th>Model</th><th class="left">Uses only earlier results</th><th>Mean log loss ↓</th><th>Log gain ↑</th></tr>{"".join(scores)}</table></div>
<p>Each model assigns probabilities to seven payout buckets before seeing the next result. Lower mean log loss is better. No decision until 30,000; the leader must beat every rival by at least ln(80) ≈ 4.382 nats, or the result is inconclusive.</p></section>
<section><h2>How the five models differ</h2><p><b>Hypothetical, not observed.</b> Probability of landing outside the 0.2× group on the next roll, versus the number of 0.2× results in the preceding 50. Assume 750 low results in the 950 rolls before those 50.</p>
<div class="legend">{_legend()}</div><div class="scroll">{_hypotheses()}</div>
<p>The baseline stays at {100 * (1 - LOW):.2f}%. Learned and recent mixes use 200 reference rolls of smoothing. Persistence and reversal use the baseline until 50 prior results are available, then redistribute the change in low-bucket probability proportionally across all other buckets.</p></section>
<section><h2>Observed vs independent odds</h2><p>Approximate bucket labels, not verified financial payouts. Expected counts use the actual sample size.</p><div class="scroll"><table><tr><th>Bucket</th><th>Baseline</th><th>Expected</th><th>Observed</th><th>Difference</th></tr>{_frequency(report)}</table></div></section>
<section><h2>After a poor local window</h2><p>Diagnostic only. Prior 50-drop raw lower-tail thresholds of 1%, 0.1% and 0.01% under the 100% model. These are not the combined dashboard alerts. Windows overlap; rare groups can be tiny.</p>
<div class="scroll"><table><tr><th>Local band</th><th>Eligible</th><th>Next outside 0.2×</th><th>Rate</th></tr>{"".join(signals)}</table></div></section>
<p>Source: first 30,000 new outcomes visible to the 16 High legacy companion after study start. Existing rows excluded. Breaks reset model memory, not scores. Missed results, display order and manually attributed boards may affect fit. The likelihood margin allows for four rivals assuming one of the fixed models is correct; it cannot prove that assumption. This comparison does not establish a betting edge or predict a recovery.</p></main></html>"""
