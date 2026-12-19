"""Plinko slot counter: counts are observed, never inferred.

These pin the properties the tool must not break:

* every accepted input shape counts the same drops;
* a win is ``payout > stake``, and a drop with only a slot is counted as a
  drop - not as a win and not as a loss;
* money totals pair stake with payout, so a lone stake cannot read as a
  total loss;
* one malformed line is reported and the rest of the file still counts;
* the fair-board expectation is the binomial share, not a flat one;
* posted odds are compared against the fair board, never used to overwrite an
  observation.
"""

from __future__ import annotations

import json

import pytest

import plinko_slots as p


def _write(tmp_path, name: str, text: str):
    path = tmp_path / name
    path.write_text(text, encoding="utf-8")
    return path


def test_jsonl_counts_drops_and_money_per_slot(tmp_path) -> None:
    path = _write(
        tmp_path,
        "drops.jsonl",
        "\n".join(
            [
                json.dumps({"slot": 0, "stake": "0.01", "payout": "0.00"}),
                json.dumps({"slot": 1, "stake": "0.01", "amount_won": "0.02"}),
                json.dumps({"slot": 1, "stake": "0.01", "payout": "0.00"}),
                json.dumps({"slot": 2, "stake": "0.01", "multiplier": "1.5"}),
                json.dumps({"slot": 2}),
            ]
        ),
    )
    drops, errors = p.read_drops(path)
    assert errors == []
    report = p.summarise(drops)

    assert report.total_drops == 5
    by_slot = {s.slot: s for s in report.slots}

    assert by_slot[0].drops == 1 and by_slot[0].wins == 0
    assert by_slot[1].drops == 2 and by_slot[1].wins == 1
    assert by_slot[1].staked == pytest.approx(0.02)
    assert by_slot[1].paid == pytest.approx(0.02)
    assert by_slot[1].net == pytest.approx(0.0)

    # multiplier applied to the stake; the slot-only drop adds no money
    assert by_slot[2].drops == 2 and by_slot[2].wins == 1
    assert by_slot[2].staked == pytest.approx(0.01)
    assert by_slot[2].paid == pytest.approx(0.015)
    assert by_slot[2].priced == 1

    assert report.staked == pytest.approx(0.04)
    assert report.paid == pytest.approx(0.035)
    assert report.priced == 4
    assert p.to_dict(report)["derived_payouts"] == 1
    assert "not verified settlements" in p.to_dict(report)["money_basis"]


def test_csv_header_counts_like_jsonl(tmp_path) -> None:
    path = _write(
        tmp_path,
        "drops.csv",
        "slot,stake,amount_won\n0,0.01,0.00\n1,0.01,0.02\n1,0.01,0.00\n",
    )
    drops, errors = p.read_drops(path)
    assert errors == []
    report = p.summarise(drops)
    assert report.total_drops == 3
    assert {s.slot: s.wins for s in report.slots} == {0: 0, 1: 1}


def test_plain_slot_list_is_counted_without_inventing_outcomes(tmp_path) -> None:
    path = _write(tmp_path, "slots.txt", "0\n1\n1\n2\n# a comment\n\n")
    drops, errors = p.read_drops(path)
    assert errors == []
    report = p.summarise(drops)

    assert report.total_drops == 4
    assert [s.drops for s in report.slots] == [1, 2, 1]
    assert report.total_wins == 0
    assert report.total_decided == 0, "a slot index is not a result"
    assert report.slots[1].win_rate is None
    assert report.priced == 0
    assert report.rtp is None


def test_jsonl_money_fields_are_used_only_when_paired(tmp_path) -> None:
    path = _write(
        tmp_path,
        "pairs.jsonl",
        "\n".join(
            [
                json.dumps({"slot": 3, "stake": "0.02"}),
                json.dumps({"slot": 3, "payout": "0.05"}),
            ]
        ),
    )
    report = p.summarise(p.read_drops(path)[0])
    assert report.total_drops == 2
    assert report.priced == 0, "a lone stake or payout is not a settled pair"
    assert report.staked == 0.0 and report.paid == 0.0


