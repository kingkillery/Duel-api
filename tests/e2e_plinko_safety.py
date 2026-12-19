"""Offline only: py -3.13 tests/e2e_plinko_safety.py -v

Run the launcher's exact script in disposable Chromium contexts. The only routed
request is a synthetic document. In-memory doubles hold all other traffic; no
operator profile, IX daemon, game controls, request bodies or credentials needed.
"""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from playwright.sync_api import Route, sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import plinko_watch as watch

SITE = "https://duel.com/en/games/plinko/"
HOST = "#duel-plinko-tracker-host"
KEY = "duel_plinko_observatory_v2"
STATUS_KEYS = {
    "installed",
    "version",
    "rows",
    "risk",
    "drops",
    "threshold",
    "p",
    "level",
    "boardsTracked",
    "sessionDrops",
    "lifetimeDrops",
    "gaps",
    "health",
    "expanded",
    "bankrollWarning",
    "migratedV1",
}

# Do not replace the tracker or its parser. Replace only the site's transport.
# A separate receipt for each request detects spurious calls and promise changes.
PAGE = """<!doctype html><title>Synthetic site</title>
<form><button>Fixture</button><input value="fixed"><select><option>fixed</option></select></form>
<script>
const violations = [], clones = [], requests = new Map(), key = 'duel_plinko_observatory_v2';
const guard = name => {violations.push(name); throw new Error('forbidden test accessor')};
const form = document.querySelector('form'), initial = form.outerHTML;
for (const event of ['click', 'submit', 'change', 'input', 'keydown'])
  form.addEventListener(event, e => {e.preventDefault(); violations.push(event)});
new MutationObserver(() => violations.push('form mutation')).observe(form,
  {subtree:true, attributes:true, childList:true});
Object.defineProperty(document, 'cookie', {get:()=>guard('cookie'), set:()=>guard('cookie')});
Object.defineProperty(navigator, 'credentials', {get:()=>guard('credentials')});
Object.defineProperty(window, 'sessionStorage', {get:()=>guard('session storage')});
const storage = localStorage;
Object.defineProperty(window, 'localStorage', {value:Object.fromEntries(
  ['getItem','setItem','removeItem'].map(name => [name, (k,...args) =>
    // Startup can read the manual reminder settings. No settings writes or
    // deletes are expected without an explicit Save rules interaction.
    name === 'getItem' && k === 'duel_plinko_stop_v1' ? storage.getItem(k) :
    k === key ? storage[name](k,...args) : guard('other storage key')]))});
const target = '/api/v2/games/plinko/bet';
let staged;
window.fetch = (path, init) => {
  if (!staged || staged.path !== path || staged.init !== init) guard('unsolicited request');
  const s = staged;
  staged = null;
  return s.promise = new Promise(done => s.done = done);
};
class FixtureXHR extends EventTarget {
  open(method,path) {this.responseURL = new URL(path,location).href}
  send() {if (!staged || staged.xhr !== this) guard('unsolicited XHR'); staged = null}
  getAllResponseHeaders() {guard('XHR headers')}
  getResponseHeader() {guard('XHR header')}
}
window.XMLHttpRequest = FixtureXHR;
const hooks = () => [fetch, XMLHttpRequest.prototype.open, XMLHttpRequest.prototype.send];
const same = wrappers => hooks().every((fn, i) => fn === wrappers[i]);
const native = hooks();
function start(id, xhr=false, path=target, method='POST') {
  const s = staged = {path, init:{method, get headers(){guard('headers')},
    get credentials(){guard('credentials')}, get body(){guard('body')}}};
  requests.set(id,s);
  if (xhr) {
    s.xhr = new XMLHttpRequest();
    s.xhr.open(method,path); s.xhr.send();
  } else {
    const p = fetch(path,s.init);
    if (p !== s.promise) guard('promise identity');
  }
}
async function finish({id, data, url}) {
  const s = requests.get(id);
  requests.delete(id);
  const raw = JSON.stringify({success:true, data:{id, ...data}});
  if (s.xhr) {
    Object.assign(s.xhr, {status:200,responseType:'text',responseText:raw});
    s.xhr.dispatchEvent(new Event('load')); s.xhr.dispatchEvent(new Event('loadend'));
    if (s.xhr.responseText !== raw) guard('changed XHR');
  } else {
    const response = new Response(raw);
    Object.defineProperties(response, {
      url:{value:new URL(url || s.path,location).href},
      headers:{get:()=>guard('response headers')},
      clone:{value:()=>{clones.push(id); return Response.prototype.clone.call(response)}}
    });
    s.done(response);
    if (await s.promise !== response || await response.text() !== raw) guard('changed fetch');
  }
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}
</script>"""


