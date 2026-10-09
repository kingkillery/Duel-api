# Local trade desk

`sandbox/trade.py` is a localhost-only manual wager page. It is not the hosted
sandbox. `sandbox/app.py` serves only the offline backtester. It has no bet form
and no local roll.

Install the optional web dependencies if needed: `py -3.13 -m pip install -e ".[sandbox]"`.

The desk starts in live mode by default (operator instruction, 2026-10-08);
start it with `DUEL_TRADE_LIVE=0` to disable wagering. This command shows
credential presence and does not send a wager:

```console
$env:DUEL_TRADE_CDP_URL = "http://127.0.0.1:51537"
py -3.13 -m sandbox.trade
```

Open `http://127.0.0.1:8765/`. Live mode still requires an explicit stake
ceiling; there is no default ceiling.
Use `DUEL_TRADE_MAX_USD` for a USD-denominated ceiling, recalculated from the
fresh reference quote for every wager. `DUEL_TRADE_MAX_STAKE` instead sets a
native-coin ceiling. If both are set, the tighter limit applies. Neither has a default.

The desk also prices a required minimum of 1 US cent in the selected coin.
That floor comes from Duel's public `GET /api/v2/metadata/exchange-rates`,
rounded up to 8 decimal places. DuckDice has no verified rate route, so its
floor uses the same Duel USD reference; it is not a minimum DuckDice advertises.
If the rate cannot be read or parsed, the wager is refused. It is not skipped.
The minimum is displayed even with betting disabled. The page accepts **USD**
stakes, initially $0.01, while SOL remains the underlying selected currency.
**Use minimum** fills the USD minimum without sending a wager. The exact native
coin minimum is shown alongside it. An operator floor is rounded up to a whole
cent for this input; the native floor and coin ceiling are never clamped.
Rates are fetched once again at dispatch; unavailable or unreliable quotes close
the bet gate. A positive finite USD stake below $0.01 is always refused, even if
coin rounding would otherwise bring it above one cent. Conversion normally rounds
upward to the quote's coin quantum. An input exactly equal to the USD ceiling rounds
down instead, so it cannot exceed that ceiling. Both native floor and ceiling are
then enforced. Native-coin API inputs must satisfy the USD ceiling too.
If the direct public GET is challenged, the server can read the same fixed GET
through the already-open Duel tab at `DUEL_TRADE_CDP_URL`. It does not navigate,
mint a token, or send a wager. Keep that browser open. Mocked tests cannot use
this fallback to contact a real browser.

`DUEL_TRADE_MIN_STAKE` is optional and in the selected coin's units. It can
only raise that 1-cent floor. It cannot lower it. If the resulting floor is
above the effective ceiling, the desk refuses the configuration rather than
clamping the floor down. A floor equal to the ceiling allows exactly that stake.

The API remains compatible: `amount` is a decimal string and `amount_unit`
defaults to `coin`. The page explicitly sends `amount_unit: "usd"`. Only the
normalized coin amount reaches either provider adapter; the original request
is not changed. The USD ceiling uses the same reference quote as conversion and
is rounded down to native precision before being passed to the provider adapter.
It is a per-wager reference-value limit, not a cumulative spending limit or a
guarantee of market value after dispatch. The display shows both limits.

```console
$env:DUEL_TRADE_LIVE = "0" # optional: disable live wagering for this process
$env:DUEL_TRADE_MAX_USD = "1.00" # explicit $1 reference-value maximum per wager
py -3.13 -m sandbox.trade
```

A Duel wager needs a bet token held in server memory. The page has no token
field, does not accept one in the request, and the server never returns the
value. `DUEL_TRADE_SECURITY_TOKEN` remains an explicit server-side override for
a token the browser already minted. **Connect & capture token** attaches to
the operator's Chrome at `DUEL_TRADE_CDP_URL` (loopback only, default
`http://127.0.0.1:51537`). If unavailable, it opens Windows Chrome using the
dedicated `.private-api-automation/chrome-login-51537` profile. Auto-launch is
restricted to that port; other configured endpoints must already be running.
It refreshes the configured session file atomically, then starts passive listening.
A missing login leaves the saved profile unchanged: sign in manually and click
again. Preparation/listening blocks desk wagers and concurrent connect attempts;
the legacy `/api/token/capture` endpoint remains listen-only. It does not mint.
Login alone does not produce a bet token, and the passive flow does not call the
token endpoint or reuse a hardcoded code. Capture must be listening **while** the
page obtains a token; it cannot recover a response emitted before listening began.
If no usable response arrives within five minutes, capture fails closed. Only
reusable standard/silent tokens with finite expiry and the same session
fingerprint are held in memory.