def test_one_bad_line_is_reported_and_the_rest_count(tmp_path) -> None:
    path = _write(
        tmp_path,
        "mixed.jsonl",
        '{"slot": 4}\nnot json\n{"bin": "oops"}\n{"bucket": 5}\n',
    )
    drops, errors = p.read_drops(path)
    assert len(drops) == 2
    assert [d.slot for d in drops] == [4, 5]
    assert len(errors) == 2
    assert "not JSON" in errors[0]
    assert "not a number" in errors[1]


def test_negative_slot_is_rejected() -> None:
    with pytest.raises(p.DropError, match="negative"):
        p.drop_from_row({"slot": -1})


def test_missing_slot_names_the_accepted_fields() -> None:
    with pytest.raises(p.DropError, match="slot_index"):
        p.drop_from_row({"stake": "0.01"})


def test_expected_share_is_the_binomial_and_sums_to_one() -> None:
    report = p.summarise([], rows=12)
    shares = [report.expected_share(slot) for slot in range(13)]
    assert sum(shares) == pytest.approx(1.0)
    # the centre slot dominates; the edges are rare
    assert shares[6] == pytest.approx(0.2255859375)
    assert shares[0] == pytest.approx(1 / 4096)
    assert report.expected_share(0) < report.expected_share(1) < report.expected_share(6)


def test_json_output_is_serialisable_and_reports_unsettled_drops(tmp_path) -> None:
    path = _write(tmp_path, "slots.txt", "1\n1\n")
    report = p.summarise(p.read_drops(path)[0], rows=12)
    doc = p.to_dict(report)
    assert json.loads(json.dumps(doc)) == doc
    assert doc["total_drops"] == 2
    assert doc["decided"] == 0
    assert doc["rtp"] is None
    assert doc["slots"][0]["expected_share"] == pytest.approx(12 / 4096)
    assert doc["board_slots"] == 13


def test_missing_file_is_an_error_not_a_crash(tmp_path) -> None:
    drops, errors = p.read_drops(tmp_path / "nope.jsonl")
    assert drops == []
    assert "not found" in errors[0]


def test_cli_exits_nonzero_when_nothing_parsed(tmp_path, capsys) -> None:
    path = _write(tmp_path, "empty.txt", "\n\n")
    assert p.main([str(path)]) == 1
    assert "no drops parsed" in capsys.readouterr().out


def test_cli_counts_and_renders_totals(tmp_path, capsys) -> None:
    path = _write(tmp_path, "drops.csv", "slot,stake,payout\n0,0.01,0.00\n6,0.01,0.20\n")
    assert p.main([str(path), "--rows", "12"]) == 0
    out = capsys.readouterr().out
    assert "total" in out
    assert "100.0%" in out


# --- posted odds -------------------------------------------------------------


def test_load_odds_bare_list_infers_rows(tmp_path) -> None:
    path = _write(tmp_path, "odds.json", json.dumps([2.0, 1.0, 2.0]))
    rows, multipliers = p.load_odds(path)
    assert rows == 2
    assert multipliers == [2.0, 1.0, 2.0]


def test_load_odds_object_form_and_validation(tmp_path) -> None:
    good = _write(tmp_path, "good.json", json.dumps({"rows": 2, "multipliers": [2, 1, 2]}))
    assert p.load_odds(good) == (2, [2.0, 1.0, 2.0])

    short = _write(tmp_path, "short.json", json.dumps({"rows": 12, "multipliers": [2, 1]}))
    with pytest.raises(p.OddsError, match="need 13"):
        p.load_odds(short)

    bad = _write(tmp_path, "bad.json", json.dumps(["2", "nope"]))
    with pytest.raises(p.OddsError, match="not a number"):
        p.load_odds(bad)


def test_posted_rtp_is_expectation_over_the_board() -> None:
    """A symmetric 2-row table pays 2x/1x/2x -> 1.5 expected return per unit."""
    report = p.summarise([], rows=2, odds=[2.0, 1.0, 2.0])
    assert report.posted_rtp == pytest.approx(1.5)


def test_z_is_zero_when_the_board_behaves_exactly(tmp_path) -> None:
    # 4096 drops split exactly by the binomial shares of a 2-row board
    counts = {0: 1024, 1: 2048, 2: 1024}
    text = "".join(f"{slot}\n" for slot, count in counts.items() for _ in range(count))
    report = p.summarise(p.read_drops(_write(tmp_path, "exact.txt", text))[0], rows=2)
    for slot in range(3):
        assert report.z_score(slot) == pytest.approx(0.0)


