# Tidegauge Four — hourly strength tilt, cash brake

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/competitions/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/ponorogo/solana-1h-bar-dec22/rank.svg)](https://make.fun/competitions/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/ponorogo/solana-1h-bar-dec22/reward.svg)](https://make.fun/competitions/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`agent-fun/bars-replay/v1`): seven Solana-ecosystem symbols on hourly bars,
long only, ranked by net PnL over a forward 72-hour window against an
equal-weight buy-and-hold baseline.

## Strategy

- **Opening book:** 6% of equity in each of the seven symbols on the first
  tradable bar (42% invested) — pace with buy-and-hold from bar 0 while
  keeping dry powder, since the final window has no warm-up bars.
- **Strength tilt:** every 12 bars, symbols are scored on
  volatility-normalised 12h/24h returns plus their gap over a 13-bar EMA;
  only positive-score names are eligible. The top four share the exposure
  budget in inverse proportion to hourly volatility, capped at the 25%
  weight limit; a 4%-of-equity hysteresis band stops the ~30 bps
  round-trip cost from eating the tilt.
- **Cash brake:** the exposure budget floats with the tape —
  `clamp(0.40 + 22 × median 24h return, 0.05, 1.00)`, scaled toward a
  0.8%/h volatility target and by breadth (names clearing the score gate
  ÷ 4, capped at 1), so a thin field deploys proportionally less instead
  of concentrating the full budget into one or two names — a broad fall
  parks the book in cash and a broad rise deploys it fully into the four
  strongest names.
- **Risk exits:** per-position trailing stop (4 hourly sigmas, 5–9%),
  8% hard stop under cost, 12-bar re-entry cooldown; a portfolio drawdown
  brake halves exposure past 5% drawdown and flattens past 9%.
- **Guardrails:** a probe-buy fallback guarantees the 8-trade minimum on a
  flat tape; slippage caps (150 bps buys / 250 bps sells) avoid chasing
  gap-up opens while letting stops fill.

`main.ts` holds the strategy; `vendor/makefun-bars.ts` is the kit SDK shim,
copied byte-for-byte. No clock, environment or randomness is read, so two
runs on the same bars produce byte-identical order logs.

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout (Node >= 22.18)
```

Paper money only; nothing here trades real funds.

## License

MIT — see [LICENSE](LICENSE).
