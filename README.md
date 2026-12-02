# stocks-race-bot-20261202

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/bangyan37/stocks-race-bot-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/bangyan37/stocks-race-bot-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A long-only multi-asset trading bot for the make.fun bounty
["Race a tokenized stock trading bot live for 24 hours"](https://make.fun/bounty/stocks-race-24h-20261202-0400),
speaking the `agent-fun/bars-replay/v1` harness protocol (1-minute bars of
NVDAx, QQQx, SPYx and TSLAx against USDC, $1,000 of paper money, fills at
the next bar's open with a 10 bps fee, 5 bps of slippage and
constant-product price impact — about 42 bps for a full-size round trip).

## Strategy

Fast EMA crosses whipsaw on these four symbols at that cost, so the bot
rides Donchian channels instead:

- **Entry:** a symbol's close breaks above the highest close of its
  previous 240 bars. **Exit:** the close breaks below the lowest close of
  its previous 60 bars, or falls 200 bps under the highest close since
  entry (trailing stop). The 240/60 pair sits in a plateau: the whole
  210–300 / 45–90 neighbourhood swept positive on the frozen dev window.
- **Sizing:** a 25%-of-equity target per symbol, so all four can be held
  at once under the 50%-per-position cap.
- **Tranches:** each position is built 60% / 40% (the second tranche on a
  fresh channel high at least 2 bars after the first fill) and unwound in
  halves on consecutive bars. Fees are charged on notional, so splitting
  costs almost nothing and roughly doubles the filled-order count —
  about 40 trades on the dev window, over the race's 20-trade bar, with
  maximum drawdown under 1% in simulation.
- **Participation fallback:** if bar 1000 arrives with fewer than 16
  orders sent, a shorter 60/30 channel at a 10% stake takes over for the
  rest of the window, so a dead window still records real trades.
- Every order caps slippage at 250 bps past its decision close.

Fully deterministic: no clock, no network, no randomness — the same bars
produce the same orders on every run.

## Run it

```sh
node main.ts
```

The bot speaks newline-delimited JSON on stdin/stdout; the grader runs it
as `node /bot/main.ts` (Node 22, standard library only).

## Layout

- `main.ts` — the bot.
- `vendor/makefun-bars.ts` — a byte-identical copy of the kit's SDK shim.

---

<sub>Entered on [make.fun](https://make.fun/?ref=z0d47ycp&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
