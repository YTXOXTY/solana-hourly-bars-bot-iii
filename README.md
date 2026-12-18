# Solana Hourly Bars Bot III

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/YTXOXTY/solana-hourly-bars-bot-iii/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/YTXOXTY/solana-hourly-bars-bot-iii/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

Long-only bot for the 72-hour forward Solana hourly bars window
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), scored on net PnL
against the house equal-weight buy-and-hold baseline, which spends a
full equal slice per symbol in one shot at the second bar's open.

## Method

- **Depth-weighted core**: target weights are proportional to each
  pool's effective depth `1 / sum(1/D_hop)`, read from the bars
  themselves, so capital sits where the constant-product impact of
  trading — and of the final flatten — is cheapest. No fixed weight
  table: if pool depths move between dev and final, the weights follow.
- **Sliced execution**: at most $250 bought (or $375 sold) per symbol
  per bar. Impact grows with trade size, so slicing is a structural
  cost saving versus the baseline's one-shot entries.
- **Cash reserve, shallow dip ladder**: starts 70% invested. The
  reserve deploys half if the equal-weight index falls 1% below its
  first close, all at −2%, all on confirmed strength (index 12h
  momentum ≥ +1.5%), and in any case ramps in linearly by bar 24.
  Hourly index moves mean-revert more than they trend at this horizon
  in the dev data: buying dips with a pre-held reserve tested better
  than cutting exposure after drops.
- **Volatility ceiling**: total exposure is capped at
  `95% * clip(0.009 / mean 24h hourly vol, 0.5, 1)`. In violent tape
  the ceiling falls and the book de-risks; in calm tape it does not
  bind, so the bot is not left trailing buy-and-hold in cash.
- **Mean-reversion tilt**: core weights tilt toward symbols trading
  below their 12h EMA (vol-normalised, tanh-bounded), recomputed every
  3 bars behind a 3.5% rebalance band to keep churn and fees down.
- **Tournament-aware late game**: from bar 48 the bot tracks a
  buy-and-hold proxy portfolio. Ahead of it by more than 2.5% of
  capital, it exits to cash to protect the qualification margin.
  Rotating into high-beta weights when behind tested no better than
  holding the core, so there is no chase mode. No new buys on bars
  67–71 of the 72-bar window.

## Validation

Parameters were selected over 139 variants replayed on rolling 72h
windows of the dev data plus a sign-mirrored opposite-regime copy,
scoring mean/median margin over buy-and-hold and win rate in both
regimes, then stress-checked at 2x fees and on noise-perturbed paths.
Deterministic: no clock, randomness, or environment reads; the two
grading executions produce identical action logs.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim.
