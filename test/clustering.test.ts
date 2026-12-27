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

  it("does not merge unrelated ceasefire markets", () => {
    const clusters = clusterContracts([
      {
        symbol: "ISRAEL_IRAN_YES.POLYMARKET",
        eventId: "evt_ii",
        question: "Israel Iran ceasefire by January 31?",
      },
      {
        symbol: "US_IRAN_YES.POLYMARKET",
        eventId: "evt_ui",
        question: "US Iran ceasefire by January 31?",
      },
      {
        symbol: "RUSSIA_UKRAINE_YES.POLYMARKET",
        eventId: "evt_ru",
        question: "Russia Ukraine ceasefire by January 31?",
      },
      {
        symbol: "PUTIN_YES.POLYMARKET",
        eventId: "evt_putin",
        question: "Will Putin announce a ceasefire?",
      },
    ]);
    assert.notEqual(
      clusters.get("ISRAEL_IRAN_YES.POLYMARKET"),
      clusters.get("US_IRAN_YES.POLYMARKET"),
    );
    assert.notEqual(
      clusters.get("ISRAEL_IRAN_YES.POLYMARKET"),
      clusters.get("RUSSIA_UKRAINE_YES.POLYMARKET"),
    );
    assert.equal(
      clusters.get("RUSSIA_UKRAINE_YES.POLYMARKET"),
      clusters.get("PUTIN_YES.POLYMARKET"),
    );
    assert.equal(topicKeys("ceasefire talks resume").length, 0);
  });

  it("detects subject keywords", () => {
    assert.ok(topicKeys("Israel Iran talks").includes("topic:israel-iran"));
    assert.ok(topicKeys("US Iran deal").includes("topic:us-iran"));
    assert.ok(topicKeys("Russia Ukraine front line").includes("topic:russia-ukraine"));
    assert.ok(topicKeys("FOMC rate decision").includes("topic:fed"));
    assert.ok(topicKeys("Bitcoin ETF flows").includes("topic:btc"));
    assert.ok(topicKeys("Ethereum upgrade").includes("topic:eth"));
  });

  it("clusters best AI model markets together", () => {
    const clusters = clusterContracts([
      {
        symbol: "WILL_OPENAI_HAVE_THE_BEST_AI_MODEL_YES.POLYMARKET",
        eventId: "evt_openai",
        question: "Will OpenAI have the best AI model at the end of December 2026?",
      },
      {
        symbol: "WILL_GOOGLE_HAVE_THE_BEST_AI_MODEL_YES.POLYMARKET",
        eventId: "evt_google",
        question: "Will Google have the best AI model at the end of December 2026?",
      },
      {
        symbol: "WILL_ANTHROPIC_HAVE_THE_BEST_AI_MODEL_YES.POLYMARKET",
        eventId: "evt_anthropic",
        question: "Will Anthropic have the best AI model at the end of December 2026?",
      },
      {
        symbol: "WILL_XAI_HAVE_THE_BEST_AI_MODEL_YES.POLYMARKET",
        eventId: "evt_xai",
        question: "Will xAI have the best AI model at the end of December 2026?",
      },
    ]);
    const openai = clusters.get("WILL_OPENAI_HAVE_THE_BEST_AI_MODEL_YES.POLYMARKET");
    assert.equal(openai, clusters.get("WILL_GOOGLE_HAVE_THE_BEST_AI_MODEL_YES.POLYMARKET"));
    assert.equal(openai, clusters.get("WILL_ANTHROPIC_HAVE_THE_BEST_AI_MODEL_YES.POLYMARKET"));
    assert.equal(openai, clusters.get("WILL_XAI_HAVE_THE_BEST_AI_MODEL_YES.POLYMARKET"));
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
