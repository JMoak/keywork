import {
  type Agent,
  type AgentContext,
  addUsage,
  type CacheMiss,
  type ContextReading,
  type CostRollup,
  carriesUsage,
  contextBudgetFor,
  costBasis,
  costNanosOf,
  declaredContextWindow,
  type EffortLevel,
  emptyCostRollup,
  formatCostNanos,
  formatTokenCount,
  knownCostNanos,
  type MemoryDecision,
  mergeCostRollups,
  modelReferenceOf,
  planWords,
  readAgentContext,
  turnsCounted,
  type Usage,
} from "@keywork/engine";
import { contextReadout } from "./context-map.ts";

export class SessionLedger {
  sessionId: string | undefined;
  arc: string | undefined;
  bot: string | undefined;
  private readonly retired = new Map<string, ModelTotals>();
  private readonly deciderSpend = new Map<string, DeciderSpend>();
  private map: { agent: Agent; messages: number; map: AgentContext } | undefined;
  private readonly decisions: MemoryDecision[] = [];

  retire(agent: Agent): void {
    const key = ledgerKey(agent);
    const carried = this.retired.get(key);
    this.retired.set(
      key,
      carried === undefined ? liveTotals(agent) : add(carried, liveTotals(agent)),
    );
  }

  recordDecision(decision: MemoryDecision, replayed = false): void {
    this.decisions.push(decision);
    if (replayed) return;
    const { model, inputTokens } = decision;
    if (model === undefined || inputTokens === undefined) return;
    const spent = this.deciderSpend.get(model) ?? { decisions: 0, inputTokens: 0 };
    this.deciderSpend.set(model, {
      decisions: spent.decisions + 1,
      inputTokens: spent.inputTokens + inputTokens,
    });
  }

  usageSummary(agent: Agent | undefined): string {
    if (agent === undefined) return "";
    const miss = agent.cacheMiss();
    return [this.spendSummary(agent), ...(miss === undefined ? [] : [cacheMissNote(miss)])]
      .filter((part) => part !== "")
      .join(" · ");
  }

  costReport(agent: Agent | undefined): string {
    if (agent === undefined) return "no provider · nothing to meter";
    const { usage, cost } = this.sessionTotals(agent);
    if (!carriesUsage(usage) && turnsCounted(cost) === 0) {
      return "no usage yet · send a prompt first";
    }
    const rows = this.rows(agent);
    const perModel =
      rows.length < 2 ? [] : rows.map(([reference, totals]) => modelLine(reference, totals));
    const miss = agent.cacheMiss();
    return [
      tokenLine(usage),
      costLine(cost, agent.modelId(), agent.effort()),
      ...(miss === undefined ? [] : [cacheMissLine(miss)]),
      ...perModel,
      ...[...this.deciderSpend].map(([model, spent]) => deciderLine(model, spent)),
    ].join("\n");
  }

  contextReading(agent: Agent | undefined): ContextReading | undefined {
    return this.contextMap(agent);
  }

  memoryDecisions(): readonly MemoryDecision[] {
    return this.decisions;
  }

  contextMap(agent: Agent | undefined): AgentContext | undefined {
    if (agent === undefined) return undefined;
    const messages = agent.history().length;
    if (this.map?.agent === agent && this.map.messages === messages) return this.map.map;
    const map = readAgentContext(agent, contextBudgetFor(declaredContextWindow(agent.provider)));
    this.map = { agent, messages, map };
    return map;
  }

  contextReport(agent: Agent | undefined): string {
    const map = this.contextMap(agent);
    if (map === undefined) return "no provider · nothing to measure";
    return contextReadout(map).join("\n");
  }

  spendSummary(agent: Agent): string {
    const { usage, cost } = this.sessionTotals(agent);
    const known = knownCostNanos(cost);
    if (known !== undefined) return formatCostNanos(known);
    return usage.inputTokens + usage.outputTokens === 0
      ? ""
      : `${formatTokenCount(usage.inputTokens)} in ${formatTokenCount(usage.outputTokens)} out`;
  }

