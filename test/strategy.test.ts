import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  allocateCapital,
  bidDepthWithinCents,
  bookIsLiquid,
  buildCandidates,
  detectPairLocks,
  evaluateExit,
  isInRaceWindow,
  isSecondaryEligible,
  makerEntryPrice,
  protectiveStopLevel,
  scoreCandidate,
  shouldReplaceProtectiveStop,
  selectStickyCandidates,
  makerEntryNotionalCap,
  skipInstrument,
} from "../src/strategy.js";
import { takeProfitLimit } from "../src/execution.js";
import {
  emptyState,
  rollUtcDay,
  syncDailyFeeBaseline,
  todayFees,
} from "../src/state.js";
import { DAILY_FEE_GUARD_USD } from "../src/config.js";
import type {
  Candidate,
  GammaMarket,
  Instrument,
  MarketInfo,
  OrderBook,
  Position,
} from "../src/types.js";

function book(partial: Partial<OrderBook> & Pick<OrderBook, "bestBid" | "bestAsk">): OrderBook {
  const bestBid = partial.bestBid;
  const bestAsk = partial.bestAsk;
  const bestBidSize = partial.bestBidSize ?? 2500;
  const bestAskSize = partial.bestAskSize ?? 2500;
  return {
    tokenId: "t",
    bids:
      partial.bids ??
      (bestBid !== null ? [{ price: bestBid, size: bestBidSize }] : []),
    asks:
      partial.asks ??
      (bestAsk !== null ? [{ price: bestAsk, size: bestAskSize }] : []),
    bestBidSize,
    bestAskSize,
    tickSize: 0.001,
    minOrderSize: 5,
    ...partial,
    bestBid,
    bestAsk,
  };
}

function instrument(symbol: string, extra: Partial<Instrument> = {}): Instrument {
  return {
    symbol,
    asset_class: "prediction",
    name: symbol,
    status: "active",
    tradable: true,
    multiplier: "1",
    price_increment: "0.001",
    qty_increment: "0.01",
    min_qty: "5",
    close_only: false,
    event_id: extra.event_id ?? symbol,
    outcome_side: symbol.includes("_NO.") ? "no" : "yes",
    venue: "POLYMARKET",
    resolution_status: "open",
    settlement_style: "binary_cash",
    leverage_factor: "1",
    ...extra,
  };
}

function candidate(partial: Partial<Candidate> & Pick<Candidate, "instrument" | "score" | "clusterId" | "pMaker" | "bidDepthNotional">): Candidate {
  const symbol = partial.instrument.symbol;
  return {
    market: { symbol, question: symbol, outcome: "Yes" },
    gamma: {
      slug: symbol,
      question: symbol,
      endDate: "2027-01-01T00:00:00Z",
      clobTokenIds: ["a", "b"],
      outcomes: ["Yes", "No"],
      tickSize: 0.001,
      minOrderSize: 5,
      negRisk: false,
      active: true,
      closed: false,
    },
    book: book({ bestBid: 0.94, bestAsk: 0.943 }),
    question: symbol,
    endDate: new Date("2027-01-01T00:00:00Z"),
    hoursToExpiry: 100,
    daysToExpiry: 4,
    inWindow: true,
    secondary: false,
    bestBid: 0.94,
    bestAsk: 0.943,
    spread: 0.003,
    tick: 0.001,
    touchDepthNotional: partial.bidDepthNotional,
    rawYield: 0.06,
    tokenId: "a",
    ...partial,
  };
}

describe("maker pricing", () => {
  it("improves the bid by one tick when the spread is at least two ticks", () => {
    const px = makerEntryPrice(0.94, 0.943, 0.001);
    assert.equal(px, 0.941);
    assert.ok(px !== null && px < 0.943);
  });

  it("stays at bestBid when the spread is one tick so the order does not cross", () => {
    const px = makerEntryPrice(0.94, 0.941, 0.001);
    assert.equal(px, 0.94);
    assert.ok(px !== null && px < 0.941);
  });

  it("never posts at or through the ask", () => {
    const px = makerEntryPrice(0.95, 0.951, 0.001);
    assert.ok(px !== null && px < 0.951);
  });
});

