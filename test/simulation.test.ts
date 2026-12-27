import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runTick } from "../src/bot.js";
import { HttpError } from "../src/http.js";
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
  feesTotal = 0;
  instruments: Instrument[];
  markets: MarketInfo[];
  books = new Map<string, OrderBook>();
  gamma = new Map<string, GammaMarket>();
  orders: VenueOrder[] = [];
  positions: Position[] = [];
  heldInstruments: Instrument[] = [];
  cancels = 0;
  places = 0;
  refuseNextExit = false;
  keepCancelledPending = false;
  refuseStopsFor = new Set<string>();
  pendingSellSymbols = new Set<string>();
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
      fees_total: String(this.feesTotal),
    };
  }

  async listOpenPredictionInstruments(): Promise<Instrument[]> {
    return this.instruments;
  }

  async getInstrument(symbol: string): Promise<Instrument | null> {
    return (
      this.instruments.find((item) => item.symbol === symbol) ??
      this.heldInstruments.find((item) => item.symbol === symbol) ??
      null
    );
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
    if (this.refuseNextExit && order.side === "sell" && order.type === "limit") {
      this.refuseNextExit = false;
      throw new HttpError(422, JSON.stringify({ error: "order_refused", details: { reason: "close_only" } }), null);
    }
    if (
      order.side === "sell" &&
      ((this.refuseStopsFor.has(order.symbol) && order.type === "stop") ||
        (this.keepCancelledPending && this.pendingSellSymbols.has(order.symbol)))
    ) {
      throw new HttpError(422, JSON.stringify({ error: "order_refused", details: { reason: "close_only" } }), null);
    }
    this.places += 1;
    const qty = Number(order.qty ?? 0);
    const limit = Number(order.limit_price ?? 0);
    const token = `${order.symbol.toLowerCase()}-yes`;
    const bookNow = this.books.get(token);
    const marketable =
      order.side === "buy" && bookNow?.bestAsk !== null && limit + 1e-12 >= (bookNow?.bestAsk ?? 1);
    const filled = marketable ? Math.max(0, Math.floor((qty / 2) * 100) / 100) : 0;
    const placed: VenueOrder = {
      id: `ord_${this.seq++}`,
      client_order_id: order.client_order_id,
      symbol: order.symbol,
      asset_class: "prediction",
      side: order.side,
      type: order.type,
      time_in_force: "gtc",
      status: filled > 0 && filled < qty ? "partially_filled" : "accepted",
      qty: order.qty ?? "0",
      filled_qty: String(filled),
      accepted_at: "2026-12-27T00:00:00Z",
      updated_at: "2026-12-27T00:00:00Z",
    };
    if (order.limit_price) placed.limit_price = order.limit_price;
    if (order.stop_price) placed.stop_price = order.stop_price;
    this.orders.push(placed);
    if (filled > 0) {
      const existing = this.positions.find((p) => p.symbol === order.symbol);
      const prevQty = existing ? Number(existing.qty) : 0;
      const nextQty = prevQty + filled;
      if (existing) {
        existing.qty = String(nextQty);
      } else {
        this.positions.push({
          symbol: order.symbol,
          asset_class: "prediction",
          qty: String(filled),
          avg_cost: String(limit),
        });
      }
      this.cash -= filled * limit;
    }
    return placed;
  }

  async cancelOrder(orderId: string): Promise<void> {
    const order = this.orders.find((item) => item.id === orderId);
    if (!order) return;
    order.status = "cancelled";
    this.cancels += 1;
    if (this.keepCancelledPending && order.side === "sell") {
      this.pendingSellSymbols.add(order.symbol);
    }
  }

  releasePending(): void {
    this.pendingSellSymbols.clear();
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
      .reduce((sum, o) => {
        const remaining = Math.max(0, Number(o.qty) - Number(o.filled_qty));
        return sum + remaining * Number(o.limit_price ?? 0);
      }, 0);
  }

  heldNotional(): number {
    return this.positions.reduce((sum, p) => sum + Number(p.qty) * 0.94, 0);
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
    for (const order of await venue.listOpenOrders()) {
      if (order.side !== "buy") continue;
      assert.ok(Number(order.limit_price) < 0.943);
    }

    for (let i = 1; i <= 20; i += 1) {
      await runTick(state, false, venue, new Date(start.getTime() + i * 45_000));
    }

    assert.equal(venue.cancels, firstCancels);
    assert.equal(venue.places, firstPlaces);
    const laterExposure = venue.restingBuyNotional() + venue.heldNotional();
    assert.ok(laterExposure <= 80_000 + 1e-6);
    assert.ok(venue.restingBuyNotional() > 0);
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

function pairInstrument(symbol: string, side: "yes" | "no"): Instrument {
  return {
    ...instrument(symbol, "evt_lock"),
    outcome_side: side,
  };
}

class PairVenue extends FakeVenue {
  constructor() {
    super();
    this.instruments = [
      pairInstrument("LOCK_YES.POLYMARKET", "yes"),
      pairInstrument("LOCK_NO.POLYMARKET", "no"),
    ];
    this.markets = this.instruments.map((inst) => ({
      symbol: inst.symbol,
      question: "Will lock resolve yes?",
      outcome: inst.outcome_side === "no" ? "No" : "Yes",
      url: "https://polymarket.com/market/lock-market",
    }));
    this.gamma.clear();
    this.books.clear();
    this.gamma.set("lock-market", {
      slug: "lock-market",
      question: "Will lock resolve yes?",
      endDate: "2027-01-01T00:00:00Z",
      clobTokenIds: ["lock-yes", "lock-no"],
      outcomes: ["Yes", "No"],
      tickSize: 0.001,
      minOrderSize: 5,
      negRisk: false,
      active: true,
      closed: false,
    });
    this.books.set("lock-yes", book("lock-yes", 0.47, 0.48));
    this.books.set("lock-no", book("lock-no", 0.47, 0.48));
  }
}

describe("daily fee guard", () => {
  it("skips pair-lock entries after today's fees exceed $100 and still allows maker entries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "halcyon-fee-"));
    process.env.STATE_PATH = join(dir, "state.json");
    const venue = new PairVenue();
    const state = emptyState("abcd1234", "2026-12-27", 100_000);
    const start = new Date("2026-12-27T08:00:00Z");

    await runTick(state, false, venue, start);
    const pairPlaces = venue.places;
    assert.ok(pairPlaces >= 2);
    assert.equal(state.dayFeesBaseline, 0);

    for (const order of [...venue.orders]) {
      if (order.side === "buy") await venue.cancelOrder(order.id);
    }
    venue.feesTotal = 101;
    const placesBeforeGuard = venue.places;
    await runTick(state, false, venue, new Date(start.getTime() + 45_000));
    assert.equal(venue.places, placesBeforeGuard);
    assert.equal(state.feeGuardLogged, true);

    const makerVenue = new FakeVenue();
    const makerState = emptyState("abcd1234", "2026-12-27", 100_000);
    makerVenue.feesTotal = 0;
    await runTick(makerState, false, makerVenue, start);
    assert.ok(makerVenue.places > 0);
    for (const order of [...makerVenue.orders]) {
      if (order.side === "buy") await makerVenue.cancelOrder(order.id);
    }
    makerVenue.feesTotal = 150;
    const makerPlacesBefore = makerVenue.places;
    await runTick(makerState, false, makerVenue, new Date(start.getTime() + 3 * 60_000 + 1_000));
    assert.ok(makerVenue.places > makerPlacesBefore);
    assert.equal(makerState.feeGuardLogged, true);
    for (const order of await makerVenue.listOpenOrders()) {
      if (order.side !== "buy") continue;
      assert.ok(Number(order.limit_price) < 0.943);
    }
  });
});

