export const PREDICTED_BASE_URL =
  process.env.PREDICTED_BASE_URL ?? "https://api.predicted.gg";

export const GAMMA_BASE_URL =
  process.env.GAMMA_BASE_URL ?? "https://gamma-api.polymarket.com";

export const CLOB_BASE_URL =
  process.env.CLOB_BASE_URL ?? "https://clob.polymarket.com";

export const STATE_PATH = process.env.STATE_PATH ?? "./state.json";

export const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS ?? "45000");

export const RACE_DEADLINE_ISO = "2027-01-02T23:47:00Z";
export const RACE_DEADLINE_MS = Date.parse(RACE_DEADLINE_ISO);

export const META_REFRESH_MS = 15 * 60 * 1000;
export const HTTP_TIMEOUT_MS = 12_000;
export const HTTP_RETRIES = 4;

export const TAKER_FEE_RATE = 0.05;
export const MPPM_GAMMA = 10;
export const MPPM_PERIODS_PER_YEAR = 365;

export const MIN_QTY_DEFAULT = 5;
export const QTY_INCREMENT_DEFAULT = 0.01;
export const PRICE_INCREMENT_DEFAULT = 0.01;

export const MAX_OPEN_ORDERS = 30;
export const VENUE_OPEN_ORDER_CAP = 200;
export const VENUE_ORDER_EQUITY_CAP = 0.25;
export const MAX_ORDER_EQUITY_FRAC = 0.06;
export const HARD_ORDER_EQUITY_FRAC = 0.08;

export const SINGLE_CONTRACT_CAP = 0.1;
export const SINGLE_CONTRACT_CAP_LOW_P = 0.06;
export const LOW_P_THRESHOLD = 0.9;
export const CLUSTER_CAP = 0.18;
export const PORTFOLIO_TARGET_MIN = 0.65;
export const PORTFOLIO_TARGET_MAX = 0.8;
export const CASH_BUFFER_MIN = 0.2;
export const SECONDARY_SLEEVE_CAP = 0.15;

export const MIN_TOUCH_DEPTH_USD = 200;
export const MAX_SPREAD = 0.04;
export const P_MAKER_MIN = 0.82;
export const P_MAKER_MAX = 0.988;
export const SECONDARY_MIN_P = 0.9;
export const SECONDARY_MAX_DAYS_AFTER = 14;

export const REQUOTE_AGE_MS = 3 * 60 * 1000;
export const REQUOTE_TICKS_BEHIND = 2;
export const TAKER_FALLBACK_HOURS = 36;
export const TAKER_FALLBACK_SPREAD = 0.01;
export const TAKER_FALLBACK_NET_YIELD = 0.015;
export const TAKER_FALLBACK_REQUOTE_CYCLES = 2;

export const STOP_FROM_ENTRY = 0.045;
export const STOP_FROM_PEAK = 0.055;
export const DAY_DRAWDOWN_HALT = -0.025;
export const DAY_GUARD_STOP = 0.03;
export const TAKE_PROFIT_BID = 0.995;
export const TAKE_PROFIT_HIT_BID = 0.996;
export const TAKE_PROFIT_MIN_HOURS = 48;

export const PAIR_LOCK_MAX_COST = 0.996;

export const COMMIT8_PATTERN = /^[0-9a-f]{8}$/;
export const CLIENT_ORDER_ID_PATTERN = /^mf1\.[0-9a-f]{8}\.[1-9][0-9]*$/;

export const PREDICTION_SYMBOL_PATTERN =
  /^[A-Z0-9_]+_(YES|NO)\.POLYMARKET$/;

export function predictedApiKey(): string {
  const key = process.env.PREDICTED_API_KEY ?? process.env.CT_API_KEY ?? "";
  return key.trim();
}

export function parseArgs(argv: string[]): { dryRun: boolean; once: boolean } {
  return {
    dryRun: argv.includes("--dry-run"),
    once: argv.includes("--once"),
  };
}
