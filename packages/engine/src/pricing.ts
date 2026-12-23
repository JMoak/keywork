import type { Usage } from "./messages.ts";
import type { SessionEntry } from "./session/entries.ts";

export interface ModelRates {
  inputNanosPerToken: number;
  outputNanosPerToken: number;
  cacheReadNanosPerToken: number;
  cacheWriteNanosPerToken: number;
}

export interface CostRollup {
  nanos: number;
  pricedTurns: number;
  meteredTurns: number;
  unpricedTurns: number;
  planTurns?: number;
  planTokens?: number;
  /** How many of the unpriced turns have no price because their program did not say how it is paid. */
  unknownBillingTurns?: number;
}

export function emptyCostRollup(): CostRollup {
  return { nanos: 0, pricedTurns: 0, meteredTurns: 0, unpricedTurns: 0 };
}

export function ratesFor(modelId: string): ModelRates | undefined {
  return rateTable.get(canonicalModelId(modelId));
}

export function retirementOf(modelId: string): string | undefined {
  return retirements.get(canonicalModelId(modelId));
}

export function costNanosOf(usage: Usage, modelId: string | undefined): number | undefined {
  if (coveredByPlan(usage) || billingUnknown(usage)) return undefined;
  if (usage.costUsd !== undefined) return Math.round(usage.costUsd * nanosPerDollar);
  const rates = modelId === undefined ? undefined : ratesFor(modelId);
  if (rates === undefined) return undefined;
  return (
    usage.inputTokens * rates.inputNanosPerToken +
    usage.outputTokens * rates.outputNanosPerToken +
    (usage.cacheReadInputTokens ?? 0) * rates.cacheReadNanosPerToken +
    (usage.cacheCreationInputTokens ?? 0) * rates.cacheWriteNanosPerToken
  );
}

export function coveredByPlan(usage: Usage): boolean {
  return usage.billed === "plan";
}

export function planTokensOf(usage: Usage): number {
  return coveredByPlan(usage) ? tokensOf(usage) : 0;
}

export function carriesUsage(usage: Usage): boolean {
  return usage.costUsd !== undefined || tokensOf(usage) > 0;
}

export function withTurnCost(
  rollup: CostRollup,
  usage: Usage,
  modelId: string | undefined,
): CostRollup {
  if (!carriesUsage(usage)) return rollup;
  if (coveredByPlan(usage)) return withPlanTurns(rollup, 1, tokensOf(usage));
  const nanos = costNanosOf(usage, modelId);
  if (nanos === undefined) {
    const unpriced = { ...rollup, unpricedTurns: rollup.unpricedTurns + 1 };
    return withUnknownBilling(unpriced, billingUnknown(usage) ? 1 : 0);
  }
  return {
    ...rollup,
    nanos: rollup.nanos + nanos,
    pricedTurns: rollup.pricedTurns + 1,
    meteredTurns: rollup.meteredTurns + (usage.costUsd === undefined ? 0 : 1),
  };
}

export function mergeCostRollups(left: CostRollup, right: CostRollup): CostRollup {
  const merged: CostRollup = {
    ...left,
    nanos: left.nanos + right.nanos,
    pricedTurns: left.pricedTurns + right.pricedTurns,
    meteredTurns: left.meteredTurns + right.meteredTurns,
    unpricedTurns: left.unpricedTurns + right.unpricedTurns,
  };
  const withPlans = withPlanTurns(merged, right.planTurns ?? 0, right.planTokens ?? 0);
  return withUnknownBilling(withPlans, right.unknownBillingTurns ?? 0);
}

export function turnsCounted(rollup: CostRollup): number {
  return rollup.pricedTurns + rollup.unpricedTurns + (rollup.planTurns ?? 0);
}

export function knownCostNanos(rollup: CostRollup): number | undefined {
  return rollup.pricedTurns > 0 && rollup.unpricedTurns === 0 ? rollup.nanos : undefined;
}

