import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractPolymarketSlug, normalizeBook, tokenIdForOutcome } from "../src/polymarketClient.js";
import type { GammaMarket } from "../src/types.js";

describe("polymarket helpers", () => {
  it("extracts slugs from venue URLs", () => {
    assert.equal(
      extractPolymarketSlug("https://polymarket.com/market/will-the-us-invade-cuba-in-2026"),
      "will-the-us-invade-cuba-in-2026",
    );
    assert.equal(
      extractPolymarketSlug("https://polymarket.com/event/foo/bar-market"),
      "bar-market",
    );
  });

  it("sorts CLOB books so best bid is highest and best ask is lowest", () => {
    const book = normalizeBook(
      {
        bids: [
          { price: "0.90", size: "10" },
          { price: "0.94", size: "20" },
        ],
        asks: [
          { price: "0.97", size: "11" },
          { price: "0.95", size: "12" },
        ],
        tick_size: "0.01",
        min_order_size: "5",
      },
      "tok",
    );
    assert.equal(book.bestBid, 0.94);
    assert.equal(book.bestAsk, 0.95);
    assert.equal(book.bestBidSize, 20);
    assert.equal(book.bestAskSize, 12);
  });

  it("maps YES/NO outcomes onto clob token ids", () => {
    const market: GammaMarket = {
      slug: "x",
      question: "x",
      endDate: "2027-01-01T00:00:00Z",
      clobTokenIds: ["yes-token", "no-token"],
      outcomes: ["Yes", "No"],
      tickSize: 0.01,
      minOrderSize: 5,
      negRisk: false,
      active: true,
      closed: false,
    };
    assert.equal(tokenIdForOutcome(market, "yes"), "yes-token");
    assert.equal(tokenIdForOutcome(market, "no"), "no-token");
  });
});