describe("take-profit resting", () => {
  it("places a take-profit sell once and leaves it resting across later ticks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "halcyon-tp-"));
    process.env.STATE_PATH = join(dir, "state.json");
    const venue = new FakeVenue();
    const symbol = "FAV_A_YES.POLYMARKET";
    venue.instruments = venue.instruments.filter((item) => item.symbol === symbol);
    venue.markets = venue.markets.filter((item) => item.symbol === symbol);
    const token = `${symbol.toLowerCase()}-yes`;
    venue.books.set(token, book(token, 0.995, 0.997));
    venue.positions = [
      {
        symbol,
        asset_class: "prediction",
        qty: "5000",
        avg_cost: "0.95",
      },
    ];
    const state = emptyState("abcd1234", "2026-12-27", 100_000);
    const start = new Date("2026-12-27T08:00:00Z");

    await runTick(state, false, venue, start);
    const sells = (await venue.listOpenOrders()).filter((o) => o.side === "sell" && o.type === "limit");
    assert.equal(sells.length, 1);
    assert.equal(Number(sells[0]?.limit_price), 0.996);
    const firstPlaces = venue.places;
    const firstCancels = venue.cancels;
    const sellId = sells[0]?.id;
    state.resting = {};

    for (let i = 1; i <= 5; i += 1) {
      await runTick(state, false, venue, new Date(start.getTime() + i * 45_000));
    }

    const laterSells = (await venue.listOpenOrders()).filter((o) => o.side === "sell" && o.type === "limit");
    assert.equal(laterSells.length, 1);
    assert.equal(laterSells[0]?.id, sellId);
    assert.equal(venue.places, firstPlaces);
    assert.equal(venue.cancels, firstCancels);
  });
});

