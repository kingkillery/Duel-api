# duel-api

**A private-API automation toolkit for duel.com — whose backtester concludes you shouldn't bet.**

I reverse-engineered the site's undocumented API, built the session-capture and drift-detection machinery to talk to it reliably, then built the strategy tester everyone actually wants — and it returned `optimal stake = 0` at every observed edge tier. That result shipped as a feature.

> The bot that refuses to bet — it halts when exposure exceeds the bankroll, instead of pretending an unsafe bet is runnable.

[![duel-api demo](docs/demo.gif)](docs/demo-voiced.mp4)
*Click the demo above to watch the full 60s voiced product video with captions & sound.*

## Install

One line (GitHub Pages simple index — preferred):

```console
$ pip install --extra-index-url https://kingkillery.github.io/Duel-api/simple/ duel-api
```

Direct wheel (Hugging Face mirror, no index needed):

```console
$ uvx --from "https://huggingface.co/datasets/pkkidking/duel-api-dl/resolve/main/duel-api-index/dist/duel_api-0.2.2-py3-none-any.whl" duel-api doctor
$ pip install "https://huggingface.co/datasets/pkkidking/duel-api-dl/resolve/main/duel-api-index/dist/duel_api-0.2.2-py3-none-any.whl"
```

From source:

```console
$ pipx install git+https://github.com/kingkillery/Duel-api
$ git clone https://github.com/kingkillery/Duel-api && pip install -e ".[all]"
```

Requires Python ≥ 3.10. Heavy extras are opt-in: `[browser]` (playwright), `[realtime]` (socket.io), `[sandbox]` (fastapi), `[pretty]` (rich). Details: [docs/hosted-downloads.md](docs/hosted-downloads.md).

## First run

```console
$ duel-api doctor
capabilities
│ component       │ state │ extra    │ unlocks                           │
│ httpx           │   ✓   │ core     │ every network command             │
│ python-socketio │   ✓   │ realtime │ betfeed read-only live-bet stream │
│ playwright      │   ✓   │ browser  │ capture_session browser capture   │

what you can run
│ tier             │ ready │ notes                            │
│ offline          │  yes  │ no network, no session, no extras │
│ live money       │  yes  │ gated four deep - see docs       │

next step
  ready - try: duel-api whoami
```

Or skip straight to the verdict — the offline strategy comparison, no session, no network:

```console
$ duel-api demo
```

`doctor` is offline and safe to run anywhere — it tells you exactly which tier you can use and what is missing, so an absent optional dependency never looks like a broken tool.

## What this is

- **A private-API methodology, production-grade.** Capture → Spec → Replay → Refresh, a bundle-hash drift tripwire, typed failure taxonomy, tri-state session staleness, bounded auto-refresh (exactly 2 requests).
- **An honest backtester.** AST-guarded network-free, Monte Carlo, fractional Kelly — which *fails closed* at negative EV.
- **A loss switch-up protocol.** `next_round.py` names only runnable commands — entry affordability and floor safety per family, plan1 exposure as the SUM over its 11 slots, recovery stakes clamped to the bankroll, `HALT` with reasons when nothing is fundable — against a 0.30 µBTC floor (micro-bankroll reset 2026-09-19, was 75.00). `run_single_round.py` refuses 0-round ledger rows and takes a pasted browser token (`--token`), then REST mint, then CDP capture.
- **Offline regression coverage**, MIT-licensed. `tests/test_protocol_funding.py` pins the verdict gates and the rule that a 0-round 0-net row is not a settled round. The manual desk has a separate browser end-to-end check (`py -3.13 tests/e2e_trade_desk.py`).
- **Advisory AI selection.** Optional `--jev` flags let TypeSafe's jev model (via Vercel AI Gateway) pick among already-approved strategies or sit out — it can only narrow the deterministic verdict, never widen it. [docs/jev.md](docs/jev.md).

## What this isn't

- A money printer. `E[net] = −edge × E[total wagered]`; sizing changes variance, never sign. Full analysis: [docs/backtest-math.md](docs/backtest-math.md).
- Offline policy arithmetic. `target_hit_policy.py` / `next_bet.py` are local calculations only — exit 0 and an `ADVANCE` entry never establish a live quote, settled bet, or balance.

## What it won't do

