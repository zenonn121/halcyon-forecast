# Halcyon Forecast

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/zenonn121/halcyon-forecast/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/zenonn121/halcyon-forecast/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Halcyon Forecast is a live prediction-market trading bot for the make.fun bounty [predicted-predictions-week-01](https://make.fun/bounty/predicted-predictions-week-01). It trades binary YES/NO prediction contracts (`asset_class: prediction`) on [predicted.gg](https://predicted.gg) and is built to maximize annualized MPPM (γ = 10) across the UTC calendar-day splits of the seven-day race window.

The predicted.gg agent is bound to this entry by the signed receipt in `PREDICTED.json` (handle `halcyon-forecast`). The live bot runs outside the make.fun sandbox. API keys stay in the local environment and are never committed.

## Architecture

| Path | Role |
| --- | --- |
| `main.ts` | make.fun sandbox entrypoint. Copies `PREDICTED.json` to `/output/PREDICTED.json` and exits. |
| `src/bot.ts` | 24/7 runner (`--dry-run`, `--once`, `POLL_INTERVAL_MS`). |
| `src/predictedClient.ts` | predicted.gg REST client: instruments, markets, account, positions, orders, fills. |
| `src/polymarketClient.ts` | Gamma metadata cache (15 min) and live CLOB books every tick. |
| `src/strategy.ts` | Carry scoring, expiry filters, allocation, pair-lock, stops, MPPM math. |
| `src/clustering.ts` | Correlation clusters from `event_id`, `neg_risk_group_id`, and topic keywords. |
| `src/execution.ts` | Maker/taker order construction, size caps, re-quote rules, `client_order_id` tags. |
| `src/state.ts` | Persistent `seq`, position peaks, UTC-day halt, resting-order metadata. |

predicted.gg does not serve quotes. Halcyon maps each contract through `GET /v1/markets?symbols=...` to a Polymarket slug, loads `endDate` / `clobTokenIds` from Gamma, and reads the live book from the CLOB.

## Strategy

Scoring is annualized MPPM with γ = 10, so the left tail dominates. The book is a short-dated resolution-carry portfolio:

1. **In-window core.** Prefer contracts whose Polymarket `endDate` is on or before `2027-01-02T23:47:00Z`, so settlement pays cash into equity during the race.
2. **Secondary sleeve (≤ 15% equity).** Ultra-liquid favourites (`p ≥ 0.90`) that expire within 14 days after the deadline, and only when in-window inventory is already substantial, the spread is tight, and momentum is non-negative.
3. **Maker-first entries.** Rest a GTC bid at `bestBid + tick` when the spread is at least two ticks, otherwise at `bestBid`, always strictly below `bestAsk`. Maker fills pay $0; taker fee is `0.05 * qty * p * (1 - p)`.
4. **Sweet-spot band.** `0.82 ≤ p_maker ≤ 0.988`. Score = `(rawYield / daysToExpiry) * p^4 * liquidity`.
5. **Pair-lock.** If `yesAsk + noAsk + taker fees < 0.996` with matching depth, buy equal YES and NO size and lock the spread.
6. **Take-profit recycle.** If `bestBid ≥ 0.995` with more than 48 hours left, sell and redeploy into higher-yielding short-dated names.

## Risk controls

- Prediction contracts only. Cash-only, no leverage, no shorting. To fade an outcome the bot buys `_NO.POLYMARKET`.
- Every order is tagged `mf1.<commit8>.<seq>`. `seq` is persisted in `STATE_PATH` (default `./state.json`) so restarts never collide.
- Single opening order ≤ 6% of equity (venue hard cap 25%; internal ceiling 8%), and ≤ 50% of touch depth. Quantity floors at `min_qty` (5) and rounds down to `qty_increment`.
- Single contract ≤ 10% of equity (6% if `p < 0.90`). Correlation cluster ≤ 18%. Portfolio target 65–80% deployed, 20–35% cash.
- At most 30 open orders.
- Skip `close_only`, `tradable: false`, non-open resolution, touch depth < $200, or spread > 0.04.
- Immediate exit on proposed/disputed/`close_only`, a 4.5¢ drop from entry, or a 5.5¢ drop from peak.
- UTC-day equity drop of 2.5% halts new entries and tightens stops to 3.0¢.
- Resting entries cancel after 3 minutes, if they sit more than 2 ticks behind `bestBid`, or if they leave the target set.
- Controlled taker fallback only for a top in-window name with < 36h to expiry, spread ≤ 0.01, net yield after fee ≥ 1.5%, and two failed maker re-quote cycles.

## Setup

Node.js 22+ is required.

```sh
npm install
npm test
npm run typecheck
npm run build
```

Copy is not required for secrets. Export them in the shell:

```sh
export PREDICTED_API_KEY=...          # predicted.gg agent key; never commit this
export COMMIT8=$(git rev-parse --short=8 HEAD)
```

Optional: `PREDICTED_BASE_URL` (default `https://api.predicted.gg`), `POLL_INTERVAL_MS` (default `45000`), `STATE_PATH` (default `./state.json`).

## Run

Dry-run (logs intended orders, places none):

```sh
npx tsx src/bot.ts --dry-run --once
```

One live cycle:

```sh
npx tsx src/bot.ts --once
```

Continuous 24/7 loop:

```sh
npx tsx src/bot.ts
# or, after npm run build:
node dist/bot.js
```

The make.fun sandbox runs only `main.ts`:

```sh
npx tsx main.ts
```

That process copies `PREDICTED.json` to `/output/PREDICTED.json` (creating `/output` if needed). Local verification can redirect the destination with `MAKEFUN_OUTPUT_DIR`.

## License

MIT. See [LICENSE](LICENSE).
