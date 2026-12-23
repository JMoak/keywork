import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Agent } from "./agent.ts";
import type { Usage } from "./messages.ts";
import { MockProvider, textTurn, toolCallTurn } from "./mock-provider.ts";
import {
  costBasis,
  costNanosOf,
  emptyCostRollup,
  formatCostNanos,
  groupCosts,
  knownCostNanos,
  mergeCostRollups,
  ratesFor,
  sessionCost,
  withTurnCost,
} from "./pricing.ts";
import type { MessageEntry, ModelChangeEntry } from "./session/entries.ts";
import { SessionStore } from "./session/store.ts";

const tokens = (inputTokens: number, outputTokens: number, extra: Partial<Usage> = {}): Usage => ({
  inputTokens,
  outputTokens,
  ...extra,
});

describe("costNanosOf", () => {
  it("prices input and output at the model's listed rates", () => {
    expect(costNanosOf(tokens(1_000_000, 1_000_000), "gpt-5-mini")).toBe(2_250_000_000);
  });

  it("returns undefined for an unknown model instead of pricing it free", () => {
    expect(costNanosOf(tokens(500, 500), "somebody/mystery-model")).toBeUndefined();
    expect(costNanosOf(tokens(500, 500), undefined)).toBeUndefined();
  });

  it("prices cache reads at the discounted rate, far below naive input math", () => {
    const cacheHeavy = tokens(0, 0, { cacheReadInputTokens: 1_000_000 });
    expect(costNanosOf(cacheHeavy, "gpt-5-mini")).toBe(25_000_000);
    expect(costNanosOf(tokens(1_000_000, 0), "gpt-5-mini")).toBe(250_000_000);
  });

  it("prices cache writes at the input rate when no premium is listed", () => {
    const writeHeavy = tokens(0, 0, { cacheCreationInputTokens: 1_000_000 });
    expect(costNanosOf(writeHeavy, "amazon.nova-lite-v1:0")).toBe(60_000_000);
  });

  it("prefers the provider-metered cost over table math", () => {
    const metered = tokens(1_000_000, 1_000_000, { costUsd: 0.5 });
    expect(costNanosOf(metered, "gpt-5-mini")).toBe(500_000_000);
  });

  it("prices Jev's input at TypeSafe's published rate and its output at nothing", () => {
    expect(costNanosOf(tokens(1_000_000, 50_000), "jev-1.13.0")).toBe(42_000_000);
    expect(costNanosOf(tokens(1_500, 30), "jev-1.13.0")).toBe(63_000);
  });
});

describe("ratesFor", () => {
  it("normalizes gateway prefixes, bedrock geo prefixes, and date suffixes", () => {
    const bare = ratesFor("gpt-5-mini");
    expect(bare).toBeDefined();
    expect(ratesFor("openai/gpt-5-mini")).toEqual(bare);
    expect(ratesFor("gpt-5-mini-2025-08-07")).toEqual(bare);
    expect(ratesFor("us.amazon.nova-lite-v1:0")).toEqual(ratesFor("amazon.nova-lite-v1:0"));
  });

  it("prices claude models by family, through dated ids and bedrock vendor prefixes", () => {
    const sonnet = ratesFor("claude-sonnet-5");
    expect(sonnet).toEqual({
      inputNanosPerToken: 2000,
      outputNanosPerToken: 10_000,
      cacheReadNanosPerToken: 200,
      cacheWriteNanosPerToken: 2500,
    });
    expect(ratesFor("anthropic/claude-sonnet-5")).toEqual(sonnet);
    expect(ratesFor("claude-haiku-4-5-20251001")).toEqual(ratesFor("claude-haiku-4-5"));
    expect(ratesFor("us.anthropic.claude-opus-5")).toEqual(ratesFor("claude-opus-5"));
    expect(ratesFor("claude-fable-5-1")?.cacheReadNanosPerToken).toBe(250);
    expect(ratesFor("claude-anything")).toBeUndefined();
  });
});

