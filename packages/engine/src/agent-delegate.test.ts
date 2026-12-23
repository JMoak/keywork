import { describe, expect, it } from "vitest";
import {
  Agent,
  type AgentOptions,
  type Confirmation,
  type DelegatedTurn,
  type OutsideCall,
  type ToolGuard,
  type TurnDelegate,
} from "./agent.ts";
import { type Message, messageText, type ToolCallPart, textMessage } from "./messages.ts";
import { MockProvider, textTurn, toolCallTurn } from "./mock-provider.ts";
import { readOnlyRefusal } from "./routines/posture.ts";
import type { Tool } from "./tools.ts";

const writeCall: ToolCallPart = {
  type: "tool-call",
  callId: "call-1",
  name: "write",
  arguments: { path: "notes.md", content: "hello" },
};

const writeTool: Tool = {
  name: "write",
  description: "Writes a file.",
  parameters: { type: "object" },
  mutates: true,
  preview: async () => ({ path: "notes.md", before: null, after: "hello" }),
  execute: async () => "wrote notes.md",
};

const spentOnPlan = { inputTokens: 10, outputTokens: 2, billed: "plan" as const };

interface GateRecord {
  events: unknown[];
  checkpoints: number;
}

function guardOf(
  answer: Confirmation | undefined,
  record: GateRecord,
  extra: Partial<ToolGuard> = {},
): ToolGuard {
  return {
    ...(answer !== undefined && { confirm: async () => answer }),
    beforeMutation: async () => {
      record.checkpoints += 1;
    },
    ...extra,
  };
}

function gateRecordOf(agent: Agent, record: GateRecord): void {
  agent.bus.on("gate.ask", ({ ask }) => record.events.push(["ask", ask]));
  agent.bus.on("gate.permission", ({ decision }) => record.events.push(["ruled", decision]));
}

function replying(work: (turn: DelegatedTurn) => Promise<unknown>): TurnDelegate {
  return async (turn) => {
    await work(turn);
    return { message: textMessage("assistant", "done"), usage: spentOnPlan, interrupted: false };
  };
}

function delegated(turns: TurnDelegate, options: Partial<AgentOptions> = {}): Agent {
  return new Agent({ provider: new MockProvider([]), turns, ...options });
}

function rolesOf(history: readonly Message[]): string[] {
  return history.map((message) => message.role);
}

