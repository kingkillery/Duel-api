"""Offline tests for the aggregate-only model report and fixed decision rule."""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import plinko_model_chart as chart
import plinko_watch as watch


def sample(n: int = 30_000) -> dict:
    """Construct a bounded synthetic aggregate for rendering and validation only."""
    trace = [
        [k, 0, -k / 1000, -k / 100, -k / 400, -k / 500] for k in range(0, n + 1, 250)
    ]
    gain = trace[-1][1:]
    return {
        "n": n,
        "counts": [0] * 6 + [n],
        "breaks": 0,
        "gain": gain,
        "trace": trace,
        "loss": [1 - x / n if n else 0 for x in gain],
        "signals": [[max(0, n - 50), 0]] + [[0, 0]] * 3,
    }


def test_model_decision_and_graphs() -> None:
    """No early or marginal winner; graph and score direction agree."""
    empty = watch._safe_study(sample(0))
    assert "No prospective observations yet" in chart.render(empty)
    assert "Collecting" in chart.verdict(sample(29750))
    full = watch._safe_study(sample())
    html = chart.render(full)
    assert "Best fit among five · Independent" in html
    assert (
        html.count("<polyline") == 10 and "script>" not in html and "https:" not in html
    )
    assert all(name in html for name, _, _ in chart.MODELS)
    full["gain"][3] = math.log(80) - 1e-6
    assert "Inconclusive" in chart.verdict(full)
    full["gain"][3] = math.log(80) + 1e-6
    full["breaks"] = 1
    decision = chart.verdict(full)
    assert "Persistence" in decision and "interrupted" in decision


@pytest.mark.parametrize(
    ("key", "val"),
    [
        ("n", 30001),
        ("breaks", False),
        ("signals", [[0, 1]] * 4),
        ("trace", [[0] * 6]),
        ("counts", [True] * 7),
        ("gain", [float("nan")] * 5),
        ("loss", [1] * 5),
        ("n", -1),
        ("gain", [1e200] * 5),
    ],
)
def test_inconsistent_scores_rejected(key: str, val: object) -> None:
    """Malformed reports cannot become a fit verdict."""
    with pytest.raises(watch.WatchError):
        watch._safe_study({**sample(), key: val})


def test_report_command(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys
) -> None:
    """Read the prospective prefix without installing hooks or saving raw slots."""
    monkeypatch.setattr(watch, "ROOT", tmp_path)
    monkeypatch.setattr(watch, "list_tabs", lambda **kwargs: [])
    monkeypatch.setattr(watch, "select_duel_tab", lambda *args, **kwargs: 333)

    def execute(tab: int, code: str, **kwargs: object) -> dict:
        """Emulate an IX reply with unrelated fields that must not leave the sanitizer."""
        assert tab == 333 and "plinkoModels.evaluate" in code
        assert "MutationObserver" not in code and "setItem" not in code
        return {**sample(), "extra": "SECRET"}

    monkeypatch.setattr(watch, "_execute_script", execute)
    assert watch.main(["study-report"]) == 0
    out = capsys.readouterr().out
    result = json.loads(out)
    assert result["n"] == 30000 and result["tabId"] == 333
    report = Path(result["chart"]).read_text(encoding="utf-8")
    assert "SECRET" not in report + out and "Independent" in report
    assert "localStorage" not in report


def test_follow_stops_on_completion(monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    """Check the bounded refresher uses one tab and never restarts a logger."""
    assert watch.main(["study-report", "--follow"]) == 1
    seen = []

    def fetch(args, minimum=0):
        assert args.tab_id == 333 and args.cmd == "study-report"
        seen.append(minimum)
        return {"n": min(30000, minimum + 15000)}

    monkeypatch.setattr(watch, "_study", fetch)
    monkeypatch.setattr(watch.time, "sleep", lambda seconds: None)
    monkeypatch.setattr(
        watch, "streak_status", lambda *a, **kw: {"running": True, "saved": True}
    )
    assert watch.main(["study-report", "--tab-id", "333", "--follow"]) == 0
    assert seen == [0, 15000]
    assert json.loads(capsys.readouterr().out)["n"] == 30000
    monkeypatch.setattr(
        watch, "streak_status", lambda *a, **kw: {"running": False, "saved": True}
    )
    assert watch.main(["study-report", "--tab-id", "333", "--follow"]) == 1
    assert seen == [0, 15000, 0]


def test_panel_command_is_bounded(monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    """Only a boolean acknowledgement is reported for an in-place mount."""
    monkeypatch.setattr(watch, "list_tabs", lambda **kwargs: [])
    monkeypatch.setattr(watch, "select_duel_tab", lambda *args, **kwargs: 333)
    responses = iter([{"mounted": True, "extra": "SECRET"}, {"mounted": 1}])
    monkeypatch.setattr(watch, "_execute_script", lambda *a, **kw: next(responses))
    assert watch.main(["study-panel"]) == 0
    assert json.loads(capsys.readouterr().out) == {"tabId": 333, "mounted": True}
    assert watch.main(["study-panel"]) == 1