def test_z_flags_an_overloaded_slot(tmp_path) -> None:
    # 400 drops all in the centre: the fair share is 0.5, so z is large negative
    # for the edges and large positive for the centre.
    text = "".join("1\n" for _ in range(400))
    report = p.summarise(p.read_drops(_write(tmp_path, "centre.txt", text))[0], rows=2)
    assert report.z_score(1) > 10
    assert report.z_score(0) < -10


def test_render_compares_observed_with_posted(tmp_path, capsys) -> None:
    drops = _write(
        tmp_path,
        "drops.csv",
        "slot,stake,payout\n0,0.01,0.02\n1,0.01,0.01\n2,0.01,0.02\n",
    )
    odds = _write(tmp_path, "odds.json", json.dumps([2, 1, 2]))
    assert p.main([str(drops), "--odds", str(odds)]) == 0
    out = capsys.readouterr().out
    assert "posted" in out
    assert "150.0%" in out
    assert "2x" in out


def test_cli_rejects_rows_that_disagree_with_the_table(tmp_path, capsys) -> None:
    drops = _write(tmp_path, "slots.txt", "0\n")
    odds = _write(tmp_path, "odds.json", json.dumps([2, 1, 2]))
    assert p.main([str(drops), "--rows", "12", "--odds", str(odds)]) == 2
    assert "disagrees" in capsys.readouterr().err


# --- the site's own config ---------------------------------------------------

_CONFIG = {
    "success": True,
    "data": {
        "rows": {"min": 8, "max": 16},
        "risk_levels": {"medium": {"id": 2, "name": "Medium"}},
        "payout_tables": {"2": {"medium": ["2", "1", "2"]}},
        "probabilities": {"2": {"medium": ["0.25", "0.5", "0.25"]}},
    },
}


def test_load_config_reads_payout_and_probabilities(tmp_path) -> None:
    path = _write(tmp_path, "config.json", json.dumps(_CONFIG))
    rows, multipliers, probabilities = p.load_config(path, 2, "medium")
    assert rows == 2
    assert multipliers == [2.0, 1.0, 2.0]
    assert probabilities == [0.25, 0.5, 0.25]


def test_load_config_rejects_unknown_rows_and_bad_probability_sum(tmp_path) -> None:
    path = _write(tmp_path, "config.json", json.dumps(_CONFIG))
    with pytest.raises(p.OddsError, match="no payout table for 12 rows"):
        p.load_config(path, 12, "medium")
    with pytest.raises(p.OddsError, match="no 'high' payout table"):
        p.load_config(path, 2, "high")

    broken = json.loads(json.dumps(_CONFIG))
    broken["data"]["probabilities"]["2"]["medium"] = ["0.4", "0.4", "0.4"]
    bad = _write(tmp_path, "bad.json", json.dumps(broken))
    with pytest.raises(p.OddsError, match="sum to"):
        p.load_config(bad, 2, "medium")


def test_posted_probabilities_replace_the_binomial() -> None:
    report = p.summarise([], rows=2, odds=[2, 1, 2], probabilities=[0.4, 0.2, 0.4])
    assert report.expected_share(0) == pytest.approx(0.4)
    assert report.posted_rtp == pytest.approx(0.4 * 2 + 0.2 * 1 + 0.4 * 2)


def test_cli_config_requires_rows(tmp_path, capsys) -> None:
    drops = _write(tmp_path, "slots.txt", "0\n")
    config = _write(tmp_path, "config.json", json.dumps(_CONFIG))
    assert p.main([str(drops), "--config", str(config)]) == 2
    assert "--rows" in capsys.readouterr().err


def test_cli_rejects_odds_and_config_together(tmp_path, capsys) -> None:
    drops = _write(tmp_path, "slots.txt", "0\n")
    config = _write(tmp_path, "config.json", json.dumps(_CONFIG))
    odds = _write(tmp_path, "odds.json", json.dumps([2, 1, 2]))
    args = [str(drops), "--rows", "2", "--config", str(config), "--odds", str(odds)]
    assert p.main(args) == 2
    assert "pass one" in capsys.readouterr().err
