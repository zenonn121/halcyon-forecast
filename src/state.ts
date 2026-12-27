import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { COMMIT8_PATTERN, STATE_PATH } from "./config.js";
import type { BotState, PositionTrack, RestingMeta } from "./types.js";

export function emptyState(commit8: string, utcDay: string, equity: number): BotState {
  return {
    seq: 0,
    commit8,
    utcDay,
    dayStartEquity: equity,
    dayHalted: false,
    positions: {},
    resting: {},
    lastMids: {},
    lastMetaRefreshMs: 0,
    stoppedOut: {},
    sizeCaps: {},
    restStartedAt: {},
    protectiveStops: {},
    stopOrdersUnsupported: false,
    targeted: {},
    invalidCandidateTicks: {},
    behindTicks: {},
    lastBuyAt: {},
    lastStopReplaceAt: {},
    dayFeesBaseline: null,
    feeGuardLogged: false,
    stopFailCount: {},
    stopFailAt: {},
  };
}

export function utcDayStamp(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function loadState(path = STATE_PATH): BotState | null {
  try {
    const raw = readFileSync(resolve(path), "utf8");
    const parsed = JSON.parse(raw) as Partial<BotState>;
    if (typeof parsed.seq !== "number" || !Number.isFinite(parsed.seq) || parsed.seq < 0) {
      return null;
    }
    return {
      seq: Math.floor(parsed.seq),
      commit8: typeof parsed.commit8 === "string" ? parsed.commit8 : "",
      utcDay: typeof parsed.utcDay === "string" ? parsed.utcDay : utcDayStamp(),
      dayStartEquity:
        typeof parsed.dayStartEquity === "number" ? parsed.dayStartEquity : 0,
      dayHalted: Boolean(parsed.dayHalted),
      positions: parsed.positions ?? {},
      resting: parsed.resting ?? {},
      lastMids: parsed.lastMids ?? {},
      lastMetaRefreshMs:
        typeof parsed.lastMetaRefreshMs === "number" ? parsed.lastMetaRefreshMs : 0,
      stoppedOut: parsed.stoppedOut ?? {},
      sizeCaps: parsed.sizeCaps ?? {},
      restStartedAt: parsed.restStartedAt ?? {},
      protectiveStops: parsed.protectiveStops ?? {},
      stopOrdersUnsupported: false,
      targeted: parsed.targeted ?? {},
      invalidCandidateTicks: parsed.invalidCandidateTicks ?? {},
      behindTicks: parsed.behindTicks ?? {},
      lastBuyAt: parsed.lastBuyAt ?? {},
      lastStopReplaceAt: parsed.lastStopReplaceAt ?? {},
      dayFeesBaseline:
        typeof parsed.dayFeesBaseline === "number" && Number.isFinite(parsed.dayFeesBaseline)
          ? parsed.dayFeesBaseline
          : null,
      feeGuardLogged: Boolean(parsed.feeGuardLogged),
      stopFailCount: parsed.stopFailCount ?? {},
      stopFailAt: parsed.stopFailAt ?? {},
    };
  } catch {
    return null;
  }
}

export function saveState(state: BotState, path = STATE_PATH): void {
  const abs = resolve(path);
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(tmp, abs);
}

export function nextSeq(state: BotState): number {
  state.seq += 1;
  return state.seq;
}

export function formatClientOrderId(commit8: string, seq: number): string {
  if (!COMMIT8_PATTERN.test(commit8)) {
    throw new Error(`invalid commit8: ${commit8}`);
  }
  if (!Number.isInteger(seq) || seq < 1) {
    throw new Error(`invalid seq: ${seq}`);
  }
  const id = `mf1.${commit8}.${seq}`;
  if (id.length > 64) {
    throw new Error(`client_order_id too long: ${id}`);
  }
  return id;
}

export function upsertPositionTrack(
  state: BotState,
  symbol: string,
  avgEntryPrice: number,
  bid: number | null,
  nowIso: string,
): PositionTrack {
  const prev = state.positions[symbol];
  const peakBid = Math.max(prev?.peakBid ?? 0, bid ?? 0, avgEntryPrice);
  const track: PositionTrack = {
    avgEntryPrice: prev?.avgEntryPrice ?? avgEntryPrice,
    peakBid,
    openedAt: prev?.openedAt ?? nowIso,
    lastBid: bid,
  };
  if (prev && avgEntryPrice > 0) {
    track.avgEntryPrice = avgEntryPrice;
  }
  state.positions[symbol] = track;
  return track;
}

export function dropClosedPositions(state: BotState, openSymbols: Set<string>): void {
  for (const symbol of Object.keys(state.positions)) {
    if (!openSymbols.has(symbol)) {
      delete state.positions[symbol];
    }
  }
}

export function rememberResting(state: BotState, meta: RestingMeta): void {
  state.resting[meta.orderId] = meta;
}

export function forgetResting(state: BotState, orderId: string): void {
  delete state.resting[orderId];
}

export function rollUtcDay(state: BotState, equity: number, now = new Date()): void {
  const day = utcDayStamp(now);
  if (state.utcDay !== day) {
    state.utcDay = day;
    state.dayStartEquity = equity;
    state.dayHalted = false;
    state.stoppedOut = {};
    state.dayFeesBaseline = null;
    state.feeGuardLogged = false;
  } else if (state.dayStartEquity <= 0) {
    state.dayStartEquity = equity;
  }
}

export function markStoppedOut(state: BotState, symbol: string): void {
  state.stoppedOut[symbol] = state.utcDay;
}

export function isStoppedOutToday(state: BotState, symbol: string): boolean {
  return state.stoppedOut[symbol] === state.utcDay;
}

export function syncDailyFeeBaseline(state: BotState, feesTotal: number): void {
  if (state.dayFeesBaseline === null || !Number.isFinite(state.dayFeesBaseline)) {
    state.dayFeesBaseline = Number.isFinite(feesTotal) ? feesTotal : 0;
  }
}

export function todayFees(state: BotState, feesTotal: number): number {
  const baseline = state.dayFeesBaseline ?? feesTotal;
  if (!Number.isFinite(feesTotal) || !Number.isFinite(baseline)) return 0;
  return Math.max(0, feesTotal - baseline);
}
