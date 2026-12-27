import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mppmGamma10, takerFee } from "../src/strategy.js";

describe("MPPM math", () => {
  it("returns 0 for an empty window", () => {
    assert.equal(mppmGamma10([]), 0);
  });

  it("is positive for steady small gains and punishes a crash", () => {
    const steady = mppmGamma10([0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01]);
    const crash = mppmGamma10([0.01, 0.01, 0.01, 0.01, 0.01, 0.01, 0.01, -0.08]);
    assert.ok(steady > 0);
    assert.ok(crash < steady);
  });

  it("matches the sealed formula on a known path", () => {
    const returns = [0.02, -0.01, 0.015];
    const rf = 0;
    const gamma = 10;
    const T = returns.length;
    let sum = 0;
    for (const r of returns) {
      sum += ((1 + r) / (1 + rf)) ** (1 - gamma);
    }
    const expected = (365 / (1 - gamma)) * Math.log(sum / T);
    assert.equal(mppmGamma10(returns, rf), expected);
  });

  it("floors a ruin split at -100", () => {
    assert.equal(mppmGamma10([0.01, -1]), -100);
  });
});

describe("taker fee formula", () => {
  it("charges 0.05 * qty * p * (1-p)", () => {
    assert.ok(Math.abs(takerFee(100, 0.5) - 0.05 * 100 * 0.5 * 0.5) < 1e-12);
    assert.ok(Math.abs(takerFee(10, 0.9) - 0.05 * 10 * 0.9 * 0.1) < 1e-12);
  });

  it("is zero at invalid prices", () => {
    assert.equal(takerFee(10, 0), 0);
    assert.equal(takerFee(10, 1), 0);
  });
});
