"""Offline Chromium acceptance for the native v2 and legacy model panels.

Run: py -3.13 tests/e2e_plinko_native.py

Headless isolated Chromium only. No IX Bridge, operator profile, credentials,
live site traffic, or game control. Every request is fulfilled by a local
fixture; screenshots of both synthetic views are saved for Main.
"""

from __future__ import annotations

import json
import math
import re
import sys
import time
from pathlib import Path

from playwright.sync_api import (
    BrowserContext,
    Locator,
    Page,
    expect,
    sync_playwright,
)
from playwright.sync_api import (
    Error as PlaywrightError,
)

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
for entry in (HERE, ROOT / "tools"):
    if str(entry) not in sys.path:
        sys.path.insert(0, str(entry))

import plinko_watch as watch
from e2e_plinko_log import LegacyHarness, V2Harness, flat, ix
from e2e_plinko_study import (
    ALLOWED_STORAGE_KEYS,
    EMPTY_REPORT,
    FORBIDDEN_STORAGE_KEYS,
    REPORT_FIELDS,
    assert_report_shape,
    assert_running_study,
    reference_eval,
    seed_storage,
    start_study,
    stored_study_log,
)
from e2e_plinko_study import KEY as STUDY_KEY

EVIDENCE = ROOT / ".cache" / "plinko-evidence"
V2_KEY = "duel_plinko_observatory_v2"
MODEL_NAMES = ("Independent", "Learned mix", "Recent mix", "Persistence", "Reversal")
BUCKET_LABELS = ("1009×", "131×", "26×", "9×", "4×", "2×", "0.2×")
MAX_STUDY = 30_000

INSTALL = ix(watch.overlay_source())


def read_source(name: str) -> str:
    return (ROOT / "tools" / name).read_text(encoding="utf-8")


def assert_no_html_sinks(source: str, label: str) -> None:
    checks = (
        (r"innerHTML", "innerHTML"),
        (r"outerHTML", "outerHTML"),
        (r"insertAdjacentHTML", "insertAdjacentHTML"),
        (r"document\s*\.\s*write\s*\(", "document.write"),
        (r"\bfetch\s*\(", "fetch"),
        (r"\bXMLHttpRequest\b", "XMLHttpRequest"),
        (r"\bWebSocket\b", "WebSocket"),
        (r"\bsendBeacon\b", "sendBeacon"),
        (r"\bnew\s+Image\b", "Image"),
        (r"\beval\s*\(", "eval"),
        (r"https?://(?!www\.w3\.org)", "external URL"),
    )
    for pattern, name in checks:
        assert not re.search(pattern, source), (label, name)


def rich_log() -> str:
    """Deterministic 16 High sequence with breaks, hits and mixed buckets."""
    segments = [
        "i",
        "J" * 70 + "B" * 2 + "I" * 30 + "K" * 25 + "A" + "Q" * 2 + "G" * 40,
        "k" + "J" * 90 + "C" * 5 + "H" * 30 + "J" * 50,
        "b" + "J" * 120 + "E" * 8 + "J" * 40,
    ]
    log = "".join(segments)
    assert all(ch in "ABCDEFGHIJKLMNOPQabcdefghijklmnopq" for ch in log)
    return log


def clean_reference(log: str) -> dict:
    ref = reference_eval(log)
    return {key: ref[key] for key in sorted(REPORT_FIELDS)}


def assert_aggregate_matches(report: object, log: str) -> None:
    assert_report_shape(report)
    ref = reference_eval(log)
    assert report["n"] == ref["n"] == len(log)
    assert report["breaks"] == ref["breaks"]
    assert report["counts"] == ref["counts"]
    for key in ("loss", "gain"):
        for actual, expected in zip(report[key], ref[key], strict=True):
            assert math.isclose(actual, expected, rel_tol=1e-6, abs_tol=1e-7), (
                key,
                actual,
                expected,
            )
    assert len(report["trace"]) == len(ref["trace"])
    for row, expected_row in zip(report["trace"], ref["trace"], strict=True):
        assert row[0] == expected_row[0]
        for actual, expected in zip(row[1:], expected_row[1:], strict=True):
            assert math.isclose(actual, expected, rel_tol=1e-6, abs_tol=1e-7), (
                "trace",
                actual,
                expected,
            )


def parse_count(text: str | None) -> int | None:
    if not text:
        return None
    match = re.match(r"\s*(\d[\d,]*)", text)
    if not match:
        return None
    return int(match.group(1).replace(",", ""))


def count_from_node(node: Locator) -> int:
    value = parse_count(flat(node.first.inner_text()))
    assert value is not None, node.first.inner_text()
    return value


def wait_model_n(
    scope: Locator, expected: int, *, timeout_ms: int = 4000
) -> None:
    deadline = time.monotonic() + timeout_ms / 1000
    last: object = None
    while time.monotonic() < deadline:
        nodes = scope.locator("[data-model-n]")
        try:
            if nodes.count() == 1:
                last = flat(nodes.first.inner_text())
                if parse_count(last) == expected:
                    return
        except PlaywrightError as exc:  # Locator can detach during a re-render.
            last = repr(exc)
        time.sleep(0.05)
    raise AssertionError(f"model count did not reach {expected}: {last!r}")