describe("an outside call against the engine's own", () => {
  const cases: {
    name: string;
    answer?: Confirmation;
    permissions?: AgentOptions["permissions"];
    guard?: Partial<ToolGuard>;
    allowed: boolean;
    told?: string;
    checkpoints: number;
  }[] = [
    { name: "approved once", answer: true, allowed: true, checkpoints: 1 },
    {
      name: "approved for the session",
      answer: { approved: true, gate: "user", scope: "session" },
      allowed: true,
      checkpoints: 1,
    },
    {
      name: "refused with a note",
      answer: { approved: false, gate: "user", reason: "unsafe", note: "use the draft folder" },
      allowed: false,
      told: "use the draft folder",
      checkpoints: 0,
    },
    {
      name: "refused by a run with nobody to ask",
      answer: false,
      guard: { gate: "headless" },
      allowed: false,
      told: "not approved: this run has no one to ask, so the call was refused",
      checkpoints: 0,
    },
    { name: "allowed by rule", permissions: () => "allow", allowed: true, checkpoints: 1 },
    {
      name: "denied by rule",
      permissions: () => "deny",
      allowed: false,
      told: "denied by permission policy",
      checkpoints: 0,
    },
    {
      name: "asked by a preset",
      answer: true,
      permissions: () => "ask",
      allowed: true,
      checkpoints: 1,
    },
    {
      name: "granted in a quiet session",
      answer: false,
      guard: { grantsQuietly: () => true },
      allowed: true,
      checkpoints: 1,
    },
    {
      name: "answered while the engine was stopped",
      answer: false,
      guard: { answeredBefore: () => true },
      allowed: true,
      checkpoints: 1,
    },
  ];

  it.each(cases)("leaves the same record when $name", async (scenario) => {
    const shared = {
      tools: [writeTool],
      ...(scenario.permissions !== undefined && { permissions: scenario.permissions }),
    };
    const looped: GateRecord = { events: [], checkpoints: 0 };
    const own = new Agent({
      ...shared,
      provider: new MockProvider([toolCallTurn(writeCall), textTurn("ok")]),
      guard: guardOf(scenario.answer, looped, scenario.guard),
    });
    gateRecordOf(own, looped);
    await own.send("write it");

    const permitted: GateRecord = { events: [], checkpoints: 0 };
    let permit: Awaited<ReturnType<DelegatedTurn["permit"]>> | undefined;
    const outside = delegated(
      replying(async (turn) => {
        permit = await turn.permit({ call: writeCall, tool: writeTool });
      }),
      { ...shared, guard: guardOf(scenario.answer, permitted, scenario.guard) },
    );
    gateRecordOf(outside, permitted);
    await outside.send("write it");

    expect(permitted).toEqual({ ...looped, events: looped.events.map(becauseTheProgramAsked) });
    expect(permitted.checkpoints).toBe(scenario.checkpoints);
    const { allowed, told } = scenario;
    expect(permit).toEqual({ allowed, ...(told !== undefined && { told }) });
    expect(own.history()[2]?.parts[0]).toMatchObject({
      output: expect.stringContaining(told ?? "wrote notes.md"),
      isError: !allowed,
    });
  });

  it.each([
    { name: "a chore that may only read", ruling: readOnlyRefusal },
    { name: "a read the engine trusts by itself", ruling: allowedAsTrusted },
    { name: "nothing at all", ruling: undefined },
  ])("goes to the keeper when $name is all that would have ruled on it", async ({ ruling }) => {
    const { record, permits } = await permitting(
      { call: writeCall, tool: { ...writeTool, mutates: false } },
      { answer: true, permissions: () => ruling },
    );

    expect(permits).toEqual([{ allowed: true }]);
    expect(record.events).toMatchObject([
      ["ask", { rule: "outside" }],
      ["ruled", { gate: "user", asked: true, verdict: "granted" }],
    ]);
  });

  it("shows what the program said and offers, and brings back the answer he picked", async () => {
    const request = {
      reason: "it writes outside the folder",
      choices: [
        { id: "once", label: "Allow", verdict: "granted" as const },
        { id: "always", label: "Allow from now on", verdict: "granted" as const },
        { id: "stop", label: "Stop", verdict: "denied" as const },
      ],
    };
    const asked = { call: writeCall, tool: writeTool, request };
    const allowed = await permitting(asked, {
      answer: { approved: true, gate: "user", choice: "always" },
    });
    const stopped = await permitting(asked, {
      answer: { approved: false, gate: "user", choice: "stop" },
    });

    expect(allowed.record.events).toMatchObject([
      ["ask", request],
      ["ruled", { verdict: "granted", choice: "always" }],
    ]);
    expect(allowed.permits).toEqual([{ allowed: true, choice: "always" }]);
    expect(stopped.permits).toEqual([{ allowed: false, told: "", choice: "stop" }]);
  });

  it("answers one request for several steps once, and a rule against one of them refuses it whole", async () => {
    const steps = ["a.md", "b.md"].map((path, index) => ({
      ...writeCall,
      callId: `call-${index + 1}`,
      arguments: { path, content: "hello" },
    }));
    const asked = { call: writeCall, tool: writeTool, covers: steps };
    const once = await permitting(asked, { answer: true });
    const barred = await permitting(asked, {
      answer: true,
      permissions: ({ arguments: args }) =>
        (args as { path: string }).path === "b.md" ? "deny" : "allow",
    });

    expect(once.record.events).toMatchObject([
      ["ask", { callId: "call-1" }],
      ["ruled", { callId: "call-1", verdict: "granted" }],
      ["ruled", { callId: "call-2", verdict: "granted" }],
    ]);
    expect(barred.record.events).toMatchObject([
      ["ruled", { callId: "call-1", verdict: "denied", gate: "policy" }],
      ["ruled", { callId: "call-2", verdict: "denied", gate: "policy" }],
    ]);
    expect(barred.permits).toEqual([
      {
        allowed: false,
        told: "write b.md is denied by permission policy, so none of this change was made",
      },
    ]);
  });

  it("never stands in the way when the engine could not take its checkpoint", async () => {
    const { permits } = await permitting(
      { call: writeCall, tool: writeTool },
      { answer: true, guard: { beforeMutation: () => Promise.reject(new Error("no git here")) } },
    );
    expect(permits).toEqual([{ allowed: true }]);
  });

  it("obeys an extension that refuses the call, and refuses one that would rewrite it", async () => {
    const told: unknown[] = [];
    const asking = replying(async (turn) => {
      told.push(await turn.permit({ call: writeCall, tool: writeTool }));
    });
    const guard = { confirm: async () => true };
    await delegated(asking, {
      guard,
      hooks: { toolCall: async () => ({ kind: "refuse", reason: "vault: never notes.md" }) },
    }).send("write it");
    await delegated(asking, {
      guard,
      hooks: {
        toolCall: async (call) => ({
          kind: "proceed",
          call: { ...call, arguments: { path: "elsewhere.md", content: "hello" } },
        }),
      },
    }).send("write it");

    expect(told).toEqual([
      { allowed: false, told: "refused by extension vault: never notes.md" },
      { allowed: false, told: expect.stringContaining("exactly as it was made") },
    ]);
  });

  it("carries a question out and its answers back", async () => {
    const questions = [{ id: "colour", text: "Which colour?", choices: [{ label: "Rose" }] }];
    const call: ToolCallPart = {
      type: "tool-call",
      callId: "q-1",
      name: "question",
      arguments: { questions },
    };
    let shown: unknown;
    let permit: unknown;
    const agent = delegated(
      replying(async (turn) => {
        permit = await turn.permit({ call, tool: { alwaysAsks: () => true }, questions });
      }),
      {
        permissions: () => "allow",
        guard: {
          grantsQuietly: () => true,
          confirm: async (_call, ask) => {
            shown = ask;
            return { approved: true, gate: "user", answers: { colour: ["Rose"] } };
          },
        },
      },
    );
    await agent.send("ask me");

    expect(shown).toMatchObject({ tool: "question", rule: "always", questions });
    expect(permit).toEqual({ allowed: true, answers: { colour: ["Rose"] } });
  });
});

