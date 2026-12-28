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
3. **Maker-only entries.** If remaining target is at least $500 and the symbol has no resting buy, rest one GTC bid at `makerEntryPrice(bestBid, bestAsk, tick)`, always strictly below `bestAsk`. Size is `min(remaining, 5% equity, 25% of 2-cent bid depth, cash left)`. Unfilled remainders stay resting. At most one new buy per symbol every 3 minutes. Maker fills pay $0.
4. **In-window price band.** `0.82 ≤ p_maker ≤ 0.9985`. Rank by expected carry per day with a risk penalty so 0.99+ contracts do not crowd out better yield.
5. **Pair-lock.** If `yesAsk + noAsk + taker fees < 0.996` with matching depth, buy equal YES and NO size and lock the spread. If today's `fees_total` increase exceeds $100, pair-lock entries are skipped for the rest of the UTC day.
6. **Take-profit recycle.** If `bestBid ≥ 0.995` with more than 48 hours left, rest a maker sell at `bestAsk - tick` when that is above `bestBid`, otherwise at `bestAsk`. Leave that sell resting unless remaining qty no longer matches the position, or the price is more than 2 ticks away and it has rested at least 5 minutes. If the take-profit signal clears, cancel the sell so the protective stop can be restored. Only stop-loss and resolution exits may cross the spread.
7. **No cancel/repost taker loop.** Entry orders are left resting unless the invalid-candidate, behind-bid, cap-breach, or halt/exit rules apply.

## Risk controls

- Prediction contracts only. Cash-only, no leverage, no shorting. To fade an outcome the bot buys `_NO.POLYMARKET`.
- Every order is tagged `mf1.<commit8>.<seq>`. `seq` is persisted in `STATE_PATH` (default `./state.json`) so restarts never collide.
- Single opening order ≤ 10% of equity (venue hard cap 25%) and ≤ 25% of 2-cent bid depth. Quantity floors at `min_qty` (5) and rounds down to `qty_increment`. A venue size rejection stores a smaller cap for that symbol and retries.
- Single contract ≤ 12% of equity (8% if `0.82 ≤ p < 0.90`). The single highest-ranked liquid in-window contract may go to 25% when its 2-cent bid depth is at least $20,000. Correlation cluster ≤ 30%. Target about 80% deployed and keep at least 15% cash.
- Target allocations are computed from held positions. Resting buys are subtracted only when deciding how much more to order.
- Held positions plus resting buy orders still count toward caps when checking over-exposure.
- At most 80 open orders (venue cap 200). A symbol may have at most one resting buy.
- Skip `close_only`, `tradable: false`, non-open resolution, 2-cent bid depth < $1,000, or spread > 0.04. Ask depth is ignored for entry filtering.
- Immediate exit on proposed/disputed resolution, a 4.5¢ drop from entry, or a 5.5¢ drop from peak. `close_only` alone is not an exit: hold the position and keep normal stop, take-profit, resolution, and protective-stop rules. Never open or add to a `close_only` or `tradable: false` instrument. After a stop-out, that symbol is not re-entered for the rest of the UTC day.
- Stop-loss and resolution exit sells stay resting while remaining qty matches and the price is still at or below `bestBid`. Replace only after the prior sell is no longer open. A 4xx refusal on an exit order is logged and the rest of the tick continues.
- For each held position worth at least $500, keep one resting GTC `stop` sell (`position_effect: close`) at the higher of `avgEntry - 0.045` and `peak - 0.055`. Replace it only when qty changes by more than 25% or the level moves by at least 1¢, and at most once per 5 minutes per symbol. Protective stops do not count as resting buys or block entries, and they are cancelled before any other exit on that symbol. A failed stop placement is logged and skipped for that symbol on that tick; stops are never permanently disabled. If a sell or stop on a symbol was cancelled this tick, the new stop waits until the next tick. After 3 consecutive stop failures, that symbol retries at most every 5 minutes.
- UTC-day equity drop of 2.5% halts new entries and tightens stops to 3.0¢.
- Resting buys are not cancelled just because a symbol is absent from this tick's new-order list. Cancel only if the symbol is not a valid candidate for 3 consecutive ticks, the order is more than 3 ticks behind `bestBid` for at least 2 ticks, held+resting exposure exceeds the cap by more than 10%, or a risk halt/exit is active. Never cancel the bind order (`client_order_id` starting with `mf1:`).
- Previously targeted symbols stay unless a replacement scores at least 30% higher.
- Every cancel is logged with its reason. Legacy `restStartedAt` values are ignored.
- Daily fee guard: persist a UTC-day baseline of `GET /v1/account` `fees_total`. If today's fees exceed $100, skip pair-lock entries for the rest of the day and log it once. Maker entries and all exits continue.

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
