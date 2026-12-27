import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  allocateCapital,
  bookIsLiquid,
  buildCandidates,
  detectPairLocks,
  evaluateExit,
  isInRaceWindow,
  isSecondaryEligible,
  makerEntryPrice,
  skipInstrument,
} from "../src/strategy.js";
import type {
  GammaMarket,
  Instrument,
  MarketInfo,
  OrderBook,
  Position,
} from "../src/types.js";

function book(partial: Partial<OrderBook> & Pick<OrderBook, "bestBid" | "bestAsk">): OrderBook {
  return {
    tokenId: "t",
    bids: partial.bestBid !== null ? [{ price: partial.bestBid, size: partial.bestBidSize ?? 500 }] : [],
    asks: partial.bestAsk !== null ? [{ price: partial.bestAsk, size: partial.bestAskSize ?? 500 }] : [],
    bestBidSize: 500,
    bestAskSize: 500,
    tickSize: 0.001,
    minOrderSize: 5,
    ...partial,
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

  it("builds only liquid in-window favourites", () => {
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
      books: new Map([["yes", book({ bestBid: 0.94, bestAsk: 0.943, bestBidSize: 800, bestAskSize: 800 })]]),
      tokenBySymbol: new Map([[inst.symbol, "yes"]]),
      slugBySymbol: new Map([[inst.symbol, "fav"]]),
      now: new Date("2026-12-27T00:00:00Z"),
      lastMids: {},
    });
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]?.inWindow, true);
    assert.ok((candidates[0]?.pMaker ?? 1) < 0.943);
  });
});

describe("liquidity gate", () => {
  it("requires touch depth of at least $200 and spread <= 0.04", () => {
    assert.equal(bookIsLiquid(book({ bestBid: 0.94, bestAsk: 0.95, bestBidSize: 300, bestAskSize: 300 })), true);
    assert.equal(bookIsLiquid(book({ bestBid: 0.94, bestAsk: 0.99, bestBidSize: 300, bestAskSize: 300 })), false);
    assert.equal(bookIsLiquid(book({ bestBid: 0.94, bestAsk: 0.95, bestBidSize: 10, bestAskSize: 10 })), false);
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

describe("tail-risk stops and close_only exits", () => {
  const position: Position = {
    symbol: "FAV_YES.POLYMARKET",
    asset_class: "prediction",
    qty: "100",
    avg_cost: "0.94",
    resolution_status: "open",
  };

  it("exits immediately when the market is close_only", () => {
    const signal = evaluateExit({
      position,
      instrument: instrument(position.symbol, { close_only: true }),
      book: book({ bestBid: 0.93, bestAsk: 0.94 }),
      track: { avgEntryPrice: 0.94, peakBid: 0.95, openedAt: "2026-12-27T00:00:00Z", lastBid: 0.93 },
      hoursToExpiry: 72,
      dayGuard: false,
    });
    assert.equal(signal?.reason, "close_only");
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
  it("never sizes a single add above the contract and cluster caps", () => {
    const mk = (symbol: string, clusterId: string, score: number) => ({
      instrument: instrument(symbol, { event_id: clusterId }),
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
      pMaker: 0.941,
      bestBid: 0.94,
      bestAsk: 0.943,
      spread: 0.003,
      tick: 0.001,
      touchDepthNotional: 800,
      rawYield: 0.06,
      score,
      clusterId,
      tokenId: "a",
    });

    const targets = allocateCapital({
      candidates: [
        mk("CUBA_A_YES.POLYMARKET", "cuba", 3),
        mk("CUBA_B_YES.POLYMARKET", "cuba", 2),
        mk("CUBA_C_YES.POLYMARKET", "cuba", 1),
      ],
      equity: 100_000,
      heldNotional: new Map(),
      heldClusterNotional: new Map(),
      shortDatedInventoryFrac: 0,
    });
    const clusterTotal = targets.reduce((s, t) => s + t.targetNotional, 0);
    assert.ok(clusterTotal <= 18_000 + 1e-6);
    for (const t of targets) {
      assert.ok(t.targetNotional <= 10_000 + 1e-6);
    }
  });
});
