import {
  CLOB_BASE_URL,
  GAMMA_BASE_URL,
  META_REFRESH_MS,
} from "./config.js";
import { fetchJson } from "./http.js";
import type { BookLevel, GammaMarket, OrderBook } from "./types.js";

interface CacheEntry {
  market: GammaMarket;
  fetchedAt: number;
}

const gammaCache = new Map<string, CacheEntry>();

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((v) => String(v));
  }
  if (typeof value === "string" && value.trim() !== "") {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) return parsed.map((v) => String(v));
    } catch {
      return [];
    }
  }
  return [];
}

export function extractPolymarketSlug(venueUrl: string | undefined): string | null {
  if (!venueUrl) return null;
  try {
    const parsed = new URL(venueUrl);
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts[0] === "market" && parts[1]) return decodeURIComponent(parts[1]);
    if (parts[0] === "event" && parts[2]) return decodeURIComponent(parts[2]);
    if (parts[0] === "event" && parts[1]) return decodeURIComponent(parts[1]);
    const last = parts.at(-1);
    return last ? decodeURIComponent(last) : null;
  } catch {
    return null;
  }
}

function parseGammaMarket(raw: Record<string, unknown>, slugHint: string): GammaMarket | null {
  const slug = typeof raw.slug === "string" && raw.slug ? raw.slug : slugHint;
  const question = typeof raw.question === "string" ? raw.question : "";
  const endDate =
    typeof raw.endDate === "string"
      ? raw.endDate
      : typeof raw.endDateIso === "string"
        ? raw.endDateIso
        : null;
  const clobTokenIds = asStringArray(raw.clobTokenIds);
  const outcomes = asStringArray(raw.outcomes);
  if (!slug || clobTokenIds.length < 2) return null;
  const tick =
    typeof raw.orderPriceMinTickSize === "number"
      ? raw.orderPriceMinTickSize
      : Number(raw.orderPriceMinTickSize ?? 0.01);
  const minSize =
    typeof raw.orderMinSize === "number"
      ? raw.orderMinSize
      : Number(raw.orderMinSize ?? 5);
  return {
    slug,
    question,
    endDate,
    clobTokenIds,
    outcomes: outcomes.length > 0 ? outcomes : ["Yes", "No"],
    tickSize: Number.isFinite(tick) && tick > 0 ? tick : 0.01,
    minOrderSize: Number.isFinite(minSize) && minSize > 0 ? minSize : 5,
    negRisk: Boolean(raw.negRisk),
    active: raw.active !== false,
    closed: Boolean(raw.closed),
  };
}

async function fetchGammaBySlug(slug: string): Promise<GammaMarket | null> {
  const marketsUrl = `${GAMMA_BASE_URL.replace(/\/$/, "")}/markets?slug=${encodeURIComponent(slug)}`;
  const markets = await fetchJson<unknown>(marketsUrl);
  if (Array.isArray(markets) && markets[0] && typeof markets[0] === "object") {
    const parsed = parseGammaMarket(markets[0] as Record<string, unknown>, slug);
    if (parsed) return parsed;
  }

  const eventsUrl = `${GAMMA_BASE_URL.replace(/\/$/, "")}/events?slug=${encodeURIComponent(slug)}`;
  const events = await fetchJson<unknown>(eventsUrl);
  if (Array.isArray(events) && events[0] && typeof events[0] === "object") {
    const event = events[0] as Record<string, unknown>;
    const nested = Array.isArray(event.markets) ? event.markets : [];
    for (const item of nested) {
      if (!item || typeof item !== "object") continue;
      const parsed = parseGammaMarket(item as Record<string, unknown>, slug);
      if (parsed) return parsed;
    }
  }
  return null;
}

export async function getGammaMarket(
  slug: string,
  nowMs = Date.now(),
  refreshMs = META_REFRESH_MS,
): Promise<GammaMarket | null> {
  const cached = gammaCache.get(slug);
  if (cached && nowMs - cached.fetchedAt < refreshMs) {
    return cached.market;
  }
  try {
    const market = await fetchGammaBySlug(slug);
    if (market) {
      gammaCache.set(slug, { market, fetchedAt: nowMs });
      return market;
    }
    return cached?.market ?? null;
  } catch {
    return cached?.market ?? null;
  }
}

export function tokenIdForOutcome(
  market: GammaMarket,
  outcomeSide: "yes" | "no" | undefined,
  outcomeLabel?: string,
): string | null {
  const label = (outcomeLabel ?? outcomeSide ?? "yes").toLowerCase();
  const idx = market.outcomes.findIndex((o) => o.toLowerCase() === label);
  if (idx >= 0 && market.clobTokenIds[idx]) {
    return market.clobTokenIds[idx] ?? null;
  }
  if (label === "no" || label === "n") {
    return market.clobTokenIds[1] ?? null;
  }
  return market.clobTokenIds[0] ?? null;
}

function parseLevels(raw: unknown, descending: boolean): BookLevel[] {
  if (!Array.isArray(raw)) return [];
  const levels: BookLevel[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const price = Number(rec.price);
    const size = Number(rec.size);
    if (!Number.isFinite(price) || !Number.isFinite(size)) continue;
    if (price <= 0 || price >= 1 || size <= 0) continue;
    levels.push({ price, size });
  }
  levels.sort((a, b) => (descending ? b.price - a.price : a.price - b.price));
  return levels;
}

export function normalizeBook(raw: Record<string, unknown>, tokenId: string): OrderBook {
  const bids = parseLevels(raw.bids, true);
  const asks = parseLevels(raw.asks, false);
  const bestBid = bids[0]?.price ?? null;
  const bestAsk = asks[0]?.price ?? null;
  const tick = Number(raw.tick_size ?? 0.01);
  const minOrderSize = Number(raw.min_order_size ?? 5);
  return {
    tokenId,
    bids,
    asks,
    bestBid,
    bestAsk,
    bestBidSize: bids[0]?.size ?? 0,
    bestAskSize: asks[0]?.size ?? 0,
    tickSize: Number.isFinite(tick) && tick > 0 ? tick : 0.01,
    minOrderSize: Number.isFinite(minOrderSize) && minOrderSize > 0 ? minOrderSize : 5,
  };
}

export async function fetchBooks(tokenIds: string[]): Promise<Map<string, OrderBook>> {
  const unique = [...new Set(tokenIds.filter(Boolean))];
  const out = new Map<string, OrderBook>();
  const base = CLOB_BASE_URL.replace(/\/$/, "");

  for (let i = 0; i < unique.length; i += 40) {
    const batch = unique.slice(i, i + 40);
    try {
      const payload = batch.map((token_id) => ({ token_id }));
      const books = await fetchJson<unknown>(`${base}/books`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (Array.isArray(books)) {
        for (const item of books) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const tokenId = String(rec.asset_id ?? rec.token_id ?? "");
          if (!tokenId) continue;
          out.set(tokenId, normalizeBook(rec, tokenId));
        }
      }
    } catch {
      // Fall through to per-token GET for this batch.
    }

    for (const tokenId of batch) {
      if (out.has(tokenId)) continue;
      try {
        const raw = await fetchJson<Record<string, unknown>>(
          `${base}/book?token_id=${encodeURIComponent(tokenId)}`,
        );
        out.set(tokenId, normalizeBook(raw, tokenId));
      } catch {
        // Partial failure: skip this token this tick.
      }
    }
  }
  return out;
}

export function clearGammaCache(): void {
  gammaCache.clear();
}
