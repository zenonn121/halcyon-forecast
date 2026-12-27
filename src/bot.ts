import {
  META_REFRESH_MS,
  POLL_INTERVAL_MS,
  STATE_PATH,
  TAKER_FALLBACK_HOURS,
  TAKER_FALLBACK_NET_YIELD,
  TAKER_FALLBACK_REQUOTE_CYCLES,
  TAKER_FALLBACK_SPREAD,
  parseArgs,
  predictedApiKey,
} from "./config.js";
import {
  buildLimitOrder,
  exitLimitPrice,
  instrumentMins,
  remainingOpenSlots,
  resolveCommit8,
  shouldRequote,
  sizeBuyQty,
  submitCancel,
  submitOrder,
  takeProfitLimit,
} from "./execution.js";
import {
  extractPolymarketSlug,
  fetchBooks,
  getGammaMarket,
  tokenIdForOutcome,
} from "./polymarketClient.js";
import {
  getAccount,
  getInstrument,
  listMarkets,
  listOpenOrders,
  listOpenPredictionInstruments,
  listPositions,
} from "./predictedClient.js";
import {
  dropClosedPositions,
  emptyState,
  forgetResting,
  loadState,
  rememberResting,
  rollUtcDay,
  saveState,
  upsertPositionTrack,
  utcDayStamp,
} from "./state.js";
import {
  allocateCapital,
  buildCandidates,
  clampPrice,
  detectPairLocks,
  evaluateExit,
  makerEntryPrice,
  netYieldAfterTakerFee,
  orderNotionalCap,
  pairKey,
  roundDownToIncrement,
  shouldHaltNewEntries,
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
  open: Instrument[],
  positions: Position[],
): Promise<Map<string, Instrument>> {
  const map = new Map(open.map((item) => [item.symbol, item]));
  for (const position of positions) {
    if (map.has(position.symbol)) continue;
    try {
      const inst = await getInstrument(position.symbol);
      if (inst) map.set(inst.symbol, inst);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      log(`instrument ${position.symbol} lookup failed: ${detail}`);
    }
  }
  return map;
}

