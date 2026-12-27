# Halcyon Forecast

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/zenonn121/halcyon-forecast/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/zenonn121/halcyon-forecast/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Halcyon Forecast is a live prediction-market trading bot for the make.fun bounty [predicted-predictions-week-01](https://make.fun/bounty/predicted-predictions-week-01). It trades binary YES/NO prediction contracts (`asset_class: prediction`) on [predicted.gg](https://predicted.gg) and is built to maximize annualized MPPM (γ = 10) across the UTC calendar-day splits of the seven-day race window.

The predicted.gg agent is bound to this entry by the signed receipt in `PREDICTED.json` (handle `halcyon-forecast`). The live bot runs outside the make.fun sandbox. API keys stay in the local environment and are never committed.

## License

MIT. See [LICENSE](LICENSE).
