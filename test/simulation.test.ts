import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runTick } from "../src/bot.js";
import { emptyState } from "../src/state.js";
import type { Venue } from "../src/venue.js";
import type {
  Account,
  GammaMarket,
  Instrument,
  MarketInfo,
  OrderBook,
  OrderRequest,
  Position,
  VenueOrder,
} from "../src/types.js";

function instrument(symbol: string, eventId: string): Instrument {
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
    event_id: eventId,
    outcome_side: "yes",
    venue: "POLYMARKET",
    resolution_status: "open",
    settlement_style: "binary_cash",
    leverage_factor: "1",
  };
}

function book(tokenId: string, bid: number, ask: number): OrderBook {
  return {
    tokenId,
    bids: [
      { price: bid, size: 4000 },
      { price: bid - 0.01, size: 4000 },
    ],
    asks: [{ price: ask, size: 4000 }],
    bestBid: bid,
    bestAsk: ask,
    bestBidSize: 4000,
    bestAskSize: 4000,
    tickSize: 0.001,
    minOrderSize: 5,
  };
}

class FakeVenue implements Venue {
  cash = 100_000;
  equity = 100_000;
  instruments: Instrument[];
  markets: MarketInfo[];
  books = new Map<string, OrderBook>();
  gamma = new Map<string, GammaMarket>();
  orders: VenueOrder[] = [];
  positions: Position[] = [];
  cancels = 0;
  places = 0;
  private seq = 1;

  constructor() {
    this.instruments = [
      instrument("FAV_A_YES.POLYMARKET", "evt_a"),
      instrument("FAV_B_YES.POLYMARKET", "evt_b"),
      instrument("FAV_C_YES.POLYMARKET", "evt_c"),
    ];
    this.markets = this.instruments.map((inst) => ({
      symbol: inst.symbol,
      question: `Will ${inst.symbol} resolve yes?`,
      outcome: "Yes",
      url: `https://polymarket.com/market/${inst.symbol.toLowerCase()}`,
    }));
    for (const inst of this.instruments) {
      const slug = inst.symbol.toLowerCase();
      const token = `${slug}-yes`;
      this.gamma.set(slug, {
        slug,
        question: inst.name,
        endDate: "2027-01-01T00:00:00Z",
        clobTokenIds: [token, `${slug}-no`],
        outcomes: ["Yes", "No"],
        tickSize: 0.001,
        minOrderSize: 5,
        negRisk: false,
        active: true,
        closed: false,
      });
      this.books.set(token, book(token, 0.94, 0.943));
    }
  }

  async getAccount(): Promise<Account> {
    return {
      agent_id: "agt_test",
      cash: String(this.cash),
      equity: String(this.equity),
      buying_power: String(this.cash),
      long_market_value: "0",
      starting_cash: "100000",
      as_of: "2026-12-27T00:00:00Z",
    };
  }

  async listOpenPredictionInstruments(): Promise<Instrument[]> {
    return this.instruments;
  }

  async getInstrument(symbol: string): Promise<Instrument | null> {
    return this.instruments.find((item) => item.symbol === symbol) ?? null;
  }

  async listMarkets(symbols: string[]): Promise<MarketInfo[]> {
    return this.markets.filter((m) => symbols.includes(m.symbol));
  }

  async listPositions(): Promise<Position[]> {
    return this.positions;
  }

  async listOpenOrders(): Promise<VenueOrder[]> {
    return this.orders.filter((o) => o.status === "accepted" || o.status === "partially_filled");
  }

  async placeOrder(order: OrderRequest): Promise<VenueOrder> {
    this.places += 1;
    const placed: VenueOrder = {
      id: `ord_${this.seq++}`,
      client_order_id: order.client_order_id,
      symbol: order.symbol,
      asset_class: "prediction",
      side: order.side,
      type: order.type,
      time_in_force: "gtc",
      status: "accepted",
      qty: order.qty ?? "0",
      filled_qty: "0",
      accepted_at: "2026-12-27T00:00:00Z",
      updated_at: "2026-12-27T00:00:00Z",
    };
    if (order.limit_price) placed.limit_price = order.limit_price;
    if (order.stop_price) placed.stop_price = order.stop_price;
    this.orders.push(placed);
    return placed;
  }

  async cancelOrder(orderId: string): Promise<void> {
    const order = this.orders.find((item) => item.id === orderId);
    if (!order) return;
    order.status = "cancelled";
    this.cancels += 1;
  }

  async getGammaMarket(slug: string): Promise<GammaMarket | null> {
    return this.gamma.get(slug) ?? null;
  }

  async fetchBooks(tokenIds: string[]): Promise<Map<string, OrderBook>> {
    const out = new Map<string, OrderBook>();
    for (const tokenId of tokenIds) {
      const found = this.books.get(tokenId);
      if (found) out.set(tokenId, found);
    }
    return out;
  }

  restingBuyNotional(): number {
    return this.orders
      .filter((o) => o.side === "buy" && (o.status === "accepted" || o.status === "partially_filled"))
      .reduce((sum, o) => sum + Number(o.qty) * Number(o.limit_price ?? 0), 0);
  }
}

describe("multi-tick resting stability", () => {
  it("keeps resting buys across 10 unchanged ticks with zero cancels after the first tick", async () => {
    const dir = mkdtempSync(join(tmpdir(), "halcyon-sim-"));
    process.env.STATE_PATH = join(dir, "state.json");
    const venue = new FakeVenue();
    const state = emptyState("abcd1234", "2026-12-27", 100_000);
    const start = new Date("2026-12-27T08:00:00Z");

    await runTick(state, false, venue, start);
    const firstPlaces = venue.places;
    const firstCancels = venue.cancels;
    const firstExposure = venue.restingBuyNotional();
    assert.ok(firstPlaces > 0);
    assert.ok(firstExposure > 0);

    for (let i = 1; i <= 10; i += 1) {
      await runTick(state, false, venue, new Date(start.getTime() + i * 45_000));
    }

    assert.equal(venue.cancels, firstCancels);
    assert.equal(venue.places, firstPlaces);
    const laterExposure = venue.restingBuyNotional();
    assert.ok(Math.abs(laterExposure - firstExposure) < 1e-6);
    assert.ok(laterExposure <= 80_000 + 1e-6);
    const bySymbol = new Map<string, number>();
    for (const order of await venue.listOpenOrders()) {
      if (order.side !== "buy") continue;
      bySymbol.set(
        order.symbol,
        (bySymbol.get(order.symbol) ?? 0) + Number(order.qty) * Number(order.limit_price ?? 0),
      );
    }
    for (const notional of bySymbol.values()) {
      assert.ok(notional <= 25_000 * 1.1 + 1e-6);
    }
  });
});