  private sessionTotals(agent: Agent): ModelTotals {
    return this.rows(agent)
      .map(([, totals]) => totals)
      .reduce(add, { usage: { inputTokens: 0, outputTokens: 0 }, cost: emptyCostRollup() });
  }

  private rows(agent: Agent): [string, ModelTotals][] {
    const rows = new Map(this.retired);
    const key = ledgerKey(agent);
    const carried = rows.get(key);
    rows.set(key, carried === undefined ? liveTotals(agent) : add(carried, liveTotals(agent)));
    return [...rows].filter(
      ([, totals]) => carriesUsage(totals.usage) || totals.cost.unpricedTurns > 0,
    );
  }
}

interface DeciderSpend {
  decisions: number;
  inputTokens: number;
}

interface ModelTotals {
  usage: Usage;
  cost: CostRollup;
}

function liveTotals(agent: Agent): ModelTotals {
  return { usage: agent.usage(), cost: agent.cost() };
}

function add(left: ModelTotals, right: ModelTotals): ModelTotals {
  return {
    usage: addUsage(left.usage, right.usage),
    cost: mergeCostRollups(left.cost, right.cost),
  };
}

function ledgerKey(agent: Agent): string {
  return modelReferenceOf(agent.provider) ?? agent.provider.name;
}

function tokenLine(usage: Usage): string {
  const parts = [`tokens ${usage.inputTokens}▸${usage.outputTokens}`];
  const read = usage.cacheReadInputTokens ?? 0;
  const written = usage.cacheCreationInputTokens ?? 0;
  if (read > 0) parts.push(`cache read ${read}`);
  if (written > 0) parts.push(`cache write ${written}`);
  return parts.join(" · ");
}

function costLine(
  cost: CostRollup,
  modelId: string | undefined,
  effort: EffortLevel | undefined,
): string {
  const line = spendLine(cost, modelId);
  return effort === undefined ? line : `${line} · effort ${effort}`;
}

function spendLine(cost: CostRollup, modelId: string | undefined): string {
  const known = knownCostNanos(cost);
  const basis = costBasis(cost, modelId);
  if (known !== undefined) return `cost ${formatCostNanos(known)} · ${basis}`;
  if (cost.pricedTurns > 0) return `cost ${formatCostNanos(cost.nanos)} across ${basis}`;
  if (cost.unpricedTurns === 0 && planWords(cost) !== undefined) return `no cost · ${basis}`;
  return `cost unknown · ${basis}`;
}

function modelLine(reference: string, totals: ModelTotals): string {
  const known = knownCostNanos(totals.cost);
  const turns = turnsCounted(totals.cost);
  const paid =
    known !== undefined
      ? formatCostNanos(known)
      : totals.cost.pricedTurns > 0
        ? `${formatCostNanos(totals.cost.nanos)} + ${totals.cost.unpricedTurns} unpriced`
        : totals.cost.unpricedTurns > 0
          ? "no pricing"
          : undefined;
  const spend = [paid, planWords(totals.cost)].filter(Boolean).join(" · ") || "no pricing";
  return `  ${reference} · ${turns} ${turns === 1 ? "turn" : "turns"} · ${totals.usage.inputTokens}▸${totals.usage.outputTokens} · ${spend}`;
}

function deciderLine(model: string, spent: DeciderSpend): string {
  const nanos = costNanosOf({ inputTokens: spent.inputTokens, outputTokens: 0 }, model);
  const decisions = spent.decisions === 1 ? "1 decision" : `${spent.decisions} decisions`;
  const spend = nanos === undefined ? "no pricing" : formatCostNanos(nanos);
  return `decider ${model} · ${decisions} · ${spent.inputTokens} input tokens · ${spend}`;
}

function cacheMissNote(miss: CacheMiss): string {
  return `cache missed: ${miss.cause}`;
}

function cacheMissLine(miss: CacheMiss): string {
  const tokens = miss.missedTokens;
  return tokens === undefined
    ? cacheMissNote(miss)
    : `${cacheMissNote(miss)} · about ${formatTokenCount(tokens)} tokens past the change`;
}