- **Deposit or withdraw** — blocked unconditionally at the client layer.
- **Bypass bot gates** — the realtime feed refuses non-browser handshakes; the tool reports it and stays read-only.
- **Bet by accident** — money commands are gated four deep ([docs/betting-gates.md](docs/betting-gates.md)).

## Quick reference

| Tier | Commands |
|---|---|
| Offline | `doctor`, `spec`, `session-status`, `demo`, `audit`, `plinko-slots` — no network, no session |
| Read-only live | `whoami`, `metadata`, `games`, `rates`, `spec-check`, `call GET` |
| Realtime | `betfeed` (read-only) |
| State-changing | `settings-update`, `seed-set`, `seed-rotate`, `2fa-setup` — require `--yes` |
| Money | `dice-bet`, `autobet` — gated four deep. Duel path requires a browser-minted token; `--provider duckdice` uses its Bot API key instead ([docs/duckdice.md](docs/duckdice.md)) |

### Hosted sandbox (scaffold)

`pip install -e ".[sandbox]" && uvicorn sandbox.app:app` serves the offline
backtester. It is safe to host because the engine it drives is network-free by
AST guard, and this process adds no provider and no local roll.

The AST guard in `tests/test_backtest.py` covers `backtest/`, not every web
endpoint. `tests/test_sandbox.py` retains the backtester route regressions;
the separate desk is checked with real-browser E2E and mocked provider transport.

The hosted app has no bet form and no local roll. The manual desk is a different
process, and it is not hosted. `sandbox/trade.py` binds to `127.0.0.1`; live
wagering is on by default and can be disabled with `DUEL_TRADE_LIVE=0` (an
explicit stake ceiling is still required). Its **Capture via 1¢ bet** flow opens
the dedicated Chrome window and places exactly one minimum-stake wager through
the page's own UI to mint and hold a bet token. See
[docs/local-trade.md](docs/local-trade.md).

### Plinko overlay (read-only)

Use the Chrome profile connected to your local IX Bridge extension and daemon.
Log in to Duel yourself, open Plinko, then run this from the checkout root:

```powershell
py -3.13 tools/plinko_watch.py overlay-status
py -3.13 tools/plinko_watch.py overlay
```

Only an existing Duel Plinko tab is eligible. If several match, leave just the
intended tab open or add `--tab-id ID` using its numeric ID. The overlay does
not validate login, submit wagers, or need the trade desk. It observes new
Plinko responses in that tab, not prior history, local guest drops or other
players. **Match Rows and Risk to Duel before the first drop and whenever you
change boards.** The tracker starts at 12 / medium; the site may remember a
different board. Each confirmed setting in a response overrides that selector.
A stalled count means no new results were recognized, not a normal reading.
An existing v1 overlay is left alone. If status reports an installed tracker
without `version: 2`, **do not reload, remove or close it to upgrade**: v1's
private history cannot be recovered in full. Save what is visible first and
wait for an intentional session boundary. The status command only inspects an
installed tracker; if none is installed, use `overlay` on its own.

For v2, reload or navigation detaches the observer; rerun `overlay` to resume.
Results while detached cannot be recovered. Reinjection keeps a healthy tracker.
Only use one tab, profile, origin and account per history. **Analyze → Data**
exports or replaces a private local JSON snapshot, starts another session, or
deletes tracker data. The browser origin can read this storage. Keep exports
private. Clearing site data or using private browsing can lose history.
Reset takes two clicks and clears only the selected board, not the cumulative
accounting records. Collapse pauses chart rendering, not collection.

**Stop rules** are manual alerts only. Watch for more than 10 consecutive
rolls raises a persistent STOP banner on roll 11; Rare or Extreme raises it
immediately. Choose either condition, both or neither. Set the Watch limit to
0–10,000, then **Save rules**. Only the settings persist across reloads.
Acknowledging the alert does not stop play or data collection. A continuous
signal does not retrigger after acknowledgement unless severity increases.

V2 uses each accepted roll’s combined 50-drop classification per board, even
when collapsed. For an already running legacy tracker, use
`py -3.13 tools/plinko_watch.py stop-panel` to add the same controls without
replacing it. Legacy uses the displayed signal and can miss intermediate
levels in batched updates. Gaps, threshold edits and new sessions restart the
count. Never rely on this reminder to interrupt autoplay or limit spending.

