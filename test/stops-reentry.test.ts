import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { emptyState, isStoppedOutToday, markStoppedOut, rollUtcDay } from "../src/state.js";

describe("stop-out re-entry block", () => {
  it("blocks the symbol for the rest of the UTC day and clears on the next day", () => {
    const state = emptyState("abcd1234", "2026-12-27", 100_000);
    markStoppedOut(state, "FAV_YES.POLYMARKET");
    assert.equal(isStoppedOutToday(state, "FAV_YES.POLYMARKET"), true);
    rollUtcDay(state, 100_000, new Date("2026-12-28T00:00:00Z"));
    assert.equal(isStoppedOutToday(state, "FAV_YES.POLYMARKET"), false);
  });
});
