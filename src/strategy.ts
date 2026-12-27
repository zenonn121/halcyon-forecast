import {
  CLUSTER_CAP,
  DAY_DRAWDOWN_HALT,
  DAY_GUARD_STOP,
  LOW_P_THRESHOLD,
  MAX_ORDER_EQUITY_FRAC,
  MAX_SPREAD,
  MIN_TOUCH_DEPTH_USD,
  MPPM_GAMMA,
  MPPM_PERIODS_PER_YEAR,
  PAIR_LOCK_MAX_COST,
  P_MAKER_MAX,
  P_MAKER_MIN,
  PORTFOLIO_TARGET_MAX,
  RACE_DEADLINE_MS,
  SECONDARY_MAX_DAYS_AFTER,
  SECONDARY_MIN_P,
  SECONDARY_SLEEVE_CAP,
  SINGLE_CONTRACT_CAP,
  SINGLE_CONTRACT_CAP_LOW_P,
  STOP_FROM_ENTRY,
  STOP_FROM_PEAK,
  TAKE_PROFIT_BID,
  TAKE_PROFIT_MIN_HOURS,
  TAKER_FEE_RATE,
} from "./config.js";
import { clusterFromUniverse } from "./clustering.js";
import type {
  Candidate,
  ExitSignal,
  GammaMarket,
  Instrument,
  MarketInfo,
  OrderBook,
  PairLockOpportunity,
  Position,
  PositionTrack,
  TargetAllocation,
} from "./types.js";

export function takerFee(qty: number, price: number, rate = TAKER_FEE_RATE): number {
  if (!(qty > 0) || !(price > 0) || !(price < 1)) return 0;
  return rate * qty * price * (1 - price);
}

export function mppmGamma10(
  returns: number[],
  riskFree: number[] | number = 0,
): number {
  const T = returns.length;
  if (T === 0) return 0;
  let sum = 0;
  for (let t = 0; t < T; t += 1) {
    const r = returns[t] ?? 0;
    const rf = Array.isArray(riskFree) ? (riskFree[t] ?? 0) : riskFree;
    const gross = (1 + r) / (1 + rf);
    if (!(gross > 0)) return -100;
    sum += gross ** (1 - MPPM_GAMMA);
  }
  const mean = sum / T;
  if (!(mean > 0)) return -100;
  return (MPPM_PERIODS_PER_YEAR / (1 - MPPM_GAMMA)) * Math.log(mean);
}

export function roundDownToIncrement(value: number, increment: number): number {
  if (!(increment > 0) || !Number.isFinite(value)) return 0;
  const steps = Math.floor((value + 1e-12) / increment);
  return Number((steps * increment).toFixed(decimalPlaces(increment)));
}

export function roundToIncrement(value: number, increment: number): number {
  if (!(increment > 0) || !Number.isFinite(value)) return 0;
  const steps = Math.round(value / increment);
  return Number((steps * increment).toFixed(decimalPlaces(increment)));
}

export function decimalPlaces(increment: number): number {
  const text = increment.toString();
  const idx = text.indexOf(".");
  return idx === -1 ? 0 : text.length - idx - 1;
}

export function clampPrice(price: number, tick: number): number | null {
  const rounded = roundToIncrement(price, tick);
  if (!(rounded > 0) || !(rounded < 1)) return null;
  return rounded;
}

export function makerEntryPrice(
  bestBid: number,
  bestAsk: number,
  tick: number,
): number | null {
  if (!(bestBid > 0) || !(bestAsk > 0) || !(bestAsk < 1) || !(bestBid < bestAsk)) {
    return null;
  }
  const spread = bestAsk - bestBid;
  let raw = bestBid;
  if (spread + 1e-12 >= 2 * tick) {
    raw = bestBid + tick;
  }
  const priced = clampPrice(raw, tick);
  if (priced === null) return null;
  if (!(priced < bestAsk)) {
    const fallback = clampPrice(bestBid, tick);
    if (fallback === null || !(fallback < bestAsk)) return null;
    return fallback;
  }
  return priced;
}

export function probabilityConfidence(p: number): number {
  return p ** 4;
}