describe("withTurnCost", () => {
  it("stays exact across many tiny turns", () => {
    let rollup = emptyCostRollup();
    for (let turn = 0; turn < 100_000; turn += 1) {
      rollup = withTurnCost(rollup, tokens(3, 1), "gpt-5-nano");
    }
    expect(rollup.nanos).toBe(55_000_000);
    expect(rollup.pricedTurns).toBe(100_000);
    expect(formatCostNanos(rollup.nanos)).toBe("$0.055");
  });

  it("counts unknown-model turns as unpriced, never as free", () => {
    const rollup = withTurnCost(emptyCostRollup(), tokens(10, 10), undefined);
    expect(rollup).toEqual({ nanos: 0, pricedTurns: 0, meteredTurns: 0, unpricedTurns: 1 });
    expect(knownCostNanos(rollup)).toBeUndefined();
  });

  it("tallies metered turns separately from estimated ones", () => {
    let rollup = withTurnCost(emptyCostRollup(), tokens(10, 10, { costUsd: 0.01 }), undefined);
    rollup = withTurnCost(rollup, tokens(10, 10), "gpt-5-mini");
    expect(rollup.pricedTurns).toBe(2);
    expect(rollup.meteredTurns).toBe(1);
  });
});

describe("work covered by a plan", () => {
  const covered = tokens(700, 50, { cacheReadInputTokens: 250, billed: "plan" });

  it("is never priced, whatever model ran it or cost came with it", () => {
    const metered = { ...covered, costUsd: 0.5 };
    expect(costNanosOf(metered, "gpt-5")).toBeUndefined();
    expect(withTurnCost(emptyCostRollup(), metered, "gpt-5")).toEqual({
      ...emptyCostRollup(),
      planTurns: 1,
      planTokens: 1_000,
    });
  });

  it("is counted in tokens beside what was paid for, live and replayed from a log alike", () => {
    const paid = tokens(1_000_000, 0);
    const live = [covered, paid, covered].reduce(
      (rollup, usage) => withTurnCost(rollup, usage, "gpt-5-mini"),
      emptyCostRollup(),
    );
    const replayed = mergeCostRollups(
      sessionCost([messageEntry("a", covered), messageEntry("b", paid)], "gpt-5-mini"),
      sessionCost([messageEntry("c", covered)], "gpt-5-mini"),
    );

    expect(live).toEqual(replayed);
    expect(live).toMatchObject({ planTurns: 2, planTokens: 2_000, unpricedTurns: 0 });
    expect(knownCostNanos(live)).toBe(250_000_000);
    expect(costBasis(live, "gpt-5-mini")).toBe(
      "estimated from gpt-5-mini rates · 2,000 tokens covered by a plan",
    );
  });

  it("leaves the cost unknown when nothing was paid for, and says why", () => {
    const rollup = withTurnCost(emptyCostRollup(), covered, "gpt-5");
    expect(knownCostNanos(rollup)).toBeUndefined();
    expect(costBasis(rollup, "gpt-5")).toBe("1,000 tokens covered by a plan");
  });
});

describe("work its program did not say how it is paid", () => {
  const unsaid = tokens(700, 50, { billed: "unknown" });

  it("is given no price, not even the list one, and is counted among the turns without one", () => {
    expect(costNanosOf(unsaid, "gpt-5")).toBeUndefined();
    const rollup = withTurnCost(emptyCostRollup(), unsaid, "gpt-5");
    expect(rollup).toEqual({ ...emptyCostRollup(), unpricedTurns: 1, unknownBillingTurns: 1 });
    expect(knownCostNanos(rollup)).toBeUndefined();
    expect(costBasis(rollup, "gpt-5")).toBe("1 turn paid in a way its program did not say");
  });

  it("is told apart from what was paid for and from what a plan covered", () => {
    const covered = tokens(700, 50, { cacheReadInputTokens: 250, billed: "plan" });
    const live = [unsaid, tokens(1_000_000, 0), covered, unsaid].reduce(
      (rollup, usage) => withTurnCost(rollup, usage, "gpt-5-mini"),
      emptyCostRollup(),
    );
    const replayed = mergeCostRollups(
      sessionCost(
        [messageEntry("a", unsaid), messageEntry("b", tokens(1_000_000, 0))],
        "gpt-5-mini",
      ),
      sessionCost([messageEntry("c", covered), messageEntry("d", unsaid)], "gpt-5-mini"),
    );

    expect(live).toEqual(replayed);
    expect(live).toMatchObject({ pricedTurns: 1, unpricedTurns: 2, unknownBillingTurns: 2 });
    expect(knownCostNanos(live)).toBeUndefined();
    expect(costBasis(live, "gpt-5-mini")).toBe(
      "estimated from gpt-5-mini rates · 1,000 tokens covered by a plan · 2 turns paid in a way their program did not say",
    );
  });
});

