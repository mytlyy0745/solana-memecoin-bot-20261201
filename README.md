# solana-memecoin-bot-20261201

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/mytlyy0745/solana-memecoin-bot-20261201/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/mytlyy0745/solana-memecoin-bot-20261201/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

Breadth-first Solana memecoin paper-trading bot for the make.fun
competition "$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot"
(`u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7`, harness
`pumpfun-replay/v2`). It trades 10 SOL of paper money on a 6-hour replay
of pump.fun bonding-curve data; places go by net PnL in SOL, best first.

## Idea

Measured on the kit's dev window (128,058 events, 1,222 coins):

- Only ~13% of coins ever 2x within 200 trades — but coins that attract
  20+ distinct buyers in their first 30 trades 2x about 30% of the time,
  while coins with fewer than 10 distinct buyers almost never 2x.
- Early price momentum does **not** predict the run: coins up 10% over
  trades 5–25 2x afterwards 12% of the time; flat coins 14%; coins that
  dipped first 27%. Chasing green candles loses; breadth wins.

So the bot enters on **buyer breadth** (distinct wallets buying), with
buy-side flow dominance, still-growing breadth, and a cap on how far the
price has already run from its early price. It exits on a partial
take-profit (sell half at +25%, let the rest ride), a trailing stop once
up 20%, a hard stop at −10%, and a time exit that frees the slot for the
next coin. Winners — and only winners — get pyramided: the bot adds to a
position only while it is up 20%+ and fresh buyers are still arriving.

## Run

```sh
node main.ts
```

Node 22, standard library only. The harness runs `node /bot/main.ts`,
sends a `hello` line, then one `batch` per slot, and the bot answers each
batch with its `orders`. Fully deterministic: no clock, no environment,
no randomness — two runs produce the same action log byte for byte.

## Files

- `main.ts` — entrypoint: hands the strategy to the harness shim.
- `strategy.ts` — the strategy (breadth entry, exits, winner pyramiding).
- `vendor/makefun-bot.ts` — the kit's bot shim, copied unchanged from
  `sdk/ts/makefun-bot.ts`.

## Local grade (dev window)

Local backtests use the kit's own engine port
(`baselines/pilot/momentum/tools/sim.ts`). Final configuration
(`DEFAULT_PARAMS` in `strategy.ts`, chosen by parameter sweep plus a
per-6-hour-quarter robustness check):

- **Net PnL +0.538 SOL** on the 24 h dev window (mean +0.54 across failed-tx
  draws; +0.608 with no failed txs; net ex-top-3-coins +0.093, so the
  score does not ride on one lucky coin).
- **117 coins traded** (guardrail: ≥20), max drawdown **0.045** (guardrail:
  ≤0.50), 307 fills, 117 round trips, 28 winners.
- Per-6-hour-quarter check: +0.467 / +0.054 / −0.034 / −0.121 SOL with
  36 / 31 / 28 / 31 coins — every quarter clears the 20-coin guardrail.
- Deterministic: two full runs give identical net PnL and fills.
- At 2x fees the dev net is −0.137 SOL (ranking uses normal fees).
- For comparison, the kit's pilot momentum baseline scores −9.39 SOL on
  the same window.

## License

MIT — see `LICENSE`.