function holdOnly(
  venue: FakeVenue,
  symbol: string,
  patch: Partial<Instrument>,
): void {
  const inst = venue.instruments.find((item) => item.symbol === symbol);
  if (!inst) throw new Error(`missing ${symbol}`);
  venue.instruments = venue.instruments.filter((item) => item.symbol !== symbol);
  venue.heldInstruments = [{ ...inst, ...patch }];
}

describe("close_only holds and hard exits", () => {
  it("holds a close_only position, keeps its book and protective stop, and does not add", async () => {
    const dir = mkdtempSync(join(tmpdir(), "halcyon-close-"));
    process.env.STATE_PATH = join(dir, "state.json");
    const venue = new FakeVenue();
    const symbol = "FAV_A_YES.POLYMARKET";
    holdOnly(venue, symbol, { close_only: true, tradable: false });
    venue.positions = [{ symbol, asset_class: "prediction", qty: "5000", avg_cost: "0.94" }];
    const state = emptyState("abcd1234", "2026-12-27", 100_000);
    const start = new Date("2026-12-27T08:00:00Z");

    await runTick(state, false, venue, start);
    const first = await venue.listOpenOrders();
    assert.equal(first.some((o) => o.side === "buy" && o.symbol === symbol), false);
    assert.equal(first.some((o) => o.side === "sell" && o.type === "limit" && o.symbol === symbol), false);
    assert.equal(first.some((o) => o.side === "sell" && o.type === "stop" && o.symbol === symbol), true);
    const places = venue.places;
    const cancels = venue.cancels;

    for (let i = 1; i <= 4; i += 1) {
      await runTick(state, false, venue, new Date(start.getTime() + i * 45_000));
    }
    assert.equal(venue.places, places);
    assert.equal(venue.cancels, cancels);
  });

  it("cancels a leftover close_only exit sell and restores the protective stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "halcyon-upgrade-"));
    process.env.STATE_PATH = join(dir, "state.json");
    const venue = new FakeVenue();
    const symbol = "FAV_A_YES.POLYMARKET";
    holdOnly(venue, symbol, { close_only: true, tradable: false });
    venue.positions = [{ symbol, asset_class: "prediction", qty: "5000", avg_cost: "0.94" }];
    venue.orders.push({
      id: "ord_legacy_exit",
      client_order_id: "mf1.abcd1234.9",
      symbol,
      asset_class: "prediction",
      side: "sell",
      type: "limit",
      time_in_force: "gtc",
      status: "accepted",
      qty: "5000",
      filled_qty: "0",
      limit_price: "0.94",
      accepted_at: "2026-12-27T07:00:00Z",
      updated_at: "2026-12-27T07:00:00Z",
    });
    const state = emptyState("abcd1234", "2026-12-27", 100_000);
    state.resting.ord_legacy_exit = {
      orderId: "ord_legacy_exit",
      clientOrderId: "mf1.abcd1234.9",
      symbol,
      limitPrice: 0.94,
      placedAt: "2026-12-27T07:00:00Z",
      requoteCycles: 0,
      intent: "exit",
    };

    await runTick(state, false, venue, new Date("2026-12-27T08:00:00Z"));
    const afterCancel = await venue.listOpenOrders();
    assert.equal(afterCancel.some((o) => o.id === "ord_legacy_exit"), false);
    assert.equal(afterCancel.some((o) => o.side === "sell" && o.type === "stop" && o.symbol === symbol), false);
    await runTick(state, false, venue, new Date("2026-12-27T08:00:45Z"));
    const open = await venue.listOpenOrders();
    assert.equal(open.some((o) => o.side === "sell" && o.type === "stop" && o.symbol === symbol), true);
  });

  it("leaves a matching stop-loss sell resting across ticks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "halcyon-stop-"));
    process.env.STATE_PATH = join(dir, "state.json");
    const venue = new FakeVenue();
    const symbol = "FAV_A_YES.POLYMARKET";
    venue.instruments = venue.instruments.filter((item) => item.symbol === symbol);
    venue.markets = venue.markets.filter((item) => item.symbol === symbol);
    const token = `${symbol.toLowerCase()}-yes`;
    venue.books.set(token, book(token, 0.89, 0.90));
    venue.positions = [{ symbol, asset_class: "prediction", qty: "5000", avg_cost: "0.94" }];
    const state = emptyState("abcd1234", "2026-12-27", 100_000);
    const start = new Date("2026-12-27T08:00:00Z");

    await runTick(state, false, venue, start);
    const sells = (await venue.listOpenOrders()).filter((o) => o.side === "sell" && o.type === "limit");
    assert.equal(sells.length, 1);
    assert.ok(Number(sells[0]?.limit_price) <= 0.89 + 1e-12);
    const sellId = sells[0]?.id;
    const places = venue.places;
    const cancels = venue.cancels;

    for (let i = 1; i <= 4; i += 1) {
      await runTick(state, false, venue, new Date(start.getTime() + i * 45_000));
    }
    const later = (await venue.listOpenOrders()).filter((o) => o.side === "sell" && o.type === "limit");
    assert.equal(later.length, 1);
    assert.equal(later[0]?.id, sellId);
    assert.equal(venue.places, places);
    assert.equal(venue.cancels, cancels);
  });

  it("logs a 4xx exit refusal and continues the tick", async () => {
    const dir = mkdtempSync(join(tmpdir(), "halcyon-422-"));
    process.env.STATE_PATH = join(dir, "state.json");
    const venue = new FakeVenue();
    const symbol = "FAV_A_YES.POLYMARKET";
    venue.instruments = venue.instruments.filter((item) => item.symbol === symbol);
    venue.markets = venue.markets.filter((item) => item.symbol === symbol);
    const token = `${symbol.toLowerCase()}-yes`;
    venue.books.set(token, book(token, 0.89, 0.90));
    venue.positions = [{ symbol, asset_class: "prediction", qty: "5000", avg_cost: "0.94" }];
    venue.refuseNextExit = true;
    const state = emptyState("abcd1234", "2026-12-27", 100_000);

    await runTick(state, false, venue, new Date("2026-12-27T08:00:00Z"));
    await runTick(state, false, venue, new Date("2026-12-27T08:00:45Z"));
    const sells = (await venue.listOpenOrders()).filter((o) => o.side === "sell" && o.type === "limit");
    assert.equal(sells.length, 1);
  });
});