describe("expiry filtering", () => {
  it("treats endDate on or before the race deadline as in-window", () => {
    assert.equal(isInRaceWindow(new Date("2027-01-01T04:59:00Z")), true);
    assert.equal(isInRaceWindow(new Date("2027-01-02T23:47:00Z")), true);
    assert.equal(isInRaceWindow(new Date("2027-01-03T00:00:00Z")), false);
  });

  it("allows a secondary sleeve only for high-p names within 14 days after the deadline", () => {
    assert.equal(isSecondaryEligible(new Date("2027-01-10T00:00:00Z"), 0.93), true);
    assert.equal(isSecondaryEligible(new Date("2027-01-10T00:00:00Z"), 0.85), false);
    assert.equal(isSecondaryEligible(new Date("2027-02-01T00:00:00Z"), 0.95), false);
  });

  it("skips close_only, untradable, and non-open contracts", () => {
    assert.equal(skipInstrument(instrument("AAA_YES.POLYMARKET", { close_only: true })), true);
    assert.equal(skipInstrument(instrument("AAA_YES.POLYMARKET", { tradable: false })), true);
    assert.equal(
      skipInstrument(instrument("AAA_YES.POLYMARKET", { resolution_status: "proposed" })),
      true,
    );
    assert.equal(skipInstrument(instrument("BTC-USD", { asset_class: "crypto" })), true);
    assert.equal(skipInstrument(instrument("AAA_YES.POLYMARKET")), false);
  });

  it("builds liquid in-window favourites including 0.99 prices", () => {
    const inst = instrument("FAV_YES.POLYMARKET");
    const markets = new Map<string, MarketInfo>([
      [inst.symbol, { symbol: inst.symbol, question: "Will FAV happen?", outcome: "Yes", url: "https://polymarket.com/market/fav" }],
    ]);
    const gamma: GammaMarket = {
      slug: "fav",
      question: "Will FAV happen?",
      endDate: "2027-01-01T00:00:00Z",
      clobTokenIds: ["yes", "no"],
      outcomes: ["Yes", "No"],
      tickSize: 0.001,
      minOrderSize: 5,
      negRisk: false,
      active: true,
      closed: false,
    };
    const candidates = buildCandidates({
      instruments: [inst],
      markets,
      gammaBySlug: new Map([["fav", gamma]]),
      books: new Map([["yes", book({ bestBid: 0.992, bestAsk: 0.995, bestBidSize: 2000, bestAskSize: 20 })]]),
      tokenBySymbol: new Map([[inst.symbol, "yes"]]),
      slugBySymbol: new Map([[inst.symbol, "fav"]]),
      now: new Date("2026-12-27T00:00:00Z"),
      lastMids: {},
    });
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]?.inWindow, true);
    assert.ok((candidates[0]?.pMaker ?? 0) >= 0.992);
    assert.ok((candidates[0]?.pMaker ?? 1) <= 0.9985);
  });
});

describe("liquidity gate", () => {
  it("uses 2-cent bid depth of at least $1000 and ignores thin asks", () => {
    const deepBidThinAsk = book({
      bestBid: 0.94,
      bestAsk: 0.95,
      bestBidSize: 2000,
      bestAskSize: 5,
      bids: [
        { price: 0.94, size: 800 },
        { price: 0.925, size: 800 },
      ],
    });
    assert.ok(bidDepthWithinCents(deepBidThinAsk) >= 1000);
    assert.equal(bookIsLiquid(deepBidThinAsk), true);
    assert.equal(
      bookIsLiquid(book({ bestBid: 0.94, bestAsk: 0.99, bestBidSize: 3000, bestAskSize: 3000 })),
      false,
    );
    assert.equal(
      bookIsLiquid(book({ bestBid: 0.94, bestAsk: 0.95, bestBidSize: 10, bestAskSize: 5000 })),
      false,
    );
  });
});

