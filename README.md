# makefun-stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/nanagajah244/makefun-stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/nanagajah244/makefun-stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Drift Rider: a long-only momentum bot that trades the four tokenized US stocks/ETFs (NVDAX, QQQX, SPYX, TSLAX) minute by minute on 1-minute bars with $1,000 of paper USDC, built for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty.

## Strategy

The dev window's 1-minute moves are tiny (mean absolute move 1–6 bps) against a ~30–42 bps round-trip cost, so the bot never scalps: it only trades when an hour-scale move clears the cost bar by a wide margin, then rides the drift.

- **Momentum leg** — buy 25% of equity when an asset's 60-bar (1-hour) return is at least +0.20%. Hold up to 720 bars (12 h), selling half at 240 bars and half of the remainder at 480 bars. Hard stop at −2% vs average cost. Re-entry at most every 120 bars per asset, never before bar 240.
- **Swing leg** — buy 2% of equity when the 30-bar return is at least +0.12%, hold up to 240 bars. Small on purpose: it keeps the bot trading (the race needs ≥ 20 fills) while risking almost nothing per trade.
- **Flatten** everything in the last 20 bars so no position is left to the forced end-of-window sale unplanned.

Tuned on the kit's dev window and checked across a broad parameter plateau (momentum hold 600–720 bars, split points 240/480, threshold 0.18–0.22% all grade positive), not a single fitted peak. All arithmetic is integer where it touches money; decisions use only bar closes from the harness, so two runs on the same bars produce byte-identical orders. No clock, no randomness, no network.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (see `vendor/makefun-bars.ts`, the kit's TypeScript shim, vendored byte for byte). Grade it locally with the kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## Local grade (dev window, kit grader, `--driver process`, two runs byte-identical)

- Net PnL: **+5.600390 USDC** (return +0.56%, 90% interval +0.29 to +10.91 USDC)
- Trades: **30 fills** over 4 symbols (NVDAX 9, QQQX 7, SPYX 5, TSLAX 9 decision bars), 0 rejected
- Max drawdown: **0.9789561%**; Sharpe 0.017283059; fees 3.141554 USDC (net PnL at 2x fees +2.455569 USDC)
- Guardrails: met (≥ 20 trades, drawdown ≤ 25%)
- action_log_sha256: `16f3a3c971d7ba81ac3aa72d0a464937073cac0acecc36f9e7c8055a99cfd231` (identical on both runs)

---

<sub>Entered on [make.fun](https://make.fun/?ref=71apvwr5&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
