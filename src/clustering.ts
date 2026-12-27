import type { Instrument, MarketInfo } from "./types.js";

export const TOPIC_PATTERNS: Array<{ id: string; re: RegExp }> = [
  { id: "cuba", re: /\b(cuba|cuban|diaz[- ]?canel|díaz[- ]?canel)\b/i },
  { id: "israel-iran", re: /\b(israel|israeli)\b/i },
  { id: "us-iran", re: /\b((united states|u\.s\.a?|usa|\bus\b).{0,40}\biran|\biran.{0,40}(united states|u\.s\.a?|usa|\bus\b))\b/i },
  { id: "iran", re: /\b(iran|iranian)\b/i },
  { id: "russia-ukraine", re: /\b(russia|russian|ukraine|ukrainian|putin)\b/i },
  { id: "fed", re: /\b(fed|fomc|federal reserve|interest rate|rate cut|rate hike)\b/i },
  { id: "btc", re: /\b(btc|bitcoin)\b/i },
  { id: "eth", re: /\b(eth|ethereum)\b/i },
];

export function topicKeys(text: string): string[] {
  const keys: string[] = [];
  const israel = /\b(israel|israeli)\b/i.test(text);
  const iran = /\b(iran|iranian)\b/i.test(text);
  const us = /\b(united states|u\.s\.a?|usa|\bus\b)\b/i.test(text);

  if (/\b(cuba|cuban|diaz[- ]?canel|díaz[- ]?canel)\b/i.test(text)) {
    keys.push("topic:cuba");
  }
  if (israel && iran) {
    keys.push("topic:israel-iran");
  } else if (us && iran) {
    keys.push("topic:us-iran");
  } else if (israel) {
    keys.push("topic:israel-iran");
  } else if (iran) {
    keys.push("topic:iran");
  }
  if (/\b(russia|russian|ukraine|ukrainian|putin)\b/i.test(text)) {
    keys.push("topic:russia-ukraine");
  }
  if (/\b(fed|fomc|federal reserve|interest rate|rate cut|rate hike)\b/i.test(text)) {
    keys.push("topic:fed");
  }
  if (/\b(btc|bitcoin)\b/i.test(text)) keys.push("topic:btc");
  if (/\b(eth|ethereum)\b/i.test(text)) keys.push("topic:eth");
  if (
    /\bbest ai model\b/i.test(text) ||
    (/\bai model\b/i.test(text) &&
      /\b(openai|google|anthropic|xai|x\.ai|grok|gemini|claude|deepseek|meta)\b/i.test(text))
  ) {
    keys.push("topic:best-ai-model");
  }
  return keys;
}

class UnionFind {
  private parent = new Map<string, string>();

  find(x: string): string {
    const p = this.parent.get(x);
    if (p === undefined) {
      this.parent.set(x, x);
      return x;
    }
    if (p !== x) {
      const root = this.find(p);
      this.parent.set(x, root);
      return root;
    }
    return x;
  }

  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(rb, ra);
  }
}

export interface ClusterInput {
  symbol: string;
  eventId?: string;
  negRiskGroupId?: string;
  question?: string;
}

export function clusterContracts(inputs: ClusterInput[]): Map<string, string> {
  const uf = new UnionFind();
  const keyToSymbols = new Map<string, string[]>();

  const addKey = (key: string, symbol: string) => {
    const list = keyToSymbols.get(key) ?? [];
    list.push(symbol);
    keyToSymbols.set(key, list);
  };

  for (const item of inputs) {
    uf.find(item.symbol);
    if (item.eventId) addKey(`event:${item.eventId}`, item.symbol);
    if (item.negRiskGroupId) addKey(`negrisk:${item.negRiskGroupId}`, item.symbol);
    const blob = `${item.question ?? ""} ${item.symbol}`;
    for (const topic of topicKeys(blob)) {
      addKey(topic, item.symbol);
    }
  }

  for (const symbols of keyToSymbols.values()) {
    const first = symbols[0];
    if (!first) continue;
    for (let i = 1; i < symbols.length; i += 1) {
      const other = symbols[i];
      if (other) uf.union(first, other);
    }
  }

  const assigned = new Map<string, string>();
  for (const item of inputs) {
    assigned.set(item.symbol, uf.find(item.symbol));
  }
  return assigned;
}

export function clusterFromUniverse(
  instruments: Instrument[],
  markets: Map<string, MarketInfo>,
): Map<string, string> {
  return clusterContracts(
    instruments.map((inst) => {
      const market = markets.get(inst.symbol);
      const input: ClusterInput = { symbol: inst.symbol };
      if (inst.event_id) input.eventId = inst.event_id;
      if (inst.neg_risk_group_id) input.negRiskGroupId = inst.neg_risk_group_id;
      const question = market?.question ?? inst.name;
      if (question) input.question = question;
      return input;
    }),
  );
}

export function clusterExposure(
  clusterIds: Map<string, string>,
  notionals: Map<string, number>,
): Map<string, number> {
  const exposure = new Map<string, number>();
  for (const [symbol, notional] of notionals) {
    const cluster = clusterIds.get(symbol) ?? symbol;
    exposure.set(cluster, (exposure.get(cluster) ?? 0) + notional);
  }
  return exposure;
}