**Long slot log.** V2 stores up to 50,000 ordered outcomes per board separately
from the 384 most recent detailed results saved under normal storage limits.
`boards[key].slotLog` in the export is oldest first: `A` is slot 0, `B` is 1,
through `Q` for 16. Lowercase begins a new segment after a break. The
16 High compact view and **Analyze → History** show current and longest
observed runs without either 26× or 131× (base buckets 1, 2, 14, 15).
Other slots, including the outer jackpots, are not those two buckets. Runs
are measured within the retained log, not inferred from lifetime totals.
Gaps split runs. Reattaching preserves the previous records but the next
observation starts a separate run. The 50-drop alert window is unchanged.

**Time in a net range.** The compact view follows the latest 50-drop net on
the selected board. In **Analyze → History**, enter a signed band and elapsed
seconds, then **Inspect**, or use **Follow current**. For example, `+20` at
`30` seconds asks about visits to `[+19.5, +20.5)` that were still in that
range 30 seconds after entry. These are flat, one-unit drops in the normalized
100% RTP model, not currency or actual settlement amounts.

- The median time and drop count use completed visits. A visit ends on the
  first result outside its band. Open visits, the first visit in a segment
  (entry unknown), and visits cut off by a gap do not train the comparison.
- Each qualifying visit contributes once, starting from its last observation
  at or before the selected age. For the next 10, 25 and 50 drops, compare
  average net, the count above zero and the average rolling 50-drop net at
  the endpoint. Each row excludes incomplete follow-up and shows its own
  sample count. Follow-up periods can overlap. This does not change alerts
  or predict later drops.
- `clockLog` stores up to 10,000 timed results per board, aligned to the end
  of the longer slot log. Time stops at the last observation. Gaps, restarts,
  backward clocks and pauses over 120 seconds break timing. A new segment
  needs 50 consecutive timed results. Older untimed slots stay untimed.

**Legacy tracker only.** With the original tracker still installed and showing
16 High, start a separate local log without replacing it or reloading:

```powershell
py -3.13 tools/plinko_watch.py streak-log
py -3.13 tools/plinko_watch.py streak-status
py -3.13 tools/plinko_watch.py streak-time
py -3.13 tools/plinko_watch.py streak-time --band +20 --seconds 30
```

This companion only observes numbered slots displayed by the old tracker.
`streak-time` queries the running companion without changing it. With no
arguments it follows the current band and age. The logger can retain visible
slots at startup but only times new results. Results rendered together share
one observation timestamp; this measures display time, not server timing.
It cannot recover earlier unseen drops. Rerun `streak-log` after reattachment.
Use `streak-stop` to detach, or `streak-delete --confirm` to clear the
separate legacy log. It is not part of the v2 export or v2 deletion.

**16 High prospective comparison.** Open **Analyze → Models** in v2. The
graphs, live sample count, local diagnostics and verdict share the 16 High
study even when another board is selected. Start or resume explicitly after
reload. Pause affects only study collection. Opening another tab, collapsing
or closing the graph does not stop the study while the tracker is running.
The 16 High study is separate from v2 board reset, export and tracker deletion.
Only use one writer at a time, on the same origin and profile.

For a running **legacy** tracker, keep the 16 High tracker visible and run:

```powershell
py -3.13 tools/plinko_watch.py study-start
py -3.13 tools/plinko_watch.py study-panel
```

Select **Models** in the original header. The companion adds the same graphs
without replacing the tracker. Close the graph with **Close** or Escape.
It excludes the rows already present, then freezes the first 30,000 newly
observed rolls. Rerun it after reload to resume, not reset. The separate study
prefix is part of the legacy log: `streak-stop` detaches and
`streak-delete --confirm` deletes it too. No game control is involved.

`py -3.13 tools/plinko_watch.py study-report` writes `.cache/plinko-models.html`
from the saved prefix, even after detaching. Add `--tab-id ID --follow` to
refresh the file every two minutes until complete, disconnected, inactive for
30 minutes or running six hours. Reload the HTML file to see the new snapshot.
The browser keeps observations locally; only numerical aggregates cross IX.

The fixed comparison scores seven symmetric payout groups before updating on
each new observation. It compares independent binomial odds, two smoothed
frequency models (segment or last 50, prior weight 200), and persistence vs
reversal of one quarter of the last 50 low-bucket deviation. Gaps reset model
memory. At 30,000 observations the leader must exceed every rival by ln(80)
in cumulative log likelihood or the result is inconclusive. This conservative
rule assumes one of the five models is correct; missing results or display
order can distort the comparison. Raw prior-50 alert groups are a secondary
diagnostic, not the multi-window dashboard gate. No money or strategy is scored.

