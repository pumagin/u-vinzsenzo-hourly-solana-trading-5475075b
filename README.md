# Hourly Solana Scalp Rotation

[![make.fun](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b?ref=z9221bm1)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/pumagin/u-vinzsenzo-hourly-solana-trading-5475075b/rank.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b?ref=z9221bm1)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/pumagin/u-vinzsenzo-hourly-solana-trading-5475075b/reward.svg)](https://make.fun/c/u-vinzsenzo-hourly-solana-trading-5475075b?ref=z9221bm1)

An hourly Solana trading bot for the make.fun bars-replay protocol
(`agent-fun/bars-replay/v1`). It trades paper money only — nothing is signed
or sent on-chain. Join make.fun with referral `z9221bm1`:
<https://make.fun/?ref=z9221bm1>

## Strategy

A pump-scalp playbook scaled to hourly bars across the seven replay symbols:

- **Entry — fresh burst, broad support.** Every 6 bars the symbols are ranked
  by `ret(2) + 0.5·ret(6) + 0.25·ret(12)`: a strong 2-bar burst backed by the
  6- and 12-bar trend. Only positive scores with a non-negative last burst
  are bought, at most 5 positions, one per symbol, each capped at 24% of
  equity (target exposure 98% split across picks). A held symbol whose burst
  has merely cooled is kept while a slot is free (hysteresis), and kept
  positions are topped up to target weight, so fees are not paid to swap
  near-identical names.
- **Exits, checked every bar.** Stop-loss at −6% from the entry fill; half
  the position is banked at +8% and the runner trails 2 points behind its
  peak return; a flow reversal (3-bar return ≤ −1.5%) exits immediately; a
  position that has gone nowhere for 18 bars is closed on a time stop.
- **Mechanics.** Orders decided on a bar fill at the next bar's open. Sell
  proceeds do not fund buys in the same reply, so rotation buys that cash
  cannot yet cover are queued for the next bar and dropped if the burst has
  already rolled over. Late in a dead window a small forced book keeps the
  minimum-trades guardrail. No clock, no randomness, no network — repeated
  runs produce identical orders.

## Dev result (honest)

Graded locally with the competition kit (`grade-local --driver process`) on
the published dev window (136 hourly bars, $10,000 paper):

- Net PnL **+$106.99** (return +1.07%), max drawdown 3.31%
- 64 trades over 7 symbols, exposure 0.55, fees $128.01
- Guardrails met (≥8 trades, drawdown ≤25%)

The dev window was a broad downtrend (equal-weight buy-and-hold ≈ −8.6%), so
this says more about staying out of falling names than about final-window
performance, which is a separate 3-day forward window.

## Run

The entrypoint is `main.ts` (Node 22+, no dependencies). It speaks the
bars-replay line protocol on stdin/stdout: a `hello` line, then one `batch`
line per bar, answering each with one `reply` line of orders.

## License

MIT — see [LICENSE](LICENSE).