class Safety(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        pw = sync_playwright().start()
        cls.addClassCleanup(pw.stop)
        cls.browser = pw.chromium.launch(
            headless=True,
            args=[
                "--disable-background-networking",
                "--host-resolver-rules=MAP * ~NOTFOUND",
            ],
        )
        cls.addClassCleanup(cls.browser.close)
        cls.source = watch.overlay_source()

    def setUp(self):
        context = self.browser.new_context(offline=True, service_workers="block")
        self.addCleanup(context.close)
        self.errors = []

        def intercept(route: Route):
            req = route.request
            if req.is_navigation_request() and req.method == "GET" and req.url == SITE:
                route.fulfill(content_type="text/html", body=PAGE)
            else:
                self.errors.append("unexpected network request")
                route.abort()

        context.route("**/*", intercept)
        self.page = context.new_page()
        self.page.on("pageerror", lambda exc: self.errors.append(str(exc)))
        self.page.on("console", lambda msg: self.errors.append(msg.type))
        self.page.on("websocket", lambda _: self.errors.append("websocket"))
        self.page.set_default_timeout(4000)
        self.page.goto(SITE)

    def tearDown(self):
        self.assertEqual(self.errors, [])
        self.assertEqual(self.page.evaluate("violations"), [])
        self.assertTrue(
            self.page.evaluate(
                'form.outerHTML === initial && form.elements[1].value === "fixed"'
            )
        )

    def execute(self, body):
        return self.page.evaluate("(async () => { const args=null;\n" + body + "\n})()")

    def install(self):
        state = self.execute(self.source)
        self.assertEqual(state.get("version"), 2, state)
        self.assertEqual(self.page.locator(HOST).count(), 1)
        return state

    def check(self, **expected):
        state = self.execute(watch.overlay_status_source())
        self.assertEqual(set(state), STATUS_KEYS)
        self.assertEqual({k: state[k] for k in expected}, expected)

    def ui(self, name):
        return self.page.locator(f"{HOST} [data-{name}]")

    def select(self, rows, risk):
        self.ui("rows").select_option(str(rows))
        self.ui("risk").select_option(risk)
        self.check(rows=rows, risk=risk)

    def finish(self, event, **fields):
        self.page.evaluate("finish", {"id": event, "data": fields})

    def manage(self):
        self.ui("expand").click()
        self.ui("tab=data").click()

    def export(self):
        self.ui("export").click()
        return self.ui("json").input_value()

    def test_legacy_preserved(self):
        self.page.evaluate("""() => {
          window.legacy = window.__duelPlinkoOverlay = {
            status:()=>({installed:true,drops:37,rows:12,risk:'medium'}),
            destroy:()=>guard('destroying legacy'), reconnect:()=>guard('replacing legacy')
          };
        }""")
        self.assertEqual(self.execute(self.source)["drops"], 37)
        self.assertTrue(
            self.page.evaluate(
                "legacy===__duelPlinkoOverlay && same(native) && !storage.length"
            )
        )
        self.assertEqual(self.page.locator(HOST).count(), 0)

    def test_route_and_bridge(self):
        for url in (
            "http://duel.com/plinko",
            "https://duel.com.invalid/plinko",
            "https://duel.com:8443/plinko",
            "https://duel.com/plinko/other",
        ):
            with self.assertRaises(watch.WatchError):
                watch.select_duel_tab([{"id": 1, "url": url}])
        tabs = [{"id": 1, "url": SITE}, {"id": 2, "url": SITE}]
        with self.assertRaises(watch.WatchError):
            watch.select_duel_tab(tabs)
        actions = []

        def bridge(action, args, **_):
            actions.append(action)
            data = {"success": True}
            if action == "list_tabs":
                data["tabs"] = tabs
            else:
                self.assertEqual(
                    (action, args["tabId"], args["includeLogs"]),
                    ("browser_execute", 2, False),
                )
                data["value"] = {
                    **self.execute(args["code"]),
                    "extra": "fixture",
                    "payout": 1,
                }
            return {"data": data}

        with patch.object(watch, "command", bridge):
            self.assertFalse(watch.overlay_status(2)["installed"])
            self.assertEqual(set(watch.overlay(2)), STATUS_KEYS | {"tabId"})
            self.assertEqual(set(watch.overlay_status(2)), STATUS_KEYS | {"tabId"})
            self.assertTrue(watch.overlay_remove(2)["removed"])
        self.assertEqual(actions, ["list_tabs", "browser_execute"] * 4)
        self.install()
        self.page.evaluate("history.pushState({}, '', '/games/other')")
        self.page.wait_for_function("!window.__duelPlinkoOverlay && same(native)")
        self.assertFalse(self.execute(self.source)["installed"])
        self.assertEqual(self.page.locator(HOST).count(), 0)

    def test_disconnect_reinject_teardown(self):
        self.install()
        self.page.evaluate("window.wrapped=hooks(); start('one')")
        self.install()
        self.assertTrue(self.page.evaluate("same(wrapped)"))
        self.finish("one", rows=12, risk_level=2, final_slot=3)
        self.check(lifetimeDrops=1, gaps=0)
        self.page.evaluate("""() => {
          start('old'); start('oldX',true);
          window.fetch = (...args) => wrapped[0](...args);
          FixtureXHR.prototype.send = function(...args){return wrapped[2].apply(this,args)};
          window.siteHooks = [fetch,native[1],FixtureXHR.prototype.send];
          document.getElementById('duel-plinko-tracker-host').remove();
        }""")
        self.check(health="disconnected")
        self.install()
        self.finish("old", final_slot=1)
        self.finish("oldX", final_slot=2)
        self.check(lifetimeDrops=1, gaps=1)
        self.page.evaluate("start('new'); start('newX',true)")
        self.finish("newX", final_slot=4)
        self.finish("new", final_slot=5)
        self.check(lifetimeDrops=3)
        self.ui("close").click()
        self.assertTrue(
            self.page.evaluate("same(siteHooks) && !window.__duelPlinkoOverlay")
        )
        self.install()
        self.check(lifetimeDrops=3)

    def test_gap_invalidates_all_current_balances(self):
        self.install()
        self.page.evaluate("start('sol'); start('btc',true); start('bad')")
        for event, currency in [("sol", 109), ("btc", 101)]:
            self.finish(
                event,
                final_slot=5,
                rows=12,
                risk_level=2,
                amount_currency="1",
                amount_won="0",
                currency=currency,
                balance_after="8",
            )
        self.manage()
        ledgers = json.loads(self.export())["bankroll"]
        for cur in ["SOL", "BTC"]:
            self.assertEqual(ledgers[cur]["currentBalance"], 8)
        self.finish("bad", final_slot=-1)
        self.check(lifetimeDrops=2, gaps=1)
        ledgers = json.loads(self.export())["bankroll"]
        for cur in ["SOL", "BTC"]:
            self.assertIsNone(ledgers[cur]["currentBalance"])
            self.assertEqual(ledgers[cur]["currentBalanceSource"], "unverified")

    def test_detect_replaced_xhr_constructor(self):
        self.install()
        self.page.evaluate("""() => {
          window.XMLHttpRequest = class extends EventTarget {};
          XMLHttpRequest.prototype.open = native[1];
          XMLHttpRequest.prototype.send = native[2];
        }""")
        self.check(health="disconnected")
        self.install()
        self.page.evaluate("start('next',true)")
        self.finish("next", rows=12, risk_level=2, final_slot=5)
        self.check(lifetimeDrops=1, gaps=1)
        self.ui("close").click()
        self.assertTrue(self.page.evaluate("same(native)"))

    def test_legacy_status_bounded_before_bridge(self):
        # Installation/status run in the page. Do not forward arbitrary extra
        # fields from an older or unrecognized handle into the bridge reply.
        self.page.evaluate("""() => {window.__duelPlinkoOverlay = {
          status:()=>({installed:true, drops:37, rows:12, risk:'medium',
            unexpected:'SYNTHETIC_CANARY',payout:211})
        }}""")
        for body in [watch.overlay_status_source(), self.source]:
            state = self.execute(body)
            self.assertTrue(set(state) <= STATUS_KEYS)
            self.assertNotIn("SYNTHETIC_CANARY", json.dumps(state))

    def test_allowlist_and_private_export(self):
        self.install()
        for event, path, method in [
            ("query", "/api/v2/games/plinko/bet?x", "POST"),
            ("read", "/api/v2/games/plinko/bet", "GET"),
            ("wrong", "/api/v2/other", "POST"),
            ("user", "/api/v2/user", "GET"),
            ("host", "https://duel.com.invalid/api/v2/games/plinko/bet", "POST"),
            ("redirect", "/api/v2/games/plinko/bet", "POST"),
        ]:
            self.page.evaluate("args => start(...args)", [event, False, path, method])
            self.page.evaluate(
                "finish",
                {
                    "id": event,
                    "data": {"final_slot": 2},
                    "url": "/api/v2/other" if event == "redirect" else path,
                },
            )
        self.assertEqual(self.page.evaluate("clones"), [])
        self.check(lifetimeDrops=0, gaps=0)
        self.page.evaluate("start('ok')")
        self.finish(
            "ok",
            final_slot=6,
            rows=12,
            risk_level=2,
            currency=109,
            amount_currency="1",
            amount_won="0",
            balance_after="5",
            unrelated={"note": "SYNTHETIC_CANARY"},
            extra="SYNTHETIC_CANARY",
        )
        self.assertEqual(self.page.evaluate("clones"), ["ok"])
        self.check(lifetimeDrops=1)
        self.manage()
        raw = self.export()
        self.assertNotIn("SYNTHETIC_CANARY", raw)
        self.assertEqual(self.page.evaluate("Object.keys(storage)"), [KEY])
        self.assertNotIn("SYNTHETIC_CANARY", self.page.evaluate("storage.getItem(key)"))
        self.page.reload()
        self.install()
        self.check(lifetimeDrops=1)

    def test_late_manual_result_does_not_redirect_future_drops(self):
        self.install()
        self.select(12, "medium")
        self.page.evaluate("start('late')")
        self.select(16, "high")
        self.finish("late", final_slot=5)
        self.page.evaluate("start('next',true)")
        self.finish("next", final_slot=14)
        self.manage()
        boards = json.loads(self.export())["boards"]
        self.assertEqual([d["slot"] for d in boards["12:medium"]["drops"]], [5])
        self.assertEqual([d["slot"] for d in boards["16:high"]["drops"]], [14])
        self.check(lifetimeDrops=2, gaps=0)

    def test_late_gaps_obey_switch_and_reset(self):
        self.install()
        self.select(12, "medium")
        self.page.evaluate("start('bad'); start('later', true)")
        self.select(16, "high")
        self.finish("bad", final_slot=-1)
        self.manage()
        boards = json.loads(self.export())["boards"]
        self.assertEqual(boards["12:medium"]["gaps"], 1)
        self.assertEqual(boards["16:high"]["gaps"], 0)
        self.select(12, "medium")
        self.ui("reset").click(click_count=2)
        self.finish("later", final_slot=-1)
        self.assertEqual(json.loads(self.export())["boards"]["12:medium"]["gaps"], 0)

    def test_discard_reset_only_for_affected_board(self):
        self.install()
        self.select(12, "medium")
        self.page.evaluate("start('stale'); start('valid',true)")
        self.ui("reset").click(click_count=2)
        self.finish("stale", final_slot=6)
        self.finish("valid", rows=16, risk_level=3, final_slot=14)
        self.check(lifetimeDrops=1, gaps=0)
        self.manage()
        boards = json.loads(self.export())["boards"]
        self.assertEqual(boards["12:medium"]["drops"], [])
        self.assertEqual([d["slot"] for d in boards["16:high"]["drops"]], [14])

    def test_failed_delete_not_reported_as_success(self):
        self.install()
        self.page.evaluate("start('kept')")
        self.finish("kept", rows=12, risk_level=2, final_slot=6)
        self.manage()
        self.export()
        self.page.evaluate("""() => {
          window.before = storage.getItem(key);
          const blocked = () => {throw new DOMException('blocked','SecurityError')};
          localStorage.removeItem = localStorage.setItem = blocked;
        }""")
        self.ui("delete").click(click_count=2)
        self.assertTrue(self.page.evaluate("before && storage.getItem(key) === before"))
        self.assertNotIn("records cleared", self.ui("message").text_content().lower())

    def test_invalid_import_and_deletion_fence(self):
        self.install()
        self.page.evaluate("start('known')")
        self.finish("known", rows=12, risk_level=2, final_slot=6)
        self.manage()
        raw = self.export()
        state = json.loads(raw)
        state["boards"]["12:medium"]["drops"][0]["slot"] = 17
        self.ui("json").fill(json.dumps(state))
        self.ui("import").click(click_count=2)
        self.check(lifetimeDrops=1)
        self.assertEqual(
            json.loads(self.export())["boards"]["12:medium"]["drops"][0]["slot"], 6
        )
        state = json.loads(raw)
        state["__proto__"] = {"syntheticMarker": True}
        state["boards"]["12:medium"]["drops"][0]["extra"] = "SYNTHETIC_CANARY"
        self.ui("json").fill(json.dumps(state))
        self.ui("import").click(click_count=2)
        self.assertTrue(self.page.evaluate("!({}).syntheticMarker"))
        self.assertNotIn("SYNTHETIC_CANARY", self.export())
        self.assertNotIn("SYNTHETIC_CANARY", self.page.evaluate("storage.getItem(key)"))
        self.page.evaluate("start('pending'); start('xhr',true)")
        self.ui("delete").click()
        self.check(lifetimeDrops=1)
        self.ui("delete").click()
        self.finish("pending", final_slot=5)
        self.finish("xhr", final_slot=4)
        self.check(lifetimeDrops=0, sessionDrops=0)
        self.page.reload()
        self.install()
        self.check(lifetimeDrops=0, sessionDrops=0)


if __name__ == "__main__":
    unittest.main()
