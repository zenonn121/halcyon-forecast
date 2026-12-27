import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CLIENT_ORDER_ID_PATTERN } from "../src/config.js";
import { resolveCommit8 } from "../src/execution.js";
import {
  emptyState,
  formatClientOrderId,
  loadState,
  nextSeq,
  saveState,
} from "../src/state.js";

describe("order tagging", () => {
  it("formats mf1.<commit8>.<seq>", () => {
    const id = formatClientOrderId("deadbeef", 7);
    assert.equal(id, "mf1.deadbeef.7");
    assert.match(id, CLIENT_ORDER_ID_PATTERN);
  });

  it("rejects a commit8 that is not 8 lowercase hex chars", () => {
    assert.throws(() => formatClientOrderId("DEADBEEF", 1));
    assert.throws(() => formatClientOrderId("xyz", 1));
  });

  it("reads COMMIT8 from the environment", () => {
    assert.equal(resolveCommit8("a1b2c3d4"), "a1b2c3d4");
    assert.throws(() => resolveCommit8("not-hex!"));
  });
});

describe("state persistence", () => {
  it("never loses or rewinds the monotonic sequence across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "halcyon-state-"));
    const path = join(dir, "state.json");
    const state = emptyState("abcd1234", "2026-12-27", 100_000);
    assert.equal(nextSeq(state), 1);
    assert.equal(nextSeq(state), 2);
    saveState(state, path);

    const reloaded = loadState(path);
    assert.ok(reloaded);
    assert.equal(reloaded!.seq, 2);
    assert.equal(nextSeq(reloaded!), 3);
    saveState(reloaded!, path);

    const again = JSON.parse(readFileSync(path, "utf8")) as { seq: number };
    assert.equal(again.seq, 3);
    const third = loadState(path);
    assert.equal(nextSeq(third!), 4);
  });

  it("loads a legacy state.json that lacks the new optional maps", () => {
    const dir = mkdtempSync(join(tmpdir(), "halcyon-legacy-"));
    const path = join(dir, "state.json");
    const legacy = {
      seq: 12,
      commit8: "abcd1234",
      utcDay: "2026-12-27",
      dayStartEquity: 100000,
      dayHalted: false,
      positions: {},
      resting: {},
      lastMids: {},
      lastMetaRefreshMs: 0,
    };
    writeFileSync(path, JSON.stringify(legacy));
    const loaded = loadState(path);
    assert.ok(loaded);
    assert.equal(loaded!.seq, 12);
    assert.deepEqual(loaded!.stoppedOut, {});
    assert.deepEqual(loaded!.sizeCaps, {});
    assert.deepEqual(loaded!.restStartedAt, {});
    assert.deepEqual(loaded!.protectiveStops, {});
    assert.equal(loaded!.stopOrdersUnsupported, false);
    assert.deepEqual(loaded!.stopFailCount, {});
    assert.deepEqual(loaded!.lastBuyAt, {});
    assert.deepEqual(loaded!.lastStopReplaceAt, {});
    assert.equal(loaded!.dayFeesBaseline, null);
    assert.equal(loaded!.feeGuardLogged, false);
  });
});
