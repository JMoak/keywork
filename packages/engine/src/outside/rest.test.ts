import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent } from "../agent.ts";
import { MockProvider } from "../mock-provider.ts";
import { toolScope } from "../tools/confine.ts";
import type { OutsideDialect, OutsideLink } from "./dialect.ts";
import { OutsideConversations } from "./turns.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const minute = 60_000;

describe("how long a quiet program stays", () => {
  it("stays half an hour, so that what was allowed for this session still holds", async () => {
    const world = conversations();
    await world.say("one");
    await vi.advanceTimersByTimeAsync(29 * minute);
    expect(world.awake()).toEqual(["one"]);
    await world.say("one");
    await vi.advanceTimersByTimeAsync(29 * minute);
    expect(world.awake()).toEqual(["one"]);
    await vi.advanceTimersByTimeAsync(2 * minute);
    expect(world.awake()).toEqual([]);
  });

  it("is asked what is worth keeping long before that, and once", async () => {
    const world = conversations();
    for (const _ of [1, 2, 3]) await world.say("one");
    await vi.advanceTimersByTimeAsync(3 * minute);
    expect(world.learned).toEqual(["one"]);
    await vi.advanceTimersByTimeAsync(20 * minute);
    expect(world.learned).toEqual(["one"]);
    expect(world.awake()).toEqual(["one"]);
  });

  it("makes room for the newest six, and never sends away one that left something running", async () => {
    const world = conversations();
    world.leftRunning.add("a");
    for (const name of ["a", "b", "c", "d", "e", "f", "g"]) await world.say(name);
    await world.say("b");
    await world.say("h");
    await vi.advanceTimersByTimeAsync(0);
    expect(world.awake()).toEqual(["a", "b", "d", "e", "f", "g", "h"]);
  });
});

function conversations() {
  const open = new Set<string>();
  const world = {
    learned: [] as string[],
    leftRunning: new Set<string>(),
    awake: () => [...open].sort(),
    say: (name: string) => agentOf(name).send("hello"),
  };
  const held = new OutsideConversations({ notice: () => undefined });
  const agents = new Map<string, Agent>();

  function agentOf(name: string): Agent {
    const known = agents.get(name);
    if (known !== undefined) return known;
    let session: string | undefined;
    const agent: Agent = new Agent({
      provider: new MockProvider([]),
      tools: [],
      turns: held.turnsFor({
        sessionId: name,
        dialect: dialectFor(name),
        place: { scope: toolScope(process.cwd()) },
        command: () => ({ name: "claude", file: "claude", args: [] }),
        settings: async () => ({}),
        instructions: async () => "",
        notes: async () => undefined,
        earlier: () => agent.history(),
        tools: () => [],
        remembered: () => session,
        remember: async (begun) => {
          session = begun;
        },
        learn: async () => {
          world.learned.push(name);
          await held.askAside(name, "what is worth keeping?");
        },
      }),
    });
    agents.set(name, agent);
    return agent;
  }

  function dialectFor(name: string): OutsideDialect {
    return {
      id: "claude",
      label: "Claude",
      program: "claude",
      look: async () => ({ standing: "ready", models: [], modes: [] }),
      open: async ({ stage }): Promise<OutsideLink> => {
        open.add(name);
        return {
          session: name,
          working: () => false,
          leftRunning: () => world.leftRunning.has(name),
          helpersOut: () => 0,
          stopHelpers: async () => false,
          say: async () => stage.ended({ outcome: "completed" }),
          steer: async () => false,
          interrupt: async () => undefined,
          close: async () => void open.delete(name),
          kill: async () => void open.delete(name),
        };
      },
    };
  }
  return world;
}
