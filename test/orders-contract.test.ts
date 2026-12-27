import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sanitizeOrderRequest } from "../src/predictedClient.js";
import { sizeBuyQty } from "../src/execution.js";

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

  it("caps opening size at 8% of equity and 50% of touch depth", () => {
    const qty = sizeBuyQty({
      equity: 100_000,
      cash: 100_000,
      price: 0.94,
      targetNotional: 50_000,
      touchDepthNotional: 10_000,
      minQty: 5,
      qtyIncrement: 0.01,
    });
    assert.ok(qty * 0.94 <= 5_000 + 1e-6);
    assert.ok(qty * 0.94 <= 8_000 + 1e-6);
    assert.ok(qty >= 5);
  });
});