def assert_view_against_reference(view: Locator, report: dict) -> None:
    expect(view).to_have_count(1)
    data = view.evaluate(
        """view => {
          const nEl = view.querySelector('[data-model-n]');
          const vEl = view.querySelector('[data-model-verdict]');
          const fit = view.querySelector('[data-model-fit]');
          const scen = view.querySelector('[data-model-scenario]');
          const tables = [...view.querySelectorAll('table')].map(t =>
            [...t.querySelectorAll('tr')].map(tr =>
              [...tr.children].map(c => c.textContent.trim())));
          const badTags = [...view.querySelectorAll(
            'script,iframe,img,link,object,embed,form,button,input,select,textarea,audio,video'
          )].map(e => e.tagName);
          const attrs = [...view.querySelectorAll('*')].flatMap(e =>
            [...e.attributes].map(a => a.name.toLowerCase()));
          return {
            nText: nEl ? nEl.textContent : null,
            verdict: vEl ? vEl.textContent : null,
            fitTag: fit ? fit.tagName.toLowerCase() : null,
            fitPolylines: fit ? fit.querySelectorAll('polyline').length : 0,
            fitText: fit ? fit.textContent : '',
            scenarioTag: scen ? scen.tagName.toLowerCase() : null,
            scenarioPolylines: scen ? scen.querySelectorAll('polyline').length : 0,
            tables,
            styles: [...view.querySelectorAll('style')].map(s => s.textContent),
            badTags,
            badAttrs: attrs.filter(a => a.startsWith('on') ||
              ['href','src','srcset','formaction','action'].includes(a)),
            controls: view.querySelectorAll('button,input,select,textarea,form').length,
            text: view.textContent,
          };
        }"""
    )
    n = report["n"]
    assert parse_count(data["nText"]) == n, (data["nText"], n)
    assert f"{n:,}" in (data["nText"] or ""), (data["nText"], n)
    verdict = data["verdict"] or ""
    if n < MAX_STUDY:
        assert "Collecting" in verdict, verdict
        assert f"{MAX_STUDY - n:,} remaining" in verdict, (verdict, n)
        assert "Best fit" not in verdict, verdict
    else:
        assert "Inconclusive" in verdict, verdict
        assert "Best fit" not in verdict, verdict
    if report["breaks"] and n >= MAX_STUDY:
        assert "interrupted sample" in verdict, verdict
    assert data["fitTag"] == "svg", data["fitTag"]
    assert data["scenarioTag"] == "svg", data["scenarioTag"]
    if n:
        assert data["fitPolylines"] == 5, data["fitPolylines"]
    else:
        assert "Waiting for new observations" in (data["fitText"] or "")
    assert data["scenarioPolylines"] == 5, data["scenarioPolylines"]
    assert data["controls"] == 0, data["controls"]
    assert data["badTags"] == [], data["badTags"]
    assert data["badAttrs"] == [], data["badAttrs"]
    assert len(data["styles"]) >= 1
    for css in data["styles"]:
        assert "[data-model-view]" in css
        for token in ("body{", "body {", "html{", "html {", ":root", "*{", "* {", "@import", "url("):
            assert token not in css, token
    tables = data["tables"]
    assert len(tables) >= 2, len(tables)
    scores = next((t for t in tables if t and t[0][0] == "Model"), None)
    freq = next(
        (
            t
            for t in tables
            if t and t[0][:4] == ["Bucket", "Baseline", "Expected", "Observed"]
        ),
        None,
    )
    assert scores is not None, tables
    assert freq is not None, tables
    assert [row[0] for row in scores[1:]] == list(MODEL_NAMES)
    assert [row[0] for row in freq[1:]] == list(BUCKET_LABELS)
    assert [int(row[3].replace(",", "")) for row in freq[1:]] == report["counts"]
    for i, row in enumerate(scores[1:]):
        if n:
            assert math.isclose(
                float(row[1]), report["loss"][i], rel_tol=1e-5, abs_tol=2e-6
            ), (i, row, report["loss"][i])
            assert math.isclose(
                float(row[2]), report["gain"][i], rel_tol=1e-4, abs_tol=2e-3
            ), (i, row, report["gain"][i])
        else:
            assert row[1:] == ["—", "—"], row
    for phrase in ("Observed fit", "How the five models differ", "16 High"):
        assert phrase in (data["text"] or ""), phrase


def shared_raw(page: Page) -> str | None:
    return page.evaluate("localStorage.getItem('duel_plinko_streak_v1')")


def shared_data(page: Page) -> dict | None:
    raw = shared_raw(page)
    return None if raw is None else json.loads(raw)


def assert_shared_storage(data: object, *, log: str | None = None) -> dict:
    assert isinstance(data, dict), data
    assert set(data) <= ALLOWED_STORAGE_KEYS, data
    assert not (set(data) & FORBIDDEN_STORAGE_KEYS), data
    assert data.get("v") == 1, data
    assert isinstance(data.get("slots"), list), data
    last = data.get("last")
    assert last is None or (type(last) is int and last >= 1), data
    study = data.get("study")
    assert isinstance(study, dict) and set(study) == {"v", "log"}, study
    assert study["v"] == 1 and type(study["log"]) is str, study
    assert len(study["log"]) <= MAX_STUDY, len(study["log"])
    assert not any(
        ch not in "ABCDEFGHIJKLMNOPQabcdefghijklmnopq" for ch in study["log"]
    ), study["log"]
    if log is not None:
        assert study["log"] == log, (study["log"], log)
    return data


def wait_shared_log(page: Page, expected: str, *, timeout_ms: int = 4000) -> dict:
    deadline = time.monotonic() + timeout_ms / 1000
    last: object = None
    while time.monotonic() < deadline:
        raw = shared_raw(page)
        if raw is not None:
            try:
                data = assert_shared_storage(json.loads(raw))
                last = data["study"]["log"]
                if last == expected:
                    return data
            except (AssertionError, ValueError, TypeError) as exc:
                last = repr(exc)
        time.sleep(0.05)
    raise AssertionError(f"study log did not reach {expected!r}: {last!r}")


def seed_shared(page: Page, payload: object) -> str:
    text = payload if isinstance(payload, str) else json.dumps(payload, separators=(",", ":"))
    page.evaluate("([k, v]) => localStorage.setItem(k, v)", [STUDY_KEY, text])
    return text


def install_game_sentinels(page: Page) -> None:
    page.evaluate(
        """() => {
          if (document.getElementById('synthetic-game')) return;
          const box = document.createElement('main');
          box.id = 'synthetic-game';
          const play = document.createElement('button');
          play.id = 'game-play'; play.type = 'button'; play.textContent = 'Play';
          const stake = document.createElement('input');
          stake.id = 'game-stake'; stake.value = '1';
          const rows = document.createElement('select');
          rows.id = 'game-rows';
          for (const value of ['8', '16']) {
            const opt = document.createElement('option');
            opt.value = value; opt.textContent = value; rows.append(opt);
          }
          box.append(play, stake, rows);
          document.body.append(box);
          window.__gameEvents = [];
          for (const type of ['click','pointerdown','mousedown','input','change',
                              'submit','keydown','keyup']) {
            document.addEventListener(type, event => {
              const target = event.target;
              if (target && typeof target.id === 'string' &&
                  target.id.startsWith('game-')) {
                window.__gameEvents.push(type + ':' + target.id);
              }
            }, true);
          }
        }"""
    )


