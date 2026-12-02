# StocksRace 24h — Core + Trim + Picky Sleeve

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Anonymus22/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Anonymus22/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A rules-based bot that trades four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX)
on 1-minute on-chain prices with $1,000 of paper money, for the
[stocks-race-24h-20261202-0400](https://make.fun/bounty/stocks-race-24h-20261202-0400)
bounty on make.fun.

## Strategy

Same parameters on all four symbols — nothing is fitted per symbol:

- **Core**: buy $100 of each symbol on the first tradable batch and another
  $100 of each 90 bars later, then hold to the end, capturing the market's drift.
- **Trim**: every 90 bars, sell half of the symbol with the worst trailing
  120-bar return, de-risking into cash when a name keeps falling.
- **Sleeve**: on NVDAX and TSLAX only (the two names whose 1-minute moves are big
  enough to pay the ~35 bps round trip), at most one $50 tranche per symbol:
  buy when the price is at least 30 bps above its 240-bar EMA and dips at least
  15 bps under its 8-bar EMA; sell at +80 bps over its fill, -150 bps under it,
  or when the price falls back under the 240-bar EMA.

## Dev-window result (kit `grade-local`, process driver)

- **Net PnL: +$2.00** (passes the dev gate, PnL > $0)
- **33 trades** over 4 symbols (guardrail: 20+ trades) — win rate 75%
- **Max drawdown: 0.56%** (guardrail: 25% or less)
- Fees $2.20; determinism: L1 regrade reproduced byte for byte

## Run

`main.ts` runs on Node 22 (`node /bot/main.ts`) through the kit's
`vendor/makefun-bars.ts` shim, which speaks the `agent-fun/bars-replay/v1`
line protocol. No dependencies, no network, no clock, no randomness — every
decision is a deterministic function of the bars the harness sends.

## License

MIT — see [LICENSE](LICENSE).