**Capture via 1¢ bet** is the programmatic alternative: the desk opens (or
reuses) the same window, prices the USD 0.01 floor, and places exactly **one**
minimum-stake wager through the page's own UI — it fills the stake input and
clicks the page's Bet button like a human, so the page itself mints the token
and sends the wager. Boundaries (operator-approved 2026-10-08):

- at most one capture wager per click; no automatic retry after an ambiguous
  outcome — check the window by hand;
- the stake is exactly the priced 1¢ floor, never higher;
- the wager is visible in the window and stoppable by hand;
- every capture wager is appended to `.cache/capture-wagers.jsonl`
  (`DUEL_TRADE_CAPTURE_LEDGER`), so the money trail includes it;
- if the dice controls cannot be found (bundle drift), the flow falls back to
  asking the operator to place the minimum bet by hand rather than guessing
  selectors;
- `DUEL_TRADE_CAPTURE_BET=0` disables the driven wager, leaving only the
  by-hand fallback;
- the observed settlement cross-checks the priced floor (`floor_confirmed`)
  and the token is held under the same rules as passive capture.

The captured token is then reused automatically for subsequent desk wagers —
those keep every existing gate: per-bet `confirm`, ceilings, floors,
single-in-flight, nonce dedup.

DuckDice uses the existing server-side key resolution and does not use that token.

Duel's captured session is loaded from `DUEL_TRADE_PROFILE`, or
`.private-api-automation/profiles/default/session.json` by default. Supply tokens
through your existing secret workflow rather than saving real values in shell
history or committed scripts. An expired token/session is an error, not permission
to retry a wager. This desk does not capture credentials or bypass bot gates.

## Cached rate (calibration)

When the public rate GET is challenged by Cloudflare and no `https://duel.com`
tab is open, the desk would refuse every wager. So that a transient outage does
not block work, the last payload the desk **successfully verified** is stored
and reused within a bounded window:

```console
py -3.13 calibrate_rate.py --symbol SOL   # fetch once, store the payload
py -3.13 calibrate_rate.py --show         # inspect age and usability
py -3.13 calibrate_rate.py --clear        # delete the stored rate
```

This performs the same read-only `GET /api/v2/metadata/exchange-rates` the desk
already issues from the open tab. It never opens or navigates a tab, mints a
token, or places a wager.

The stored rate is used only when it is **younger than 15 minutes**
(`DUEL_TRADE_RATE_MAX_AGE`, seconds). Past that it is *stale*: the desk keeps
refusing, exactly as before. A stale rate is never silently priced. The payload
is stored with a SHA-256 checksum, so a hand-edited file is rejected rather than
trusted, and a payload timestamped in the future is refused. `DUEL_TRADE_RATE_CACHE`
selects the file (default `.cache/trade-rate.json`); `DUEL_TRADE_RATE_NO_CACHE=1`
ignores the cache entirely.

A stake priced from the cache is labelled: its `source` carries a
`cache:<url>@<timestamp>` suffix, and status reports `min_stake_warning` and
`min_stake_rate_age`. An injected test transport still bypasses the cache, so
mocked runs never read or write it.

The supervised capture wager is a *cross-check*, not a rate source: the
observed settlement confirms the priced floor was accepted (`floor_confirmed`),
which validates the rate-plus-quantum arithmetic end to end. The public
endpoint remains the rate source, because a single bet only reveals the venue's
applied floor, which includes spread and rounding the public contract does not.

## Supervised capture wager