async function refreshUniverseMeta(args: {
  instruments: Instrument[];
  nowMs: number;
  force: boolean;
}): Promise<{
  markets: Map<string, MarketInfo>;
  gammaBySlug: Map<string, GammaMarket>;
  slugBySymbol: Map<string, string>;
  tokenBySymbol: Map<string, string>;
}> {
  const marketsList = await listMarkets(args.instruments.map((i) => i.symbol));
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

  for (const slug of slugs) {
    const gamma = await getGammaMarket(slug, args.nowMs, args.force ? 0 : META_REFRESH_MS);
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

function heldNotionals(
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

async function cancelOrderAndForget(
  state: BotState,
  order: VenueOrder,
  dryRun: boolean,
  cancelledIds: Set<string>,
): Promise<void> {
  await submitCancel(order.id, dryRun);
  forgetResting(state, order.id);
  cancelledIds.add(order.id);
}

function liveOrders(orders: VenueOrder[], cancelledIds: Set<string>): VenueOrder[] {
  return orders.filter((order) => !cancelledIds.has(order.id));
}

export async function runTick(state: BotState, dryRun: boolean): Promise<void> {
  const now = new Date();
  const nowMs = now.getTime();
  const account = await getAccount();
  const equity = num(account.equity);
  const cash = num(account.cash);
  rollUtcDay(state, equity, now);
  if (shouldHaltNewEntries(state.dayStartEquity, equity)) {
    state.dayHalted = true;
  }

  const [openInstruments, positions, openOrders] = await Promise.all([
    listOpenPredictionInstruments(),
    listPositions(),
    listOpenOrders(),
  ]);

  const instrumentMap = await loadHeldInstruments(openInstruments, positions);
  const universe = [...instrumentMap.values()].filter((i) => i.asset_class === "prediction");

  const forceMeta = nowMs - state.lastMetaRefreshMs >= META_REFRESH_MS;
  const meta = await refreshUniverseMeta({
    instruments: universe,
    nowMs,
    force: forceMeta,
  });
  if (forceMeta) state.lastMetaRefreshMs = nowMs;

  const books = await fetchBooks([...meta.tokenBySymbol.values()]);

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

  const cancelledIds = new Set<string>();
  const liveOrderIds = new Set(openOrders.map((o) => o.id));
  for (const orderId of Object.keys(state.resting)) {
    if (orderId.startsWith("cycle:")) continue;
    if (!liveOrderIds.has(orderId)) forgetResting(state, orderId);
  }

  // 1. Tail-risk exits first.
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

    for (const order of openOrders) {
      if (order.symbol === position.symbol) {
        await cancelOrderAndForget(state, order, dryRun, cancelledIds);
      }
    }

    const mins = instrumentMins(instrument);
    const sellQty = roundDownToIncrement(qty, mins.qtyIncrement) || qty;
    let price: number | null = null;
    if (signal.reason === "take_profit") {
      price = takeProfitLimit(signal.bestBid, book?.bestAsk ?? null, mins.tick);
    } else {
      price = exitLimitPrice(signal.bestBid, mins.tick);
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
    const placed = await submitOrder(order, dryRun);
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

  // Refresh open orders after cancels/exits.
  let working = dryRun ? liveOrders(openOrders, cancelledIds) : await listOpenOrders();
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
  });
  for (const candidate of candidates) {
    state.lastMids[candidate.instrument.symbol] = (candidate.bestBid + candidate.bestAsk) / 2;
  }

  const held = heldNotionals(positions, books, meta.tokenBySymbol);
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

  const targets = allocateCapital({
    candidates,
    equity,
    heldNotional: held,
    heldClusterNotional: clusterHeld,
    shortDatedInventoryFrac: shortDatedFrac,
  });
  const targetBySymbol = new Map(targets.map((t) => [t.symbol, t]));

  // 2. Re-quote stale entry orders.
  for (const order of working) {
    if (order.side !== "buy") continue;
    if (exiting.has(order.symbol)) continue;
    const metaRest = state.resting[order.id];
    if (metaRest && metaRest.intent !== "entry") continue;
    const book = bookForSymbol(order.symbol, meta.tokenBySymbol, books);
    const inst = instrumentMap.get(order.symbol);
    const tick = instrumentMins(inst).tick;
    const stillTargeted = targetBySymbol.has(order.symbol);
    if (
      shouldRequote({
        order,
        meta: metaRest,
        bestBid: book?.bestBid ?? null,
        tick,
        stillTargeted,
        nowMs,
      })
    ) {
      log(`requote cancel ${order.symbol} ${order.id}`);
      await cancelOrderAndForget(state, order, dryRun, cancelledIds);
      const cycles = (metaRest?.requoteCycles ?? 0) + 1;
      state.resting[`cycle:${order.symbol}`] = {
        orderId: `cycle:${order.symbol}`,
        clientOrderId: order.client_order_id,
        symbol: order.symbol,
        limitPrice: Number(order.limit_price ?? 0),
        placedAt: now.toISOString(),
        requoteCycles: cycles,
        intent: "entry",
      };
    }
  }

  working = dryRun ? liveOrders(working, cancelledIds) : await listOpenOrders();
  slots = remainingOpenSlots(working.length);

  // 3. Pair-lock arbitrage.
  if (!state.dayHalted && slots >= 2) {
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
      if (pair.yes.close_only || pair.no.close_only) continue;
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
      const maxNotional = orderNotionalCap(equity, Math.min(yesBook.bestAsk! * yesBook.bestAskSize, noBook.bestAsk! * noBook.bestAskSize));
      let qty = Math.min(opp.qty, roundDownToIncrement(maxNotional / Math.max(opp.yesAsk, opp.noAsk), mins.qtyIncrement));
      const cost = qty * (opp.yesAsk + opp.noAsk);
      if (cost > cash || qty < mins.minQty) continue;
      const yesPx = clampPrice(opp.yesAsk, mins.tick);
      const noPx = clampPrice(opp.noAsk, instrumentMins(pair.no).tick);
      if (yesPx === null || noPx === null) continue;
      log(`pair-lock ${pair.yes.symbol}/${pair.no.symbol} qty=${qty} edge=${opp.edge.toFixed(4)}`);
      for (const leg of [
        { inst: pair.yes, px: yesPx, tick: mins.tick },
        { inst: pair.no, px: noPx, tick: instrumentMins(pair.no).tick },
      ]) {
        const order = buildLimitOrder({
          state,
          symbol: leg.inst.symbol,
          side: "buy",
          qty,
          price: leg.px,
          tick: leg.tick,
          qtyIncrement: mins.qtyIncrement,
          positionEffect: "open",
        });
        const placed = await submitOrder(order, dryRun);
        slots -= 1;
        if (placed) {
          rememberResting(state, {
            orderId: placed.id,
            clientOrderId: order.client_order_id,
            symbol: leg.inst.symbol,
            limitPrice: leg.px,
            placedAt: now.toISOString(),
            requoteCycles: 0,
            intent: "pair",
          });
        }
      }
    }
  }

  working = dryRun ? liveOrders(working, cancelledIds) : await listOpenOrders();
  slots = remainingOpenSlots(working.length);
  const openBuySymbols = new Set(working.filter((o) => o.side === "buy").map((o) => o.symbol));

  // 4. Maker-first entries, with a narrow taker fallback.
  if (!state.dayHalted) {
    let cashLeft = cash;
    for (const target of targets) {
      if (slots <= 0) break;
      const symbol = target.symbol;
      if (exiting.has(symbol) || openBuySymbols.has(symbol)) continue;
      const candidate = target.candidate;
      const heldNotional = held.get(symbol) ?? 0;
      const room = target.targetNotional - heldNotional;
      if (room <= 0) continue;
      const mins = instrumentMins(candidate.instrument);
      const touchCap = orderNotionalCap(equity, candidate.touchDepthNotional);
      const qty = sizeBuyQty({
        equity,
        cash: cashLeft,
        price: candidate.pMaker,
        targetNotional: Math.min(room, touchCap),
        touchDepthNotional: candidate.touchDepthNotional,
        minQty: mins.minQty,
        qtyIncrement: mins.qtyIncrement,
      });
      if (qty < mins.minQty) continue;

      const cycleMeta = state.resting[`cycle:${symbol}`];
      const allowTaker =
        candidate.inWindow &&
        candidate.hoursToExpiry < TAKER_FALLBACK_HOURS &&
        candidate.spread <= TAKER_FALLBACK_SPREAD + 1e-12 &&
        netYieldAfterTakerFee(candidate.bestAsk) >= TAKER_FALLBACK_NET_YIELD &&
        (cycleMeta?.requoteCycles ?? 0) >= TAKER_FALLBACK_REQUOTE_CYCLES;

      const price = allowTaker
        ? clampPrice(candidate.bestAsk, mins.tick)
        : makerEntryPrice(candidate.bestBid, candidate.bestAsk, mins.tick);
      if (price === null) continue;
      if (!allowTaker && !(price < candidate.bestAsk)) continue;

      const order = buildLimitOrder({
        state,
        symbol,
        side: "buy",
        qty,
        price,
        tick: mins.tick,
        qtyIncrement: mins.qtyIncrement,
        positionEffect: "open",
      });
      log(
        `${allowTaker ? "taker" : "maker"} buy ${symbol} qty=${order.qty} px=${order.limit_price} score=${candidate.score.toFixed(5)}`,
      );
      const placed = await submitOrder(order, dryRun);
      slots -= 1;
      cashLeft -= qty * price;
      openBuySymbols.add(symbol);
      if (placed) {
        rememberResting(state, {
          orderId: placed.id,
          clientOrderId: order.client_order_id,
          symbol,
          limitPrice: price,
          placedAt: now.toISOString(),
          requoteCycles: cycleMeta?.requoteCycles ?? 0,
          intent: "entry",
        });
      }
    }
  } else {
    log("UTC-day drawdown guard active: new entries halted");
  }

  saveState(state, STATE_PATH);
  log(
    `tick equity=${equity.toFixed(2)} cash=${cash.toFixed(2)} candidates=${candidates.length} targets=${targets.length} halted=${state.dayHalted}`,
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!predictedApiKey()) {
    throw new Error("Set PREDICTED_API_KEY before running the bot");
  }
  const commit8 = resolveCommit8();
  const loaded = loadState(STATE_PATH);
  const state =
    loaded ??
    emptyState(commit8, utcDayStamp(), 0);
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
