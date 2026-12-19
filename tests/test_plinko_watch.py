"""Check legacy slot extraction and the separate, tab-bound Plinko overlay.

The extraction is the seam that could quietly mis-count a game: a payload with
no identifiable slot has to be dropped, not defaulted to 0, and the money
fields follow the same pairing rule as ``plinko_slots``.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import plinko_watch as w


def test_extract_reads_final_slot_from_a_bet_response() -> None:
    payload = {
        "data": {
            "round": {"nonce": 7},
            "final_slot": 9,
            "amount": "0.01",
            "amount_won": "0.0060552",
        }
    }
    drop = w.extract({"body": payload})
    assert drop is not None
    assert drop.slot == 9
    assert drop.stake == 0.01
    assert drop.payout == 0.0060552
    assert drop.won is False


def test_extract_accepts_bucket_index_and_string_bodies() -> None:
    body = json.dumps({"result": {"bucket_index": 0, "multiplier": "33.3"}})
    drop = w.extract({"body": body})
    assert drop is not None
    assert drop.slot == 0
    assert drop.won is True, "a multiplier above 1x is a win even without a stake"


def test_extract_returns_none_when_no_slot_is_present() -> None:
    assert w.extract({"body": {"data": {"message": "locked"}}}) is None
    assert w.extract({"body": "not json"}) is None


def test_extract_rejects_a_non_integer_or_out_of_range_slot() -> None:
    assert w.extract({"body": {"final_slot": 3.5}}) is None
    assert w.extract({"body": {"final_slot": 900}}) is None
    assert w.extract({"body": {"final_slot": -1}}) is None


def test_extract_keeps_a_lone_stake_unpaired() -> None:
    drop = w.extract({"body": {"final_slot": 4, "amount": "0.01"}})
    assert drop is not None
    assert drop.stake == 0.01
    assert drop.payout is None
    assert drop.won is None


def _tab(tab_id, url, **extra):
    payload = {"tabId": tab_id, "url": url}
    payload.update(extra)
    return payload


@pytest.mark.parametrize(
    "url",
    [
        "https://duel.com/plinko",
        "https://duel.com/plinko/",
        "https://www.duel.com/plinko",
        "https://www.duel.com/games/plinko/",
        "https://duel.com:443/plinko",
        "https://WWW.DUEL.COM/plinko",
    ],
)
def test_duel_plinko_url_accepts_exact_origins_and_paths(url: str) -> None:
    assert w.is_duel_plinko_url(url) is True


@pytest.mark.parametrize(
    "url",
    [
        "http://duel.com/plinko",
        "https://duel.com.evil.test/plinko",
        "https://evil-duel.com/plinko",
        "https://duel.com@evil.test/plinko",
        "https://user@duel.com/plinko",
        "https://duel.com:8443/plinko",
        "https://duel.com/plinko/extra",
        "https://duel.com/plinko-2",
        "https://duel.com/notplinko",
        "https://duel.com/PLINKO",
        "https://duel.com//plinko",
        "https://duel.com:bad/plinko",
        "javascript:alert(1)",
        "",
        None,
    ],
)
def test_duel_plinko_url_rejects_lookalikes_and_nondefault_ports(url: object) -> None:
    assert w.is_duel_plinko_url(url) is False


def test_select_single_duel_tab_ignores_unrelated_active_tab() -> None:
    tabs = [
        _tab(1, "https://example.test/plinko", active=True),
        _tab(2, "https://duel.com/plinko/", active=False),
    ]
    assert w.select_duel_tab(tabs) == 2


def test_select_refuses_ambiguous_tabs_with_numeric_ids_only() -> None:
    tabs = [
        _tab(10, "https://duel.com/plinko?token=SECRET_A"),
        _tab(20, "https://www.duel.com/plinko"),
    ]
    with pytest.raises(w.WatchError) as excinfo:
        w.select_duel_tab(tabs)
    message = str(excinfo.value)
    assert "10" in message and "20" in message
    assert "SECRET" not in message
    assert "https://" not in message and "duel.com" not in message


def test_select_explicit_tab_id_picks_only_a_valid_candidate() -> None:
    tabs = [
        _tab(10, "https://duel.com/plinko"),
        _tab(20, "https://www.duel.com/plinko"),
        _tab(30, "https://evil.test/plinko"),
    ]
    assert w.select_duel_tab(tabs, 20) == 20
    with pytest.raises(w.WatchError):
        w.select_duel_tab(tabs, 30)
    with pytest.raises(w.WatchError):
        w.select_duel_tab(tabs, 99)
    with pytest.raises(w.WatchError):
        w.select_duel_tab(tabs, 0)
    with pytest.raises(w.WatchError):
        w.select_duel_tab(tabs, "10/../")


@pytest.mark.parametrize(
    "invalid",
    [False, -1, 1.0, "²", pytest.param("9" * 5000, id="oversized"), 2**31, [], {}],
)
def test_select_refuses_invalid_tab_ids(invalid: object) -> None:
    """Malformed IDs cannot select a tab or appear in a refusal message."""
    url = "https://duel.com/plinko"
    with pytest.raises(w.WatchError, match="^invalid tab id$"):
        w.select_duel_tab([_tab(1, url)], invalid)
    assert w.select_duel_tab([_tab(invalid, url), _tab("42", url)]) == 42


def test_overlay_rejects_invalid_id_before_contacting_bridge(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Even a long digit string yields a fixed usage error, not a traceback."""
    monkeypatch.setattr(
        w, "command", lambda *a, **k: pytest.fail("unexpected bridge call")
    )
    with pytest.raises(SystemExit) as excinfo:
        w.main(["overlay", "--tab-id", "9" * 5000])
    assert excinfo.value.code == 2
    out, err = capsys.readouterr()
    assert out == "" and "99999" not in err
    assert "tab id must be a positive integer" in err