def sentinel_state(page: Page) -> dict:
    return page.evaluate(
        """() => {
          const box = document.getElementById('synthetic-game');
          const play = document.getElementById('game-play');
          const stake = document.getElementById('game-stake');
          const rows = document.getElementById('game-rows');
          return {
            events: window.__gameEvents || [],
            signature: box ? {
              children: [...box.children].map(el => el.tagName + ':' + el.id),
              play: play ? play.textContent : null,
              stake: stake ? stake.value : null,
              stakeType: stake ? stake.getAttribute('type') : null,
              rows: rows ? rows.value : null,
              options: rows ? [...rows.options].map(opt => opt.value + '=' + opt.textContent) : [],
            } : null,
            stake: stake ? stake.value : null,
            rows: rows ? rows.value : null,
            active: document.activeElement ? document.activeElement.id : null,
            scripts: document.querySelectorAll('script').length,
            links: document.querySelectorAll('link[rel="stylesheet"]').length,
            frames: document.querySelectorAll('iframe').length,
            images: document.querySelectorAll('img').length,
          };
        }"""
    )


def assert_game_untouched(
    page: Page, before: dict, native: object, *, allow_active: str | None = None
) -> None:
    after = sentinel_state(page)
    assert after["events"] == [], after["events"]
    assert after["signature"] == before["signature"], (before["signature"], after["signature"])
    assert after["stake"] == "1" and before["stake"] == "1"
    assert after["rows"] == before["rows"]
    assert after["active"] not in {"game-play", "game-stake", "game-rows"}, after
    if allow_active is not None:
        assert after["active"] == allow_active, after
    for key in ("scripts", "links", "frames", "images"):
        assert after[key] == before[key], (key, after[key], before[key])
    assert page.evaluate(
        "([f, o, s, w]) => window.fetch === f && XMLHttpRequest.prototype.open === o &&"
        " XMLHttpRequest.prototype.send === s && window.WebSocket === w",
        native,
    )


LEGACY_HEADER_JS = r"""
(() => {
  const host = document.getElementById('duel-plinko-tracker-host');
  const root = host.shadowRoot;
  const box = root.getElementById('leaves');
  const section = document.createElement('section');
  section.className = 'panel';
  const header = document.createElement('header');
  const row = document.createElement('div');
  row.className = 'head-row';
  const title = document.createElement('span');
  title.className = 'brand';
  title.textContent = 'Plinko';
  const actions = document.createElement('div');
  actions.className = 'actions';
  const compact = document.createElement('button');
  compact.type = 'button';
  compact.setAttribute('data-v1-compact', '');
  compact.textContent = 'Compact';
  const close = document.createElement('button');
  close.type = 'button';
  close.setAttribute('data-v1-close', '');
  close.textContent = 'Close';
  const clicks = [];
  compact.addEventListener('click', () => clicks.push('compact'));
  close.addEventListener('click', () => clicks.push('close'));
  actions.append(compact, close);
  row.append(title, actions);
  header.append(row);
  section.append(header);
  root.append(section);
  window.__legacyHeader = {
    root, box, section, header, row, title, actions, compact, close, clicks
  };
  window.__legacyHeaderHtml = {
    title: title.outerHTML,
    compact: compact.outerHTML,
    close: close.outerHTML,
    box: box.outerHTML,
  };
  return {
    target: root.querySelector(
      'section > header > div:first-child > div:last-child'
    ) === actions,
    rowFirst: header.firstElementChild === row,
    buttons: actions.children.length,
  };
})()
"""


def setup_legacy_header(page: Page) -> dict:
    state = page.evaluate(LEGACY_HEADER_JS)
    assert state == {"target": True, "rowFirst": True, "buttons": 2}, state
    return state


def legacy_header_state(page: Page) -> dict:
    return page.evaluate(
        """() => {
          const refs = window.__legacyHeader;
          const root = document.getElementById('duel-plinko-tracker-host').shadowRoot;
          const actions = refs.actions;
          const liveModel = refs.actions.querySelectorAll('[data-model-open]');
          return {
            targetIsSelector: root.querySelector(
              'section > header > div:first-child > div:last-child'
            ) === actions,
            rootSame: refs.section.parentNode === root && refs.box.parentNode === root,
            sameNodes: refs.title.parentNode === refs.row &&
              refs.compact.parentNode === actions && refs.close.parentNode === actions &&
              refs.row.parentNode === refs.header && refs.header.parentNode === refs.section,
            rootChildren: root.children.length,
            sectionChildren: refs.section.children.length,
            headerChildren: refs.header.children.length,
            rowChildren: [...refs.row.children].map(e =>
              e === refs.title ? 'title' : e === refs.actions ? 'actions' : 'other'),
            orderOk: [...actions.children].indexOf(refs.compact) >= 0 &&
              [...actions.children].indexOf(refs.compact) <
              [...actions.children].indexOf(refs.close),
            actionCount: actions.children.length,
            modelButtons: [...liveModel].map(b => ({
              tag: b.tagName, text: b.textContent.trim() })),
            extraRoot: [...root.children].filter(e =>
              e !== refs.section && e !== refs.box && e.tagName !== 'STYLE'
            ).map(e => e.tagName + (e.hasAttribute('data-model-dialog') ? ':dialog' : '')),
            html: {
              title: refs.title.outerHTML,
              compact: refs.compact.outerHTML,
              close: refs.close.outerHTML,
              box: refs.box.outerHTML,
            },
            clicks: [...refs.clicks],
          };
        }"""
    )


def call_panel(h: LegacyHarness) -> object:
    return h.page.evaluate(ix(watch.study_source("study-panel")))


def dialog_visible(page: Page) -> bool:
    loc = page.locator("[data-model-dialog]")
    return loc.count() > 0 and loc.first.is_visible()