**Capture via 1¢ bet** (`sandbox/capture_flow.py`, endpoint
`POST /api/token/capture-via-bet`) is the only path that may place a wager
without a per-bet confirm click. It exists so the desk can obtain a token
programmatically instead of waiting for the operator's incidental browsing, and
its boundaries are the amended guardrail recorded in `AGENTS.md` and the
project hub: one minimum-stake wager per capture call, visible in the window,
ledgered, never retried automatically, `DUEL_TRADE_CAPTURE_BET=0` to opt out
of the driven wager entirely. The flow drives the page's own UI (fill the
priced floor, click Bet) — it never calls the mint or bet endpoints itself,
and holds only tokens from responses the page actually received.

## What the page can do

- Choose `duel` or `duckdice`, then currency, stake, target, and side.
- Send one confirmed wager through the existing `place_dice_bet()` method.
- Show USD-equivalent stake, payout, profit and balance where available, with
  native coin detail. USD equivalents use the dispatch quote and actual returned
  settlement amounts, not the input or a predicted payout. Authoritative native
  round fields remain in the response. Profit is shown only when returned by the
  provider. Status balance uses its current reference quote and is approximate.

## What the page cannot do

- Turn live mode on, set the stake ceiling, choose a profile, or supply a key.
- Retry. Duel clients used here set `max_429_retries=0`, `auto_refresh=False`,
  and `follow_redirects=False`.
- Continue after an ambiguous send. Reconcile the wager in the provider's own
  account history **before** restarting the blocked process. Restarting only clears
  the local lock; it does not establish whether a wager settled.

Capture listens for up to five minutes after attaching to Chrome. The red
Connecting indicator turns green only after the response listener is installed,
then shows the remaining seconds. Progress reads server memory only; it does not
poll the provider. Success or timeout stops listening. It cannot recover cached
tokens, does not mint a token, and never clicks or submits a wager.

Clicking Bet confirms and submits one real wager; there is no extra checkbox.
The UI sends `confirm: true` only on submission. The server still rejects a
missing or false `confirm` from API callers. A second
request while a wager is in flight is refused rather than sent. Provider errors
are returned as a code and exception type, not the provider's message.

Run one process/worker on loopback only. Do not deploy behind a proxy or expose
the app on the LAN: its in-flight and consumed-nonce guards are process-local.
Every POST requires JSON and an exact same-origin localhost Origin. Provider
results expose only selected round fields, never arbitrary account metadata.

## End-to-end verification

Run `py -3.13 tests/e2e_trade_desk.py` with Playwright and Chromium installed.
The check opens the actual page in Chromium, clicks Bet for both providers,
and routes the real client adapters through mocked HTTP transports. The fixture
uses temporary synthetic credentials and denies external DNS/socket connections,
including balance/status reads. It checks disabled mode, confirmation, missing
credentials, stake ceilings, USD-to-SOL request mapping for both providers,
USD result display, below-cent and missing-rate refusal, duplicate and concurrent
submissions, error secrecy, and the ambiguous-outcome lock after reload. Direct
API checks retain default coin units to exercise backwards compatibility.

This establishes local UI-to-adapter behavior, **not** current live session/token
validity, provider acceptance, or a settled real wager. No live wager is used as a test.
`py -3.13 tests/e2e_token_capture.py` exercises the real passive CDP listener
against a separate synthetic browser, then proves the captured token reaches
the mocked adapter without appearing in the desk's HTTP, DOM, console, or logs.
It also drives the supervised capture-via-bet flow end to end against the same
synthetic browser: one UI-driven minimum wager, the priced floor confirmed from
the observed settlement, the token held, and zero dispatches through the
provider adapter. It never attaches to the operator's real browser or mints a
real token. `py -3.13 -m pytest tests/test_capture_flow.py` pins the flow's
boundaries offline: one driven wager per call, exact-floor stake, selector-drift
fallback, fail-closed ambiguity, session binding, ledger, and the
`DUEL_TRADE_CAPTURE_BET=0` opt-out.

Automated play may violate the operator's terms. If gambling stops being fun:
1-800-GAMBLER (US), or your national helpline.