export function costBasis(rollup: CostRollup, modelId: string | undefined): string {
  const unsaid = rollup.unknownBillingTurns ?? 0;
  const apart = [planWords(rollup), unknownBillingWords(unsaid)].filter(
    (words) => words !== undefined,
  );
  if (apart.length === 0) return pricedBasis(rollup, modelId);
  const priceable = { ...rollup, unpricedTurns: rollup.unpricedTurns - unsaid };
  const paid = priceable.pricedTurns + priceable.unpricedTurns > 0;
  return [...(paid ? [pricedBasis(priceable, modelId)] : []), ...apart].join(" · ");
}

export function planWords(rollup: CostRollup): string | undefined {
  return rollup.planTurns === undefined
    ? undefined
    : `${countOf(rollup.planTokens ?? 0)} tokens covered by a plan`;
}

function unknownBillingWords(turns: number): string | undefined {
  if (turns === 0) return undefined;
  return turns === 1
    ? "1 turn paid in a way its program did not say"
    : `${turns} turns paid in a way their program did not say`;
}

function pricedBasis(rollup: CostRollup, modelId: string | undefined): string {
  if (rollup.pricedTurns === 0) return `no pricing for ${modelId ?? "this model"}`;
  if (rollup.unpricedTurns > 0) {
    return `${rollup.pricedTurns} priced turns · ${rollup.unpricedTurns} more had no pricing`;
  }
  if (rollup.meteredTurns === rollup.pricedTurns) return "metered by the provider";
  if (rollup.meteredTurns > 0) return "partly metered, partly estimated";
  return `estimated from ${modelId ?? "list"} rates`;
}

export function sessionCost(
  entries: readonly SessionEntry[],
  fallbackModelId?: string,
): CostRollup {
  let modelId = fallbackModelId;
  let rollup = emptyCostRollup();
  for (const entry of entries) {
    if (entry.type === "model_change") {
      modelId = entry.modelId;
      continue;
    }
    const usage = usageOf(entry);
    if (usage !== undefined) rollup = withTurnCost(rollup, usage, modelId);
  }
  return rollup;
}

export interface SessionCostSource {
  sessionId: string;
  entries: readonly SessionEntry[];
  modelId?: string;
}

export function groupCosts<K>(
  sessions: readonly SessionCostSource[],
  keyOf: (sessionId: string) => K,
): Map<K, CostRollup> {
  const groups = new Map<K, CostRollup>();
  for (const session of sessions) {
    const key = keyOf(session.sessionId);
    const cost = sessionCost(session.entries, session.modelId);
    const existing = groups.get(key);
    groups.set(key, existing === undefined ? cost : mergeCostRollups(existing, cost));
  }
  return groups;
}

export function formatCostNanos(nanos: number): string {
  const dollars = nanos / nanosPerDollar;
  if (dollars >= 1) return `$${dollars.toFixed(2)}`;
  return `$${trimToTwoDecimalsMinimum(dollars.toFixed(4))}`;
}

const nanosPerDollar = 1_000_000_000;

