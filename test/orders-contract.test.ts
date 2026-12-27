import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sanitizeOrderRequest } from "../src/predictedClient.js";
import {
  ladderBuyPrices,
  parseSizeRejectMaxQty,
  shouldCancelRestingBuy,
  shouldRequote,
  sizeBuyQty,
  submitCancel,
  buildStopOrder,
  isProtectiveStopOrder,
} from "../src/execution.js";
import { emptyState } from "../src/state.js";
import { HttpError } from "../src/http.js";
import { exposureNotionals } from "../src/bot.js";
import type { OrderBook, Position, VenueOrder } from "../src/types.js";

describe("order contract", () => {
  it("keeps only known prediction order fields and exactly one of qty or notional", () => {
    const clean = sanitizeOrderRequest({
      client_order_id: "mf1.abcd1234.1",
      symbol: "FAV_YES.POLYMARKET",
      asset_class: "prediction",
      side: "buy",
      type: "limit",
      time_in_force: "gtc",
      qty: "10.00",
      limit_price: "0.941",
      position_effect: "open",
    });
    assert.deepEqual(Object.keys(clean).sort(), [
      "asset_class",
      "client_order_id",
      "limit_price",
      "position_effect",
      "qty",
      "side",
      "symbol",
      "time_in_force",
      "type",
    ]);
    assert.throws(() =>
      sanitizeOrderRequest({
        client_order_id: "mf1.abcd1234.2",
        symbol: "BTC-USD",
        asset_class: "prediction",
        side: "buy",
        type: "limit",
        time_in_force: "gtc",
        qty: "10",
      }),
    );
  });

  it("sizes up to 10% of equity and 25% of 2-cent bid depth without a 50% touch cap", () => {
    const qty = sizeBuyQty({
      equity: 100_000,
      cash: 100_000,
      price: 0.94,
      targetNotional: 50_000,
      bidDepthNotional: 40_000,
      minQty: 5,
      qtyIncrement: 0.01,
    });
    assert.ok(qty * 0.94 <= 10_000 + 1e-6);
    assert.ok(qty * 0.94 > 5_000);
    assert.ok(qty >= 5);
  });
});

describe("requote rules", () => {
  const order: VenueOrder = {
    id: "ord_1",
    client_order_id: "mf1.abcd1234.9",
    symbol: "FAV_YES.POLYMARKET",
    asset_class: "prediction",
    side: "buy",
    type: "limit",
    time_in_force: "gtc",
    status: "accepted",
    qty: "10",
    filled_qty: "0",
    limit_price: "0.940",
    accepted_at: "2026-12-27T00:00:00Z",
    updated_at: "2026-12-27T00:00:00Z",
  };

  it("does not cancel a still-at-bid order just because it is old", () => {
    assert.equal(
      shouldRequote({
        order,
        meta: {
          orderId: order.id,
          clientOrderId: order.client_order_id,
          symbol: order.symbol,
          limitPrice: 0.94,
          placedAt: "2026-12-26T00:00:00Z",
          requoteCycles: 0,
          intent: "entry",
        },
        bestBid: 0.94,
        tick: 0.001,
        stillTargeted: true,
        makerPrice: 0.941,
      }),
      false,
    );
  });

  it("does not cancel merely because the symbol is absent from this tick's target list", () => {
    assert.equal(
      shouldCancelRestingBuy({
        order,
        invalidCandidateTicks: 1,
        behindTicks: 0,
        exposure: 5_000,
        cap: 12_000,
        haltOrExit: false,
      }),
      false,
    );
  });

  it("cancels after 3 invalid-candidate ticks or 2 behind-bid ticks", () => {
    assert.equal(
      shouldCancelRestingBuy({
        order,
        invalidCandidateTicks: 3,
        behindTicks: 0,
        exposure: 5_000,
        cap: 12_000,
        haltOrExit: false,
      }),
      true,
    );
    assert.equal(
      shouldCancelRestingBuy({
        order,
        invalidCandidateTicks: 0,
        behindTicks: 2,
        exposure: 5_000,
        cap: 12_000,
        haltOrExit: false,
      }),
      true,
    );
  });

  it("never requotes the bind order", () => {
    assert.equal(
      shouldRequote({
        order: { ...order, client_order_id: "mf1:bindnonce", symbol: "BTC-USD" },
        meta: undefined,
        bestBid: 0.94,
        tick: 0.001,
        stillTargeted: false,
        makerPrice: 0.941,
      }),
      false,
    );
  });
});

