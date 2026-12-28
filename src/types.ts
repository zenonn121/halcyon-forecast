export type Side = "buy" | "sell";
export type OrderType = "market" | "limit" | "stop" | "stop_limit";
export type TimeInForce = "gtc" | "day";
export type OutcomeSide = "yes" | "no";
export type ResolutionStatus =
  | "open"
  | "proposed"
  | "disputed"
  | "resolved"
  | "void"
  | "amended";
export type OrderStatus =
  | "accepted"
  | "partially_filled"
  | "filled"
  | "cancelled"
  | "rejected"
  | "expired";

export interface Instrument {
  symbol: string;
  asset_class: string;
  name: string;
  status: string;
  tradable: boolean;
  multiplier: string;
  price_increment: string;
  qty_increment: string;
  min_qty: string;
  close_only?: boolean;
  event_id?: string;
  outcome_side?: OutcomeSide;
  venue?: string;
  resolution_status?: ResolutionStatus;
  settlement_style?: string;
  neg_risk_group_id?: string;
  leverage_factor?: string;
}

export interface MarketInfo {
  symbol: string;
  question: string;
  outcome: string;
  url?: string;
}

export interface Account {
  agent_id: string;
  cash: string;
  equity: string;
  buying_power: string;
  long_market_value: string;
  starting_cash: string;
  as_of: string;
  fees_total?: string;
}

export interface Position {
  symbol: string;
  asset_class: string;
  qty: string;
  avg_cost: string;
  mark_price?: string;
  market_value?: string;
  event_id?: string;
  outcome_side?: OutcomeSide;
  resolution_status?: ResolutionStatus;
  venue?: string;
}

export interface VenueOrder {
  id: string;
  client_order_id: string;
  symbol: string;
  asset_class: string;
  side: Side;
  type: OrderType;
  time_in_force: TimeInForce;
  status: OrderStatus;
  qty?: string;
  filled_qty: string;
  limit_price?: string;
  stop_price?: string;
  accepted_at: string;
  updated_at: string;
}

export interface Fill {
  id: string;
  order_id: string;
  symbol: string;
  asset_class: string;
  side: Side;
  qty: string;
  price: string;
  fees: string;
  liquidity: "taker" | "maker";
  filled_at: string;
}

export interface OrderRequest {
  client_order_id: string;
  symbol: string;
  asset_class: "prediction";
  side: Side;
  type: OrderType;
  time_in_force: "gtc";
  qty?: string;
  notional?: string;
  limit_price?: string;
  stop_price?: string;
  position_effect?: "open" | "close";
}

export interface BookLevel {
  price: number;
  size: number;
}

export interface OrderBook {
  tokenId: string;
  bids: BookLevel[];
  asks: BookLevel[];
  bestBid: number | null;
  bestAsk: number | null;
  bestBidSize: number;
  bestAskSize: number;
  tickSize: number;
  minOrderSize: number;
}

export interface GammaMarket {
  slug: string;
  question: string;
  endDate: string | null;
  clobTokenIds: string[];
  outcomes: string[];
  tickSize: number;
  minOrderSize: number;
  negRisk: boolean;
  active: boolean;
  closed: boolean;
}

export interface PositionTrack {
  avgEntryPrice: number;
  peakBid: number;
  openedAt: string;
  lastBid: number | null;
}

export interface RestingMeta {
  orderId: string;
  clientOrderId: string;
  symbol: string;
  limitPrice: number;
  placedAt: string;
  requoteCycles: number;
  intent: "entry" | "exit" | "pair" | "take_profit" | "stop";
}

export interface ProtectiveStopTrack {
  orderId: string;
  qty: number;
  stopPrice: number;
  lastReplacedAt?: string;
}

export interface BotState {
  seq: number;
  commit8: string;
  utcDay: string;
  dayStartEquity: number;
  dayHalted: boolean;
  positions: Record<string, PositionTrack>;
  resting: Record<string, RestingMeta>;
  lastMids: Record<string, number>;
  lastMetaRefreshMs: number;
  stoppedOut: Record<string, string>;
  sizeCaps: Record<string, number>;
  restStartedAt: Record<string, string>;
  protectiveStops: Record<string, ProtectiveStopTrack>;
  stopOrdersUnsupported: boolean;
  targeted: Record<string, number>;
  invalidCandidateTicks: Record<string, number>;
  behindTicks: Record<string, number>;
  lastBuyAt: Record<string, string>;
  lastStopReplaceAt: Record<string, string>;
  dayFeesBaseline: number | null;
  feeGuardLogged: boolean;
  stopFailCount: Record<string, number>;
  stopFailAt: Record<string, string>;
}

export interface Candidate {
  instrument: Instrument;
  market: MarketInfo;
  gamma: GammaMarket;
  book: OrderBook;
  question: string;
  endDate: Date;
  hoursToExpiry: number;
  daysToExpiry: number;
  inWindow: boolean;
  secondary: boolean;
  pMaker: number;
  bestBid: number;
  bestAsk: number;
  spread: number;
  tick: number;
  touchDepthNotional: number;
  bidDepthNotional: number;
  rawYield: number;
  score: number;
  clusterId: string;
  tokenId: string;
}

export interface PairLockOpportunity {
  yesSymbol: string;
  noSymbol: string;
  yesAsk: number;
  noAsk: number;
  qty: number;
  yesFee: number;
  noFee: number;
  lockedCost: number;
  edge: number;
}

export interface TargetAllocation {
  symbol: string;
  targetNotional: number;
  candidate: Candidate;
}

export type ExitReason =
  | "resolution"
  | "close_only"
  | "drawdown_entry"
  | "drawdown_peak"
  | "day_guard_stop"
  | "take_profit";

export interface ExitSignal {
  symbol: string;
  reason: ExitReason;
  qty: number;
  bestBid: number;
}