For large replays, maintain the previous 50 integer weights as a rolling sum
and look up its exact cached tail before adding each new observation. Reset
the sum at breaks. This avoids rebuilding 30,000 per-window charts on refresh.
`node --test tests/test_plinko_models.js` checks the result independently.

To detach, close the panel or run (adding the same `--tab-id` if needed):

```powershell
py -3.13 tools/plinko_watch.py overlay-remove
```

**Drops** counts recognized results on this board in response order, not
requests. Recent round IDs suppress repeats, but replays without stable IDs
or beyond retention cannot be distinguished. Gaps are flagged, not replaced.
**Analyze → Windows** compares 10/25/50/100/250 drops, session and lifetime.
The compact classification uses 50. Model units assume one unit per drop and
100% expected RTP. The base reference is rounded to eight decimals; stake tiers
may differ. Neither model nor table establishes a monetary payout.

**Bankroll** keeps reported positive stakes and explicit gross payouts paired by
currency. Missing or conflicting fields are not losses. Profit, multiplier and
internal coins are not settlement evidence. Net = gross payout minus stake;
monetary RTP = total gross / total paired stakes. A post-result balance is not
an opening snapshot. Local limits warn only; they cannot stop play. Imported
records and manual entries are not independently verified account data.
If the browser has already decoded a JSON response, numeric amounts may have
lost digits. Only decimal strings are trusted in that case. With raw response
text available, numeric literals are parsed directly. An unpriced result
still counts toward its board's statistical sample.
Amounts use 18-place decimal arithmetic; ratios and averages are displayed
approximately. `plinko-slots` is a separate offline, single-unit estimate:
its multiplier-derived payouts never enter the overlay ledger.

**An alert needs both local and overall evidence.** Each rolling window must
be full, with at least that many observations in the current session on this
board. For each window, take the largest (least unusual) of its lower-tail
probability times the number of complete windows, the session tail and the
board's lifetime tail. Multiply by 27 and cap at 1. This conservatively covers
the boards and windows at one look, without assuming the samples are independent.
No other board's results enter this board's history. A recent slump can remain
Normal if the broader record does not confirm it. Loss limits warn separately.

For samples through 250 at or below the model mean the inclusive tail uses
discrete convolution. Longer samples use conservative upper bounds; above
the mean cannot trigger. Missing evidence withholds an alert. Defaults:
Watch ≤1%, Rare ≤0.1%, Extreme ≤0.01%, strongest match first. Repeated checks
over time are not corrected. These thresholds are not session-wide odds.
**Past results do not change the odds of the next independent drop.**

## Documentation

| Doc | Contents |
|---|---|
| [methodology.md](docs/methodology.md) | Capture→Spec→Replay→Refresh, endpoint inventory, provenance, money gates |
| [session-lifetime.md](docs/session-lifetime.md) | `__cf_bm` TTL, tri-state staleness, bounded refresh, CDP capture |
| [backtest-math.md](docs/backtest-math.md) | The invariant, Kelly = 0, measured Monte Carlo results |
| [betting-gates.md](docs/betting-gates.md) | Four-deep gating, token rules, what is refused |
| [local-trade.md](docs/local-trade.md) | Localhost-only manual desk; live by default, supervised 1¢ capture wager |
| [duckdice.md](docs/duckdice.md) | The DuckDice Bot API provider: key handling, the flat `HOUSE_EDGE`, gate differences |
| [why-i-built-this.md](docs/why-i-built-this.md) | The story, and the honest ask |

## Support this work

If you found the methodology useful, the best thanks is a star. If you play on duel.com anyway — entertainment money only — the author's referral link is in [why-i-built-this.md](docs/why-i-built-this.md). It's a footnote on purpose.

## Scope & fair warning

Automating against duel.com may violate its Terms of Service; that risk is yours. Captured sessions are credentials — this repo gitignores them and so should you. Nothing here is financial advice, and no stake schedule changes the sign of expectation.

If gambling stops being fun: **1-800-GAMBLER** (US), or search your national helpline.

## License

MIT — see [LICENSE](LICENSE). The code license grants no permission to violate duel.com's Terms of Service.