describe("formatCostNanos", () => {
  it("renders compact dollars", () => {
    expect(formatCostNanos(4_200_000)).toBe("$0.0042");
    expect(formatCostNanos(50_000_000)).toBe("$0.05");
    expect(formatCostNanos(0)).toBe("$0.00");
    expect(formatCostNanos(1_234_567_890)).toBe("$1.23");
    expect(formatCostNanos(123_400_000)).toBe("$0.1234");
  });
});

describe("sessionCost", () => {
  it("derives cost from persisted usage, honoring model changes mid-session", () => {
    const entries = [
      messageEntry("a", tokens(1_000_000, 0)),
      modelChangeEntry("b", "gpt-5"),
      messageEntry("c", tokens(1_000_000, 0)),
    ];
    const rollup = sessionCost(entries, "gpt-5-mini");
    expect(rollup.nanos).toBe(1_500_000_000);
    expect(knownCostNanos(rollup)).toBe(1_500_000_000);
  });

  it("prices metered usage without needing any model on record", () => {
    const rollup = sessionCost([messageEntry("a", tokens(5, 5, { costUsd: 0.002 }))]);
    expect(knownCostNanos(rollup)).toBe(2_000_000);
    expect(rollup.meteredTurns).toBe(1);
  });
});

describe("groupCosts", () => {
  it("rolls sessions up under an injectable grouping key", () => {
    const first = [messageEntry("a", tokens(5, 5, { costUsd: 0.001 }))];
    const second = [messageEntry("b", tokens(5, 5, { costUsd: 0.002 }))];
    const third = [messageEntry("c", tokens(5, 5, { costUsd: 0.004 }))];
    const grouped = groupCosts(
      [
        { sessionId: "s1", entries: first },
        { sessionId: "s2", entries: second },
        { sessionId: "s3", entries: third },
      ],
      (sessionId) => (sessionId === "s3" ? "solo" : "paired"),
    );
    expect(knownCostNanos(grouped.get("paired") ?? emptyCostRollup())).toBe(3_000_000);
    expect(knownCostNanos(grouped.get("solo") ?? emptyCostRollup())).toBe(4_000_000);
  });
});

describe("mergeCostRollups", () => {
  it("adds every counter", () => {
    const left = { nanos: 10, pricedTurns: 1, meteredTurns: 1, unpricedTurns: 0 };
    const right = { nanos: 5, pricedTurns: 2, meteredTurns: 0, unpricedTurns: 3 };
    expect(mergeCostRollups(left, right)).toEqual({
      nanos: 15,
      pricedTurns: 3,
      meteredTurns: 1,
      unpricedTurns: 3,
    });
  });
});

describe("costBasis", () => {
  const rollup = (pricedTurns: number, meteredTurns: number, unpricedTurns: number) => ({
    nanos: 0,
    pricedTurns,
    meteredTurns,
    unpricedTurns,
  });

  it("says how a total was reached, and owns up when part of it is missing", () => {
    expect(costBasis(rollup(0, 0, 2), "house-model")).toBe("no pricing for house-model");
    expect(costBasis(rollup(0, 0, 2), undefined)).toBe("no pricing for this model");
    expect(costBasis(rollup(3, 0, 1), "gpt-5")).toBe("3 priced turns · 1 more had no pricing");
    expect(costBasis(rollup(2, 2, 0), "gpt-5")).toBe("metered by the provider");
    expect(costBasis(rollup(2, 1, 0), "gpt-5")).toBe("partly metered, partly estimated");
    expect(costBasis(rollup(2, 0, 0), "gpt-5")).toBe("estimated from gpt-5 rates");
    expect(costBasis(rollup(2, 0, 0), undefined)).toBe("estimated from list rates");
  });
});