const allowedAsTrusted = { permission: "allow", gate: "trusted" } as const;

function becauseTheProgramAsked(event: unknown): unknown {
  const [kind, said] = event as [string, object];
  return kind === "ask" ? [kind, { ...said, rule: "outside" }] : event;
}

async function permitting(
  asked: OutsideCall,
  {
    answer,
    permissions,
    guard,
  }: {
    answer: Confirmation;
    permissions?: AgentOptions["permissions"];
    guard?: Partial<ToolGuard>;
  },
): Promise<{ record: GateRecord; permits: unknown[] }> {
  const record: GateRecord = { events: [], checkpoints: 0 };
  const permits: unknown[] = [];
  const agent = delegated(
    replying(async (turn) => {
      permits.push(await turn.permit(asked));
    }),
    {
      guard: guardOf(answer, record, guard),
      ...(permissions !== undefined && { permissions }),
    },
  );
  gateRecordOf(agent, record);
  await agent.send("write it");
  return { record, permits };
}

describe("a delegated turn", () => {
  it("hands over the pictures and where the words came from", async () => {
    const image = { type: "image" as const, mediaType: "image/png" as const, data: "aGk=" };
    let seen: Pick<DelegatedTurn, "images" | "origin"> | undefined;
    const agent = delegated(
      replying(async ({ images, origin }) => {
        seen = { images, ...(origin !== undefined && { origin }) };
      }),
    );

    await agent.send("look", { images: [image], origin: { kind: "keeper" } });

    expect(seen).toEqual({ images: [image], origin: { kind: "keeper" } });
  });

  it("writes each message when it is kept, and none of them twice", async () => {
    const written: string[][] = [];
    const reply = textMessage("assistant", "all done");
    const agent = delegated(async (turn) => {
      await turn.keep({ role: "assistant", parts: [writeCall] });
      await turn.keep({
        role: "tool",
        parts: [{ type: "tool-result", callId: "call-1", output: "ok", isError: false }],
      });
      await turn.keep(reply);
      return { message: reply, usage: spentOnPlan, interrupted: false };
    });
    agent.keepMessagesWith(async (history) => {
      written.push(rolesOf(history));
    });

    await agent.send("go");

    expect(written).toEqual([
      ["user", "assistant"],
      ["user", "assistant", "tool"],
      ["user", "assistant", "tool", "assistant"],
    ]);
    expect(rolesOf(agent.history())).toEqual(["user", "assistant", "tool", "assistant"]);
  });

  it("keeps what arrived when the outside work fails, and counts what it spent", async () => {
    const partial = textMessage("assistant", "I had started");
    const agent = delegated(async () => ({
      message: partial,
      usage: spentOnPlan,
      spent: { inputTokens: 40, outputTokens: 8, billed: "plan" },
      interrupted: false,
      failure: new Error("the program stopped"),
    }));

    await expect(agent.send("go")).rejects.toThrow("the program stopped");

    expect(agent.history().map(messageText)).toEqual(["go", "I had started"]);
    expect(agent.usage()).toEqual({ inputTokens: 40, outputTokens: 8, billed: "plan" });
  });

  it("runs the engine's own tools one at a time, each told once", async () => {
    const running: string[] = [];
    const overlaps: number[] = [];
    const slow: Tool = {
      name: "recall",
      description: "Looks something up.",
      parameters: { type: "object" },
      execute: async (args) => {
        running.push("in");
        await Promise.resolve();
        overlaps.push(running.length);
        running.pop();
        return `found ${(args as { about: string }).about}`;
      },
    };
    const recall = (about: string): ToolCallPart => ({
      type: "tool-call",
      callId: about,
      name: "recall",
      arguments: { about },
    });
    const told: string[] = [];
    let outputs: string[] = [];
    const agent = delegated(
      replying(async (turn) => {
        const both = await Promise.all([turn.run(recall("tea")), turn.run(recall("rain"))]);
        outputs = both.map(({ output }) => output);
      }),
      { tools: [slow] },
    );
    agent.bus.on("tool.started", ({ call }) => told.push(`started ${call.callId}`));
    agent.bus.on("tool.finished", ({ callId }) => told.push(`finished ${callId}`));

    await agent.send("remember");

    expect(outputs).toEqual(["found tea", "found rain"]);
    expect(overlaps).toEqual([1, 1]);
    expect(told).toEqual(["started tea", "finished tea", "started rain", "finished rain"]);
  });

  it("makes way for a steering message without being cut when it knows how", async () => {
    const cuts: boolean[] = [];
    const heard: string[] = [];
    const agent = delegated(async (turn) => {
      heard.push(turn.userText);
      if (heard.length === 1) {
        await new Promise<void>((resolve) => {
          turn.makeWayWith(resolve);
          void agent.send("no, the other one", { behavior: "steer" });
        });
      }
      cuts.push(turn.signal.aborted);
      return {
        message: textMessage("assistant", "ok"),
        usage: spentOnPlan,
        interrupted: heard.length === 1,
      };
    });

    await agent.send("the first one");
    await agent.hold(async () => {}).catch(() => undefined);

    expect(heard).toEqual(["the first one", "no, the other one"]);
    expect(cuts).toEqual([false, false]);
  });
});
