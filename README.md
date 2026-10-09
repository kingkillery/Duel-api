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
| Offline | `doctor`, `spec`, `session-status`, `demo`, `audit` — no network, no session |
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