export function liquidityFactor(touchDepthNotional: number, spread: number): number {
  const depth = Math.min(1, touchDepthNotional / 1000);
  const tight = Math.max(0, 1 - spread / MAX_SPREAD);
  return Math.max(0.05, depth * tight);
}

export function hoursUntil(end: Date, now: Date): number {
  return (end.getTime() - now.getTime()) / 3_600_000;
}

export function parseEndDate(gamma: GammaMarket): Date | null {
  if (!gamma.endDate) return null;
  const ms = Date.parse(gamma.endDate);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms);
}

export function isInRaceWindow(end: Date): boolean {
  return end.getTime() <= RACE_DEADLINE_MS;
}

export function isSecondaryEligible(end: Date, pMaker: number): boolean {
  if (isInRaceWindow(end)) return false;
  if (pMaker < SECONDARY_MIN_P) return false;
  const maxMs = RACE_DEADLINE_MS + SECONDARY_MAX_DAYS_AFTER * 86_400_000;
  return end.getTime() <= maxMs;
}

export function skipInstrument(instrument: Instrument): boolean {
  if (instrument.asset_class !== "prediction") return true;
  if (instrument.close_only === true) return true;
  if (instrument.tradable === false) return true;
  if (instrument.resolution_status && instrument.resolution_status !== "open") return true;
  if (!instrument.symbol.endsWith(".POLYMARKET")) return true;
  return false;
}

export function bookIsLiquid(book: OrderBook): boolean {
  if (book.bestBid === null || book.bestAsk === null) return false;
  if (!(book.bestBid < book.bestAsk)) return false;
  const spread = book.bestAsk - book.bestBid;
  if (spread > MAX_SPREAD + 1e-12) return false;
  const touchDepth = Math.min(
    book.bestBid * book.bestBidSize,
    book.bestAsk * book.bestAskSize,
  );
  return touchDepth + 1e-9 >= MIN_TOUCH_DEPTH_USD;
}

export function scoreCandidate(pMaker: number, daysToExpiry: number, touchDepth: number, spread: number): number {
  const rawYield = (1 - pMaker) / pMaker;
  const days = Math.max(0.5, daysToExpiry);
  return (rawYield / days) * probabilityConfidence(pMaker) * liquidityFactor(touchDepth, spread);
}

export function contractCapFrac(pMaker: number): number {
  return pMaker < LOW_P_THRESHOLD ? SINGLE_CONTRACT_CAP_LOW_P : SINGLE_CONTRACT_CAP;
}

export function buildCandidates(args: {
  instruments: Instrument[];
  markets: Map<string, MarketInfo>;
  gammaBySlug: Map<string, GammaMarket>;
  books: Map<string, OrderBook>;
  tokenBySymbol: Map<string, string>;
  slugBySymbol: Map<string, string>;
  now: Date;
  lastMids: Record<string, number>;
}): Candidate[] {
  const clusters = clusterFromUniverse(args.instruments, args.markets);
  const out: Candidate[] = [];

  for (const instrument of args.instruments) {
    if (skipInstrument(instrument)) continue;
    const market = args.markets.get(instrument.symbol);
    if (!market) continue;
    const slug = args.slugBySymbol.get(instrument.symbol);
    if (!slug) continue;
    const gamma = args.gammaBySlug.get(slug);
    if (!gamma || gamma.closed || !gamma.active) continue;
    const tokenId = args.tokenBySymbol.get(instrument.symbol);
    if (!tokenId) continue;
    const book = args.books.get(tokenId);
    if (!book || !bookIsLiquid(book) || book.bestBid === null || book.bestAsk === null) {
      continue;
    }
    const endDate = parseEndDate(gamma);
    if (!endDate) continue;
    const tick = Number(instrument.price_increment) || book.tickSize;
    const pMaker = makerEntryPrice(book.bestBid, book.bestAsk, tick);
    if (pMaker === null) continue;

    const hoursToExpiry = hoursUntil(endDate, args.now);
    if (hoursToExpiry <= 0) continue;
    const daysToExpiry = Math.max(0.5, hoursToExpiry / 24);
    const inWindow = isInRaceWindow(endDate);
    const secondary = isSecondaryEligible(endDate, pMaker);
    if (!inWindow && !secondary) continue;

    if (pMaker < P_MAKER_MIN) continue;
    if (pMaker > P_MAKER_MAX) {
      const rawYield = (1 - pMaker) / pMaker;
      const annualized = rawYield * (365 / daysToExpiry);
      if (!(hoursToExpiry < 36 && annualized > 2)) continue;
    }

    if (secondary) {
      const mid = (book.bestBid + book.bestAsk) / 2;
      const prev = args.lastMids[instrument.symbol];
      const momentumOk = prev === undefined ? true : mid + 1e-12 >= prev;
      const tight = book.bestAsk - book.bestBid <= 0.02;
      if (!momentumOk || !tight) continue;
    }

    const spread = book.bestAsk - book.bestBid;
    const touchDepthNotional = Math.min(
      book.bestBid * book.bestBidSize,
      book.bestAsk * book.bestAskSize,
    );
    const score = scoreCandidate(pMaker, daysToExpiry, touchDepthNotional, spread);
    out.push({
      instrument,
      market,
      gamma,
      book,
      question: market.question,
      endDate,
      hoursToExpiry,
      daysToExpiry,
      inWindow,
      secondary,
      pMaker,
      bestBid: book.bestBid,
      bestAsk: book.bestAsk,
      spread,
      tick,
      touchDepthNotional,
      rawYield: (1 - pMaker) / pMaker,
      score,
      clusterId: clusters.get(instrument.symbol) ?? instrument.symbol,
      tokenId,
    });
  }

  out.sort((a, b) => b.score - a.score);
  return out;
}

