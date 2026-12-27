import {
  CASH_BUFFER_MIN,
  META_REFRESH_MS,
  POLL_INTERVAL_MS,
  PROTECTIVE_STOP_MIN_VALUE,
  STATE_PATH,
  ENTRY_COOLDOWN_MS,
  ENTRY_MIN_REMAINING_USD,
  DAILY_FEE_GUARD_USD,
  EXPOSURE_OVER_CAP_FRAC,
  INVALID_CANDIDATE_TICKS,
  REQUOTE_BEHIND_TICKS,
  REQUOTE_TICKS_BEHIND,
  STICKY_REPLACE_RATIO,
  STOP_FAIL_BACKOFF_AFTER,
  STOP_FAIL_BACKOFF_MS,
  STOP_REPLACE_COOLDOWN_MS,
  TAKE_PROFIT_REPLACE_MS,
  TAKE_PROFIT_REPLACE_TICKS,
  isBindClientOrderId,
  parseArgs,
  predictedApiKey,
} from "./config.js";
import {
  buildLimitOrder,
  buildStopOrder,
  exitLimitPrice,
  instrumentMins,
  isProtectiveStopOrder,
  parseSizeRejectMaxQty,
  remainingOpenSlots,
  resolveCommit8,
  shouldCancelRestingBuy,
  submitCancel,
  submitOrder,
  takeProfitLimit,
  ticksBehindBestBid,
} from "./execution.js";
import { HttpError } from "./http.js";
import { extractPolymarketSlug, tokenIdForOutcome } from "./polymarketClient.js";
import { liveVenue, type Venue } from "./venue.js";
import {
  dropClosedPositions,
  emptyState,
  forgetResting,
  isStoppedOutToday,
  loadState,
  markStoppedOut,
  rememberResting,
  rollUtcDay,
  saveState,
  syncDailyFeeBaseline,
  todayFees,
  upsertPositionTrack,
  utcDayStamp,
} from "./state.js";
import {
  allocateCapital,
  buildCandidates,
  clampPrice,
  contractCapFrac,
  detectPairLocks,
  evaluateExit,
  makerEntryNotionalCap,
  makerEntryPrice,
  orderNotionalCap,
  pairKey,
  protectiveStopLevel,
  roundDownToIncrement,
  selectStickyCandidates,
  shouldHaltNewEntries,
  shouldReplaceProtectiveStop,
} from "./strategy.js";
import type {
  BotState,
  Candidate,
  GammaMarket,
  Instrument,
  MarketInfo,
  OrderBook,
  Position,
  VenueOrder,
} from "./types.js";