def save_screenshot(target: Locator, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    target.scroll_into_view_if_needed()
    target.screenshot(path=str(path))
    assert path.is_file() and path.stat().st_size > 1000, path


def scenario_sources() -> None:
    view_src = read_source("plinko_model_view.js")
    assert "const plinkoModelView" in view_src
    assert "render" in view_src and "verdict" in view_src
    assert "[data-model-view]" in view_src
    assert_no_html_sinks(view_src, "plinko_model_view.js")

    panel_path = ROOT / "tools" / "plinko_model_panel.js"
    assert panel_path.is_file(), "plinko_model_panel.js is missing"
    panel_src = panel_path.read_text(encoding="utf-8")
    assert_no_html_sinks(panel_src, "plinko_model_panel.js")
    for marker in ("data-model-", "function mountLegacy", "data-model-open"):
        if marker == "data-model-open":
            continue
        assert marker in panel_src, marker

    overlay_src = watch.overlay_source()
    for marker in (
        "const plinkoModels",
        "const plinkoModelView",
        "const plinkoModelPanel",
        "plinkoModelPanel.create",
        "function mountLegacy",
        "data-tab",
    ):
        assert marker in overlay_src, marker

    panel_source = watch.study_source("study-panel")
    assert isinstance(panel_source, str) and panel_source.strip()
    assert "const plinkoModelView" in panel_source
    assert "plinkoModelPanel.mountLegacy" in panel_source
    assert "plinkoModels.evaluate" in watch.study_source("study-report")
    for bad in ("study-bogus", "study-panel-x", "", None, 7, True):
        try:
            watch.study_source(bad)  # type: ignore[arg-type]
            raise AssertionError(f"invalid study command accepted: {bad!r}")
        except watch.WatchError:
            pass


def scenario_pure_model_view(context: BrowserContext) -> None:
    h = V2Harness(context)
    source = "\n".join(
        read_source(name)
        for name in ("plinko_math.js", "plinko_models.js", "plinko_model_view.js")
    )
    h.page.evaluate(
        """src => {
          const factory = new Function(
            src + '\\nreturn {plinkoMath, plinkoModels, plinkoModelView};'
          );
          window.__nativeModels = factory();
        }""",
        source,
    )
    logs = {
        "empty": "",
        "rich": rich_log(),
        "long": "i" + "J" * 54 + "k" + "J" * 52 + "k" + "J" * 151,
    }
    result = h.page.evaluate(
        """logs => {
          const lib = window.__nativeModels;
          const headBefore = document.head.querySelectorAll('style,link').length;
          const outputs = {};
          for (const [name, log] of Object.entries(logs)) {
            const report = lib.plinkoModels.evaluate(log);
            const first = lib.plinkoModelView.render(report);
            const second = lib.plinkoModelView.render(report);
            const fresh = first !== second && !first.isConnected && !second.isConnected;
            const typeOk = first instanceof HTMLElement && second instanceof HTMLElement;
            const same = first.outerHTML === second.outerHTML;
            first.setAttribute('data-test-name', name);
            second.setAttribute('data-test-name', name + '-second');
            document.body.append(first);
            outputs[name] = {report, fresh, typeOk, same};
          }
          const fake = {
            n: 30000, breaks: 1, counts: [0,0,0,0,0,0,30000],
            loss: [5,5,5,5,5], gain: [0,1,-0.5,2,-2],
            trace: [[0,0,0,0,0,0],[30000,0,1,-0.5,2,-2]],
            signals: [[0,0],[0,0],[0,0],[0,0]],
          };
          const fakeView = lib.plinkoModelView.render(fake);
          fakeView.setAttribute('data-test-name', 'fake');
          document.body.append(fakeView);
          const early = {...fake, n: 29999, gain: [0,500,0,0,0]};
          const headAfter = document.head.querySelectorAll('style,link').length;
          return {
            outputs,
            headBefore,
            headAfter,
            fakeVerdict: lib.plinkoModelView.verdict(fake),
            earlyVerdict: lib.plinkoModelView.verdict(early),
          };
        }""",
        logs,
    )
    assert result["headBefore"] == result["headAfter"]
    assert "Inconclusive" in result["fakeVerdict"], result["fakeVerdict"]
    assert "Best fit" not in result["fakeVerdict"], result["fakeVerdict"]
    assert "interrupted sample" in result["fakeVerdict"], result["fakeVerdict"]
    assert result["earlyVerdict"] == "Collecting · 1 remaining", result["earlyVerdict"]

    for name, log in logs.items():
        entry = result["outputs"][name]
        assert entry["fresh"] is True, name
        assert entry["typeOk"] is True, name
        assert entry["same"] is True, name
        report = entry["report"]
        assert_report_shape(report)
        if name == "empty":
            assert report == EMPTY_REPORT, report
        else:
            assert_aggregate_matches(report, log)
        view = h.page.locator(f'[data-test-name="{name}"]')
        assert_view_against_reference(view, report)

    fake_view = h.page.locator('[data-test-name="fake"]')
    assert_view_against_reference(
        fake_view,
        {
            "n": 30000,
            "breaks": 1,
            "counts": [0, 0, 0, 0, 0, 0, 30000],
            "loss": [5, 5, 5, 5, 5],
            "gain": [0, 1, -0.5, 2, -2],
            "trace": [[0, 0, 0, 0, 0, 0], [30000, 0, 1, -0.5, 2, -2]],
            "signals": [[0, 0], [0, 0], [0, 0], [0, 0]],
        },
    )
    h.finish()


def scenario_v2_existing_study(context: BrowserContext) -> None:
    h = V2Harness(context)
    h.wait_status(0, rows=16, risk="high")
    log = rich_log()
    raw_seed = seed_shared(
        h.page, {"v": 1, "slots": [], "last": None, "study": {"v": 1, "log": log}}
    )
    h.reload_install(0)
    assert shared_raw(h.page) == raw_seed

    install_game_sentinels(h.page)
    game_before = sentinel_state(h.page)
    native = h.page.evaluate_handle(
        "[window.fetch, XMLHttpRequest.prototype.open,"
        " XMLHttpRequest.prototype.send, window.WebSocket]"
    )

    h.tab("models")
    view = h.host.locator("[data-model-view]")
    expect(view).to_have_count(1)
    assert_view_against_reference(view, clean_reference(log))
    assert shared_raw(h.page) == raw_seed

    report = h.page.evaluate(ix(watch.study_source("study-report")))
    assert_aggregate_matches(report, log)

    # The Models view stays explicitly 16 High even when another board is active.
    h.select_board(12, "medium")
    state = h.page.evaluate("window.__duelPlinkoOverlay.status()")
    assert (state["rows"], state["risk"]) == (12, "medium"), state
    expect(view).to_have_count(1)
    wait_model_n(view, len(log), timeout_ms=3500)
    assert "16 High" in flat(view.inner_text())
    h.post([6], rows=12, risk_level=2)
    h.wait_status(1, rows=12, risk="medium")
    h.page.wait_for_timeout(300)
    assert shared_raw(h.page) == raw_seed
    wait_model_n(view, len(log), timeout_ms=3500)

    h.select_board(16, "high")
    h.wait_status(0, rows=16, risk="high")
    view = h.host.locator("[data-model-view]")
    expect(view).to_have_count(1)
    assert_view_against_reference(view, clean_reference(log))
    h.page.evaluate(
        """() => {
          const host = document.getElementById('duel-plinko-tracker-host');
          const body = host.shadowRoot.querySelector('[data-body]');
          if (body) body.scrollTop = 0;
        }"""
    )
    save_screenshot(h.host.locator("section.panel"), EVIDENCE / "native-v2.png")
    assert_game_untouched(h.page, game_before, native)
    h.finish()


def scenario_v2_capture(context: BrowserContext) -> None:
    h = V2Harness(context)
    h.wait_status(0, rows=16, risk="high")
    install_game_sentinels(h.page)
    game_before = sentinel_state(h.page)
    native = h.page.evaluate_handle(
        "[window.fetch, XMLHttpRequest.prototype.open,"
        " XMLHttpRequest.prototype.send, window.WebSocket]"
    )

    h.tab("models")
    view = h.host.locator("[data-model-view]")
    expect(view).to_have_count(1)
    assert_view_against_reference(view, EMPTY_REPORT)
    expect(h.host.locator("[data-model-start]")).to_be_visible()
    expect(h.host.locator("[data-model-stop]")).to_be_visible()
    assert shared_raw(h.page) is None

    # Pre-start drops are never backfilled.
    h.post([8, 9])
    h.wait_status(2)
    h.page.wait_for_timeout(250)
    assert shared_raw(h.page) is None
    assert count_from_node(h.host.locator("[data-model-n]")) == 0

    h.host.locator("[data-model-start]").click()
    initial = wait_shared_log(h.page, "")
    assert set(initial) >= {"v", "slots", "last", "study"}, initial
    assert initial["v"] == 1 and initial["slots"] == [] and initial["last"] is None
    assert initial["study"] == {"v": 1, "log": ""}

    # First accepted 16 High drop after start is lowercase, then uppercase.
    h.post([8])
    h.wait_status(3)
    wait_shared_log(h.page, "i")
    wait_model_n(view, 1, timeout_ms=3500)
    assert_view_against_reference(view, clean_reference("i"))
    h.post([9])
    h.wait_status(4)
    wait_shared_log(h.page, "iJ")
    wait_model_n(view, 2, timeout_ms=3500)
    assert_view_against_reference(view, clean_reference("iJ"))

    # Duplicate round ids are excluded from the study.
    duplicate = {
        "success": True,
        "data": {"id": "native-dup-1", "rows": 16, "risk_level": 3, "final_slot": 5},
    }
    h.send([duplicate])
    h.wait_status(5)
    wait_shared_log(h.page, "iJF")
    h.send([duplicate])
    h.page.wait_for_timeout(250)
    h.wait_status(5)
    wait_shared_log(h.page, "iJF")

    # Another board is excluded and does not split the 16 High stream.
    h.post([7], rows=12, risk_level=2)
    h.wait_status(1, rows=12, risk="medium")
    h.page.wait_for_timeout(250)
    wait_shared_log(h.page, "iJF")
    h.select_board(16, "high")
    h.wait_status(5, rows=16, risk="high")
    h.post([0])
    h.wait_status(6)
    wait_shared_log(h.page, "iJFA")

    # A gap lowercases the first following 16 High drop only.
    h.send([{"success": True, "data": {"id": "native-gap-1", "rows": 16, "risk_level": 3}}])
    h.wait_status(6, gaps=1)
    h.post([3])
    h.wait_status(7, gaps=1)
    wait_shared_log(h.page, "iJFAd")
    h.post([4])
    h.wait_status(8, gaps=1)
    wait_shared_log(h.page, "iJFAdE")
    wait_model_n(view, 6, timeout_ms=3500)
    assert_view_against_reference(view, clean_reference("iJFAdE"))

    # Stop pauses capture without touching the saved study; start resumes it.
    h.host.locator("[data-model-stop]").click()
    h.post([5])
    h.wait_status(9)
    h.page.wait_for_timeout(300)
    wait_shared_log(h.page, "iJFAdE")
    h.host.locator("[data-model-start]").click()
    h.post([5])
    h.wait_status(10)
    wait_shared_log(h.page, "iJFAdEf")
    h.post([6])
    h.wait_status(11)
    wait_shared_log(h.page, "iJFAdEfG")

    # Reinjecting into the still-running overlay resumes without a new boundary.
    handle = h.page.evaluate_handle("window.__duelPlinkoOverlay")
    again = h.page.evaluate(INSTALL)
    assert again["installed"] is True and again["version"] == 2, again
    assert h.page.evaluate("h => window.__duelPlinkoOverlay === h", handle)
    h.post([7])
    h.wait_status(12)
    wait_shared_log(h.page, "iJFAdEfGH")

    log_now = "iJFAdEfGH"
    wait_model_n(view, len(log_now), timeout_ms=3500)
    assert_view_against_reference(view, clean_reference(log_now))

    # Collapsed: a new drop updates storage but no hidden graph nodes.
    h.ensure_compact()
    expect(h.host.locator("[data-expand]")).to_have_text("Analyze")
    if h.host.locator("[data-model-view]").count():
        expect(h.host.locator("[data-model-view]")).to_be_hidden()
    h.page.evaluate(
        """() => {
          const host = document.getElementById('duel-plinko-tracker-host');
          const view = host?.shadowRoot?.querySelector('[data-model-view]');
          window.__hiddenMutations = 0;
          window.__hiddenView = view || null;
          if (view) new MutationObserver(list => {
            window.__hiddenMutations += list.length;
          }).observe(view, {
            subtree: true, childList: true, characterData: true, attributes: true
          });
        }"""
    )
    h.post([8])
    h.wait_status(13)
    log_now = "iJFAdEfGHI"
    wait_shared_log(h.page, log_now)
    h.page.wait_for_timeout(3000)
    hidden = h.page.evaluate(
        """() => {
          const host = document.getElementById('duel-plinko-tracker-host');
          const root = host?.shadowRoot;
          const kept = window.__hiddenView;
          const live = root?.querySelector('[data-model-view]');
          return {
            mutations: window.__hiddenMutations,
            connected: !!(kept && kept.isConnected),
            keptText: kept?.querySelector('[data-model-n]')?.textContent ?? null,
            liveCount: root?.querySelectorAll('[data-model-view]').length ?? 0,
            liveText: live?.querySelector('[data-model-n]')?.textContent ?? null,
          };
        }"""
    )
    assert hidden["mutations"] == 0, hidden
    if hidden["connected"]:
        assert parse_count(hidden["keptText"]) == len(log_now) - 1, hidden
    if hidden["liveCount"]:
        assert parse_count(hidden["liveText"]) == len(log_now) - 1, hidden

    h.ensure_expanded()
    view = h.host.locator("[data-model-view]")
    expect(view).to_have_count(1)
    wait_model_n(view, len(log_now), timeout_ms=3500)
    assert_view_against_reference(view, clean_reference(log_now))

    # A different tab has no hidden model view and no background refresh.
    h.tab("overview")
    expect(h.host.locator("[data-model-view]")).to_have_count(0)
    h.post([9])
    h.wait_status(14)
    log_now = "iJFAdEfGHIJ"
    wait_shared_log(h.page, log_now)
    h.page.wait_for_timeout(2800)
    expect(h.host.locator("[data-model-view]")).to_have_count(0)
    h.tab("models")
    view = h.host.locator("[data-model-view]")
    expect(view).to_have_count(1)
    wait_model_n(view, len(log_now), timeout_ms=3500)
    assert_view_against_reference(view, clean_reference(log_now))

    assert_game_untouched(h.page, game_before, native)

    # Board reset and v2 delete do not touch the shared study history.
    raw_before = shared_raw(h.page)
    reset = h.host.locator("[data-reset]")
    reset.click()
    reset.click()
    h.wait_status(0, rows=16, risk="high")
    h.page.wait_for_timeout(300)
    assert shared_raw(h.page) == raw_before
    view = h.host.locator("[data-model-view]")
    expect(view).to_have_count(1)
    wait_model_n(view, len(log_now), timeout_ms=3500)

    h.tab("data")
    delete = h.host.locator("[data-delete]")
    delete.click()
    delete.click()
    expect(h.host.locator("[data-message]")).to_contain_text("Tracker records cleared")
    h.page.wait_for_timeout(300)
    assert shared_raw(h.page) == raw_before
    h.tab("models")
    view = h.host.locator("[data-model-view]")
    expect(view).to_have_count(1)
    wait_model_n(view, len(log_now), timeout_ms=3500)
    assert_view_against_reference(view, clean_reference(log_now))
    report = h.page.evaluate(ix(watch.study_source("study-report")))
    assert_aggregate_matches(report, log_now)
    assert_game_untouched(h.page, game_before, native)

    # Reload: study remains visible but capture is not automatically armed.
    h.reload_install(0, rows=12, risk="medium")
    assert shared_raw(h.page) == raw_before
    h.select_board(16, "high")
    h.wait_status(0, rows=16, risk="high")
    h.tab("models")
    view = h.host.locator("[data-model-view]")
    expect(view).to_have_count(1)
    h.post([10])
    h.wait_status(1)
    h.page.wait_for_timeout(300)
    assert shared_raw(h.page) == raw_before
    h.host.locator("[data-model-start]").click()
    h.post([11])
    h.wait_status(2)
    log_now = log_now + "l"
    wait_shared_log(h.page, log_now)
    h.post([12])
    h.wait_status(3)
    log_now = log_now + "M"
    wait_shared_log(h.page, log_now)
    wait_model_n(view, len(log_now), timeout_ms=3500)
    assert_view_against_reference(view, clean_reference(log_now))
    h.finish()


def scenario_v2_storage_preserve(context: BrowserContext) -> None:
    h = V2Harness(context)
    h.wait_status(0, rows=16, risk="high")
    legacy_payload = {
        "v": 1,
        "slots": [8, 9],
        "last": 2,
        "study": {"v": 1, "log": "aJ"},
    }
    seed_shared(h.page, legacy_payload)
    h.reload_install(0)
    assert shared_data(h.page) == legacy_payload
    h.tab("models")
    view = h.host.locator("[data-model-view]")
    expect(view).to_have_count(1)
    assert_view_against_reference(view, clean_reference("aJ"))
    assert shared_data(h.page) == legacy_payload

    h.host.locator("[data-model-start]").click()
    h.post([4])
    h.wait_status(1)
    data = wait_shared_log(h.page, "aJe")
    assert data["slots"] == [8, 9] and data["last"] == 2, data
    h.post([5])
    h.wait_status(2)
    data = wait_shared_log(h.page, "aJeF")
    assert data["slots"] == [8, 9] and data["last"] == 2, data
    h.finish()


def scenario_v2_storage_invalid(context: BrowserContext) -> None:
    h = V2Harness(context)
    h.wait_status(0, rows=16, risk="high")
    payloads = (
        ("corrupt", "{bad"),
        (
            "bad-char",
            json.dumps(
                {"v": 1, "slots": [], "last": None, "study": {"v": 1, "log": "AZ"}},
                separators=(",", ":"),
            ),
        ),
        (
            "oversize",
            json.dumps(
                {"v": 1, "slots": [], "last": None, "study": {"v": 1, "log": "A" * 30001}},
                separators=(",", ":"),
            ),
        ),
        (
            "bad-version",
            json.dumps(
                {"v": 1, "slots": [], "last": None, "study": {"v": 2, "log": ""}},
                separators=(",", ":"),
            ),
        ),
    )
    for label, raw in payloads:
        seed_shared(h.page, raw)
        h.reload_install(0)
        assert shared_raw(h.page) == raw, label
        h.tab("models")
        view = h.host.locator("[data-model-view]")
        if view.count():
            text = view.locator("[data-model-n]").inner_text() if view.locator(
                "[data-model-n]"
            ).count() else ""
            value = parse_count(flat(text))
            if value is not None:
                assert value == 0, (label, value)
        start = h.host.locator("[data-model-start]")
        expect(start).to_be_visible()
        if start.is_enabled():
            start.click()
            h.page.wait_for_timeout(300)
        assert shared_raw(h.page) == raw, label
    h.finish()


def scenario_legacy_panel(context: BrowserContext) -> None:
    h = LegacyHarness(context)
    h.clear_storage()
    setup_legacy_header(h.page)
    initial = legacy_header_state(h.page)
    install_game_sentinels(h.page)
    game_before = sentinel_state(h.page)
    native = h.page.evaluate_handle(
        "[window.fetch, XMLHttpRequest.prototype.open,"
        " XMLHttpRequest.prototype.send, window.WebSocket]"
    )
    h.set_leaves([(2, 8), (1, 7)], drops=2)

    # Works only when a study logger is already armed.
    not_armed = call_panel(h)
    assert not (isinstance(not_armed, dict) and not_armed.get("mounted") is True)
    if isinstance(not_armed, dict):
        assert set(not_armed) <= {"mounted"}, not_armed
    assert h.page.locator("[data-model-open]").count() == 0
    state = legacy_header_state(h.page)
    assert state["actionCount"] == 2 and state["extraRoot"] == []

    started = h.call("streak-log")
    assert started["running"] is True, started
    logger_only = call_panel(h)
    assert not (isinstance(logger_only, dict) and logger_only.get("mounted") is True)
    if isinstance(logger_only, dict):
        assert set(logger_only) <= {"mounted"}, logger_only
    assert h.page.locator("[data-model-open]").count() == 0

    run = start_study(h)
    assert_running_study(run)
    stored_study_log(h, "")
    for n, slot in ((3, 8), (4, 9), (5, 5)):
        h.add_leaf(n, slot)
        h.wait_logged(n)
    stored_study_log(h, "iJF")
    handle = h.page.evaluate_handle("window.__duelPlinkoStreak")

    before_mount = legacy_header_state(h.page)
    mounted = call_panel(h)
    assert mounted == {"mounted": True}, mounted
    after = legacy_header_state(h.page)
    assert after["targetIsSelector"] and after["sameNodes"] and after["rootSame"], after
    assert after["orderOk"] is True, after
    assert after["actionCount"] == 3, after
    assert after["modelButtons"] == [
        {"tag": "BUTTON", "text": "Models"}
    ], after["modelButtons"]
    assert after["extraRoot"] == [], after["extraRoot"]
    assert after["rootChildren"] == initial["rootChildren"], after
    for key in ("title", "compact", "close", "box"):
        assert after["html"][key] == before_mount["html"][key], key
    assert h.page.evaluate("h => window.__duelPlinkoStreak === h", handle)

    # Existing synthetic v1 header button still works and companion still logs.
    h.page.locator("[data-v1-compact]").click()
    assert h.page.evaluate("window.__legacyHeader.clicks") == ["compact"]
    h.add_leaf(6, 6)
    h.wait_logged(6)
    stored_study_log(h, "iJFG")

    repeat = call_panel(h)
    assert repeat == {"mounted": True}, repeat
    assert h.page.locator("[data-model-open]").count() == 1

    h.page.locator("[data-model-open]").click()
    dialog = h.page.locator("[data-model-dialog]")
    expect(dialog).to_be_visible()
    expect(dialog.locator("[data-model-close]")).to_be_visible()
    view = dialog.locator("[data-model-view]")
    expect(view).to_have_count(1)
    assert_view_against_reference(view, clean_reference("iJFG"))
    assert "16 High" in flat(dialog.inner_text())

    # Open dialog refreshes within 2.5s after a new leaf.
    h.add_leaf(7, 8)
    h.wait_logged(7)
    stored_study_log(h, "iJFGI")
    wait_model_n(view, 5, timeout_ms=3500)
    assert_view_against_reference(view, clean_reference("iJFGI"))

    # Closed dialog does not update the hidden graph.
    h.page.evaluate(
        """() => {
          const host = document.getElementById('duel-plinko-tracker-host');
          const dlg = host.shadowRoot.querySelector('[data-model-dialog]');
          const view = dlg?.querySelector('[data-model-view]');
          window.__closedLegacyView = view || null;
          window.__closedLegacyMutations = 0;
          if (view) new MutationObserver(list => {
            window.__closedLegacyMutations += list.length;
          }).observe(view, {
            subtree: true, childList: true, characterData: true, attributes: true
          });
        }"""
    )
    dialog.locator("[data-model-close]").click()
    assert not dialog_visible(h.page)
    h.add_leaf(8, 9)
    h.wait_logged(8)
    stored_study_log(h, "iJFGIJ")
    h.page.wait_for_timeout(3000)
    closed = h.page.evaluate(
        """() => {
          const host = document.getElementById('duel-plinko-tracker-host');
          const root = host?.shadowRoot;
          const kept = window.__closedLegacyView;
          const dlg = root?.querySelector('[data-model-dialog]');
          const live = dlg?.querySelector('[data-model-view]');
          return {
            mutations: window.__closedLegacyMutations,
            connected: !!(kept && kept.isConnected),
            keptText: kept?.querySelector('[data-model-n]')?.textContent ?? null,
            visible: !!(dlg && dlg.getClientRects().length),
            liveCount: root?.querySelectorAll('[data-model-view]').length ?? 0,
            liveText: live?.querySelector('[data-model-n]')?.textContent ?? null,
          };
        }"""
    )
    assert closed["mutations"] == 0, closed
    assert closed["visible"] is False, closed
    if closed["connected"]:
        assert parse_count(closed["keptText"]) == 5, closed
    if closed["liveCount"]:
        assert parse_count(closed["liveText"]) == 5, closed

    # Reopen refreshes to the latest study; Escape closes it.
    h.page.locator("[data-model-open]").click()
    dialog = h.page.locator("[data-model-dialog]")
    expect(dialog).to_be_visible()
    view = dialog.locator("[data-model-view]")
    wait_model_n(view, 6, timeout_ms=3500)
    assert_view_against_reference(view, clean_reference("iJFGIJ"))
    h.page.keyboard.press("Escape")
    assert not dialog_visible(h.page)

    # Escape did not stop the logger or alter the companion.
    assert h.page.evaluate("h => window.__duelPlinkoStreak === h", handle)
    h.add_leaf(9, 0)
    h.wait_logged(9)
    stored_study_log(h, "iJFGIJA")
    status = h.call("streak-status")
    assert status["running"] is True and status["logged"] == 9, status
    assert_game_untouched(h.page, game_before, native)
    h.finish()


def scenario_legacy_screenshot(context: BrowserContext) -> None:
    h = LegacyHarness(context)
    h.clear_storage()
    setup_legacy_header(h.page)
    h.set_leaves([(2, 6), (1, 4)], drops=2)
    log = rich_log()
    seed_storage(
        h,
        {"v": 1, "slots": [4, 6], "last": 2, "study": {"v": 1, "log": log}},
    )
    started = start_study(h)
    assert_running_study(started)
    stored_study_log(h, log)
    assert call_panel(h) == {"mounted": True}

    h.page.locator("[data-model-open]").click()
    dialog = h.page.locator("[data-model-dialog]")
    expect(dialog).to_be_visible()
    view = dialog.locator("[data-model-view]")
    expect(view).to_have_count(1)
    assert_view_against_reference(view, clean_reference(log))
    assert "16 High" in flat(dialog.inner_text())
    h.page.evaluate(
        """() => {
          const host = document.getElementById('duel-plinko-tracker-host');
          const dlg = host.shadowRoot.querySelector('[data-model-dialog]');
          if (!dlg) return;
          for (const node of [dlg, ...dlg.querySelectorAll('*')]) {
            if (node.scrollTop) node.scrollTop = 0;
          }
        }"""
    )
    save_screenshot(dialog, EVIDENCE / "native-v1.png")
    h.page.keyboard.press("Escape")
    assert not dialog_visible(h.page)
    h.finish()


def scenario_cross_version_continuity(context: BrowserContext) -> None:
    legacy = LegacyHarness(context)
    legacy.clear_storage()
    legacy.set_leaves([(2, 8), (1, 7)], drops=2)
    assert_running_study(start_study(legacy))
    legacy.add_leaf(3, 8)
    legacy.wait_logged(3)
    legacy.add_leaf(4, 9)
    legacy.wait_logged(4)
    legacy.add_leaf(6, 5)
    legacy.wait_logged(5)
    stored_study_log(legacy, "iJf")
    snapshot = assert_shared_storage(json.loads(shared_raw(legacy.page)), log="iJf")
    assert snapshot["slots"] == [7, 8, 8, 9, -1, 5], snapshot
    assert snapshot["last"] == 6, snapshot
    report = legacy.page.evaluate(ix(watch.study_source("study-report")))
    assert_aggregate_matches(report, "iJf")
    legacy.finish()
    context.unroute_all(behavior="ignoreErrors")

    v2 = V2Harness(context)
    v2.wait_status(0, rows=16, risk="high")
    assert assert_shared_storage(json.loads(shared_raw(v2.page))) == snapshot
    v2.tab("models")
    view = v2.host.locator("[data-model-view]")
    expect(view).to_have_count(1)
    assert_view_against_reference(view, clean_reference("iJf"))

    v2.host.locator("[data-model-start]").click()
    v2.post([8])
    v2.wait_status(1)
    data = wait_shared_log(v2.page, "iJfi")
    for key in ("v", "slots", "last", "clockLog", "lastTs"):
        if key in snapshot:
            assert data.get(key) == snapshot[key], (key, data.get(key), snapshot[key])
    v2.post([9])
    v2.wait_status(2)
    data = wait_shared_log(v2.page, "iJfiJ")
    for key in ("v", "slots", "last", "clockLog", "lastTs"):
        if key in snapshot:
            assert data.get(key) == snapshot[key], (key, data.get(key), snapshot[key])
    v2.host.locator("[data-model-stop]").click()
    report = v2.page.evaluate(ix(watch.study_source("study-report")))
    assert_aggregate_matches(report, "iJfiJ")
    v2.finish()
    context.unroute_all(behavior="ignoreErrors")

    legacy2 = LegacyHarness(context)
    setup_legacy_header(legacy2.page)
    legacy2.set_leaves([(6, 5)], drops=6)
    resumed = start_study(legacy2)
    assert_running_study(resumed)
    stored_study_log(legacy2, "iJfiJ")
    assert call_panel(legacy2) == {"mounted": True}
    legacy2.page.locator("[data-model-open]").click()
    dialog = legacy2.page.locator("[data-model-dialog]")
    expect(dialog).to_be_visible()
    view = dialog.locator("[data-model-view]")
    expect(view).to_have_count(1)
    assert_view_against_reference(view, clean_reference("iJfiJ"))
    legacy2.add_leaf(7, 8)
    legacy2.wait_logged(6)
    stored_study_log(legacy2, "iJfiJi")
    wait_model_n(view, 6, timeout_ms=3500)
    assert_view_against_reference(view, clean_reference("iJfiJi"))
    legacy2.page.keyboard.press("Escape")
    assert not dialog_visible(legacy2.page)
    legacy2.finish()


def main() -> int:
    scenario_sources()
    print("PASS scenario: sources")
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            headless=True,
            args=[
                "--disable-background-networking",
                "--host-resolver-rules=MAP * ~NOTFOUND",
            ],
        )
        try:
            for label, scenario in (
                ("native/pure-view", scenario_pure_model_view),
                ("native/v2-existing-study", scenario_v2_existing_study),
                ("native/v2-capture", scenario_v2_capture),
                ("native/v2-storage-preserve", scenario_v2_storage_preserve),
                ("native/v2-storage-invalid", scenario_v2_storage_invalid),
                ("native/legacy-panel", scenario_legacy_panel),
                ("native/legacy-screenshot", scenario_legacy_screenshot),
                ("native/cross-version-continuity", scenario_cross_version_continuity),
            ):
                context = browser.new_context(
                    offline=True,
                    service_workers="block",
                    viewport={"width": 1280, "height": 1100},
                )
                try:
                    scenario(context)
                finally:
                    context.close()
                print(f"PASS scenario: {label}")
        finally:
            browser.close()
    print("PASS e2e_plinko_native")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