export function allocateCapital(args: {
  candidates: Candidate[];
  equity: number;
  heldNotional: Map<string, number>;
  heldClusterNotional: Map<string, number>;
  shortDatedInventoryFrac: number;
}): TargetAllocation[] {
  const { equity } = args;
  if (!(equity > 0)) return [];

  const targets: TargetAllocation[] = [];
  const clusterUsed = new Map(args.heldClusterNotional);
  const contractUsed = new Map(args.heldNotional);
  let deployed = [...args.heldNotional.values()].reduce((a, b) => a + b, 0);
  let secondaryUsed = 0;
  for (const c of args.candidates) {
    if (c.secondary) {
      secondaryUsed += args.heldNotional.get(c.instrument.symbol) ?? 0;
    }
  }

  const portfolioCap = equity * PORTFOLIO_TARGET_MAX;
  const secondaryCap = equity * SECONDARY_SLEEVE_CAP;
  const shortDatedCapped = args.shortDatedInventoryFrac >= 0.5;

  for (const candidate of args.candidates) {
    if (deployed >= portfolioCap) break;
    if (candidate.secondary && (!shortDatedCapped || secondaryUsed >= secondaryCap)) {
      continue;
    }

    const symbol = candidate.instrument.symbol;
    const capFrac = contractCapFrac(candidate.pMaker);
    const current = contractUsed.get(symbol) ?? 0;
    const clusterCurrent = clusterUsed.get(candidate.clusterId) ?? 0;
    const contractRoom = equity * capFrac - current;
    const clusterRoom = equity * CLUSTER_CAP - clusterCurrent;
    const portfolioRoom = portfolioCap - deployed;
    const secondaryRoom = candidate.secondary ? secondaryCap - secondaryUsed : Number.POSITIVE_INFINITY;
    const scoreWeight = candidate.inWindow ? 1 : 0.6;
    const add = Math.min(
      equity * capFrac * scoreWeight,
      contractRoom,
      clusterRoom,
      portfolioRoom,
      secondaryRoom,
    );
    if (add < candidate.pMaker * 5) continue;
    const targetNotional = current + add;

    targets.push({
      symbol,
      targetNotional,
      candidate,
    });
    contractUsed.set(symbol, targetNotional);
    clusterUsed.set(candidate.clusterId, clusterCurrent + add);
    deployed += add;
    if (candidate.secondary) secondaryUsed += add;
  }

  return targets;
}

export function orderNotionalCap(equity: number, touchDepthNotional: number): number {
  return Math.min(equity * MAX_ORDER_EQUITY_FRAC, touchDepthNotional * 0.5);
}

