import { PREDICTED_BASE_URL, predictedApiKey } from "./config.js";
import { fetchJson, HttpError } from "./http.js";
import type {
  Account,
  Fill,
  Instrument,
  MarketInfo,
  OrderRequest,
  Position,
  VenueOrder,
} from "./types.js";

interface Page<T> {
  items: T[];
  has_more?: boolean;
  next_cursor?: string | number;
}

interface OrderAccepted {
  order: VenueOrder;
}

function authHeaders(): Record<string, string> {
  const key = predictedApiKey();
  if (!key) {
    throw new Error("PREDICTED_API_KEY is required");
  }
  return {
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
}

function url(path: string, query?: Record<string, string | undefined>): string {
  const base = PREDICTED_BASE_URL.replace(/\/$/, "");
  const u = new URL(path, `${base}/`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== "") u.searchParams.set(k, v);
    }
  }
  return u.toString();
}

async function getAuth<T>(path: string, query?: Record<string, string | undefined>): Promise<T> {
  return fetchJson<T>(url(path, query), { headers: authHeaders() });
}

async function paginateAuth<T>(
  path: string,
  query: Record<string, string | undefined>,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 50; i += 1) {
    const page = await getAuth<Page<T>>(path, {
      ...query,
      limit: query.limit ?? "200",
      cursor,
    });
    items.push(...(page.items ?? []));
    if (!page.has_more || page.next_cursor === undefined || page.next_cursor === null) {
      break;
    }
    cursor = String(page.next_cursor);
  }
  return items;
}

export async function listOpenPredictionInstruments(): Promise<Instrument[]> {
  const items = await paginateAuth<Instrument>("/v1/instruments", {
    asset_class: "prediction",
    resolution_status: "open",
    limit: "200",
  });
  return items.filter((item) => item.asset_class === "prediction");
}

export async function getInstrument(symbol: string): Promise<Instrument | null> {
  try {
    const item = await getAuth<Instrument>(`/v1/instruments/${encodeURIComponent(symbol)}`);
    if (item.asset_class !== "prediction") return null;
    return item;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  }
}

export async function listMarkets(symbols: string[]): Promise<MarketInfo[]> {
  const unique = [...new Set(symbols.filter(Boolean))];
  const out: MarketInfo[] = [];
  for (let i = 0; i < unique.length; i += 100) {
    const batch = unique.slice(i, i + 100);
    const page = await fetchJson<{ items: MarketInfo[] }>(
      url("/v1/markets", { symbols: batch.join(",") }),
    );
    out.push(...(page.items ?? []));
  }
  return out;
}

export async function getAccount(): Promise<Account> {
  return getAuth<Account>("/v1/account");
}

export async function listPositions(): Promise<Position[]> {
  const page = await getAuth<{ items: Position[] }>("/v1/positions");
  return (page.items ?? []).filter((p) => p.asset_class === "prediction");
}

export async function listOpenOrders(): Promise<VenueOrder[]> {
  const items = await paginateAuth<VenueOrder>("/v1/orders", {
    status: "open",
    limit: "200",
  });
  return items.filter((o) => o.asset_class === "prediction");
}

export async function listFills(): Promise<Fill[]> {
  const items = await paginateAuth<Fill>("/v1/fills", { limit: "200" });
  return items.filter((f) => f.asset_class === "prediction");
}

const ALLOWED_ORDER_FIELDS = new Set([
  "client_order_id",
  "symbol",
  "asset_class",
  "side",
  "type",
  "time_in_force",
  "qty",
  "notional",
  "limit_price",
  "stop_price",
  "position_effect",
]);

export function sanitizeOrderRequest(order: OrderRequest): OrderRequest {
  if (order.asset_class !== "prediction") {
    throw new Error("asset_class must be prediction");
  }
  if (!order.symbol.endsWith(".POLYMARKET")) {
    throw new Error(`refusing non-Polymarket prediction symbol ${order.symbol}`);
  }
  const hasQty = order.qty !== undefined;
  const hasNotional = order.notional !== undefined;
  if (hasQty === hasNotional) {
    throw new Error("order must set exactly one of qty or notional");
  }
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(order)) {
    if (!ALLOWED_ORDER_FIELDS.has(key) || value === undefined) continue;
    clean[key] = String(value);
  }
  return clean as unknown as OrderRequest;
}

export async function placeOrder(order: OrderRequest): Promise<VenueOrder> {
  const body = sanitizeOrderRequest(order);
  const accepted = await fetchJson<OrderAccepted>(url("/v1/orders"), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(body),
  });
  return accepted.order;
}

export async function cancelOrder(orderId: string): Promise<VenueOrder> {
  return fetchJson<VenueOrder>(url(`/v1/orders/${encodeURIComponent(orderId)}`), {
    method: "DELETE",
    headers: authHeaders(),
  });
}