describe("ranking", () => {
  it("ranks higher carry-per-day above crowded 0.99 contracts", () => {
    const rich = scoreCandidate(0.94, 4, 5000, 0.003);
    const crowded = scoreCandidate(0.995, 4, 5000, 0.003);
    assert.ok(rich > crowded);
  });
});

describe("pair-lock arbitrage detection", () => {
  it("detects YES+NO asks that lock a profit after taker fees", () => {
    const opp = detectPairLocks({
      yesSymbol: "X_YES.POLYMARKET",
      noSymbol: "X_NO.POLYMARKET",
      yesBook: book({ bestBid: 0.46, bestAsk: 0.47, bestAskSize: 40, bestBidSize: 40 }),
      noBook: book({ bestBid: 0.47, bestAsk: 0.48, bestAskSize: 40, bestBidSize: 40 }),
      minQty: 5,
      qtyIncrement: 0.01,
    });
    assert.ok(opp);
    assert.ok(opp!.lockedCost / opp!.qty < 0.996);
    assert.equal(opp!.qty, 40);
  });

  it("rejects pairs whose locked cost is not cheap enough", () => {
    const opp = detectPairLocks({
      yesSymbol: "X_YES.POLYMARKET",
      noSymbol: "X_NO.POLYMARKET",
      yesBook: book({ bestBid: 0.5, bestAsk: 0.51, bestAskSize: 40 }),
      noBook: book({ bestBid: 0.5, bestAsk: 0.51, bestAskSize: 40 }),
      minQty: 5,
      qtyIncrement: 0.01,
    });
    assert.equal(opp, null);
  });
});

describe("tail-risk stops and close_only holds", () => {
  const position: Position = {
    symbol: "FAV_YES.POLYMARKET",
    asset_class: "prediction",
    qty: "100",
    avg_cost: "0.94",
    resolution_status: "open",
  };

  it("holds a close_only position unless a normal stop, take-profit, or resolution rule fires", () => {
    const held = evaluateExit({
      position,
      instrument: instrument(position.symbol, { close_only: true, tradable: false }),
      book: book({ bestBid: 0.93, bestAsk: 0.94 }),
      track: { avgEntryPrice: 0.94, peakBid: 0.95, openedAt: "2026-12-27T00:00:00Z", lastBid: 0.93 },
      hoursToExpiry: 72,
      dayGuard: false,
    });
    assert.equal(held, null);
    const stopped = evaluateExit({
      position,
      instrument: instrument(position.symbol, { close_only: true, tradable: false }),
      book: book({ bestBid: 0.89, bestAsk: 0.90 }),
      track: { avgEntryPrice: 0.94, peakBid: 0.95, openedAt: "2026-12-27T00:00:00Z", lastBid: 0.89 },
      hoursToExpiry: 72,
      dayGuard: false,
    });
    assert.equal(stopped?.reason, "drawdown_entry");
  });

  it("exits when resolution_status is no longer open", () => {
    const signal = evaluateExit({
      position: { ...position, resolution_status: "proposed" },
      instrument: instrument(position.symbol, { resolution_status: "proposed" }),
      book: book({ bestBid: 0.93, bestAsk: 0.94 }),
      track: { avgEntryPrice: 0.94, peakBid: 0.95, openedAt: "2026-12-27T00:00:00Z", lastBid: 0.93 },
      hoursToExpiry: 72,
      dayGuard: false,
    });
    assert.equal(signal?.reason, "resolution");
  });

  it("cuts a 4.5 cent drop from entry", () => {
    const signal = evaluateExit({
      position,
      instrument: instrument(position.symbol),
      book: book({ bestBid: 0.894, bestAsk: 0.9 }),
      track: { avgEntryPrice: 0.94, peakBid: 0.95, openedAt: "2026-12-27T00:00:00Z", lastBid: 0.894 },
      hoursToExpiry: 72,
      dayGuard: false,
    });
    assert.equal(signal?.reason, "drawdown_entry");
  });

  it("cuts a 5.5 cent drop from peak", () => {
    const signal = evaluateExit({
      position,
      instrument: instrument(position.symbol),
      book: book({ bestBid: 0.90, bestAsk: 0.91 }),
      track: { avgEntryPrice: 0.94, peakBid: 0.956, openedAt: "2026-12-27T00:00:00Z", lastBid: 0.9 },
      hoursToExpiry: 72,
      dayGuard: false,
    });
    assert.equal(signal?.reason, "drawdown_peak");
  });

  it("takes profit when bid >= 0.995 with more than 48h left", () => {
    const signal = evaluateExit({
      position,
      instrument: instrument(position.symbol),
      book: book({ bestBid: 0.995, bestAsk: 0.997 }),
      track: { avgEntryPrice: 0.94, peakBid: 0.995, openedAt: "2026-12-27T00:00:00Z", lastBid: 0.995 },
      hoursToExpiry: 72,
      dayGuard: false,
    });
    assert.equal(signal?.reason, "take_profit");
  });
});