describe("ladder and size reject", () => {
  it("builds bids at the maker price, best bid, and one tick below", () => {
    const prices = ladderBuyPrices(0.94, 0.943, 0.001, 0.941);
    assert.deepEqual(prices, [0.941, 0.94, 0.939]);
  });

  it("reads max_qty from a venue size rejection", () => {
    const err = new HttpError(
      422,
      JSON.stringify({ details: { reason: "volume_cap", max_qty: "12.5" } }),
      null,
    );
    assert.equal(parseSizeRejectMaxQty(err), 12.5);
  });

  it("refuses to cancel a bind order", async () => {
    const cancelled = await submitCancel(
      { id: "ord_bind", client_order_id: "mf1:bindnonce" },
      true,
    );
    assert.equal(cancelled, false);
  });
});

describe("protective stop orders", () => {
  it("builds a tagged GTC stop sell with position_effect close", () => {
    const state = emptyState("abcd1234", "2026-12-27", 100_000);
    const order = buildStopOrder({
      state,
      symbol: "FAV_YES.POLYMARKET",
      qty: 100,
      stopPrice: 0.895,
      tick: 0.001,
      qtyIncrement: 0.01,
    });
    assert.equal(order.type, "stop");
    assert.equal(order.side, "sell");
    assert.equal(order.asset_class, "prediction");
    assert.equal(order.time_in_force, "gtc");
    assert.equal(order.position_effect, "close");
    assert.equal(order.stop_price, "0.895");
    assert.match(order.client_order_id, /^mf1\.abcd1234\.[1-9][0-9]*$/);
    assert.equal(isProtectiveStopOrder(order), true);
  });
});

describe("exposure includes resting buys", () => {
  it("adds remaining resting buy notional to held positions", () => {
    const book: OrderBook = {
      tokenId: "yes",
      bids: [{ price: 0.94, size: 1000 }],
      asks: [{ price: 0.95, size: 1000 }],
      bestBid: 0.94,
      bestAsk: 0.95,
      bestBidSize: 1000,
      bestAskSize: 1000,
      tickSize: 0.001,
      minOrderSize: 5,
    };
    const positions: Position[] = [
      {
        symbol: "FAV_YES.POLYMARKET",
        asset_class: "prediction",
        qty: "100",
        avg_cost: "0.94",
      },
    ];
    const orders: VenueOrder[] = [
      {
        id: "ord_2",
        client_order_id: "mf1.abcd1234.3",
        symbol: "FAV_YES.POLYMARKET",
        asset_class: "prediction",
        side: "buy",
        type: "limit",
        time_in_force: "gtc",
        status: "accepted",
        qty: "50",
        filled_qty: "10",
        limit_price: "0.94",
        accepted_at: "2026-12-27T00:00:00Z",
        updated_at: "2026-12-27T00:00:00Z",
      },
    ];
    const exposure = exposureNotionals(
      positions,
      orders,
      new Map([["yes", book]]),
      new Map([["FAV_YES.POLYMARKET", "yes"]]),
    );
    assert.ok(Math.abs((exposure.get("FAV_YES.POLYMARKET") ?? 0) - (94 + 37.6)) < 1e-9);
  });

  it("does not count protective stop sells as resting buys", () => {
    const book: OrderBook = {
      tokenId: "yes",
      bids: [{ price: 0.94, size: 1000 }],
      asks: [{ price: 0.95, size: 1000 }],
      bestBid: 0.94,
      bestAsk: 0.95,
      bestBidSize: 1000,
      bestAskSize: 1000,
      tickSize: 0.001,
      minOrderSize: 5,
    };
    const exposure = exposureNotionals(
      [
        {
          symbol: "FAV_YES.POLYMARKET",
          asset_class: "prediction",
          qty: "100",
          avg_cost: "0.94",
        },
      ],
      [
        {
          id: "ord_stop",
          client_order_id: "mf1.abcd1234.8",
          symbol: "FAV_YES.POLYMARKET",
          asset_class: "prediction",
          side: "sell",
          type: "stop",
          time_in_force: "gtc",
          status: "accepted",
          qty: "100",
          filled_qty: "0",
          stop_price: "0.895",
          accepted_at: "2026-12-27T00:00:00Z",
          updated_at: "2026-12-27T00:00:00Z",
        },
      ],
      new Map([["yes", book]]),
      new Map([["FAV_YES.POLYMARKET", "yes"]]),
    );
    assert.equal(exposure.get("FAV_YES.POLYMARKET"), 94);
  });
});
