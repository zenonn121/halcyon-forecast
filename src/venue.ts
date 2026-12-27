import {
  fetchBooks,
  getGammaMarket,
} from "./polymarketClient.js";
import {
  cancelOrder,
  getAccount,
  getInstrument,
  listMarkets,
  listOpenOrders,
  listOpenPredictionInstruments,
  listPositions,
  placeOrder,
} from "./predictedClient.js";
import type {
  Account,
  GammaMarket,
  Instrument,
  MarketInfo,
  OrderBook,
  OrderRequest,
  Position,
  VenueOrder,
} from "./types.js";

export interface Venue {
  getAccount(): Promise<Account>;
  listOpenPredictionInstruments(): Promise<Instrument[]>;
  getInstrument(symbol: string): Promise<Instrument | null>;
  listMarkets(symbols: string[]): Promise<MarketInfo[]>;
  listPositions(): Promise<Position[]>;
  listOpenOrders(): Promise<VenueOrder[]>;
  placeOrder(order: OrderRequest): Promise<VenueOrder>;
  cancelOrder(orderId: string): Promise<void>;
  getGammaMarket(slug: string, nowMs?: number, refreshMs?: number): Promise<GammaMarket | null>;
  fetchBooks(tokenIds: string[]): Promise<Map<string, OrderBook>>;
}

export const liveVenue: Venue = {
  getAccount,
  listOpenPredictionInstruments,
  getInstrument,
  listMarkets,
  listPositions,
  listOpenOrders,
  placeOrder,
  async cancelOrder(orderId: string): Promise<void> {
    await cancelOrder(orderId);
  },
  getGammaMarket,
  fetchBooks,
};