describe("allocation caps", () => {
  it("gives the top deep in-window name up to 25% and keeps cluster exposure <= 30%", () => {
    const targets = allocateCapital({
      candidates: [
        candidate({
          instrument: instrument("TOP_YES.POLYMARKET", { event_id: "top" }),
          score: 9,
          clusterId: "top",
          pMaker: 0.941,
          bidDepthNotional: 25_000,
        }),
        candidate({
          instrument: instrument("CUBA_A_YES.POLYMARKET", { event_id: "cuba" }),
          score: 3,
          clusterId: "cuba",
          pMaker: 0.941,
          bidDepthNotional: 8_000,
        }),
        candidate({
          instrument: instrument("CUBA_B_YES.POLYMARKET", { event_id: "cuba" }),
          score: 2,
          clusterId: "cuba",
          pMaker: 0.941,
          bidDepthNotional: 8_000,
        }),
        candidate({
          instrument: instrument("CUBA_C_YES.POLYMARKET", { event_id: "cuba" }),
          score: 1,
          clusterId: "cuba",
          pMaker: 0.941,
          bidDepthNotional: 8_000,
        }),
      ],
      equity: 100_000,
      heldNotional: new Map(),
      heldClusterNotional: new Map(),
      shortDatedInventoryFrac: 0,
    });
    const top = targets.find((t) => t.symbol === "TOP_YES.POLYMARKET");
    assert.ok(top);
    assert.ok(top!.targetNotional <= 25_000 + 1e-6);
    assert.ok(top!.targetNotional > 12_000);
    const cubaTotal = targets
      .filter((t) => t.symbol.startsWith("CUBA_"))
      .reduce((s, t) => s + t.targetNotional, 0);
    assert.ok(cubaTotal <= 30_000 + 1e-6);
    const deployed = targets.reduce((s, t) => s + t.targetNotional, 0);
    assert.ok(deployed <= 80_000 + 1e-6);
  });

  it("sizes targets from held positions, not from a transient resting-buy snapshot", () => {
    const targets = allocateCapital({
      candidates: [
        candidate({
          instrument: instrument("HELD_YES.POLYMARKET"),
          score: 5,
          clusterId: "held",
          pMaker: 0.941,
          bidDepthNotional: 8_000,
        }),
      ],
      equity: 100_000,
      heldNotional: new Map([["HELD_YES.POLYMARKET", 11_000]]),
      heldClusterNotional: new Map([["held", 11_000]]),
      shortDatedInventoryFrac: 0,
    });
    assert.equal(targets.length, 1);
    assert.ok((targets[0]?.targetNotional ?? 0) <= 12_000 + 1e-6);
  });
});

