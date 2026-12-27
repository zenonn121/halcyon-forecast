import { execFileSync } from "node:child_process";
import {
  COMMIT8_PATTERN,
  EXPOSURE_OVER_CAP_FRAC,
  HARD_ORDER_EQUITY_FRAC,
  INVALID_CANDIDATE_TICKS,
  MAX_OPEN_ORDERS,
  MIN_QTY_DEFAULT,
  ORDER_BID_DEPTH_FRAC,
  QTY_INCREMENT_DEFAULT,
  REQUOTE_BEHIND_TICKS,
  TAKE_PROFIT_HIT_BID,
  VENUE_ORDER_EQUITY_CAP,
  isBindClientOrderId,
} from "./config.js";
import { HttpError } from "./http.js";
import { liveVenue, type Venue } from "./venue.js";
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
  bidDepthNotional: number;
  minQty: number;
  qtyIncrement: number;
  symbolCapQty?: number;
}): number {
  const { price } = args;
  if (!(price > 0) || !(price < 1)) return 0;
  const caps = [
    args.targetNotional,
    args.equity * HARD_ORDER_EQUITY_FRAC,
    args.equity * VENUE_ORDER_EQUITY_CAP,
    args.bidDepthNotional * ORDER_BID_DEPTH_FRAC,
    args.cash,
  ];
  let notional = Math.min(...caps);
  if (args.symbolCapQty !== undefined && args.symbolCapQty > 0) {
    notional = Math.min(notional, args.symbolCapQty * price);
  }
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

export function buildStopOrder(args: {
  state: BotState;
  symbol: string;
  qty: number;
  stopPrice: number;
  tick: number;
  qtyIncrement: number;
}): OrderRequest {
  const seq = nextSeq(args.state);
  const client_order_id = formatClientOrderId(args.state.commit8, seq);
  const stop = clampPrice(args.stopPrice, args.tick);
  if (stop === null) {
    throw new Error(`stop price out of bounds: ${args.stopPrice}`);
  }
  return {
    client_order_id,
    symbol: args.symbol,
    asset_class: "prediction",
    side: "sell",
    type: "stop",
    time_in_force: "gtc",
    qty: formatQty(args.qty, args.qtyIncrement),
    stop_price: formatPrice(stop, args.tick),
    position_effect: "close",
  };
}

export function isProtectiveStopOrder(order: {
  side: string;
  type: string;
}): boolean {
  return order.side === "sell" && order.type === "stop";
}

export function ticksBehindBestBid(
  limit: number,
  bestBid: number | null,
  tick: number,
): number {
  if (bestBid === null || !(tick > 0)) return 0;
  return (bestBid - limit) / tick;
}

export function shouldCancelRestingBuy(args: {
  order: VenueOrder;
  invalidCandidateTicks: number;
  behindTicks: number;
  exposure: number;
  cap: number;
  haltOrExit: boolean;
}): boolean {
  if (isBindClientOrderId(args.order.client_order_id)) return false;
  if (args.order.side !== "buy") return false;
  if (args.haltOrExit) return true;
  if (args.invalidCandidateTicks >= INVALID_CANDIDATE_TICKS) return true;
  if (args.behindTicks >= REQUOTE_BEHIND_TICKS) return true;
  if (args.cap > 0 && args.exposure > args.cap * (1 + EXPOSURE_OVER_CAP_FRAC) + 1e-9) return true;
  return false;
}

export function shouldRequote(args: {
  order: VenueOrder;
  meta: RestingMeta | undefined;
  bestBid: number | null;
  tick: number;
  stillTargeted: boolean;
  makerPrice: number | null;
}): boolean {
  if (isBindClientOrderId(args.order.client_order_id)) return false;
  const limit = Number(args.order.limit_price ?? args.meta?.limitPrice ?? 0);
  const behind = ticksBehindBestBid(limit, args.bestBid, args.tick) > 3;
  return shouldCancelRestingBuy({
    order: args.order,
    invalidCandidateTicks: args.stillTargeted ? 0 : 3,
    behindTicks: behind ? 2 : 0,
    exposure: 0,
    cap: 1,
    haltOrExit: false,
  });
}

export function samePrice(a: number, b: number, tick: number): boolean {
  return Math.abs(a - b) <= tick / 2 + 1e-12;
}

export function remainingOpenSlots(openCount: number): number {
  return Math.max(0, MAX_OPEN_ORDERS - openCount);
}

export function parseSizeRejectMaxQty(error: unknown): number | null {
  if (!(error instanceof HttpError)) return null;
  try {
    const parsed = JSON.parse(error.body) as {
      details?: { max_qty?: string; reason?: string };
      message?: string;
    };
    const reason = parsed.details?.reason ?? "";
    const maxQty = Number(parsed.details?.max_qty);
    if (
      (reason === "volume_cap" || reason === "size_cap" || error.status === 422) &&
      Number.isFinite(maxQty) &&
      maxQty > 0
    ) {
      return maxQty;
    }
  } catch {
    return null;
  }
  return null;
}

export async function submitOrder(
  order: OrderRequest,
  dryRun: boolean,
  venue: Venue = liveVenue,
): Promise<VenueOrder | null> {
  if (order.asset_class !== "prediction") {
    throw new Error("refusing non-prediction order");
  }
  if (isBindClientOrderId(order.client_order_id)) {
    throw new Error("refusing to place a bind-style client_order_id");
  }
  if (dryRun) {
    console.log(`[dry-run] place ${JSON.stringify(order)}`);
    return null;
  }
  return venue.placeOrder(order);
}

export async function submitCancel(
  order: { id: string; client_order_id?: string },
  dryRun: boolean,
  venue: Venue = liveVenue,
): Promise<boolean> {
  if (isBindClientOrderId(order.client_order_id)) {
    console.log(`skip cancel of bind order ${order.id}`);
    return false;
  }
  if (dryRun) {
    console.log(`[dry-run] cancel ${order.id}`);
    return true;
  }
  try {
    await venue.cancelOrder(order.id);
    return true;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`cancel ${order.id} failed: ${detail}`);
    return false;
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

export function ladderBuyPrices(
  bestBid: number,
  bestAsk: number,
  tick: number,
  makerPrice: number,
): number[] {
  const prices: number[] = [];
  const top = clampPrice(makerPrice, tick);
  if (top !== null && top < bestAsk) prices.push(top);
  const atBid = clampPrice(bestBid, tick);
  if (atBid !== null && atBid < bestAsk && !prices.some((p) => samePrice(p, atBid, tick))) {
    prices.push(atBid);
  }
  const below = clampPrice(bestBid - tick, tick);
  if (below !== null && below < bestAsk && !prices.some((p) => samePrice(p, below, tick))) {
    prices.push(below);
  }
  return prices;
}