const rateTable = new Map<string, ModelRates>(
  Object.entries({
    "gpt-5": listed({ input: 1.25, output: 10, cacheRead: 0.125 }),
    "gpt-5-mini": listed({ input: 0.25, output: 2, cacheRead: 0.025 }),
    "gpt-5-nano": listed({ input: 0.05, output: 0.4, cacheRead: 0.005 }),
    "gpt-5.4": listed({ input: 2.5, output: 15, cacheRead: 0.25 }),
    "gpt-5.4-mini": listed({ input: 0.75, output: 4.5, cacheRead: 0.075 }),
    "gpt-5.4-nano": listed({ input: 0.2, output: 1.25, cacheRead: 0.02 }),
    "gpt-5.6-sol": listed({ input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 }),
    "gpt-5.6-luna": listed({ input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 }),
    "gpt-6-astra": listed({ input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 }),
    "gpt-6-sol": listed({ input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }),
    "gpt-6-luna": listed({ input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }),
    "gpt-6.1-sol": listed({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }),
    "claude-fable-5-1": listed({ input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 }),
    "claude-mythos-5-1": listed({ input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 }),
    "claude-fable-5": listed({ input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 }),
    "claude-mythos-5": listed({ input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 }),
    "claude-opus-5-5": listed({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }),
    "claude-opus-5": listed({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }),
    "claude-opus-4-8": listed({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }),
    "claude-opus-4-7": listed({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }),
    "claude-opus-4-6": listed({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }),
    "claude-opus-4-5": listed({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }),
    "claude-sonnet-5-5": listed({ input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }),
    "claude-sonnet-5": listed({ input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }),
    "claude-sonnet-4-6": listed({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }),
    "claude-sonnet-4-5": listed({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }),
    "claude-haiku-4-5": listed({ input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 }),
    "amazon.nova-micro-v1:0": listed({ input: 0.035, output: 0.14, cacheRead: 0.009 }),
    "amazon.nova-lite-v1:0": listed({ input: 0.06, output: 0.24, cacheRead: 0.015 }),
    "amazon.nova-pro-v1:0": listed({ input: 0.8, output: 3.2, cacheRead: 0.2 }),
    "jev-1.13.0": listed({ input: 0.042, output: 0 }),
    "jev-1.14.0": listed({ input: 0.042, output: 0 }),
  }),
);

const retirements = new Map<string, string>([["claude-sonnet-4-5", "2026-11-30"]]);

interface ListedDollarsPerMillionTokens {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

function listed(dollars: ListedDollarsPerMillionTokens): ModelRates {
  return {
    inputNanosPerToken: nanosPerToken(dollars.input),
    outputNanosPerToken: nanosPerToken(dollars.output),
    cacheReadNanosPerToken: nanosPerToken(dollars.cacheRead ?? dollars.input),
    cacheWriteNanosPerToken: nanosPerToken(dollars.cacheWrite ?? dollars.input),
  };
}

function nanosPerToken(dollarsPerMillionTokens: number): number {
  return Math.round(dollarsPerMillionTokens * 1000);
}

function canonicalModelId(modelId: string): string {
  return modelId
    .slice(modelId.lastIndexOf("/") + 1)
    .toLowerCase()
    .replace(/^(us|eu|apac|jp|au)\./, "")
    .replace(/^anthropic\./, "")
    .replace(/-20\d{2}-?\d{2}-?\d{2}$/, "");
}

function usageOf(entry: SessionEntry): Usage | undefined {
  switch (entry.type) {
    case "message":
    case "compaction":
    case "branch_summary":
      return entry.usage;
    default:
      return undefined;
  }
}

function withPlanTurns(rollup: CostRollup, turns: number, tokens: number): CostRollup {
  if (turns === 0) return rollup;
  return {
    ...rollup,
    planTurns: (rollup.planTurns ?? 0) + turns,
    planTokens: (rollup.planTokens ?? 0) + tokens,
  };
}

function billingUnknown(usage: Usage): boolean {
  return usage.billed === "unknown";
}

function withUnknownBilling(rollup: CostRollup, turns: number): CostRollup {
  if (turns === 0) return rollup;
  return { ...rollup, unknownBillingTurns: (rollup.unknownBillingTurns ?? 0) + turns };
}

function tokensOf(usage: Usage): number {
  return (
    usage.inputTokens +
    usage.outputTokens +
    (usage.cacheReadInputTokens ?? 0) +
    (usage.cacheCreationInputTokens ?? 0)
  );
}

function countOf(tokens: number): string {
  return tokens.toLocaleString("en-US");
}

function trimToTwoDecimalsMinimum(fixed: string): string {
  const shortest = fixed.indexOf(".") + 3;
  let end = fixed.length;
  while (end > shortest && fixed[end - 1] === "0") end -= 1;
  return fixed.slice(0, end);
}