describe("entry pricing", () => {
  it("prices maker entries strictly below bestAsk", () => {
    const wide = makerEntryPrice(0.94, 0.943, 0.001);
    assert.equal(wide, 0.941);
    assert.ok(wide !== null && wide < 0.943);
    const tight = makerEntryPrice(0.94, 0.941, 0.001);
    assert.equal(tight, 0.94);
    assert.ok(tight !== null && tight < 0.941);
  });

  it("caps maker size by remaining, 5% equity, 25% bid depth, and cash", () => {
    assert.equal(
      makerEntryNotionalCap({
        remaining: 12_000,
        equity: 100_000,
        bidDepthNotional: 8_000,
        cashLeft: 80_000,
      }),
      2_000,
    );
    assert.equal(
      makerEntryNotionalCap({
        remaining: 900,
        equity: 100_000,
        bidDepthNotional: 40_000,
        cashLeft: 80_000,
      }),
      900,
    );
  });
});

describe("take-profit pricing", () => {
  it("rests a maker sell at bestAsk - tick when that is above bestBid", () => {
    assert.equal(takeProfitLimit(0.995, 0.997, 0.001), 0.996);
  });

  it("rests at bestAsk when bestAsk - tick is not above bestBid", () => {
    assert.equal(takeProfitLimit(0.995, 0.996, 0.001), 0.996);
  });
});

describe("daily fee guard", () => {
  it("initializes a missing baseline to current fees_total and resets on day rollover", () => {
    const state = emptyState("abcd1234", "2026-12-27", 100_000);
    assert.equal(state.dayFeesBaseline, null);
    syncDailyFeeBaseline(state, 42);
    assert.equal(state.dayFeesBaseline, 42);
    assert.equal(todayFees(state, 142), 100);
    assert.equal(todayFees(state, 143) > DAILY_FEE_GUARD_USD, true);
    rollUtcDay(state, 100_000, new Date("2026-12-28T00:01:00Z"));
    assert.equal(state.dayFeesBaseline, null);
    assert.equal(state.feeGuardLogged, false);
    syncDailyFeeBaseline(state, 143);
    assert.equal(todayFees(state, 143), 0);
  });
});

describe("sticky targets", () => {
  it("keeps a previous target unless a replacement scores at least 30% higher", () => {
    const prev = candidate({
      instrument: instrument("OLD_YES.POLYMARKET"),
      score: 1,
      clusterId: "old",
      pMaker: 0.94,
      bidDepthNotional: 5000,
    });
    const mild = candidate({
      instrument: instrument("NEW_YES.POLYMARKET"),
      score: 1.2,
      clusterId: "new",
      pMaker: 0.94,
      bidDepthNotional: 5000,
    });
    const strong = candidate({
      instrument: instrument("HOT_YES.POLYMARKET"),
      score: 1.3,
      clusterId: "hot",
      pMaker: 0.94,
      bidDepthNotional: 5000,
    });
    const kept = selectStickyCandidates([prev, mild], { OLD_YES: 1, OLD_YES_POLYMARKET: 1, "OLD_YES.POLYMARKET": 1 });
    assert.equal(kept[0]?.instrument.symbol, "OLD_YES.POLYMARKET");
    const replaced = selectStickyCandidates([prev, strong], { "OLD_YES.POLYMARKET": 1 });
    assert.equal(replaced.some((c) => c.instrument.symbol === "HOT_YES.POLYMARKET"), true);
  });
});

describe("protective stops", () => {
  it("uses the higher of entry-4.5c and peak-5.5c, rounded to tick", () => {
    assert.equal(protectiveStopLevel(0.94, 0.96, 0.001), 0.905);
    assert.equal(protectiveStopLevel(0.94, 0.94, 0.001), 0.895);
  });

  it("replaces a stop only when qty changes by more than 25% or the level moves by 1 cent", () => {
    assert.equal(
      shouldReplaceProtectiveStop({
        existingQty: 100,
        existingStop: 0.895,
        nextQty: 120,
        nextStop: 0.895,
      }),
      false,
    );
    assert.equal(
      shouldReplaceProtectiveStop({
        existingQty: 100,
        existingStop: 0.895,
        nextQty: 130,
        nextStop: 0.895,
      }),
      true,
    );
    assert.equal(
      shouldReplaceProtectiveStop({
        existingQty: 100,
        existingStop: 0.895,
        nextQty: 100,
        nextStop: 0.905,
      }),
      true,
    );
  });
});
