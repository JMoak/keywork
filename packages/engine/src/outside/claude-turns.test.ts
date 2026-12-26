import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent, type Confirmation } from "../agent.ts";
import { type Message, messageText, type ToolCallPart } from "../messages.ts";
import { MockProvider } from "../mock-provider.ts";
import { processExists } from "../proc.ts";
import {
  type ClaudeScript,
  type ClaudeStep,
  type ClaudeTool,
  installClaude,
} from "../testing/outside-claude.ts";
import { toolScope } from "../tools/confine.ts";
import { claudeDialect } from "./claude.ts";
import { OutsideConversations, type OutsideTimes } from "./turns.ts";

let dir: string;
let work: string;
let closing: OutsideConversations[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "keywork-claude-turns-"));
  work = join(dir, "work");
  await mkdir(work);
  await mkdir(join(dir, "bin"));
});

afterEach(async () => {
  await Promise.all(closing.map((conversations) => conversations.close()));
  closing = [];
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("a conversation with the keeper's own Claude", () => {
  it("keeps the words, the steps and one count for each reply, however the words arrive", async () => {
    const seat = seated([
      [
        { think: "Look first." },
        { say: "I will look." },
        { tool: "Bash", input: { command: "ls" }, output: "notes.md", usage: [20, 40, 10] },
        { say: "There is one note.", unstreamed: true },
        { say: "That is all." },
        { usage: [30, 60, 5] },
      ],
    ]);

    const picture = { type: "image", mediaType: "image/png", data: "aGk=" } as const;
    await seat.agent.send("what is here?", { images: [picture] });

    expect(shape(seat.agent.history())).toEqual([
      "user: what is here?",
      "assistant: I will look.",
      "tool: notes.md",
      expect.stringMatching(/^assistant: There is one note\.\s*That is all\.$/),
    ]);
    expect(seat.agent.usage()).toEqual({
      inputTokens: 50,
      outputTokens: 15,
      cacheReadInputTokens: 100,
      billed: "plan",
    });
    expect(seat.said()).toEqual([
      [
        { type: "text", text: "what is here?" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
      ],
    ]);
  });

  it("rests when it is quiet and picks the same conversation up again", async () => {
    const seat = seated([], { times: { restAfterMs: 50 } });
    await seat.agent.send("one");
    await vi.waitUntil(() => !seat.running(), patiently);
    await seat.agent.send("two");
    const [first, second] = seat.shim.starts();
    expect(first?.args).toContain("--session-id");
    expect(second?.args.slice(-4, -2)).toEqual(["--resume", seat.remembered]);
    expect(seat.said().map(textOf)).toEqual(["one", "two"]);
  });

  it.each(["in a result", "on stderr"] as const)(
    "begins again with a short retelling when the old conversation is gone, said %s",
    async (lostSessionSaid) => {
      const seat = seated([], { script: { lostSessionSaid } });
      await seat.agent.send("one");
      await seat.conversations.release("s1");
      const lost = "11111111-1111-4111-8111-111111111111";
      seat.remembered = lost;
      await seat.agent.send("two");
      expect(seat.remembered).not.toBe(lost);
      expect(textOf(seat.said().at(-1))).toMatch(/one[\s\S]*two$/);
    },
  );

  it("stops when it is told to, and goes on in the same program", async () => {
    const seat = seated([[{ say: "Working." }, { until: "stopped" }], [{ say: "Yes." }]]);
    const turn = seat.agent.send("work");
    await vi.waitUntil(() => seat.streamed().includes("Working."), patiently);
    seat.agent.interrupt();
    await turn;
    expect(seat.interruptions).toBe(1);
    await seat.agent.send("still there?");
    expect(seat.streamed()).toContain("Yes.");
    expect(seat.shim.starts()).toHaveLength(1);
  });

  it.each<[string, Partial<ClaudeScript>, boolean]>([
    ["it does not listen", { deaf: true, staysAfterGoodbye: true }, false],
    ["it would go on with what was said after", { keepsQueueAtStop: true }, true],
  ])("ends the program by force, children and all, when %s", async (_why, script, steers) => {
    const working: ClaudeStep[] = [{ grandchild: true }, { say: "Working." }, { usage: [1, 0, 1] }];
    const seat = seated([[...working, { until: "stopped" }]], {
      script,
      times: { stopWithinMs: 300 },
    });
    const turns = [seat.agent.send("work")];
    await vi.waitUntil(() => seat.streamed().includes("Working."), patiently);
    if (steers) {
      turns.push(seat.agent.send("and this", { behavior: "steer" }));
      await vi.waitUntil(() => seat.said().length === 2, patiently);
    }
    seat.agent.interrupt();
    await Promise.all(turns);
    expect(seat.interruptions).toBe(turns.length);
    await vi.waitUntil(() => !seat.running(), patiently);
  });

  it("keeps what arrived when the program dies, says what it said, and goes on next time", async () => {
    const seat = seated([[{ say: "Half of it" }, { exit: 7, stderr: "out of memory" }]]);
    await expect(seat.agent.send("work")).rejects.toThrow(
      /out of memory.*Claude ended in the middle of its work/,
    );
    expect(seat.streamed()).toBe("Half of it");
    await seat.agent.send("go on");
    expect(seat.shim.starts()[1]?.args).toContain("--resume");
  });

  it("fails in plain words when the program never answers, and leaves nothing running", async () => {
    const seat = seated([], {
      script: { silent: ["initialize"] },
      times: { answerWithinMs: 100 },
    });
    await expect(seat.agent.send("hello")).rejects.toThrow(
      "Claude started but did not answer in time",
    );
    await vi.waitUntil(() => !seat.running(), patiently);
  });

  it.each<[string, string | undefined, RegExp]>([
    ["You've hit your limit · resets 3pm", "rate_limit", /^Claude could not finish.*resets 3pm$/],
    [
      "Not logged in · Please run /login",
      undefined,
      /Not logged in.*run `claude auth login` in a terminal$/,
    ],
  ])("carries its own reason when a turn fails: %s", async (fail, marked, told) => {
    const seat = seated([[{ fail, ...(marked !== undefined && { marked }) }]]);
    await expect(seat.agent.send("work")).rejects.toThrow(told);
  });

  it.each<[string, Partial<ClaudeScript>]>([
    ["in the same turn", {}],
    ["in the same turn, without saying that it heard", { takesUpSteering: "without a replay" }],
    ["in a turn of its own", { takesUpSteering: "in a turn of its own" }],
  ])("takes what the keeper adds into the work under way, %s", async (_way, script) => {
    const seat = seated(
      [[{ say: "Working." }, { usage: [1, 0, 1] }, { until: "steered" }, { say: "Half." }]],
      { script },
    );
    const turn = seat.agent.send("work");
    await vi.waitUntil(() => seat.streamed().includes("Working."), patiently);
    await Promise.all([seat.agent.send("be quick", { behavior: "steer" }), turn]);

    const apart = script.takesUpSteering === "in a turn of its own";
    expect(seat.streamed()).toBe(apart ? "Working.Half.ok" : "Working.Half.");
    expect(seat.said().map(textOf)).toEqual(["work", "be quick"]);
    expect(seat.shim.starts()).toHaveLength(1);
  });

  it("tells a turn that only made way for what the keeper added apart from one he stopped", async () => {
    const seat = seated([
      [
        { say: "Working." },
        { usage: [1, 0, 1] },
        { until: "steered" },
        { say: "Half." },
        { until: "stopped" },
      ],
    ]);
    const turn = seat.agent.send("work");
    await vi.waitUntil(() => seat.streamed().includes("Working."), patiently);
    const steered = seat.agent.send("be quick", { behavior: "steer" });
    await vi.waitUntil(() => seat.streamed().includes("Half."), patiently);
    seat.agent.interrupt();
    await Promise.all([turn, steered]);

    expect(seat.madeWay).toEqual([true, false]);
  });

  it("hands over pictures sent without a word as they are, also into the work under way", async () => {
    const seat = seated([
      [{ say: "Working." }, { usage: [1, 0, 1] }, { until: "steered" }, { say: "Seen." }],
    ]);
    const picture = { type: "image", mediaType: "image/png", data: "aGk=" } as const;
    const turn = seat.agent.send("", { images: [picture] });
    await vi.waitUntil(() => seat.streamed().includes("Working."), patiently);
    await Promise.all([seat.agent.send("", { behavior: "steer", images: [picture] }), turn]);

    const sent = {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "aGk=" },
    };
    expect(seat.said()).toEqual([[sent], [sent]]);
    expect(seat.streamed()).toBe("Working.Seen.");
  });

  it("lets go of an open request when the keeper says something else instead", async () => {
    const seat = seated([
      [{ tool: "Bash", input: { command: "rm old" } }, { until: "steered" }, { say: "Kept." }],
    ]);
    const asked = new Promise<void>((resolve) => {
      seat.answer = (signal) =>
        new Promise((settle) => {
          resolve();
          signal?.addEventListener("abort", () => settle(undefined as never), { once: true });
        });
    });
    const turn = seat.agent.send("tidy");
    await asked;
    await Promise.all([seat.agent.send("keep the old one", { behavior: "steer" }), turn]);

    expect(seat.streamed()).toBe("Kept.");
    const answers = seat.shim.heard().flatMap(({ response }) => response?.response ?? []);
    expect(answers).toEqual([
      { behavior: "deny", message: expect.stringContaining("Read what they said") },
    ]);
  });

  it("keeps what the program did by itself for the keeper's next message, and answers that too", async () => {
    const seat = seated([[{ say: "One." }], [{ say: "By myself." }], [{ say: "Two." }]], {
      script: { goesOnByItselfAfter: 1 },
    });
    await seat.agent.send("one");
    await vi.waitUntil(() => seat.shim.turns() === 2, patiently);
    await seat.agent.send("two");
    expect(seat.streamed()).toBe("One.By myself.Two.");
  });

  it("answers the keeper's words after a turn the program had begun by itself and not yet told of", async () => {
    const seat = seated([[{ say: "One." }], [{ say: "By myself." }], [{ say: "Two." }]], {
      script: { goesOnByItselfAfter: 1, saysItWentOn: "once spoken to" },
    });
    await seat.agent.send("one");
    await seat.agent.send("two");
    expect(seat.streamed()).toBe("One.By myself.Two.");
  });

  it("keeps a helper it sent off on show until that one is back, not until the reply is over", async () => {
    const seat = seated([
      [{ helper: { about: "scout", background: true } }, { say: "Sent." }],
      [{ helperReturns: "completed" }, { say: "Back." }],
    ]);
    const helpers: string[] = [];
    seat.agent.bus.on("child.started", ({ title }) => helpers.push(`${title} left`));
    seat.agent.bus.on("child.finished", ({ outcome }) => helpers.push(outcome));
    await seat.agent.send("send someone");
    expect(helpers).toEqual(["scout left"]);
    expect(seat.conversations.helpersOut("s1")).toBe(1);
    await seat.agent.send("and?");
    expect(helpers).toEqual(["scout left", "completed"]);
    expect(seat.conversations.helpersOut("s1")).toBe(0);
  });

  describe("a helper that is still out when the reply is over", () => {
    const sent = (does: ClaudeTool): ClaudeStep[] => [
      { helper: { about: "scout", background: true, does } },
      { say: "Sent." },
    ];
    const write: ClaudeTool = { tool: "Write", input: { file_path: "moon.txt", content: "moon" } };

    it("asks the keeper at once, and he may answer after he wrote something else", async () => {
      const seat = seated([sent(write), [{ say: "Yes?" }], [{ say: "It is back." }]], {
        goesOn: true,
      });
      const asked: string[] = [];
      let allow: () => void = () => undefined;
      seat.answer = async (_signal, call) => {
        asked.push(call?.name ?? "");
        await new Promise<void>((done) => {
          allow = done;
        });
        return true;
      };
      const over = seat.opensTurns();
      await seat.agent.send("send someone");
      await vi.waitUntil(() => asked.length === 1, patiently);
      expect(asked).toEqual(["write"]);
      await seat.agent.send("still there?");
      allow();
      await over;

      expect(seat.streamed()).toBe("Sent.Yes?It is back.");
      expect(shape(seat.agent.history())).toContain("tool: at work on its own");
      expect(shape(seat.agent.history())).toContain("user: “scout” is back");
      const answers = seat.shim.heard().flatMap(({ response }) => response?.response ?? []);
      expect(answers).toMatchObject([{ behavior: "allow" }]);
    });

    it("is stopped when the keeper says so, and the program tells that it was", async () => {
      const seat = seated([sent(write), [{ say: "Stopped it." }]], { goesOn: true });
      seat.answer = () => new Promise(() => undefined);
      const over = seat.opensTurns();
      await seat.agent.send("send someone");
      expect(await seat.conversations.stopHelpers("s1")).toBe(true);
      await over;
      expect(shape(seat.agent.history()).slice(-2)).toEqual([
        "user: “scout” was stopped",
        "assistant: Stopped it.",
      ]);
      expect(await seat.conversations.stopHelpers("s1")).toBe(false);
    });
  });

  describe("when the program goes on by itself and a turn can be opened for it", () => {
    const byItself: ClaudeStep[] = [
      { say: "It passed." },
      { tool: "Bash", input: { command: "rm old" }, output: "gone" },
      { say: "Tidied." },
    ];
    const goesOn = { script: { goesOnByItselfAfter: 1 }, goesOn: true };

    it("tells why, asks what it has to ask, and hands over all it does", async () => {
      const seat = seated([[{ say: "Waiting." }], byItself], goesOn);
      const asked: string[] = [];
      seat.answer = async (_signal, call) => {
        asked.push(call?.name ?? "");
        return true;
      };
      const over = seat.opensTurns();
      await seat.agent.send("test, then tidy");
      await over;

      expect(asked).toEqual(["bash"]);
      expect(shape(seat.agent.history()).slice(2)).toEqual([
        'user: Background command "bun test" completed (exit code 0)',
        "assistant: It passed.",
        "tool: gone",
        "assistant: Tidied.",
      ]);
      expect(seat.said().map(textOf)).toEqual(["test, then tidy"]);
    });

    it("stops there when the keeper says so", async () => {
      const seat = seated(
        [[{ say: "Waiting." }], [{ say: "On it." }, { until: "stopped" }]],
        goesOn,
      );
      const over = seat.opensTurns();
      await seat.agent.send("test, then tidy");
      await vi.waitUntil(() => seat.streamed().includes("On it."), patiently);
      seat.agent.interrupt();
      await over;
      expect(seat.interruptions).toBe(1);
    });

    it("leaves it to the keeper's own message when that comes first", async () => {
      const seat = seated([[{ say: "Waiting." }], [{ say: "It passed." }]], goesOn);
      let stillUnheard: () => boolean = () => false;
      seat.goOn = async (_why, unheard) => {
        stillUnheard = unheard;
      };
      await seat.agent.send("test, then tidy");
      await vi.waitUntil(() => stillUnheard(), patiently);
      await seat.agent.send("and?");
      expect(stillUnheard()).toBe(false);
      expect(seat.streamed()).toBe("Waiting.It passed.ok");
    });
  });
});

const patiently = { timeout: 10_000 };

interface SeatedOptions {
  readonly script?: Partial<ClaudeScript>;
  readonly times?: Partial<OutsideTimes>;
  readonly goesOn?: boolean;
}

function seated(
  turns: ClaudeScript["turns"],
  { script, times, goesOn = false }: SeatedOptions = {},
) {
  const shim = installClaude(join(dir, "bin"), { turns, ...script });
  const conversations = new OutsideConversations({ notice: () => undefined, times });
  closing.push(conversations);
  let streamed = "";
  const agent: Agent = new Agent({
    provider: new MockProvider([]),
    guard: {
      confirm: (call, _ask, signal) => seat.answer(signal, call),
      beforeMutation: async () => undefined,
      beforeOutsideWork: async () => undefined,
    },
    tools: [],
    turns: conversations.turnsFor({
      sessionId: "s1",
      dialect: claudeDialect,
      place: { scope: toolScope(work) },
      command: () => shim.command,
      settings: async () => ({}),
      instructions: async () => "You are Moss.",
      notes: async () => undefined,
      earlier: () => agent.history(),
      tools: () => [],
      remembered: () => seat.remembered,
      remember: async (session) => {
        seat.remembered = session;
      },
      ...(goesOn && { goOn: (why, stillUnheard) => seat.goOn(why, stillUnheard) }),
    }),
  });
  agent.bus.on("turn.delta", ({ delta }) => {
    if (delta.type === "text") streamed += delta.text;
  });
  agent.bus.on("turn.interrupted", ({ madeWay }) => {
    seat.interruptions += 1;
    seat.madeWay.push(madeWay === true);
  });
  const seat = {
    agent,
    conversations,
    shim,
    interruptions: 0,
    madeWay: [] as boolean[],
    answer: async (_signal?: AbortSignal, _call?: ToolCallPart): Promise<Confirmation> => true,
    goOn: async (_why: string, _stillUnheard: () => boolean): Promise<void> => undefined,
    /** Opens a turn as a session does, once the agent is idle; settles when that turn is over. */
    opensTurns: () =>
      new Promise<void>((over) => {
        seat.goOn = async (why) => {
          await vi.waitUntil(() => !agent.busy(), patiently);
          await agent.send(why, { origin: { kind: "program", agent: "claude" } });
          over();
        };
      }),
    remembered: undefined as string | undefined,
    streamed: () => streamed,
    running: () => shim.pids().some(processExists),
    said: () => shim.heard().flatMap(({ message }) => (message ? [message.content] : [])),
  };
  return seat;
}

function textOf(content: readonly Readonly<Record<string, unknown>>[] | undefined): unknown {
  return content?.[0]?.text;
}

function shape(history: readonly Message[]): string[] {
  return history.map((message) => {
    const results = message.parts.flatMap((part) =>
      part.type === "tool-result" ? [part.output] : [],
    );
    return `${message.role}: ${[messageText(message), ...results].join("")}`;
  });
}