describe("Agent cost accounting", () => {
  it("accumulates cost across every segment of a tool-calling turn", async () => {
    const call = {
      type: "tool-call" as const,
      callId: "1",
      name: "noop",
      arguments: {},
    };
    const provider = new MockProvider(
      [toolCallTurn(call, tokens(100, 10)), textTurn("done", tokens(200, 20))],
      "gpt-5-mini",
    );
    const agent = new Agent({
      provider,
      tools: [{ name: "noop", description: "", parameters: {}, execute: async () => "ok" }],
    });
    await agent.send("go");
    expect(agent.cost()).toEqual({
      nanos: 100 * 250 + 10 * 2000 + 200 * 250 + 20 * 2000,
      pricedTurns: 2,
      meteredTurns: 0,
      unpricedTurns: 0,
    });
    expect(agent.modelId()).toBe("gpt-5-mini");
  });

  it("still counts the turn when the stream is interrupted mid-tool-loop", async () => {
    const call = {
      type: "tool-call" as const,
      callId: "1",
      name: "noop",
      arguments: {},
    };
    const provider = new MockProvider([toolCallTurn(call, tokens(50, 5))], "gpt-5-mini");
    const agent = new Agent({
      provider,
      tools: [
        {
          name: "noop",
          description: "",
          parameters: {},
          execute: async () => {
            agent.interrupt();
            return "ok";
          },
        },
      ],
    });
    await agent.send("go");
    expect(agent.cost().pricedTurns).toBe(1);
    expect(agent.cost().nanos).toBe(50 * 250 + 5 * 2000);
  });

  it("sums cache tokens and metered cost into usage totals", async () => {
    const usage = tokens(10, 5, {
      cacheReadInputTokens: 40,
      cacheCreationInputTokens: 8,
      costUsd: 0.003,
    });
    const agent = new Agent({
      provider: new MockProvider([textTurn("a", usage), textTurn("b", usage)]),
    });
    await agent.send("one");
    await agent.send("two");
    expect(agent.usage()).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      cacheReadInputTokens: 80,
      cacheCreationInputTokens: 16,
      costUsd: 0.006,
    });
    expect(agent.cost()).toEqual({
      nanos: 6_000_000,
      pricedTurns: 2,
      meteredTurns: 2,
      unpricedTurns: 0,
    });
  });
});

describe("SessionStore cost stats", () => {
  const scratchDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      scratchDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function scratchDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "keywork-pricing-"));
    scratchDirs.push(dir);
    return dir;
  }

  it("derives a metered session cost on read", async () => {
    const dir = await scratchDir();
    const store = await SessionStore.create(join(dir, "s.jsonl"), dir);
    await store.append(
      { role: "assistant", parts: [{ type: "text", text: "hi" }] },
      tokens(10, 5, { costUsd: 0.0042 }),
    );
    const reopened = await SessionStore.open(store.file);
    expect(knownCostNanos(reopened.stats().cost)).toBe(4_200_000);
  });
});

function messageEntry(id: string, usage?: Usage): MessageEntry {
  return {
    id,
    parentId: null,
    timestamp: "",
    type: "message",
    message: { role: "assistant", parts: [] },
    ...(usage !== undefined && { usage }),
  };
}

function modelChangeEntry(id: string, modelId: string): ModelChangeEntry {
  return { id, parentId: null, timestamp: "", type: "model_change", provider: "test", modelId };
}

describe("the 5.5 generation and GPT-6 rows", () => {
  it("prices each new id at its listed rates, cache reads included", () => {
    const listed = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
      inputNanosPerToken: input,
      outputNanosPerToken: output,
      cacheReadNanosPerToken: cacheRead,
      cacheWriteNanosPerToken: cacheWrite,
    });
    expect(ratesFor("claude-opus-5-5")).toEqual(listed(4000, 20_000, 200, 5000));
    expect(ratesFor("claude-sonnet-5-5")).toEqual(listed(2000, 10_000, 200, 2500));
    expect(ratesFor("claude-mythos-5-1")).toEqual(listed(10_000, 50_000, 250, 12_500));
    expect(ratesFor("gpt-6-sol")).toEqual(listed(2000, 10_000, 200, 2500));
    expect(ratesFor("gpt-6-luna")).toEqual(listed(100, 500, 10, 125));
    expect(ratesFor("gpt-6.1-sol")).toEqual(listed(2000, 10_000, 100, 2500));
    expect(ratesFor("us.anthropic.claude-opus-5-5")).toEqual(ratesFor("claude-opus-5-5"));
  });
});