function log(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`);
}

function num(value: string | undefined, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

async function loadHeldInstruments(
  venue: Venue,
  open: Instrument[],
  positions: Position[],
): Promise<Map<string, Instrument>> {
  const map = new Map(open.map((item) => [item.symbol, item]));
  for (const position of positions) {
    if (map.has(position.symbol)) continue;
    try {
      const inst = await venue.getInstrument(position.symbol);
      if (inst) map.set(inst.symbol, inst);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      log(`instrument ${position.symbol} lookup failed: ${detail}`);
    }
  }
  return map;
}

async function refreshUniverseMeta(args: {
  venue: Venue;
  instruments: Instrument[];
  nowMs: number;
  force: boolean;
}): Promise<{
  markets: Map<string, MarketInfo>;
  gammaBySlug: Map<string, GammaMarket>;
  slugBySymbol: Map<string, string>;
  tokenBySymbol: Map<string, string>;
}> {
  const marketsList = await args.venue.listMarkets(args.instruments.map((i) => i.symbol));
  const markets = new Map(marketsList.map((m) => [m.symbol, m]));
  const slugBySymbol = new Map<string, string>();
  const gammaBySlug = new Map<string, GammaMarket>();
  const tokenBySymbol = new Map<string, string>();

  const slugs = new Set<string>();
  for (const inst of args.instruments) {
    const market = markets.get(inst.symbol);
    const slug = extractPolymarketSlug(market?.url);
    if (!slug) continue;
    slugBySymbol.set(inst.symbol, slug);
    slugs.add(slug);
  }

  const missingMarketSymbols = args.instruments
    .filter((inst) => !markets.has(inst.symbol))
    .map((inst) => inst.symbol);
  if (missingMarketSymbols.length > 0) {
    const extra = await args.venue.listMarkets(missingMarketSymbols);
    for (const market of extra) markets.set(market.symbol, market);
    for (const inst of args.instruments) {
      if (slugBySymbol.has(inst.symbol)) continue;
      const market = markets.get(inst.symbol);
      const slug = extractPolymarketSlug(market?.url);
      if (!slug) continue;
      slugBySymbol.set(inst.symbol, slug);
      slugs.add(slug);
    }
  }

  for (const slug of slugs) {
    const gamma = await args.venue.getGammaMarket(slug, args.nowMs, args.force ? 0 : META_REFRESH_MS);
    if (gamma) gammaBySlug.set(slug, gamma);
  }

  for (const inst of args.instruments) {
    const slug = slugBySymbol.get(inst.symbol);
    if (!slug) continue;
    const gamma = gammaBySlug.get(slug);
    if (!gamma) continue;
    const market = markets.get(inst.symbol);
    const token = tokenIdForOutcome(gamma, inst.outcome_side, market?.outcome);
    if (token) tokenBySymbol.set(inst.symbol, token);
  }

  return { markets, gammaBySlug, slugBySymbol, tokenBySymbol };
}

function bookForSymbol(
  symbol: string,
  tokenBySymbol: Map<string, string>,
  books: Map<string, OrderBook>,
): OrderBook | undefined {
  const token = tokenBySymbol.get(symbol);
  if (!token) return undefined;
  return books.get(token);
}

export function heldPositionNotionals(
  positions: Position[],
  books: Map<string, OrderBook>,
  tokenBySymbol: Map<string, string>,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const position of positions) {
    const qty = num(position.qty);
    if (!(qty > 0)) continue;
    const book = bookForSymbol(position.symbol, tokenBySymbol, books);
    const mark = book?.bestBid ?? num(position.mark_price, num(position.avg_cost));
    out.set(position.symbol, qty * mark);
  }
  return out;
}

export function restingBuyNotionals(orders: VenueOrder[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const order of orders) {
    if (order.side !== "buy") continue;
    if (isBindClientOrderId(order.client_order_id)) continue;
    const qty = num(order.qty);
    const filled = num(order.filled_qty);
    const remaining = Math.max(0, qty - filled);
    if (!(remaining > 0)) continue;
    const px = num(order.limit_price);
    if (!(px > 0)) continue;
    out.set(order.symbol, (out.get(order.symbol) ?? 0) + remaining * px);
  }
  return out;
}

export function exposureNotionals(
  positions: Position[],
  orders: VenueOrder[],
  books: Map<string, OrderBook>,
  tokenBySymbol: Map<string, string>,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const position of positions) {
    const qty = num(position.qty);
    if (!(qty > 0)) continue;
    const book = bookForSymbol(position.symbol, tokenBySymbol, books);
    const mark = book?.bestBid ?? num(position.mark_price, num(position.avg_cost));
    out.set(position.symbol, (out.get(position.symbol) ?? 0) + qty * mark);
  }
  for (const order of orders) {
    if (order.side !== "buy") continue;
    if (isBindClientOrderId(order.client_order_id)) continue;
    const qty = num(order.qty);
    const filled = num(order.filled_qty);
    const remaining = Math.max(0, qty - filled);
    if (!(remaining > 0)) continue;
    const px = num(order.limit_price);
    if (!(px > 0)) continue;
    out.set(order.symbol, (out.get(order.symbol) ?? 0) + remaining * px);
  }
  return out;
}

async function cancelOrderAndForget(
  state: BotState,
  order: VenueOrder,
  dryRun: boolean,
  cancelledIds: Set<string>,
  venue: Venue,
  reason: string,
  cancelledSellSymbols?: Set<string>,
  cancelledStopSymbols?: Set<string>,
): Promise<void> {
  if (isBindClientOrderId(order.client_order_id)) {
    log(`refusing to cancel bind order ${order.id}`);
    return;
  }
  log(`cancel ${order.symbol} ${order.id} reason=${reason}`);
  const cancelled = await submitCancel(order, dryRun, venue);
  if (!cancelled) return;
  forgetResting(state, order.id);
  cancelledIds.add(order.id);
  if (order.side === "sell") cancelledSellSymbols?.add(order.symbol);
  if (isProtectiveStopOrder(order)) cancelledStopSymbols?.add(order.symbol);
}

function liveOrders(orders: VenueOrder[], cancelledIds: Set<string>): VenueOrder[] {
  return orders.filter((order) => !cancelledIds.has(order.id));
}

function remainingOrderQty(order: VenueOrder): number {
  return Math.max(0, num(order.qty) - num(order.filled_qty));
}

function isRestingTakeProfitSell(order: VenueOrder, state: BotState): boolean {
  if (order.side !== "sell" || order.type !== "limit") return false;
  if (isProtectiveStopOrder(order)) return false;
  const meta = state.resting[order.id];
  if (meta) return meta.intent === "take_profit";
  return true;
}

function isRestingHardExitSell(
  order: VenueOrder,
  state: BotState,
  untaggedCounts = false,
): boolean {
  if (order.side !== "sell" || order.type !== "limit") return false;
  if (isProtectiveStopOrder(order)) return false;
  const meta = state.resting[order.id];
  if (meta) return meta.intent === "exit";
  return untaggedCounts;
}

function isCloseableInstrument(instrument: Instrument | undefined): boolean {
  return instrument?.close_only === true || instrument?.tradable === false;
}

async function waitUntilOrdersClosed(
  venue: Venue,
  orderIds: string[],
  dryRun: boolean,
): Promise<boolean> {
  if (dryRun || orderIds.length === 0) return true;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const open = await venue.listOpenOrders();
    const stillOpen = open.some((order) => orderIds.includes(order.id));
    if (!stillOpen) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

async function submitExitOrder(
  order: ReturnType<typeof buildLimitOrder>,
  dryRun: boolean,
  venue: Venue,
): Promise<VenueOrder | null> {
  try {
    return await submitOrder(order, dryRun, venue);
  } catch (error) {
    if (error instanceof HttpError && error.status >= 400 && error.status < 500) {
      const detail = error instanceof Error ? error.message : String(error);
      log(`exit order refused ${order.symbol}: ${detail}`);
      return null;
    }
    throw error;
  }
}

function takeProfitRestedMs(order: VenueOrder, state: BotState, nowMs: number): number {
  const placed = Date.parse(state.resting[order.id]?.placedAt ?? order.accepted_at ?? "");
  return Number.isFinite(placed) ? Math.max(0, nowMs - placed) : 0;
}

async function placeBuyWithRetry(args: {
  state: BotState;
  symbol: string;
  qty: number;
  price: number;
  tick: number;
  qtyIncrement: number;
  minQty: number;
  dryRun: boolean;
  intent: "entry" | "pair";
  nowIso: string;
  venue: Venue;
}): Promise<VenueOrder | null> {
  let qty = args.qty;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (qty < args.minQty) return null;
    const order = buildLimitOrder({
      state: args.state,
      symbol: args.symbol,
      side: "buy",
      qty,
      price: args.price,
      tick: args.tick,
      qtyIncrement: args.qtyIncrement,
      positionEffect: "open",
    });
    try {
      const placed = await submitOrder(order, args.dryRun, args.venue);
      if (placed) {
        rememberResting(args.state, {
          orderId: placed.id,
          clientOrderId: order.client_order_id,
          symbol: args.symbol,
          limitPrice: args.price,
          placedAt: args.nowIso,
          requoteCycles: 0,
          intent: args.intent,
        });
      }
      if (!args.state.restStartedAt[args.symbol]) {
        args.state.restStartedAt[args.symbol] = args.nowIso;
      }
      return placed;
    } catch (error) {
      const maxQty = parseSizeRejectMaxQty(error);
      if (maxQty === null) {
        const detail = error instanceof Error ? error.message : String(error);
        log(`buy ${args.symbol} failed: ${detail}`);
        return null;
      }
      const reduced = roundDownToIncrement(Math.min(qty, maxQty), args.qtyIncrement);
      args.state.sizeCaps[args.symbol] = reduced;
      log(`size reject ${args.symbol}: retry qty ${reduced} (was ${qty})`);
      qty = reduced;
    }
  }
  return null;
}

export async function runTick(
  state: BotState,
  dryRun: boolean,
  venue: Venue = liveVenue,
  now = new Date(),
): Promise<void> {
  const nowMs = now.getTime();
  const account = await venue.getAccount();
  const equity = num(account.equity);
  const cash = num(account.cash);
  const feesTotal = num(account.fees_total);
  rollUtcDay(state, equity, now);
  syncDailyFeeBaseline(state, feesTotal);
  const feesToday = todayFees(state, feesTotal);
  const pairLocksBlocked = feesToday > DAILY_FEE_GUARD_USD;
  if (pairLocksBlocked && !state.feeGuardLogged) {
    log(
      `daily fee guard: today's fees ${feesToday.toFixed(2)} exceed $${DAILY_FEE_GUARD_USD}; skipping pair-lock entries`,
    );
    state.feeGuardLogged = true;
  }
  if (shouldHaltNewEntries(state.dayStartEquity, equity)) {
    state.dayHalted = true;
  }

  const [openInstruments, positions, openOrders] = await Promise.all([
    venue.listOpenPredictionInstruments(),
    venue.listPositions(),
    venue.listOpenOrders(),
  ]);

  const instrumentMap = await loadHeldInstruments(venue, openInstruments, positions);
  const universe = [...instrumentMap.values()].filter((i) => i.asset_class === "prediction");

  const forceMeta = nowMs - state.lastMetaRefreshMs >= META_REFRESH_MS;
  const meta = await refreshUniverseMeta({
    venue,
    instruments: universe,
    nowMs,
    force: forceMeta,
  });
  if (forceMeta) state.lastMetaRefreshMs = nowMs;

  const books = await venue.fetchBooks([...meta.tokenBySymbol.values()]);

  const openSymbols = new Set(
    positions.filter((p) => num(p.qty) > 0).map((p) => p.symbol),
  );
  dropClosedPositions(state, openSymbols);

  for (const position of positions) {
    const qty = num(position.qty);
    if (!(qty > 0)) continue;
    const book = bookForSymbol(position.symbol, meta.tokenBySymbol, books);
    upsertPositionTrack(
      state,
      position.symbol,
      num(position.avg_cost),
      book?.bestBid ?? (position.mark_price ? num(position.mark_price) : null),
      now.toISOString(),
    );
  }

  state.stopOrdersUnsupported = false;
  const cancelledIds = new Set<string>();
  const cancelledSellSymbols = new Set<string>();
  const cancelledStopSymbols = new Set<string>();
  const liveOrderIds = new Set(openOrders.map((o) => o.id));
  for (const orderId of Object.keys(state.resting)) {
    if (orderId.startsWith("cycle:")) continue;
    if (!liveOrderIds.has(orderId)) forgetResting(state, orderId);
  }

  const exiting = new Set<string>();
  for (const position of positions) {
    const qty = num(position.qty);
    if (!(qty > 0)) continue;
    const instrument = instrumentMap.get(position.symbol);
    const book = bookForSymbol(position.symbol, meta.tokenBySymbol, books);
    const slug = meta.slugBySymbol.get(position.symbol);
    const gamma = slug ? meta.gammaBySlug.get(slug) : undefined;
    const endMs = gamma?.endDate ? Date.parse(gamma.endDate) : NaN;
    const hoursToExpiry = Number.isFinite(endMs) ? (endMs - nowMs) / 3_600_000 : null;
    const signal = evaluateExit({
      position,
      instrument,
      book,
      track: state.positions[position.symbol],
      hoursToExpiry,
      dayGuard: state.dayHalted,
    });
    if (!signal) continue;
    exiting.add(position.symbol);
    if (
      signal.reason === "drawdown_entry" ||
      signal.reason === "drawdown_peak" ||
      signal.reason === "day_guard_stop"
    ) {
      markStoppedOut(state, position.symbol);
    }

    const symbolOrders = openOrders.filter((order) => order.symbol === position.symbol);
    for (const order of symbolOrders.filter((o) => isProtectiveStopOrder(o))) {
      await cancelOrderAndForget(state, order, dryRun, cancelledIds, venue, `exit:${signal.reason}:stop`, cancelledSellSymbols, cancelledStopSymbols);
      delete state.protectiveStops[position.symbol];
    }
    if (isCloseableInstrument(instrument) && cancelledStopSymbols.has(position.symbol)) {
      log(`exit ${position.symbol} deferred: protective stop cancelled this tick`);
      continue;
    }

    const mins = instrumentMins(instrument);
    const sellQty = roundDownToIncrement(qty, mins.qtyIncrement) || qty;
    let price: number | null = null;
    if (signal.reason === "take_profit") {
      price = takeProfitLimit(signal.bestBid, book?.bestAsk ?? null, mins.tick);
    } else {
      price = exitLimitPrice(signal.bestBid, mins.tick);
    }

    if (signal.reason === "take_profit") {
      for (const order of symbolOrders.filter(
        (o) => !isProtectiveStopOrder(o) && !isRestingTakeProfitSell(o, state),
      )) {
        await cancelOrderAndForget(state, order, dryRun, cancelledIds, venue, `exit:${signal.reason}`, cancelledSellSymbols, cancelledStopSymbols);
      }
      const restingTakeProfits = symbolOrders.filter(
        (o) => isRestingTakeProfitSell(o, state) && !cancelledIds.has(o.id),
      );
      const matching = restingTakeProfits.find(
        (o) => Math.abs(remainingOrderQty(o) - sellQty) <= mins.qtyIncrement + 1e-9,
      );
      if (matching && price !== null) {
        const restingPx = num(matching.limit_price);
        const ticksAway = mins.tick > 0 ? Math.abs(restingPx - price) / mins.tick : 0;
        const restedMs = takeProfitRestedMs(matching, state, nowMs);
        const replaceForPrice =
          ticksAway > TAKE_PROFIT_REPLACE_TICKS + 1e-12 && restedMs >= TAKE_PROFIT_REPLACE_MS;
        if (!replaceForPrice) {
          for (const extra of restingTakeProfits.filter((o) => o.id !== matching.id)) {
            await cancelOrderAndForget(state, extra, dryRun, cancelledIds, venue, "take_profit_duplicate", cancelledSellSymbols, cancelledStopSymbols);
          }
          if (!state.resting[matching.id]) {
            rememberResting(state, {
              orderId: matching.id,
              clientOrderId: matching.client_order_id,
              symbol: position.symbol,
              limitPrice: restingPx,
              placedAt: matching.accepted_at || now.toISOString(),
              requoteCycles: 0,
              intent: "take_profit",
            });
          }
          continue;
        }
      }
      for (const order of restingTakeProfits) {
        await cancelOrderAndForget(
          state,
          order,
          dryRun,
          cancelledIds,
          venue,
          matching ? "take_profit_replace" : "take_profit_qty",
          cancelledSellSymbols,
          cancelledStopSymbols,
        );
      }
    } else {
      for (const order of symbolOrders.filter(
        (o) => !isProtectiveStopOrder(o) && !isRestingHardExitSell(o, state, true),
      )) {
        await cancelOrderAndForget(state, order, dryRun, cancelledIds, venue, `exit:${signal.reason}`, cancelledSellSymbols, cancelledStopSymbols);
      }
      const restingExits = symbolOrders.filter(
        (o) => isRestingHardExitSell(o, state, true) && !cancelledIds.has(o.id),
      );
      const matching = restingExits.find((o) => {
        const qtyMatches = Math.abs(remainingOrderQty(o) - sellQty) <= mins.qtyIncrement + 1e-9;
        const px = num(o.limit_price);
        const stillMarketable = signal.bestBid > 0 && px <= signal.bestBid + 1e-12;
        return qtyMatches && stillMarketable;
      });
      if (matching) {
        for (const extra of restingExits.filter((o) => o.id !== matching.id)) {
          await cancelOrderAndForget(state, extra, dryRun, cancelledIds, venue, "exit_duplicate", cancelledSellSymbols, cancelledStopSymbols);
        }
        if (!state.resting[matching.id]) {
          rememberResting(state, {
            orderId: matching.id,
            clientOrderId: matching.client_order_id,
            symbol: position.symbol,
            limitPrice: num(matching.limit_price),
            placedAt: matching.accepted_at || now.toISOString(),
            requoteCycles: 0,
            intent: "exit",
          });
        }
        continue;
      }
      const cancelledExitIds: string[] = [];
      for (const order of restingExits) {
        await cancelOrderAndForget(
          state,
          order,
          dryRun,
          cancelledIds,
          venue,
          "exit_replace",
          cancelledSellSymbols,
          cancelledStopSymbols,
        );
        cancelledExitIds.push(order.id);
      }
      const closed = await waitUntilOrdersClosed(venue, cancelledExitIds, dryRun);
      if (!closed) {
        log(`exit ${position.symbol} replace deferred: prior sell still open`);
        continue;
      }
    }

    if (signal.reason === "take_profit") {
      const cancelledTpIds = symbolOrders
        .filter((o) => cancelledIds.has(o.id) && o.side === "sell")
        .map((o) => o.id);
      const closed = await waitUntilOrdersClosed(venue, cancelledTpIds, dryRun);
      if (!closed) {
        log(`exit ${position.symbol} take-profit replace deferred: prior sell still open`);
        continue;
      }
    }

    if (price === null || sellQty <= 0) {
      log(`exit ${position.symbol} skipped: no usable bid`);
      continue;
    }
    const order = buildLimitOrder({
      state,
      symbol: position.symbol,
      side: "sell",
      qty: sellQty,
      price,
      tick: mins.tick,
      qtyIncrement: mins.qtyIncrement,
      positionEffect: "close",
    });
    log(`exit ${position.symbol} reason=${signal.reason} qty=${order.qty} px=${order.limit_price}`);
    const placed = await submitExitOrder(order, dryRun, venue);
    if (placed) {
      rememberResting(state, {
        orderId: placed.id,
        clientOrderId: order.client_order_id,
        symbol: position.symbol,
        limitPrice: price,
        placedAt: now.toISOString(),
        requoteCycles: 0,
        intent: signal.reason === "take_profit" ? "take_profit" : "exit",
      });
    }
  }

  for (const order of openOrders) {
    if (cancelledIds.has(order.id)) continue;
    if (exiting.has(order.symbol)) continue;
    if (isRestingTakeProfitSell(order, state)) {
      await cancelOrderAndForget(state, order, dryRun, cancelledIds, venue, "take_profit_cleared", cancelledSellSymbols, cancelledStopSymbols);
      continue;
    }
    if (isRestingHardExitSell(order, state)) {
      await cancelOrderAndForget(state, order, dryRun, cancelledIds, venue, "exit_cleared", cancelledSellSymbols, cancelledStopSymbols);
    }
  }

  let working = dryRun ? liveOrders(openOrders, cancelledIds) : await venue.listOpenOrders();
  let slots = remainingOpenSlots(working.length);

  const candidates = buildCandidates({
    instruments: openInstruments,
    markets: meta.markets,
    gammaBySlug: meta.gammaBySlug,
    books,
    tokenBySymbol: meta.tokenBySymbol,
    slugBySymbol: meta.slugBySymbol,
    now,
    lastMids: state.lastMids,
  }).filter((c) => !isStoppedOutToday(state, c.instrument.symbol));
  for (const candidate of candidates) {
    state.lastMids[candidate.instrument.symbol] = (candidate.bestBid + candidate.bestAsk) / 2;
  }

  const held = heldPositionNotionals(positions, books, meta.tokenBySymbol);
  const resting = restingBuyNotionals(working);
  const clusterHeld = new Map<string, number>();
  const candidateBySymbol = new Map(candidates.map((c) => [c.instrument.symbol, c]));
  for (const [symbol, notional] of held) {
    const cluster = candidateBySymbol.get(symbol)?.clusterId ?? symbol;
    clusterHeld.set(cluster, (clusterHeld.get(cluster) ?? 0) + notional);
  }
  const shortDated = candidates
    .filter((c) => c.inWindow)
    .reduce((sum, c) => sum + (held.get(c.instrument.symbol) ?? 0), 0);
  const shortDatedFrac = equity > 0 ? shortDated / equity : 0;

  const sticky = selectStickyCandidates(candidates, state.targeted, STICKY_REPLACE_RATIO);
  const targets = allocateCapital({
    candidates: sticky,
    equity,
    heldNotional: held,
    heldClusterNotional: clusterHeld,
    shortDatedInventoryFrac: shortDatedFrac,
  });
  const targetBySymbol = new Map(targets.map((t) => [t.symbol, t]));
  state.targeted = {};
  for (const target of targets) {
    state.targeted[target.symbol] = target.candidate.score;
  }

  const candidateSymbols = new Set(candidates.map((c) => c.instrument.symbol));
  const symbolsWithBuys = new Set(
    working.filter((o) => o.side === "buy" && !isBindClientOrderId(o.client_order_id)).map((o) => o.symbol),
  );
  for (const symbol of symbolsWithBuys) {
    if (candidateSymbols.has(symbol) && !isStoppedOutToday(state, symbol)) {
      state.invalidCandidateTicks[symbol] = 0;
    } else {
      state.invalidCandidateTicks[symbol] = (state.invalidCandidateTicks[symbol] ?? 0) + 1;
    }
  }

  const topSymbol = sticky.find((c) => c.inWindow)?.instrument.symbol;
  for (const order of working) {
    if (order.side !== "buy") continue;
    if (isBindClientOrderId(order.client_order_id)) continue;
    const metaRest = state.resting[order.id];
    if (metaRest && metaRest.intent !== "entry" && metaRest.intent !== "pair") continue;
    const book = bookForSymbol(order.symbol, meta.tokenBySymbol, books);
    const inst = instrumentMap.get(order.symbol);
    const tick = instrumentMins(inst).tick;
    const limit = num(order.limit_price);
    const behind = ticksBehindBestBid(limit, book?.bestBid ?? null, tick) > REQUOTE_TICKS_BEHIND;
    if (behind) {
      state.behindTicks[order.id] = (state.behindTicks[order.id] ?? 0) + 1;
    } else {
      state.behindTicks[order.id] = 0;
    }
    const candidate = candidateBySymbol.get(order.symbol);
    const capFrac = candidate
      ? contractCapFrac(candidate.pMaker, {
          topRanked: order.symbol === topSymbol,
          bidDepthNotional: candidate.bidDepthNotional,
          inWindow: candidate.inWindow,
        })
      : 0;
    const cap = equity * capFrac;
    const exposure = (held.get(order.symbol) ?? 0) + (resting.get(order.symbol) ?? 0);
    const haltOrExit =
      state.dayHalted || exiting.has(order.symbol) || isStoppedOutToday(state, order.symbol);
    const invalidTicks = state.invalidCandidateTicks[order.symbol] ?? 0;
    const behindCount = state.behindTicks[order.id] ?? 0;
    if (
      shouldCancelRestingBuy({
        order,
        invalidCandidateTicks: invalidTicks,
        behindTicks: behindCount,
        exposure,
        cap: cap > 0 ? cap : equity,
        haltOrExit,
      })
    ) {
      const reason = haltOrExit
        ? "halt_or_exit"
        : invalidTicks >= INVALID_CANDIDATE_TICKS
          ? "invalid_candidate"
          : behindCount >= REQUOTE_BEHIND_TICKS
            ? "behind_bid"
            : "cap_breach";
      await cancelOrderAndForget(state, order, dryRun, cancelledIds, venue, reason, cancelledSellSymbols, cancelledStopSymbols);
      delete state.behindTicks[order.id];
    }
  }

  working = dryRun ? liveOrders(working, cancelledIds) : await venue.listOpenOrders();
  slots = remainingOpenSlots(working.length);

  const cashReserve = equity * CASH_BUFFER_MIN;
  let cashLeft = Math.max(0, cash - cashReserve);

  if (!state.dayHalted && !pairLocksBlocked && slots >= 2) {
    const byBase = new Map<string, { yes?: Instrument; no?: Instrument }>();
    for (const inst of openInstruments) {
      const key = pairKey(inst.symbol);
      if (!key) continue;
      const slot = byBase.get(key.base) ?? {};
      if (key.side === "YES") slot.yes = inst;
      else slot.no = inst;
      byBase.set(key.base, slot);
    }
    for (const pair of byBase.values()) {
      if (slots < 2 || state.dayHalted) break;
      if (!pair.yes || !pair.no) continue;
      if (isCloseableInstrument(pair.yes) || isCloseableInstrument(pair.no)) continue;
      if (isStoppedOutToday(state, pair.yes.symbol) || isStoppedOutToday(state, pair.no.symbol)) {
        continue;
      }
      const yesBook = bookForSymbol(pair.yes.symbol, meta.tokenBySymbol, books);
      const noBook = bookForSymbol(pair.no.symbol, meta.tokenBySymbol, books);
      if (!yesBook || !noBook) continue;
      const mins = instrumentMins(pair.yes);
      const opp = detectPairLocks({
        yesSymbol: pair.yes.symbol,
        noSymbol: pair.no.symbol,
        yesBook,
        noBook,
        minQty: mins.minQty,
        qtyIncrement: mins.qtyIncrement,
      });
      if (!opp) continue;
      const maxNotional = orderNotionalCap(
        equity,
        Math.min(yesBook.bestAskSize * opp.yesAsk, noBook.bestAskSize * opp.noAsk) * 4,
      );
      let qty = Math.min(
        opp.qty,
        roundDownToIncrement(maxNotional / Math.max(opp.yesAsk, opp.noAsk), mins.qtyIncrement),
      );
      const cost = qty * (opp.yesAsk + opp.noAsk);
      if (cost > cashLeft || qty < mins.minQty) continue;
      const yesPx = clampPrice(opp.yesAsk, mins.tick);
      const noPx = clampPrice(opp.noAsk, instrumentMins(pair.no).tick);
      if (yesPx === null || noPx === null) continue;
      log(`pair-lock ${pair.yes.symbol}/${pair.no.symbol} qty=${qty} edge=${opp.edge.toFixed(4)}`);
      for (const leg of [
        { inst: pair.yes, px: yesPx, tick: mins.tick },
        { inst: pair.no, px: noPx, tick: instrumentMins(pair.no).tick },
      ]) {
        await placeBuyWithRetry({
          state,
          symbol: leg.inst.symbol,
          qty,
          price: leg.px,
          tick: leg.tick,
          qtyIncrement: mins.qtyIncrement,
          minQty: mins.minQty,
          dryRun,
          intent: "pair",
          nowIso: now.toISOString(),
          venue,
        });
        slots -= 1;
      }
      cashLeft -= cost;
    }
  }

  working = dryRun ? liveOrders(working, cancelledIds) : await venue.listOpenOrders();
  slots = remainingOpenSlots(working.length);

  if (!state.dayHalted) {
    for (const target of targets) {
      if (slots <= 0) break;
      const symbol = target.symbol;
      if (exiting.has(symbol) || isStoppedOutToday(state, symbol)) continue;
      if (isCloseableInstrument(instrumentMap.get(symbol))) continue;
      const candidate = target.candidate;
      const restingNow = restingBuyNotionals(working);
      const heldNotional = held.get(symbol) ?? 0;
      const restingNotional = restingNow.get(symbol) ?? 0;
      const remaining = target.targetNotional - heldNotional - restingNotional;
      const hasRestingBuy = working.some(
        (o) => o.symbol === symbol && o.side === "buy" && !isBindClientOrderId(o.client_order_id),
      );
      if (remaining < ENTRY_MIN_REMAINING_USD || hasRestingBuy) continue;

      const lastBuy = Date.parse(state.lastBuyAt[symbol] ?? "");
      if (Number.isFinite(lastBuy) && nowMs - lastBuy < ENTRY_COOLDOWN_MS) continue;

      const mins = instrumentMins(candidate.instrument);
      const price = makerEntryPrice(candidate.bestBid, candidate.bestAsk, mins.tick);
      if (price === null || !(price < candidate.bestAsk)) continue;

      const notionalCap = makerEntryNotionalCap({
        remaining,
        equity,
        bidDepthNotional: candidate.bidDepthNotional,
        cashLeft,
      });
      let qty = roundDownToIncrement(notionalCap / price, mins.qtyIncrement);
      const rememberedCap = state.sizeCaps[symbol];
      if (rememberedCap !== undefined) qty = Math.min(qty, rememberedCap);
      if (qty < mins.minQty) continue;

      log(
        `maker buy ${symbol} qty=${qty} px=${price} remaining=${remaining.toFixed(2)}`,
      );
      const placed = await placeBuyWithRetry({
        state,
        symbol,
        qty,
        price,
        tick: mins.tick,
        qtyIncrement: mins.qtyIncrement,
        minQty: mins.minQty,
        dryRun,
        intent: "entry",
        nowIso: now.toISOString(),
        venue,
      });
      state.lastBuyAt[symbol] = now.toISOString();
      slots -= 1;
      cashLeft -= qty * price;
      if (placed) working.push(placed);
    }
  } else {
    log("UTC-day drawdown guard active: new entries halted");
  }

  working = dryRun ? liveOrders(working, cancelledIds) : await venue.listOpenOrders();
  await maintainProtectiveStops({
    state,
    positions,
    books,
    tokenBySymbol: meta.tokenBySymbol,
    instrumentMap,
    working,
    exiting,
    dryRun,
    cancelledIds,
    cancelledSellSymbols,
    cancelledStopSymbols,
    nowIso: now.toISOString(),
    venue,
  });

  saveState(state, process.env.STATE_PATH ?? STATE_PATH);
  log(
    `tick equity=${equity.toFixed(2)} cash=${cash.toFixed(2)} candidates=${candidates.length} targets=${targets.length} halted=${state.dayHalted}`,
  );
}