describe("protective stop pending qty", () => {
  it("does not place a stop on the same tick a close_only sell is cancelled, even if pending qty remains", async () => {
    const dir = mkdtempSync(join(tmpdir(), "halcyon-pending-"));
    process.env.STATE_PATH = join(dir, "state.json");
    const venue = new FakeVenue();
    venue.keepCancelledPending = true;
    const closeSymbol = "FAV_A_YES.POLYMARKET";
    const otherSymbol = "FAV_B_YES.POLYMARKET";
    holdOnly(venue, closeSymbol, { close_only: true, tradable: false });
    venue.positions = [
      { symbol: closeSymbol, asset_class: "prediction", qty: "5000", avg_cost: "0.94" },
      { symbol: otherSymbol, asset_class: "prediction", qty: "5000", avg_cost: "0.94" },
    ];
    venue.orders.push({
      id: "ord_legacy_exit",
      client_order_id: "mf1.abcd1234.9",
      symbol: closeSymbol,
      asset_class: "prediction",
      side: "sell",
      type: "limit",
      time_in_force: "gtc",
      status: "accepted",
      qty: "5000",
      filled_qty: "0",
      limit_price: "0.94",
      accepted_at: "2026-12-27T07:00:00Z",
      updated_at: "2026-12-27T07:00:00Z",
    });
    const state = emptyState("abcd1234", "2026-12-27", 100_000);
    state.stopOrdersUnsupported = true;
    state.resting.ord_legacy_exit = {
      orderId: "ord_legacy_exit",
      clientOrderId: "mf1.abcd1234.9",
      symbol: closeSymbol,
      limitPrice: 0.94,
      placedAt: "2026-12-27T07:00:00Z",
      requoteCycles: 0,
      intent: "exit",
    };

    await runTick(state, false, venue, new Date("2026-12-27T08:00:00Z"));
    assert.equal(state.stopOrdersUnsupported, false);
    const first = await venue.listOpenOrders();
    assert.equal(first.some((o) => o.id === "ord_legacy_exit"), false);
    assert.equal(first.some((o) => o.symbol === closeSymbol && o.type === "stop"), false);
    assert.equal(first.some((o) => o.symbol === otherSymbol && o.type === "stop"), true);

    venue.releasePending();
    await runTick(state, false, venue, new Date("2026-12-27T08:00:45Z"));
    const second = await venue.listOpenOrders();
    assert.equal(second.some((o) => o.symbol === closeSymbol && o.type === "stop"), true);
  });

  it("defers a close_only exit sell until the next tick after cancelling its protective stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "halcyon-close-exit-"));
    process.env.STATE_PATH = join(dir, "state.json");
    const venue = new FakeVenue();
    venue.keepCancelledPending = true;
    const symbol = "FAV_A_YES.POLYMARKET";
    holdOnly(venue, symbol, { close_only: true, tradable: false });
    const token = `${symbol.toLowerCase()}-yes`;
    venue.books.set(token, book(token, 0.89, 0.90));
    venue.positions = [{ symbol, asset_class: "prediction", qty: "5000", avg_cost: "0.94" }];
    venue.orders.push({
      id: "ord_stop",
      client_order_id: "mf1.abcd1234.3",
      symbol,
      asset_class: "prediction",
      side: "sell",
      type: "stop",
      time_in_force: "gtc",
      status: "accepted",
      qty: "5000",
      filled_qty: "0",
      stop_price: "0.895",
      accepted_at: "2026-12-27T07:00:00Z",
      updated_at: "2026-12-27T07:00:00Z",
    });
    const state = emptyState("abcd1234", "2026-12-27", 100_000);

    await runTick(state, false, venue, new Date("2026-12-27T08:00:00Z"));
    const first = await venue.listOpenOrders();
    assert.equal(first.some((o) => o.id === "ord_stop"), false);
    assert.equal(first.some((o) => o.symbol === symbol && o.type === "limit" && o.side === "sell"), false);

    venue.releasePending();
    await runTick(state, false, venue, new Date("2026-12-27T08:00:45Z"));
    const second = await venue.listOpenOrders();
    assert.equal(second.some((o) => o.symbol === symbol && o.type === "limit" && o.side === "sell"), true);
  });

  it("backs off a symbol after 3 consecutive stop placement failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "halcyon-backoff-"));
    process.env.STATE_PATH = join(dir, "state.json");
    const venue = new FakeVenue();
    const symbol = "FAV_A_YES.POLYMARKET";
    venue.instruments = venue.instruments.filter((item) => item.symbol === symbol);
    venue.markets = venue.markets.filter((item) => item.symbol === symbol);
    venue.positions = [{ symbol, asset_class: "prediction", qty: "5000", avg_cost: "0.94" }];
    venue.refuseStopsFor.add(symbol);
    const state = emptyState("abcd1234", "2026-12-27", 100_000);
    const start = new Date("2026-12-27T08:00:00Z");

    for (let i = 0; i < 3; i += 1) {
      await runTick(state, false, venue, new Date(start.getTime() + i * 45_000));
    }
    assert.equal(state.stopFailCount[symbol], 3);
    const placesAfterFails = venue.places;
    await runTick(state, false, venue, new Date(start.getTime() + 3 * 45_000));
    assert.equal(venue.places, placesAfterFails);
    venue.refuseStopsFor.delete(symbol);
    await runTick(state, false, venue, new Date(start.getTime() + 3 * 45_000 + 5 * 60_000));
    assert.equal((await venue.listOpenOrders()).some((o) => o.symbol === symbol && o.type === "stop"), true);
  });
});
