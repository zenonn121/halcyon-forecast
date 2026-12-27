import { execFileSync } from "node:child_process";
import {
  COMMIT8_PATTERN,
  HARD_ORDER_EQUITY_FRAC,
  MAX_OPEN_ORDERS,
  MIN_QTY_DEFAULT,
  QTY_INCREMENT_DEFAULT,
  REQUOTE_AGE_MS,
  REQUOTE_TICKS_BEHIND,
  TAKE_PROFIT_HIT_BID,
  VENUE_ORDER_EQUITY_CAP,
} from "./config.js";
import { cancelOrder, placeOrder } from "./predictedClient.js";
import {
  clampPrice,
  decimalPlaces,
  roundDownToIncrement,
} from "./strategy.js";
import { formatClientOrderId, nextSeq } from "./state.js";
import type {
  BotState,
  Instrument,
  OrderRequest,
  RestingMeta,
  Side,
  VenueOrder,
} from "./types.js";

export function resolveCommit8(envValue = process.env.COMMIT8): string {
  const fromEnv = (envValue ?? "").trim().toLowerCase();
  if (fromEnv) {
    if (!COMMIT8_PATTERN.test(fromEnv)) {
      throw new Error(`COMMIT8 must match /^[0-9a-f]{8}$/, got ${fromEnv}`);
    }
    return fromEnv;
  }
  try {
    const sha = execFileSync("git", ["rev-parse", "--short=8", "HEAD"], {
      encoding: "utf8",
    })
      .trim()
      .toLowerCase();
    if (!COMMIT8_PATTERN.test(sha)) {
      throw new Error(`git commit8 invalid: ${sha}`);
    }
    return sha;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`unable to resolve commit8: ${detail}`);
  }
}

export function formatQty(qty: number, increment: number): string {
  return qty.toFixed(decimalPlaces(increment));
}

export function formatPrice(price: number, tick: number): string {
  return price.toFixed(decimalPlaces(tick));
}

export function sizeBuyQty(args: {
  equity: number;
  cash: number;
  price: number;
  targetNotional: number;
  touchDepthNotional: number;
  minQty: number;
  qtyIncrement: number;
}): number {
  const { price } = args;
  if (!(price > 0) || !(price < 1)) return 0;
  const caps = [
    args.targetNotional,
    args.equity * HARD_ORDER_EQUITY_FRAC,
    args.equity * VENUE_ORDER_EQUITY_CAP,
    args.touchDepthNotional * 0.5,
    args.cash,
  ];
  const notional = Math.min(...caps);
  let qty = roundDownToIncrement(notional / price, args.qtyIncrement);
  if (qty < args.minQty) return 0;
  if (qty * price > args.cash + 1e-9) {
    qty = roundDownToIncrement(args.cash / price, args.qtyIncrement);
  }
  if (qty < args.minQty) return 0;
  return qty;
}

export function buildLimitOrder(args: {
  state: BotState;
  symbol: string;
  side: Side;
  qty: number;
  price: number;
  tick: number;
  qtyIncrement: number;
  positionEffect?: "open" | "close";
}): OrderRequest {
  const seq = nextSeq(args.state);
  const client_order_id = formatClientOrderId(args.state.commit8, seq);
  const limit = clampPrice(args.price, args.tick);
  if (limit === null) {
    throw new Error(`limit price out of bounds: ${args.price}`);
  }
  const order: OrderRequest = {
    client_order_id,
    symbol: args.symbol,
    asset_class: "prediction",
    side: args.side,
    type: "limit",
    time_in_force: "gtc",
    qty: formatQty(args.qty, args.qtyIncrement),
    limit_price: formatPrice(limit, args.tick),
  };
  if (args.positionEffect) {
    order.position_effect = args.positionEffect;
  }
  return order;
}

export function shouldRequote(args: {
  order: VenueOrder;
  meta: RestingMeta | undefined;
  bestBid: number | null;
  tick: number;
  stillTargeted: boolean;
  nowMs: number;
}): boolean {
  if (!args.stillTargeted) return true;
  const placedAt = Date.parse(args.meta?.placedAt ?? args.order.accepted_at);
  if (Number.isFinite(placedAt) && args.nowMs - placedAt > REQUOTE_AGE_MS) {
    return true;
  }
  const limit = Number(args.order.limit_price ?? args.meta?.limitPrice ?? 0);
  if (
    args.order.side === "buy" &&
    args.bestBid !== null &&
    limit + 1e-12 < args.bestBid - REQUOTE_TICKS_BEHIND * args.tick
  ) {
    return true;
  }
  return false;
}

export function remainingOpenSlots(openCount: number): number {
  return Math.max(0, MAX_OPEN_ORDERS - openCount);
}

export async function submitOrder(
  order: OrderRequest,
  dryRun: boolean,
): Promise<VenueOrder | null> {
  if (order.asset_class !== "prediction") {
    throw new Error("refusing non-prediction order");
  }
  if (dryRun) {
    console.log(`[dry-run] place ${JSON.stringify(order)}`);
    return null;
  }
  return placeOrder(order);
}

export async function submitCancel(
  orderId: string,
  dryRun: boolean,
): Promise<void> {
  if (dryRun) {
    console.log(`[dry-run] cancel ${orderId}`);
    return;
  }
  try {
    await cancelOrder(orderId);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`cancel ${orderId} failed: ${detail}`);
  }
}

export function instrumentMins(instrument: Instrument | undefined): {
  minQty: number;
  qtyIncrement: number;
  tick: number;
} {
  return {
    minQty: Number(instrument?.min_qty ?? MIN_QTY_DEFAULT) || MIN_QTY_DEFAULT,
    qtyIncrement:
      Number(instrument?.qty_increment ?? QTY_INCREMENT_DEFAULT) || QTY_INCREMENT_DEFAULT,
    tick: Number(instrument?.price_increment ?? 0.01) || 0.01,
  };
}

export function takeProfitLimit(bestBid: number, bestAsk: number | null, tick: number): number | null {
  if (bestBid + 1e-12 >= TAKE_PROFIT_HIT_BID) {
    return clampPrice(bestBid, tick);
  }
  if (bestAsk !== null) {
    const improved = clampPrice(bestAsk - tick, tick);
    if (improved !== null && improved > bestBid) return improved;
  }
  return clampPrice(bestBid, tick);
}

export function exitLimitPrice(bestBid: number, tick: number): number | null {
  return clampPrice(bestBid, tick);
}
