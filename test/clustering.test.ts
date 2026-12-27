import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clusterContracts, clusterExposure, topicKeys } from "../src/clustering.js";

describe("correlation clustering", () => {
  it("groups Cuba contracts by topic even with different event ids", () => {
    const clusters = clusterContracts([
      {
        symbol: "WILL_THE_US_INVADE_CUBA_IN_2026_NO.POLYMARKET",
        eventId: "evt_invade",
        question: "Will the U.S. invade Cuba in 2026?",
      },
      {
        symbol: "MIGUEL_DIAZ_CANEL_OUT_YES.POLYMARKET",
        eventId: "evt_diaz",
        question: "Miguel Diaz-Canel out as leader of Cuba by December 31?",
      },
      {
        symbol: "BTC_100K_YES.POLYMARKET",
        eventId: "evt_btc",
        question: "Will Bitcoin hit 100k?",
      },
    ]);
    const cubaA = clusters.get("WILL_THE_US_INVADE_CUBA_IN_2026_NO.POLYMARKET");
    const cubaB = clusters.get("MIGUEL_DIAZ_CANEL_OUT_YES.POLYMARKET");
    const btc = clusters.get("BTC_100K_YES.POLYMARKET");
    assert.equal(cubaA, cubaB);
    assert.notEqual(cubaA, btc);
  });

  it("unions contracts that share event_id or neg_risk_group_id", () => {
    const clusters = clusterContracts([
      { symbol: "A_YES.POLYMARKET", eventId: "evt_same", question: "Alpha" },
      { symbol: "A_NO.POLYMARKET", eventId: "evt_same", question: "Alpha" },
      { symbol: "B_YES.POLYMARKET", negRiskGroupId: "nr1", question: "Beta one" },
      { symbol: "C_YES.POLYMARKET", negRiskGroupId: "nr1", question: "Beta two" },
    ]);
    assert.equal(clusters.get("A_YES.POLYMARKET"), clusters.get("A_NO.POLYMARKET"));
    assert.equal(clusters.get("B_YES.POLYMARKET"), clusters.get("C_YES.POLYMARKET"));
  });

  it("detects the requested topic keywords", () => {
    assert.deepEqual(topicKeys("Israel Iran ceasefire talks"), ["topic:israel-iran"]);
    assert.ok(topicKeys("Russia Ukraine front line").includes("topic:russia-ukraine"));
    assert.ok(topicKeys("FOMC rate decision").includes("topic:fed"));
    assert.ok(topicKeys("Bitcoin ETF flows").includes("topic:btc"));
    assert.ok(topicKeys("Ethereum upgrade").includes("topic:eth"));
  });

  it("sums cluster exposure", () => {
    const ids = new Map([
      ["A", "c1"],
      ["B", "c1"],
      ["C", "c2"],
    ]);
    const exposure = clusterExposure(
      ids,
      new Map([
        ["A", 10],
        ["B", 7],
        ["C", 3],
      ]),
    );
    assert.equal(exposure.get("c1"), 17);
    assert.equal(exposure.get("c2"), 3);
  });
});