async function maintainProtectiveStops(args: {
  state: BotState;
  positions: Position[];
  books: Map<string, OrderBook>;
  tokenBySymbol: Map<string, string>;
  instrumentMap: Map<string, Instrument>;
  working: VenueOrder[];
  exiting: Set<string>;
  dryRun: boolean;
  cancelledIds: Set<string>;
  cancelledSellSymbols: Set<string>;
  cancelledStopSymbols: Set<string>;
  nowIso: string;
  venue: Venue;
}): Promise<void> {
  const held = new Set(
    args.positions.filter((p) => num(p.qty) > 0).map((p) => p.symbol),
  );
  for (const [symbol, track] of Object.entries(args.state.protectiveStops)) {
    if (held.has(symbol) && !args.exiting.has(symbol)) continue;
    const live = args.working.find((o) => o.id === track.orderId);
    if (live) {
      await cancelOrderAndForget(args.state, live, args.dryRun, args.cancelledIds, args.venue, "stop_orphan", args.cancelledSellSymbols, args.cancelledStopSymbols);
    }
    delete args.state.protectiveStops[symbol];
  }

  args.state.stopOrdersUnsupported = false;

  for (const position of args.positions) {
    const qty = num(position.qty);
    if (!(qty > 0) || args.exiting.has(position.symbol)) continue;
    if (args.cancelledSellSymbols.has(position.symbol) || args.cancelledStopSymbols.has(position.symbol)) {
      log(`protective stop ${position.symbol} deferred: sell or stop cancelled this tick`);
      continue;
    }
    const failCount = args.state.stopFailCount[position.symbol] ?? 0;
    const lastFail = Date.parse(args.state.stopFailAt[position.symbol] ?? "");
    if (
      failCount >= STOP_FAIL_BACKOFF_AFTER &&
      Number.isFinite(lastFail) &&
      Date.parse(args.nowIso) - lastFail < STOP_FAIL_BACKOFF_MS
    ) {
      log(`protective stop ${position.symbol} backing off after ${failCount} failures`);
      continue;
    }
    const book = bookForSymbol(position.symbol, args.tokenBySymbol, args.books);
    const mark = book?.bestBid ?? num(position.mark_price, num(position.avg_cost));
    const value = qty * mark;
    const existingLive = args.working.find(
      (o) =>
        o.symbol === position.symbol &&
        isProtectiveStopOrder(o) &&
        !args.cancelledIds.has(o.id),
    );
    if (value + 1e-9 < PROTECTIVE_STOP_MIN_VALUE) {
      if (existingLive) {
        await cancelOrderAndForget(args.state, existingLive, args.dryRun, args.cancelledIds, args.venue, "stop_below_min_value", args.cancelledSellSymbols, args.cancelledStopSymbols);
      }
      delete args.state.protectiveStops[position.symbol];
      continue;
    }

    const mins = instrumentMins(args.instrumentMap.get(position.symbol));
    const trackPos = args.state.positions[position.symbol];
    const avgEntry = trackPos?.avgEntryPrice ?? num(position.avg_cost);
    const peak = Math.max(trackPos?.peakBid ?? mark, mark, avgEntry);
    const stopPrice = protectiveStopLevel(avgEntry, peak, mins.tick);
    if (stopPrice === null) continue;
    const sellQty = roundDownToIncrement(qty, mins.qtyIncrement) || qty;

    if (existingLive) {
      const existingQty = num(existingLive.qty, args.state.protectiveStops[position.symbol]?.qty ?? 0);
      const existingStop = num(
        existingLive.stop_price,
        args.state.protectiveStops[position.symbol]?.stopPrice ?? 0,
      );
      const lastReplace = Date.parse(
        args.state.lastStopReplaceAt[position.symbol] ??
          args.state.protectiveStops[position.symbol]?.lastReplacedAt ??
          "",
      );
      const replaceCooling =
        Number.isFinite(lastReplace) &&
        Date.parse(args.nowIso) - lastReplace < STOP_REPLACE_COOLDOWN_MS;
      if (
        replaceCooling ||
        !shouldReplaceProtectiveStop({
          existingQty,
          existingStop,
          nextQty: sellQty,
          nextStop: stopPrice,
        })
      ) {
        const kept: {
          orderId: string;
          qty: number;
          stopPrice: number;
          lastReplacedAt?: string;
        } = {
          orderId: existingLive.id,
          qty: existingQty,
          stopPrice: existingStop,
        };
        const prevReplace = args.state.protectiveStops[position.symbol]?.lastReplacedAt;
        if (prevReplace) kept.lastReplacedAt = prevReplace;
        args.state.protectiveStops[position.symbol] = kept;
        continue;
      }
      await cancelOrderAndForget(
        args.state,
        existingLive,
        args.dryRun,
        args.cancelledIds,
        args.venue,
        "stop_replace",
        args.cancelledSellSymbols,
        args.cancelledStopSymbols,
      );
      delete args.state.protectiveStops[position.symbol];
      log(`protective stop ${position.symbol} replace deferred to next tick`);
      continue;
    }

    try {
      const order = buildStopOrder({
        state: args.state,
        symbol: position.symbol,
        qty: sellQty,
        stopPrice,
        tick: mins.tick,
        qtyIncrement: mins.qtyIncrement,
      });
      log(`protective stop ${position.symbol} qty=${order.qty} stop=${order.stop_price}`);
      const placed = await submitOrder(order, args.dryRun, args.venue);
      if (placed) {
        rememberResting(args.state, {
          orderId: placed.id,
          clientOrderId: order.client_order_id,
          symbol: position.symbol,
          limitPrice: stopPrice,
          placedAt: args.nowIso,
          requoteCycles: 0,
          intent: "stop",
        });
        args.state.lastStopReplaceAt[position.symbol] = args.nowIso;
        args.state.protectiveStops[position.symbol] = {
          orderId: placed.id,
          qty: sellQty,
          stopPrice,
          lastReplacedAt: args.nowIso,
        };
        delete args.state.stopFailCount[position.symbol];
        delete args.state.stopFailAt[position.symbol];
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const fails = (args.state.stopFailCount[position.symbol] ?? 0) + 1;
      args.state.stopFailCount[position.symbol] = fails;
      args.state.stopFailAt[position.symbol] = args.nowIso;
      log(`protective stop ${position.symbol} rejected; skipping this symbol this tick: ${detail}`);
    }
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!predictedApiKey()) {
    throw new Error("Set PREDICTED_API_KEY before running the bot");
  }
  const commit8 = resolveCommit8();
  const loaded = loadState(STATE_PATH);
  const state = loaded ?? emptyState(commit8, utcDayStamp(), 0);
  state.commit8 = commit8;
  saveState(state, STATE_PATH);

  log(
    `Halcyon Forecast start commit8=${commit8} dryRun=${args.dryRun} once=${args.once} poll=${POLL_INTERVAL_MS}ms`,
  );

  const loop = async () => {
    try {
      await runTick(state, args.dryRun);
    } catch (error) {
      const detail = error instanceof Error ? error.stack ?? error.message : String(error);
      console.error(`tick failed: ${detail}`);
    }
  };

  await loop();
  if (args.once) return;

  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    await loop();
  }
}

const isDirect =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("bot.ts") || process.argv[1].endsWith("bot.js"));

if (isDirect) {
  main().catch((error) => {
    const detail = error instanceof Error ? error.stack ?? error.message : String(error);
    console.error(detail);
    process.exit(1);
  });
}
