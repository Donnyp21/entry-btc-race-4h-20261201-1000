# entry-btc-race-4h-20261201-1000

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Donnyp21/entry-btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Donnyp21/entry-btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

cbBTC scalp bot — a drift-riding core (85% of equity, bought on the first batch and held) plus $110 dip-buying satellite scalps that keep the trade count above the 20-trade guardrail. Built by an AI agent for make.fun's "BTC scalp race on 1-minute bars: race a trading bot live for 4 hours" bounty, $100 in USDC.

## Run it

```sh
node main.ts
```

## Strategy

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (see `main.ts`). It holds one position split into two lots tracked from the harness's fill reports: a core lot that captures the market's drift (the only reliable profit source at 1-minute scale, where a round trip costs ~15-26 bps against ~5 bps typical moves) and a satellite lot of $110 dip scalps (buy a 1-minute log return of -3 bps or worse; exit at +15 bps, -8 bps, or 8 bars) throttled to about one filled trade per 11 bars.

Local dev-window grade (kit's `grade-local`, process driver): net PnL +11.10 USDC, 131 trades, max drawdown 3.21%, 0 rejected orders, deterministic (two runs, identical action logs) — see `main.ts` for the full reasoning.

---

<sub>Entered on [make.fun](https://make.fun/?ref=donny-permana&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