export function detectPairLocks(args: {
  yesSymbol: string;
  noSymbol: string;
  yesBook: OrderBook;
  noBook: OrderBook;
  minQty: number;
  qtyIncrement: number;
}): PairLockOpportunity | null {
  const { yesBook, noBook } = args;
  if (yesBook.bestAsk === null || noBook.bestAsk === null) return null;
  const yesAsk = yesBook.bestAsk;
  const noAsk = noBook.bestAsk;
  const depthQty = Math.min(yesBook.bestAskSize, noBook.bestAskSize);
  const qty = roundDownToIncrement(depthQty, args.qtyIncrement);
  if (qty < args.minQty) return null;
  const yesFee = takerFee(qty, yesAsk);
  const noFee = takerFee(qty, noAsk);
  const lockedCost = qty * yesAsk + qty * noAsk + yesFee + noFee;
  const perShare = lockedCost / qty;
  if (!(perShare < PAIR_LOCK_MAX_COST)) return null;
  return {
    yesSymbol: args.yesSymbol,
    noSymbol: args.noSymbol,
    yesAsk,
    noAsk,
    qty,
    yesFee,
    noFee,
    lockedCost,
    edge: 1 - perShare,
  };
}

export function utcDayReturn(dayStartEquity: number, equity: number): number {
  if (!(dayStartEquity > 0)) return 0;
  return equity / dayStartEquity - 1;
}

export function shouldHaltNewEntries(dayStartEquity: number, equity: number): boolean {
  return utcDayReturn(dayStartEquity, equity) <= DAY_DRAWDOWN_HALT;
}

export function evaluateExit(args: {
  position: Position;
  instrument: Instrument | undefined;
  book: OrderBook | undefined;
  track: PositionTrack | undefined;
  hoursToExpiry: number | null;
  dayGuard: boolean;
}): ExitSignal | null {
  const qty = Number(args.position.qty);
  if (!(qty > 0)) return null;
  const symbol = args.position.symbol;
  const resolution =
    args.instrument?.resolution_status ?? args.position.resolution_status ?? "open";
  const bestBid = args.book?.bestBid ?? Number(args.position.mark_price ?? 0);
  if (!(bestBid > 0)) {
    if (resolution !== "open" || args.instrument?.close_only) {
      return { symbol, reason: resolution !== "open" ? "resolution" : "close_only", qty, bestBid: 0 };
    }
    return null;
  }

  if (resolution !== "open") {
    return { symbol, reason: "resolution", qty, bestBid };
  }
  if (args.instrument?.close_only === true) {
    return { symbol, reason: "close_only", qty, bestBid };
  }

  const entry = args.track?.avgEntryPrice ?? Number(args.position.avg_cost);
  const peak = Math.max(args.track?.peakBid ?? bestBid, bestBid);
  const entryStop = args.dayGuard ? DAY_GUARD_STOP : STOP_FROM_ENTRY;
  if (bestBid <= entry - entryStop + 1e-12) {
    return {
      symbol,
      reason: args.dayGuard ? "day_guard_stop" : "drawdown_entry",
      qty,
      bestBid,
    };
  }
  if (bestBid <= peak - STOP_FROM_PEAK + 1e-12) {
    return { symbol, reason: "drawdown_peak", qty, bestBid };
  }

  if (
    bestBid + 1e-12 >= TAKE_PROFIT_BID &&
    args.hoursToExpiry !== null &&
    args.hoursToExpiry > TAKE_PROFIT_MIN_HOURS
  ) {
    return { symbol, reason: "take_profit", qty, bestBid };
  }
  return null;
}

export function netYieldAfterTakerFee(ask: number): number {
  const feePerShare = TAKER_FEE_RATE * ask * (1 - ask);
  const cost = ask + feePerShare;
  if (!(cost > 0)) return 0;
  return (1 - cost) / cost;
}

export function pairKey(symbol: string): { base: string; side: "YES" | "NO" } | null {
  const match = /^(.*)_(YES|NO)\.POLYMARKET$/.exec(symbol);
  if (!match || !match[1] || !match[2]) return null;
  return { base: match[1], side: match[2] as "YES" | "NO" };
}