def test_select_never_takes_over_another_sessions_tab() -> None:
    tabs = [
        _tab(8, "https://duel.com/plinko", session="other-session"),
        _tab(9, "https://duel.com/plinko", session="duel-plinko"),
    ]
    assert w.select_duel_tab(tabs) == 9
    assert w.select_duel_tab(tabs, session="other-session") == 8
    with pytest.raises(w.WatchError):
        w.select_duel_tab(
            [_tab(8, "https://duel.com/plinko", session="other-session")], 8
        )


def test_select_fails_on_zero_matching_tabs() -> None:
    with pytest.raises(w.WatchError):
        w.select_duel_tab([_tab(1, "https://example.test/plinko", active=True)])
    with pytest.raises(w.WatchError):
        w.select_duel_tab([])


def test_list_tabs_wrapper_checks_success_and_forwards_route(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = []

    def fake_command(action, args=None, **kwargs):
        calls.append((action, args, kwargs))
        return {"data": {"success": True, "tabs": [_tab(5, "https://duel.com/plinko")]}}

    monkeypatch.setattr(w, "command", fake_command)
    tabs = w.list_tabs(lane="lane-x", session="session-x")
    assert tabs == [_tab(5, "https://duel.com/plinko")]
    assert calls == [("list_tabs", {}, {"lane": "lane-x", "session": "session-x"})]


def test_list_tabs_error_does_not_leak_raw_response(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fake_command(action, args=None, **kwargs):
        return {
            "data": {
                "success": False,
                "error": "SECRET_ERROR",
                "logs": ["SECRET_LOG"],
                "tabs": [_tab(5, "https://duel.com/plinko?token=SECRET_URL")],
            }
        }

    monkeypatch.setattr(w, "command", fake_command)
    with pytest.raises(w.WatchError) as excinfo:
        w.list_tabs()
    assert "SECRET" not in str(excinfo.value)
    with pytest.raises(w.WatchError):
        monkeypatch.setattr(w, "command", lambda *a, **k: {"data": {"success": True}})
        w.list_tabs()


def _assert_guarded_script(source: str, operation: str) -> None:
    """IX inserts declarations before the script; strict mode must be local."""
    assert source.startswith('return (() => {\n  "use strict";')
    guard = source.index("function isPlinkoPage() {")
    location = source.index("new URL(window.location.href)")
    check = source.index(
        "if (!isPlinkoPage()) return { installed: false, removed: false };"
    )
    assert (
        guard < location < check < source.index(operation) < source.rindex("} catch {")
    )
    assert source.endswith(
        "} catch {\n    return { installed: false, removed: false };\n  }\n})();"
    )
    assert "throw new Error" not in source
    assert "https:" in source and "duel.com" in source and "www.duel.com" in source
    assert "pathname" in source and "port" in source
    assert "username" in source and "password" in source


def test_overlay_source_composes_route_check_then_snippets(tmp_path) -> None:
    (tmp_path / "plinko_math.js").write_text(
        "const mathMarker = 1;\n", encoding="utf-8"
    )
    (tmp_path / "plinko_dwell.js").write_text("const dwellMarker = 1;", encoding="utf-8")
    for asset in ("plinko_models.js", "plinko_model_view.js", "plinko_model_panel.js", "plinko_stop.js"):
        (tmp_path / asset).write_text(f"// {asset}", encoding="utf-8")
    (tmp_path / "plinko_store.js").write_text(
        "const storeMarker = 1;\n", encoding="utf-8"
    )
    (tmp_path / "plinko_observe.js").write_text(
        "function observeMarker() {}\n", encoding="utf-8"
    )
    (tmp_path / "plinko_overlay.js").write_text(
        ";(function overlayMarker() {})();\n", encoding="utf-8"
    )
    source = w.overlay_source(tmp_path)
    _assert_guarded_script(source, "mathMarker")
    math_at = source.index("mathMarker")
    store_at = source.index("storeMarker")
    observe_at = source.index("observeMarker")
    overlay_at = source.index("overlayMarker")
    status_at = source.index(
        "const __duelStatusRaw = window.__duelPlinkoOverlay.status();"
    )
    assert math_at < source.index("dwellMarker") < store_at < observe_at < overlay_at < status_at
    assert (
        source.index("function __duelSafeOverlayStatus(raw)") < status_at
    )
    assert source.index("return __duelSafeOverlayStatus(__duelStatusRaw);") > status_at
    assert source.index("return __duelSafeOverlayStatus(__duelStatusRaw);") < source.rindex(
        "} catch {"
    )
    assert "return window.__duelPlinkoOverlay.status();" not in source


def test_overlay_source_fails_closed_when_assets_are_missing(tmp_path) -> None:
    (tmp_path / "plinko_math.js").write_text("const onlyMath = 1;", encoding="utf-8")
    with pytest.raises(w.WatchError) as excinfo:
        w.overlay_source(tmp_path)
    assert str(excinfo.value) == "overlay assets are unavailable"
    assert str(tmp_path) not in str(excinfo.value)


def test_overlay_remove_source_checks_route_and_destroys() -> None:
    source = w.overlay_remove_source()
    _assert_guarded_script(source, "window.__duelPlinkoOverlay")
    removed = source.index("return { removed: true };")
    assert source.index(".destroy()") < removed < source.rindex("} catch {")
    assert "plinkoMath" not in source and "observePlinko" not in source


def test_overlay_targets_explicit_tab_with_safe_script_args(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    secret_url = "https://duel.com/plinko?token=SECRET_PAGE"
    tabs = [
        _tab(41, secret_url, session="worker-session", active=True),
        _tab(42, secret_url, session="duel-plinko"),
        _tab(43, secret_url, session="worker-session"),
    ]
    calls = []

    def fake_command(action, args=None, **kwargs):
        calls.append((action, args, kwargs))
        if action == "list_tabs":
            return {"data": {"success": True, "tabs": tabs}}
        if action == "browser_execute":
            return {
                "data": {
                    "success": True,
                    "value": json.dumps(
                        {
                            "installed": True,
                            "drops": 3,
                            "rows": 12,
                            "risk": "medium",
                            "threshold": 0.001,
                            "p": None,
                            "level": "waiting",
                            "raw": "SECRET_RAW",
                            "logs": ["SECRET_LOG"],
                        }
                    ),
                }
            }
        raise AssertionError(action)

    monkeypatch.setattr(w, "command", fake_command)
    monkeypatch.setattr(w, "overlay_source", lambda: "// overlay-source")
    summary = w.overlay(42, lane="lane-secret", session="duel-plinko")
    assert calls[0] == (
        "list_tabs",
        {},
        {"lane": "lane-secret", "session": "duel-plinko"},
    )
    assert calls[1] == (
        "browser_execute",
        {
            "code": "// overlay-source",
            "mode": "script",
            "tabId": 42,
            "includeLogs": False,
        },
        {"lane": "lane-secret", "session": "duel-plinko"},
    )
    assert summary == {
        "tabId": 42,
        "installed": True,
        "drops": 3,
        "rows": 12,
        "risk": "medium",
        "threshold": 0.001,
        "p": None,
        "level": "waiting",
    }
    rendered = json.dumps(summary)
    assert (
        "SECRET" not in rendered
        and "duel.com" not in rendered
        and "lane-secret" not in rendered
    )


def test_main_overlay_prints_only_safe_summary(
    monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    secret_url = "https://duel.com/plinko?token=SECRET_PAGE"
    calls = []

    def fake_command(action, args=None, **kwargs):
        calls.append((action, args, kwargs))
        if action == "list_tabs":
            return {
                "data": {
                    "success": True,
                    "tabs": [_tab(77, secret_url, session="session-secret")],
                }
            }
        return {
            "data": {
                "success": True,
                "value": {
                    "installed": True,
                    "drops": 0,
                    "rows": 12,
                    "risk": "medium",
                    "threshold": 0.001,
                    "p": None,
                    "level": "waiting",
                    "extra": "SECRET_EXTRA",
                },
            }
        }

    monkeypatch.setattr(w, "command", fake_command)
    monkeypatch.setattr(w, "overlay_source", lambda: "// overlay-source")
    assert (
        w.main(["--lane", "lane-secret", "--session", "session-secret", "overlay"]) == 0
    )
    out, err = capsys.readouterr()
    assert err == ""
    assert json.loads(out)["tabId"] == 77
    assert json.loads(out)["installed"] is True
    assert (
        "SECRET" not in out and "session-secret" not in out and "lane-secret" not in out
    )
    assert "duel.com" not in out
    assert calls[0][2] == {"lane": "lane-secret", "session": "session-secret"}
    assert calls[1][2] == {"lane": "lane-secret", "session": "session-secret"}


def _mock_overlay_reply(monkeypatch: pytest.MonkeyPatch, **data: object) -> None:
    """Select one synthetic tab, then supply a custom execution result."""
    replies = iter(
        [
            {"data": {"success": True, "tabs": [_tab(42, "https://duel.com/plinko")]}},
            {"data": {"success": True, **data}},
        ]
    )
    monkeypatch.setattr(w, "command", lambda *a, **k: next(replies))
    monkeypatch.setattr(w, "overlay_source", lambda: "// overlay-source")


@pytest.mark.parametrize("level", [["SECRET"], {"label": "SECRET"}])
def test_overlay_drops_malformed_status_fields(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], level: object
) -> None:
    """Unhashable labels and oversized numbers must not cause a traceback."""
    value = {
        "installed": True,
        "level": level,
        "drops": 2**53,
        "rows": True,
        "risk": ["SECRET"],
        "threshold": 10**400,
        "p": 10**400,
    }
    _mock_overlay_reply(monkeypatch, value=value)
    assert w.main(["overlay"]) == 0
    out, err = capsys.readouterr()
    assert err == ""
    assert json.loads(out) == {
        "tabId": 42,
        "installed": True,
        "level": None,
        "drops": None,
        "rows": None,
        "risk": None,
        "threshold": None,
        "p": None,
    }


def test_overlay_rejects_unreadable_nested_reply(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """A malformed JSON result is never echoed, even for excessive nesting."""
    _mock_overlay_reply(monkeypatch, value="[" * 5000 + "SECRET")
    assert w.main(["overlay-remove"]) == 1
    out, err = capsys.readouterr()
    assert out == ""
    assert err == "error: bridge returned an unreadable result\n"


def test_overlay_validates_installed_response(monkeypatch: pytest.MonkeyPatch) -> None:
    """Neither a declined install nor a failed action counts as success."""
    _mock_overlay_reply(monkeypatch, value={"installed": False, "raw": "SECRET_RAW"})
    with pytest.raises(w.WatchError) as excinfo:
        w.overlay()
    assert "SECRET" not in str(excinfo.value)
    _mock_overlay_reply(
        monkeypatch,
        success=False,
        error="SECRET_ERROR",
        logs=["SECRET_LOG"],
        value={"installed": True},
    )
    with pytest.raises(w.WatchError) as excinfo:
        w.overlay()
    assert "SECRET" not in str(excinfo.value)


@pytest.mark.parametrize(
    "tab_id", [999, True, "²", pytest.param("9" * 5000, id="oversized"), None]
)
def test_overlay_rejects_response_from_unexpected_tab(
    monkeypatch: pytest.MonkeyPatch, tab_id: object
) -> None:
    """Unexpected and malformed tab IDs must not certify a successful install."""
    _mock_overlay_reply(
        monkeypatch,
        tab=_tab(tab_id, "https://duel.com/plinko?token=SECRET_URL"),
        value={"installed": True},
    )
    with pytest.raises(w.WatchError) as excinfo:
        w.overlay()
    assert "SECRET" not in str(excinfo.value)


def test_overlay_remove_targets_tab_and_validates_detach(
    monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    calls = []

    def fake_command(action, args=None, **kwargs):
        calls.append((action, args, kwargs))
        if action == "list_tabs":
            return {
                "data": {
                    "success": True,
                    "tabs": [
                        _tab(76, "https://duel.com/plinko", session="session-secret"),
                        _tab(
                            77, "https://www.duel.com/plinko", session="session-secret"
                        ),
                    ],
                }
            }
        return {
            "data": {
                "success": True,
                "value": json.dumps({"removed": True, "raw": "SECRET_RAW"}),
            }
        }

    monkeypatch.setattr(w, "command", fake_command)
    assert (
        w.main(
            [
                "--lane",
                "lane-secret",
                "--session",
                "session-secret",
                "overlay-remove",
                "--tab-id",
                "77",
            ]
        )
        == 0
    )
    out, err = capsys.readouterr()
    assert err == ""
    assert json.loads(out) == {"tabId": 77, "removed": True}
    assert "SECRET" not in out and "duel.com" not in out and "session-secret" not in out
    action, args, kwargs = calls[1]
    assert action == "browser_execute"
    assert kwargs == {"lane": "lane-secret", "session": "session-secret"}
    assert args["code"] == w.overlay_remove_source()
    assert args["mode"] == "script"
    assert args["tabId"] == 77
    assert args["includeLogs"] is False


def test_overlay_remove_rejects_unconfirmed_response(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The overlay must confirm it detached, without including raw errors."""
    _mock_overlay_reply(monkeypatch, value={"removed": False, "error": "SECRET_RAW"})
    with pytest.raises(w.WatchError) as excinfo:
        w.overlay_remove()
    assert "SECRET" not in str(excinfo.value)


def test_main_overlay_refusal_lists_only_numeric_ids(
    monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    secret = "SECRET_URL_TOKEN"
    monkeypatch.setattr(
        w,
        "command",
        lambda action, args=None, **kwargs: {
            "data": {
                "success": True,
                "tabs": [
                    _tab(11, f"https://duel.com/plinko?token={secret}"),
                    _tab(22, f"https://www.duel.com/plinko?token={secret}"),
                ],
            }
        },
    )
    monkeypatch.setattr(w, "overlay_source", lambda: "// overlay-source")
    assert w.main(["overlay"]) == 1
    out, err = capsys.readouterr()
    assert out == ""
    assert "11" in err and "22" in err
    assert secret not in err and "https://" not in err and "duel.com" not in err


def test_main_hides_bridge_and_raw_errors(monkeypatch: pytest.MonkeyPatch, capsys) -> None:
    monkeypatch.setattr(w, "overlay_source", lambda: "// overlay-source")
    monkeypatch.setattr(w, "command", lambda *a, **k: (_ for _ in ()).throw(w.BridgeError("SECRET_HTTP")))
    assert w.main(["overlay"]) == 1
    out, err = capsys.readouterr()
    assert out == ""
    assert "SECRET_HTTP" not in err and err == "error: bridge request failed\n"

    monkeypatch.setattr(
        w,
        "command",
        lambda action, args=None, **kwargs: {
            "data": {
                "success": False,
                "error": "SECRET_ERROR",
                "logs": ["SECRET_LOG"],
            }
        },
    )
    assert w.main(["overlay"]) == 1
    out, err = capsys.readouterr()
    assert out == ""
    assert "SECRET" not in err and "error:" in err


def test_install_uses_expression_mode_and_forwards_lane_session(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = []

    def fake_command(action, args=None, **kwargs):
        calls.append((action, args, kwargs))
        return {"data": {"success": True, "value": "hooked"}}

    monkeypatch.setattr(w, "command", fake_command)
    assert w.install(lane="lane-x", session="session-x") == "hooked"
    assert calls == [
        (
            "browser_execute",
            {"code": w.HOOK_JS, "mode": "expression"},
            {"lane": "lane-x", "session": "session-x"},
        )
    ]


def test_drain_forwards_lane_session(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = []

    def fake_command(action, args=None, **kwargs):
        calls.append((action, args, kwargs))
        return {"data": {"success": True, "value": json.dumps([{"body": {"final_slot": 3}}])}}

    monkeypatch.setattr(w, "command", fake_command)
    assert w.drain(lane="lane-x", session="session-x") == [{"body": {"final_slot": 3}}]
    assert calls == [
        (
            "browser_execute",
            {"code": w.DRAIN_JS, "mode": "script"},
            {"lane": "lane-x", "session": "session-x"},
        )
    ]


def test_main_forwards_lane_session_for_legacy_commands(
    monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    calls = []

    def fake_command(action, args=None, **kwargs):
        calls.append((action, args, kwargs))
        if args and args.get("mode") == "expression":
            return {"data": {"success": True, "value": "hooked"}}
        return {"data": {"success": True, "value": "[]"}}

    monkeypatch.setattr(w, "command", fake_command)
    assert w.main(["--lane", "lane-x", "--session", "session-x", "install"]) == 0
    assert w.main(["--lane", "lane-y", "--session", "session-y", "poll"]) == 0
    assert calls[0][2] == {"lane": "lane-x", "session": "session-x"}
    assert calls[1][2] == {"lane": "lane-y", "session": "session-y"}


def test_legacy_install_error_hides_raw_response(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        w,
        "command",
        lambda *a, **k: {
            "data": {
                "success": False,
                "error": "SECRET_RAW",
                "logs": ["SECRET_LOG"],
            }
        },
    )
    with pytest.raises(w.WatchError) as excinfo:
        w.install()
    assert "SECRET" not in str(excinfo.value)


def test_overlay_status_passes_only_whitelisted_v2_fields() -> None:
    summary = w._safe_overlay_status(
        {
            "installed": True,
            "drops": 12,
            "rows": 12,
            "risk": "medium",
            "threshold": 0.001,
            "p": 0.004,
            "level": "insufficient_data",
            "version": 2,
            "boardsTracked": 27,
            "sessionDrops": 12,
            "lifetimeDrops": 2**53 - 1,
            "gaps": 0,
            "health": "gap-detected",
            "bankrollWarning": "approaching",
            "expanded": True,
            "migratedV1": False,
            "raw": "SECRET_RAW",
            "logs": ["SECRET_LOG"],
            "extra": {"token": "SECRET_TOKEN"},
            "url": "https://duel.com/plinko?token=SECRET_URL",
            "account": {"email": "SECRET_EMAIL"},
        }
    )
    assert summary == {
        "installed": True,
        "drops": 12,
        "rows": 12,
        "risk": "medium",
        "threshold": 0.001,
        "p": 0.004,
        "level": "insufficient_data",
        "version": 2,
        "boardsTracked": 27,
        "sessionDrops": 12,
        "lifetimeDrops": 2**53 - 1,
        "gaps": 0,
        "health": "gap-detected",
        "bankrollWarning": "approaching",
        "expanded": True,
        "migratedV1": False,
    }
    assert "SECRET" not in json.dumps(summary)


def test_overlay_status_v2_fields_are_optional_for_v1_status() -> None:
    assert w._safe_overlay_status({"installed": True}) == {
        "installed": True,
        "drops": None,
        "rows": None,
        "risk": None,
        "threshold": None,
        "p": None,
        "level": None,
    }


def test_overlay_levels_include_calibrated_v2_categories() -> None:
    assert w.OVERLAY_LEVELS == frozenset(
        {"waiting", "insufficient_data", "normal", "watch", "rare", "extreme"}
    )
    for level in ("insufficient_data", "extreme"):
        assert (
            w._safe_overlay_status({"installed": True, "level": level})["level"]
            == level
        )
    assert (
        w._safe_overlay_status({"installed": True, "level": "unknown"})["level"]
        is None
    )


@pytest.mark.parametrize(
    "field", ["version", "boardsTracked", "sessionDrops", "lifetimeDrops", "gaps"]
)
@pytest.mark.parametrize("bad", [True, False, 1.5, "2", [], {}])
def test_overlay_v2_int_fields_reject_bool_non_int_and_unhashable(
    field: str, bad: object
) -> None:
    summary = w._safe_overlay_status({"installed": True, field: bad})
    assert summary[field] is None


@pytest.mark.parametrize(
    ("field", "bad"),
    [
        ("version", 0),
        ("version", 101),
        ("version", 10**400),
        ("boardsTracked", -1),
        ("boardsTracked", 28),
        ("sessionDrops", -1),
        ("sessionDrops", 2**53),
        ("lifetimeDrops", -1),
        ("lifetimeDrops", 2**53),
        ("gaps", -1),
        ("gaps", 2**53),
    ],
)
def test_overlay_v2_int_fields_reject_out_of_bounds(
    field: str, bad: object
) -> None:
    summary = w._safe_overlay_status({"installed": True, field: bad})
    assert summary[field] is None


@pytest.mark.parametrize(
    ("field", "bad"),
    [
        ("health", "LIVE"),
        ("health", "unknown"),
        ("health", ["live"]),
        ("health", {"state": "live"}),
        ("health", None),
        ("bankrollWarning", "NONE"),
        ("bankrollWarning", "warning"),
        ("bankrollWarning", ["approaching"]),
        ("bankrollWarning", {"state": "none"}),
        ("bankrollWarning", None),
    ],
)
def test_overlay_v2_enum_fields_reject_untrusted_values(
    field: str, bad: object
) -> None:
    summary = w._safe_overlay_status({"installed": True, field: bad})
    assert summary[field] is None


@pytest.mark.parametrize("field", ["expanded", "migratedV1"])
@pytest.mark.parametrize("bad", [1, 0, "true", [], None])
def test_overlay_v2_bool_fields_require_exact_bool(field: str, bad: object) -> None:
    summary = w._safe_overlay_status({"installed": True, field: bad})
    assert summary[field] is None


def test_overlay_status_drops_untrusted_v2_keys_and_invalid_values() -> None:
    value = {
        "installed": True,
        "version": True,
        "boardsTracked": 28,
        "sessionDrops": 2**53,
        "lifetimeDrops": -1,
        "gaps": "3",
        "health": ["live"],
        "bankrollWarning": {"state": "approaching"},
        "expanded": 1,
        "migratedV1": "true",
        "raw": "SECRET_RAW",
        "logs": ["SECRET_LOG"],
        "extra": {"token": "SECRET_TOKEN"},
        "url": "https://duel.com/plinko?token=SECRET_URL",
    }
    summary = w._safe_overlay_status(value)
    assert summary == {
        "installed": True,
        "drops": None,
        "rows": None,
        "risk": None,
        "threshold": None,
        "p": None,
        "level": None,
        "version": None,
        "boardsTracked": None,
        "sessionDrops": None,
        "lifetimeDrops": None,
        "gaps": None,
        "health": None,
        "bankrollWarning": None,
        "expanded": None,
        "migratedV1": None,
    }
    assert "SECRET" not in json.dumps(summary)


def test_overlay_status_source_is_route_guarded_and_read_only() -> None:
    source = w.overlay_status_source()
    _assert_guarded_script(source, "window.__duelPlinkoOverlay")
    assert "function __duelSafeOverlayStatus(raw)" in source
    assert (
        "window.__duelPlinkoOverlay ? "
        "window.__duelPlinkoOverlay.status() : { installed: false }" in source
    )
    assert "return __duelSafeOverlayStatus(__duelStatusRaw);" in source
    assert "return window.__duelPlinkoOverlay.status();" not in source
    assert ".destroy()" not in source
    assert "plinkoMath" not in source and "observePlinko" not in source


def test_main_overlay_status_queries_and_sanitizes_without_installing(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    secret_url = "https://duel.com/plinko?token=SECRET_PAGE"
    tabs = [
        _tab(41, secret_url, session="worker-session"),
        _tab(42, secret_url, session="session-secret"),
    ]
    calls = []

    def fake_command(action, args=None, **kwargs):
        calls.append((action, args, kwargs))
        if action == "list_tabs":
            return {"data": {"success": True, "tabs": tabs}}
        if action == "browser_execute":
            return {
                "data": {
                    "success": True,
                    "value": json.dumps(
                        {
                            "installed": True,
                            "drops": 15,
                            "rows": 16,
                            "risk": "high",
                            "threshold": 0.001,
                            "p": 0.0002,
                            "level": "extreme",
                            "version": 2,
                            "boardsTracked": 27,
                            "sessionDrops": 15,
                            "lifetimeDrops": 500,
                            "gaps": 1,
                            "health": "live",
                            "bankrollWarning": "none",
                            "expanded": False,
                            "migratedV1": True,
                            "raw": "SECRET_RAW",
                            "logs": ["SECRET_LOG"],
                            "url": secret_url,
                            "token": "SECRET_TOKEN",
                        }
                    ),
                }
            }
        raise AssertionError(action)

    monkeypatch.setattr(w, "command", fake_command)
    monkeypatch.setattr(
        w, "overlay_source", lambda: pytest.fail("overlay-status must not install")
    )
    assert (
        w.main(
            [
                "--lane",
                "lane-secret",
                "--session",
                "session-secret",
                "overlay-status",
                "--tab-id",
                "42",
            ]
        )
        == 0
    )
    out, err = capsys.readouterr()
    assert err == ""
    assert json.loads(out) == {
        "tabId": 42,
        "installed": True,
        "drops": 15,
        "rows": 16,
        "risk": "high",
        "threshold": 0.001,
        "p": 0.0002,
        "level": "extreme",
        "version": 2,
        "boardsTracked": 27,
        "sessionDrops": 15,
        "lifetimeDrops": 500,
        "gaps": 1,
        "health": "live",
        "bankrollWarning": "none",
        "expanded": False,
        "migratedV1": True,
    }
    assert (
        "SECRET" not in out
        and "duel.com" not in out
        and "lane-secret" not in out
        and "session-secret" not in out
    )
    assert calls[0] == (
        "list_tabs",
        {},
        {"lane": "lane-secret", "session": "session-secret"},
    )
    assert calls[1] == (
        "browser_execute",
        {
            "code": w.overlay_status_source(),
            "mode": "script",
            "tabId": 42,
            "includeLogs": False,
        },
        {"lane": "lane-secret", "session": "session-secret"},
    )


def test_overlay_status_reports_absent_overlay_without_echoing_reply(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _mock_overlay_reply(
        monkeypatch, value={"installed": False, "raw": "SECRET_RAW"}
    )
    assert w.main(["overlay-status"]) == 0
    out, err = capsys.readouterr()
    assert err == ""
    assert json.loads(out) == {"tabId": 42, "installed": False}
    assert "SECRET" not in out


def test_overlay_status_rejects_malformed_status_without_leaking(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _mock_overlay_reply(monkeypatch, value={"level": "rare", "raw": "SECRET_RAW"})
    with pytest.raises(w.WatchError) as excinfo:
        w.overlay_status()
    assert "SECRET" not in str(excinfo.value)


def test_overlay_status_rejects_invalid_id_before_contacting_bridge(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(
        w, "command", lambda *a, **k: pytest.fail("unexpected bridge call")
    )
    with pytest.raises(SystemExit) as excinfo:
        w.main(["overlay-status", "--tab-id", "9" * 5000])
    assert excinfo.value.code == 2
    out, err = capsys.readouterr()
    assert out == "" and "99999" not in err
    assert "tab id must be a positive integer" in err


def test_main_overlay_status_hides_bridge_errors(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(
        w,
        "command",
        lambda *a, **k: (_ for _ in ()).throw(w.BridgeError("SECRET_HTTP")),
    )
    assert w.main(["overlay-status"]) == 1
    out, err = capsys.readouterr()
    assert out == ""
    assert "SECRET_HTTP" not in err and err == "error: bridge request failed\n"


def test_streak_source_wraps_guard_filter_and_command(tmp_path) -> None:
    source = w.streak_source("streak-log")
    _assert_guarded_script(source, "window.__duelPlinkoOverlay")
    assert "function __duelWatchSafeStreakStatus(raw)" in source
    assert 'const __duelWatchStreakRaw = __duelStreakRun("streak-log");' in source
    assert "return __duelWatchSafeStreakStatus(__duelWatchStreakRaw);" in source
    assert "duel_plinko_streak_v1" in source
    assert "MutationObserver" in source
    assert "duel-plinko-tracker-host" in source
    assert "fetch" not in source and "XMLHttpRequest" not in source
    assert "WebSocket" not in source
    for command in ("streak-log", "streak-status", "streak-stop", "streak-delete"):
        assert f'__duelStreakRun("{command}")' in w.streak_source(command)
    blank = tmp_path / "plinko_streak.js"
    blank.write_text("  \n", encoding="utf-8")
    with pytest.raises(w.WatchError) as excinfo:
        w.streak_source("streak-log", tmp_path)
    assert "streak assets are unavailable" in str(excinfo.value)
    assert str(tmp_path) not in str(excinfo.value)


@pytest.mark.parametrize(
    "command", ["bad", "", "streak-log\"; return 1", ["streak-log"], None]
)
def test_streak_source_rejects_unknown_commands(command: object) -> None:
    with pytest.raises(w.WatchError) as excinfo:
        w.streak_source(command)  # type: ignore[arg-type]
    assert "unknown streak command" in str(excinfo.value)


def test_streak_status_sanitizer_allowlists_fields_and_bounds() -> None:
    value = {
        "running": True,
        "logged": 120,
        "current": 3,
        "longest": 9,
        "paused": False,
        "saved": True,
        "removed": False,
        "deleted": False,
        "secret": "SECRET_FIELD",
        "url": "https://duel.com/plinko?token=SECRET_TOKEN",
    }
    summary = w._safe_streak_status(value)
    assert summary == {
        "running": True,
        "logged": 120,
        "current": 3,
        "longest": 9,
        "paused": False,
        "saved": True,
        "removed": False,
        "deleted": False,
    }
    assert "SECRET" not in json.dumps(summary)
    bad_bools = w._safe_streak_status(
        {
            "running": True,
            "logged": 0,
            "current": 0,
            "longest": 0,
            "paused": 1,
            "saved": "yes",
            "removed": [],
            "deleted": None,
        }
    )
    assert bad_bools == {
        "running": True,
        "logged": 0,
        "current": 0,
        "longest": 0,
        "paused": None,
        "saved": None,
        "removed": None,
        "deleted": None,
    }


@pytest.mark.parametrize(
    "value",
    [
        {"installed": False, "removed": False},
        {"running": 1, "logged": 0, "current": 0, "longest": 0},
        {"running": True, "logged": True, "current": 0, "longest": 0},
        {"running": True, "logged": 10, "current": 5, "longest": 4},
        {"running": True, "logged": 10, "current": 1, "longest": 11},
        {"running": True, "logged": 50001, "current": 0, "longest": 0},
        {"running": True, "logged": -1, "current": 0, "longest": 0},
        "SECRET",
    ],
)
def test_streak_status_sanitizer_rejects_invalid_shapes(value: object) -> None:
    with pytest.raises(w.WatchError) as excinfo:
        w._safe_streak_status(value)
    assert "streak logger" in str(excinfo.value)
    assert "SECRET" not in str(excinfo.value)


@pytest.mark.parametrize(
    "command", ["streak-log", "streak-status", "streak-stop", "streak-delete"]
)
def test_main_streak_commands_call_bridge_and_hide_raw_fields(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    command: str,
) -> None:
    secret_url = "https://duel.com/plinko?token=SECRET_PAGE"
    calls = []
    payload = {
        "running": command != "streak-delete",
        "logged": 50 if command != "streak-delete" else 0,
        "current": 2 if command != "streak-delete" else 0,
        "longest": 7 if command != "streak-delete" else 0,
        "paused": False,
        "saved": True,
        "removed": command == "streak-stop",
        "deleted": command == "streak-delete",
        "logs": ["SECRET_LOG"],
        "token": "SECRET_TOKEN",
    }

    def fake_command(action, args=None, **kwargs):
        calls.append((action, args, kwargs))
        if action == "list_tabs":
            return {
                "data": {
                    "success": True,
                    "tabs": [_tab(42, secret_url, session="session-secret")],
                }
            }
        if action == "browser_execute":
            return {
                "data": {
                    "success": True,
                    "value": json.dumps(payload),
                    "tabId": 42,
                }
            }
        raise AssertionError(action)

    monkeypatch.setattr(w, "command", fake_command)
    argv = ["--lane", "lane-x", "--session", "session-secret", command]
    if command == "streak-delete":
        argv.append("--confirm")
    assert w.main(argv) == 0
    out, err = capsys.readouterr()
    assert err == ""
    summary = json.loads(out)
    assert summary["tabId"] == 42
    assert summary["running"] is (command != "streak-delete")
    assert summary["deleted"] is (command == "streak-delete")
    assert "SECRET" not in out and "duel.com" not in out
    assert "logs" not in summary and "token" not in summary
    assert len(calls) == 2
    action, args, kwargs = calls[1]
    assert action == "browser_execute"
    assert args["tabId"] == 42 and args["mode"] == "script"
    assert args["includeLogs"] is False
    assert f'__duelStreakRun("{command}")' in args["code"]
    assert "function __duelWatchSafeStreakStatus(raw)" in args["code"]
    assert kwargs == {"lane": "lane-x", "session": "session-secret"}


def test_streak_delete_requires_confirm_before_contacting_bridge(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    def fail_command(*args, **kwargs):
        raise AssertionError("bridge must not be contacted")

    monkeypatch.setattr(w, "command", fail_command)
    assert w.main(["streak-delete"]) == 1
    out, err = capsys.readouterr()
    assert out == ""
    assert err == "error: streak-delete requires --confirm\n"
    with pytest.raises(w.WatchError) as excinfo:
        w.streak_delete(confirm=False)
    assert "requires --confirm" in str(excinfo.value)


def test_streak_delete_rejects_unconfirmed_deletion(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    replies = iter(
        [
            {"data": {"success": True, "tabs": [_tab(42, "https://duel.com/plinko")]}},
            {
                "data": {
                    "success": True,
                    "value": json.dumps(
                        {
                            "running": False,
                            "logged": 0,
                            "current": 0,
                            "longest": 0,
                            "deleted": False,
                            "raw": "SECRET_RAW",
                        }
                    ),
                }
            },
        ]
    )
    monkeypatch.setattr(w, "command", lambda *a, **k: next(replies))
    assert w.main(["streak-delete", "--confirm"]) == 1
    out, err = capsys.readouterr()
    assert out == ""
    assert err == "error: streak history was not deleted\n"
    assert "SECRET" not in err


def test_streak_status_rejects_invalid_page_guard_without_leaking(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    replies = iter(
        [
            {"data": {"success": True, "tabs": [_tab(42, "https://duel.com/plinko")]}},
            {
                "data": {
                    "success": True,
                    "value": json.dumps(
                        {"installed": False, "removed": False, "raw": "SECRET_RAW"}
                    ),
                }
            },
        ]
    )
    monkeypatch.setattr(w, "command", lambda *a, **k: next(replies))
    assert w.main(["streak-status"]) == 1
    out, err = capsys.readouterr()
    assert out == ""
    assert err == "error: streak logger is not available on this page\n"
    assert "SECRET" not in err


def test_plinko_streak_js_syntax() -> None:
    import shutil
    import subprocess

    node = shutil.which("node")
    if node is None:
        pytest.skip("node is unavailable")
    path = Path(__file__).resolve().parents[1] / "tools" / "plinko_streak.js"
    result = subprocess.run(
        [node, "--check", str(path)], capture_output=True, text=True, check=False
    )
    assert result.returncode == 0, result.stderr


def test_streak_time_read_only_aggregate(monkeypatch, capsys) -> None:
    source = w.streak_source("streak-time", band=20, age_ms=30000)
    _assert_guarded_script(source, "window.__duelPlinkoStreak")
    assert '"band": 20' in source and '"ageMs": 30000' in source
    assert "__duelStreakRun" not in source and "localStorage" not in source
    reply = {
        "timed": 201,
        "band": 20,
        "ageMs": 30000,
        "medianMs": 34000.5,
        "visits": 3,
        "matched": 2,
        "current": {
            "band": -20, "net": -20.1, "ageMs": 5000,
            "drops": 6, "partial": False, "extra": "SECRET",
        },
        "outcomes": [
            {"k": k, "n": n, "positive": int(n > 0), "extra": "SECRET",
             "meanNet": 1 if n else None, "meanRolling": 15 if n else None}
            for k, n in ((10, 2), (25, 1), (50, 0))
        ],
        "slots": "SECRET",
    }
    _mock_overlay_reply(monkeypatch, value=json.dumps(reply))
    assert w.main(["streak-time", "--band", "+20", "--seconds", "30"]) == 0
    out, err = capsys.readouterr()
    assert not err and "SECRET" not in out
    assert [r["n"] for r in json.loads(out)["outcomes"]] == [2, 1, 0]
    for invalid in ({"timed": 10001}, {"matched": 4}, {"ageMs": -1}, {"band": True}):
        with pytest.raises(w.WatchError):
            w._safe_dwell({**reply, **invalid})
    reply["outcomes"][2]["positive"] = 1
    with pytest.raises(w.WatchError):
        w._safe_dwell(reply)


@pytest.mark.parametrize("args", [["--seconds", "-1"], ["--band", "-51"]])
def test_streak_time_rejects_invalid_input_before_contact(monkeypatch, args) -> None:
    monkeypatch.setattr(w, "command", lambda *a, **k: pytest.fail("unexpected IX call"))
    assert w.main(["streak-time", *args]) == 1
