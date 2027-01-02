import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent, type Confirmation, type ToolGuard } from "../agent.ts";
import { type Message, messageText, type ToolResultPart, toolCalls } from "../messages.ts";
import { MockProvider } from "../mock-provider.ts";
import { processExists } from "../proc.ts";
import type { PermissionAsk } from "../session/journal.ts";
import {
  type FakeScript,
  type FakeStep,
  installOutsideProgram,
  type OutsideProgramShim,
} from "../testing/index.ts";
import { toolScope } from "../tools/confine.ts";
import type { Tool } from "../tools.ts";
import { codexDialect } from "./codex.ts";
import type { OutsideTimes } from "./turns.ts";
import { OutsideConversations } from "./turns.ts";
import type { PlanReading } from "./types.ts";

let dir: string;
let work: string;
let closing: OutsideConversations[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "keywork-turns-"));
  work = join(dir, "work");
  await mkdir(work);
  await mkdir(join(dir, "bin"));
});

afterEach(async () => {
  await Promise.all(closing.map((conversations) => conversations.close()));
  closing = [];
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const spent: FakeStep = { usage: [100, 40, 10] };

describe("a turn through the keeper's agent program", () => {
  it("keeps the words, the steps and one count for each reply", async () => {
    const seat = seated([
      [
        { think: "Look first." },
        { say: "I will look." },
        { command: "ls -la", reads: true, prints: "notes.md\n" },
        spent,
        { say: "There is one note." },
        { usage: [120, 100, 5] },
      ],
    ]);

    await seat.agent.send("what is here?");

    expect(shape(seat.agent.history())).toEqual([
      "user: what is here?",
      "assistant: I will look. [bash ls -la]",
      "tool: notes.md",
      "assistant: There is one note.",
    ]);
    expect(seat.agent.history()[1]?.parts[0]).toEqual({
      type: "visible-thinking",
      text: "Look first.",
    });
    expect(seat.agent.usage()).toEqual({
      inputTokens: 80,
      outputTokens: 15,
      cacheReadInputTokens: 140,
      billed: "plan",
    });
    expect(seat.events.filter((event) => event === "done")).toHaveLength(2);
    expect(seat.streamed()).toBe("I will look.There is one note.");
  });

  it.each<[string, NonNullable<FakeScript["account"]> | null, string | undefined]>([
    ["the plan he signed in with", { type: "chatgpt", planType: "pro" }, "plan"],
    ["the token, with a key", { type: "apiKey" }, undefined],
    [
      "nobody can say what, on a plan that charges by use",
      { type: "chatgpt", planType: "self_serve_business_usage_based" },
      "unknown",
    ],
    ["nobody can say what, when Codex names no account", null, "unknown"],
  ])("counts its use as paid by %s", async (_how, account, billed) => {
    const seat = seated([[{ say: "ok" }, spent]], { script: { account } });
    await seat.agent.send("hello");
    expect(seat.agent.usage().billed).toBe(billed);
  });

  it("follows the account when he signs in another way while the conversation is open", async () => {
    const seat = seated([
      [{ say: "one" }, spent, { signsIn: { type: "apiKey" } }],
      [{ say: "two" }, spent],
    ]);
    const billed: unknown[] = [];
    seat.agent.bus.on("turn.delta", ({ delta }) => {
      if (delta.type === "done") billed.push(delta.usage.billed);
    });
    await seat.agent.send("first");
    await seat.agent.send("second");
    expect(billed).toEqual(["plan", undefined]);
  });

  it("counts a turn begun while the new account is still being read as paid for by that account", async () => {
    const seat = seated([
      [{ say: "one" }, spent, { signsIn: { type: "apiKey" }, saysAfterMs: 200 }],
      [{ say: "two" }, spent],
    ]);
    const billed: unknown[] = [];
    seat.agent.bus.on("turn.delta", ({ delta }) => {
      if (delta.type === "done") billed.push(delta.usage.billed);
    });
    await seat.agent.send("first");
    await seat.agent.send("second");
    expect(billed).toEqual(["plan", undefined]);
  });

  it("tells the program who the creature is and what is lent, and nothing of what it may do", async () => {
    const seat = seated([[{ say: "hello" }, spent]], { tools: [recall] });

    await seat.agent.send("hello");

    expect(seat.params("thread/start")).toEqual({
      cwd: work,
      model: "gpt-first",
      ephemeral: false,
      developerInstructions: "You are Moss.",
      dynamicTools: [
        {
          type: "function",
          name: "recall",
          description: recall.description,
          inputSchema: recall.parameters,
        },
      ],
    });
    expect(seat.params("turn/start")).toEqual({
      threadId: seat.remembered,
      input: [{ type: "text", text: "a note left for you\n\nhello", text_elements: [] }],
      model: "gpt-first",
      effort: "high",
    });
  });

  it("asks through the engine's own gate, and nothing happens before the answer", async () => {
    const seat = seated([
      [{ files: [{ path: "a.md", kind: "add", diff: "new" }] }, spent, { say: "Made." }, spent],
    ]);
    seat.answer = async () => {
      expect(await readdir(work)).toEqual([]);
      return true;
    };

    await seat.agent.send("make it");

    expect(seat.asks).toMatchObject([
      { tool: "write", arguments: { path: "a.md", content: "new" } },
    ]);
    expect(seat.checkpoints).toEqual(["outside work", "mutation"]);
    expect(await readFile(join(work, "a.md"), "utf8")).toBe("new");
  });

  it("asks once about a change of several files, showing all of it, and passes on what he said", async () => {
    const seat = seated([
      [
        {
          files: [
            { path: "a.md", kind: "add", diff: "one" },
            { path: "b.md", kind: "add", diff: "two" },
          ],
        },
        { until: "steered" },
        spent,
        { say: "I left it." },
        spent,
      ],
    ]);
    seat.answer = async () => ({ approved: false, gate: "user", note: "b.md is mine" });

    await seat.agent.send("make both");

    expect(seat.asks).toMatchObject([
      {
        tool: "write",
        arguments: { path: "a.md, b.md", changes: [{ content: "one" }, { content: "two" }] },
        preview: { path: "a.md, b.md", before: null, after: "a.md:\none\n\nb.md:\ntwo" },
      },
    ]);
    expect(seat.decisions).toHaveLength(2);
    expect(await readdir(work)).toEqual([]);
    expect(seat.steered()).toEqual(["b.md is mine"]);
    expect(results(seat.agent.history())).toEqual([
      "not changed: it was refused\nb.md is mine",
      "not changed: it was refused\nb.md is mine",
    ]);
  });

  it("puts a change outside the project to the keeper, and makes it when he allows it", async () => {
    const seat = seated([
      [{ files: [{ path: "../outside.md", kind: "add", diff: "x" }] }, { say: "Written." }, spent],
    ]);

    await seat.agent.send("write above");

    expect(seat.asks).toMatchObject([{ tool: "write", arguments: { content: "x" } }]);
    expect(await readFile(join(dir, "outside.md"), "utf8")).toBe("x");
  });

  it("asks about a change of files Codex never showed, with what the request says, and sends his answer back", async () => {
    const change: FakeStep = {
      files: [{ path: "a.md", kind: "add", diff: "new" }],
      unseen: true,
      because: "it writes beside the project",
      root: "/beside",
    };
    const seat = seated([[change, change, { say: "Made one." }, spent]]);
    seat.answer = async ({ choices = [] }) => {
      const pick = seat.asks.length === 1 ? "acceptForSession" : "decline";
      const choice = choices.find(({ id }) => id === pick);
      return { approved: choice?.verdict === "granted", gate: "user", choice: choice?.id };
    };

    await seat.agent.send("make it");

    expect(seat.asks).toHaveLength(2);
    expect(seat.asks[0]).toMatchObject({
      tool: "file_change",
      arguments: { root: "/beside" },
      reason: "it writes beside the project",
    });
    expect(seat.asks[0]?.choices?.map(({ id }) => id)).toEqual([
      "accept",
      "acceptForSession",
      "decline",
      "cancel",
    ]);
    expect(seat.answers()).toEqual([{ decision: "acceptForSession" }, { decision: "decline" }]);
    expect(await readFile(join(work, "a.md"), "utf8")).toBe("new");
  });

  it("offers the answers Codex takes, in its order, and sends back the very one he picked", async () => {
    const amendment = { execpolicy_amendment: ["npm", "test"] };
    const seat = seated([
      [
        {
          command: "npm test",
          because: "it reaches the registry",
          offers: ["accept", { acceptWithExecpolicyAmendment: amendment }, "cancel"],
        },
        { command: "npm run lint", likeThis: ["npm", "run"] },
        { command: "curl example.com", host: "example.com" },
        { access: { network: { enabled: true } } },
        { command: "rm -r old" },
        { say: "Never said." },
        spent,
      ],
    ]);
    const picks = [
      "acceptWithExecpolicyAmendment",
      "acceptForSession",
      "applyNetworkPolicyAmendment.allow.example.com",
      "session",
      "cancel",
    ];
    seat.answer = async ({ choices = [] }) => {
      const choice = choices.find(({ id }) => id === picks[seat.asks.length - 1]);
      return { approved: choice?.verdict === "granted", gate: "user", choice: choice?.id };
    };

    await seat.agent.send("go");

    expect(seat.asks[0]).toMatchObject({
      reason: "it reaches the registry",
      choices: [
        { id: "accept", label: "Allow", verdict: "granted" },
        {
          id: "acceptWithExecpolicyAmendment",
          label: "Allow commands like this",
          note: "Codex does not ask again about commands that start with: npm test",
        },
        { id: "decline", verdict: "denied" },
        { id: "cancel", label: "Stop", verdict: "denied" },
      ],
    });
    const offered = (index: number) => seat.asks[index]?.choices?.map(({ id }) => id);
    expect(offered(1)).toEqual([
      "accept",
      "acceptForSession",
      "acceptWithExecpolicyAmendment",
      "decline",
      "cancel",
    ]);
    expect(offered(3)).toEqual(["turn", "session", "decline"]);
    const hostRule = { host: "example.com", action: "allow" };
    expect(seat.answers()).toEqual([
      { decision: { acceptWithExecpolicyAmendment: amendment } },
      { decision: "acceptForSession" },
      { decision: { applyNetworkPolicyAmendment: { network_policy_amendment: hostRule } } },
      { permissions: { network: { enabled: true } }, scope: "session" },
      { decision: "cancel" },
    ]);
    expect(seat.interruptions).toBe(1);
    expect(seat.streamed()).toBe("");
  });

  it("records every step that never asked, and adds no word of its own", async () => {
    const seat = seated([
      [
        { command: "touch one", asks: false },
        { command: "touch two", asks: false },
        { command: "cat one", asks: false, reads: true },
        { server: "calendar", does: "add_event" },
        { say: "Done." },
        spent,
      ],
    ]);

    await seat.agent.send("go");

    const unasked = { gate: "outside", asked: false, verdict: "granted" };
    expect(seat.decisions).toHaveLength(4);
    expect(seat.decisions).toEqual(seat.decisions.map(() => expect.objectContaining(unasked)));
    expect(seat.asks).toEqual([]);
    expect(seat.notices).toEqual([]);
  });

  it("runs the engine's tools itself and drops the vendor's copy of the same call", async () => {
    const seat = seated([[{ tool: "recall", args: { about: "tea" } }, { say: "Tea." }, spent]], {
      tools: [recall],
    });

    await seat.agent.send("what do I drink?");

    expect(shape(seat.agent.history())).toEqual([
      "user: what do I drink?",
      "assistant: [recall ]",
      "tool: found tea",
      "assistant: Tea.",
    ]);
    expect(seat.answers()).toContainEqual({
      contentItems: [{ type: "inputText", text: "found tea" }],
      success: true,
    });
  });

  it("puts the vendor's question to the keeper and carries the answer back", async () => {
    const question = { id: "colour", header: "Look", question: "Which?", isOther: true };
    const options = [{ label: "Rose", description: "warm" }];
    const seat = seated([
      [{ questions: [{ ...question, options }] }, { say: "Rose it is." }, spent],
    ]);
    seat.answer = async () => ({ approved: true, gate: "user", answers: { colour: ["Rose"] } });

    await seat.agent.send("choose");

    expect(seat.asks[0]).toMatchObject({
      tool: "question",
      rule: "always",
      questions: [
        {
          id: "colour",
          header: "Look",
          text: "Which?",
          free: true,
          choices: [{ label: "Rose", detail: "warm" }],
        },
      ],
    });
    expect(seat.answers()).toContainEqual({ answers: { colour: { answers: ["Rose"] } } });
  });

  it("says a question was not answered when it was let through without an answer", async () => {
    const options = [{ label: "Rose", description: "warm" }];
    const seat = seated([
      [
        { questions: [{ id: "colour", question: "Which?", options }] },
        { until: "steered" },
        { say: "Hm." },
        spent,
      ],
    ]);
    seat.answer = async () => ({ approved: true, gate: "user" });

    await seat.agent.send("choose");

    expect(seat.answers()).toContainEqual({ answers: {} });
    expect(shape(seat.agent.history())).toContainEqual(
      expect.stringMatching(/^tool: not answered/),
    );
    expect(seat.steered()).toEqual([expect.stringContaining("nothing was decided")]);
  });

  it("never asks for a secret, and passes on a wish for more room or another host", async () => {
    const seat = seated([
      [
        { questions: [{ id: "key", question: "Your key?", isSecret: true, options: null }] },
        { access: { network: { enabled: true }, fileSystem: null } },
        { command: "curl example.com", host: "example.com" },
        { elicit: "Fill this in", fields: { name: { type: "string" } } },
        { request: "attestation/generate" },
        { say: "Ok." },
        spent,
      ],
    ]);

    await seat.agent.send("go");

    expect(seat.asks.map(({ tool }) => tool)).toEqual(["access", "network"]);
    expect(seat.answers()).toEqual(
      expect.arrayContaining([
        { answers: {} },
        { permissions: { network: { enabled: true } }, scope: "turn" },
        { action: "decline", content: null, _meta: null },
      ]),
    );
    expect(seat.shim.heard()).toContainEqual(
      expect.objectContaining({ error: expect.objectContaining({ code: -32_601 }) }),
    );
  });

  it("keeps a helper's refusal out of the main turn", async () => {
    const seat = seated([
      [
        { helper: { name: "scout", command: "gather leaves" } },
        { command: "gather stones" },
        { until: "steered" },
        { say: "I left them." },
        spent,
      ],
    ]);
    seat.answer = async () => ({
      approved: false,
      gate: "user",
      note: seat.asks.length === 1 ? "Leave the leaves" : "Leave the stones",
    });

    await seat.agent.send("gather");

    expect(seat.answers()).toEqual([{ decision: "decline" }, { decision: "decline" }]);
    expect(seat.steered()).toEqual(["Leave the stones"]);
  });

  it("lights the lantern for a helper, asks before it acts and counts what it used", async () => {
    const seat = seated([
      [
        { helper: { name: "scout", command: "rm -r old", usage: [50, 0, 5] } },
        { say: "It is back." },
        spent,
      ],
    ]);

    await seat.agent.send("send someone");

    expect(seat.helpers).toEqual([
      ["started", "scout"],
      ["finished", { inputTokens: 50, outputTokens: 5, billed: "plan" }],
    ]);
    expect(seat.asks).toMatchObject([{ tool: "bash", arguments: { command: "rm -r old" } }]);
    expect(seat.agent.usage().outputTokens).toBe(10);
  });
});

describe("the life of the program", () => {
  it("keeps one program for a conversation, rests it and picks the same thread up again", async () => {
    const seat = seated([
      [{ say: "one" }, spent],
      [{ say: "two" }, spent],
      [{ say: "three" }, spent],
    ]);

    await seat.agent.send("one");
    await seat.agent.send("two");
    expect(seat.shim.pids()).toHaveLength(1);
    expect(seat.methods("thread/start")).toBe(1);

    await seat.conversations.release("s1");
    expect(seat.shim.pids().some(processExists)).toBe(false);
    await seat.agent.send("three");

    expect(seat.shim.pids()).toHaveLength(2);
    expect(seat.methods("thread/start")).toBe(1);
    expect(seat.params("thread/resume")).toEqual({
      threadId: seat.remembered,
      cwd: work,
      model: "gpt-first",
      developerInstructions: "You are Moss.",
      excludeTurns: true,
    });
    expect(messageText(seat.agent.history().at(-1) as Message)).toBe("three");
    expect(seat.agent.usage().outputTokens).toBe(30);
  });

  it("rests by itself a while after the last word", async () => {
    const seat = seated([[{ say: "one" }, spent]], { times: { restAfterMs: 1 } });
    await seat.agent.send("one");
    await vi.waitUntil(() => !seat.shim.pids().some(processExists), { timeout: 10_000 });
  });

  it("asks once what is worth keeping when work goes quiet, in words alone, then rests", async () => {
    const learned: string[] = [];
    const seat = seated(
      [
        [{ command: "make", prints: "ok\n" }, { say: "Built." }, spent],
        [{ command: "make clean" }, { say: "The build needs make." }, spent],
      ],
      {
        times: { restAfterMs: 1 },
        learn: async () => {
          learned.push(await seat.conversations.askAside("s1", "What is worth keeping?"));
        },
      },
    );
    await seat.agent.send("build it");
    const history = shape(seat.agent.history());
    await vi.waitUntil(() => !seat.shim.pids().some(processExists), { timeout: 10_000 });

    expect(learned).toEqual(["The build needs make."]);
    expect(seat.answers()).toEqual([
      expect.objectContaining({ decision: "accept" }),
      expect.objectContaining({ decision: "decline" }),
    ]);
    expect(seat.asks).toHaveLength(1);
    expect(shape(seat.agent.history())).toEqual(history);
    expect(await seat.conversations.askAside("s1", "Again?")).toBe("");
    expect(seat.methods("turn/start")).toBe(2);
  });

  it("asks nothing after a word or two that led to no work", async () => {
    let asked = 0;
    const seat = seated([[{ say: "Hello." }, spent]], {
      times: { restAfterMs: 1 },
      learn: async () => {
        asked += 1;
      },
    });
    await seat.agent.send("hello");
    await vi.waitUntil(() => !seat.shim.pids().some(processExists), { timeout: 10_000 });
    expect(asked).toBe(0);
    expect(await seat.conversations.askAside("s1", "What is worth keeping?")).toBe("");
    expect(seat.methods("turn/start")).toBe(1);
  });

  it("drops the closing question at once when the keeper speaks, and may ask it later", async () => {
    const seat = seated([
      [{ command: "make", prints: "ok\n" }, { say: "Built." }, spent],
      [{ say: "Let me think." }, { until: "stopped" }],
      [{ say: "Here I am." }, spent],
      [{ say: "The build needs make." }, spent],
    ]);
    await seat.agent.send("build it");
    const aside = seat.conversations.askAside("s1", "What is worth keeping?");
    await vi.waitUntil(() => seat.methods("turn/start") === 2, { timeout: 10_000 });

    await seat.agent.send("are you there?");

    expect(await aside).toBe("");
    expect(shape(seat.agent.history()).at(-1)).toBe("assistant: Here I am.");
    expect(seat.streamed()).toBe("Built.Here I am.");
    expect(await seat.conversations.askAside("s1", "What is worth keeping?")).toBe(
      "The build needs make.",
    );
  });

  it("begins a new thread with a short retelling when the old one is gone", async () => {
    const seat = seated([
      [{ say: "Tuesday." }, spent],
      [{ say: "Yes." }, spent],
    ]);
    await seat.agent.send("when is it?");
    await seat.conversations.release("s1");
    seat.remembered = "a-thread-nobody-has";

    await seat.agent.send("are you sure?");

    expect(seat.methods("thread/start")).toBe(2);
    const [first] = seat.params("turn/start").input as { text: string }[];
    expect(first?.text).toContain("- Keeper: when is it?\n- You: Tuesday.");
    expect(first?.text.endsWith("are you sure?")).toBe(true);
    expect(seat.remembered).toMatch(/^thread-/);
  });

  it("stops when it is told to, and only then says so", async () => {
    const seat = seated([
      [{ say: "Working." }, { command: "sleep 9", leftOpen: true }, { until: "stopped" }],
    ]);
    const turn = seat.agent.send("work");
    await vi.waitUntil(() => seat.events.includes("tool.started bash"), { timeout: 10_000 });
    await vi.waitUntil(() => seat.answers().length === 1, { timeout: 10_000 });
    seat.agent.interrupt();
    await turn;

    expect(seat.methods("turn/interrupt")).toBe(1);
    expect(seat.interruptions).toBe(1);
    expect(results(seat.agent.history())[0]).toContain("may have done some or all of its work");
    expect(seat.shim.pids().every(processExists)).toBe(true);
  });

  it("ends the program by force when it will not stop, children and all", async () => {
    const seat = seated([[{ grandchild: true }, { say: "I go on." }, { until: "stopped" }]], {
      script: { deaf: true },
      times: { stopWithinMs: 50 },
    });
    const turn = seat.agent.send("work");
    await vi.waitUntil(() => seat.streamed() === "I go on.", { timeout: 10_000 });
    seat.agent.interrupt();
    await turn;

    expect(seat.interruptions).toBe(1);
    await vi.waitUntil(() => !seat.shim.pids().some(processExists), { timeout: 10_000 });
  });

  it("keeps what arrived when the program dies, says what happened and goes on next time", async () => {
    const seat = seated([
      [{ say: "I had begun." }, spent, { exit: 7, stderr: "out of paper" }],
      [{ say: "Back." }, spent],
    ]);

    await expect(seat.agent.send("work")).rejects.toThrow(
      /codex stopped with exit code 7: out of paper · Codex ended in the middle/,
    );
    expect(shape(seat.agent.history())).toEqual(["user: work", "assistant: I had begun."]);

    await seat.agent.send("again");
    expect(seat.methods("thread/resume")).toBe(1);
    expect(shape(seat.agent.history()).at(-1)).toBe("assistant: Back.");
  });

  it("fails a turn whose program dies while it waits to make way, and never tells it as interrupted", async () => {
    const seat = seated([
      [{ command: "sleep 9", leftOpen: true }, { until: "stopped" }],
      [{ say: "Here." }, spent],
    ]);
    const turn = seat.agent.send("work");
    await vi.waitUntil(() => seat.answers().length === 1, { timeout: 10_000 });
    const steered = seat.agent.send("never mind", { behavior: "steer" });
    for (const pid of seat.shim.pids()) process.kill(pid);

    await expect(turn).rejects.toThrow(/Codex ended in the middle of its work/);
    await steered;
    expect(seat.interruptions).toBe(0);
  });

  it("fails a turn in plain words when the program never answers, and leaves nothing running", async () => {
    const seat = seated([], {
      script: { silent: ["thread/start"] },
      times: { answerWithinMs: 300 },
    });
    await expect(seat.agent.send("hello")).rejects.toThrow(
      "Codex started but did not answer in time",
    );
    await vi.waitUntil(() => !seat.shim.pids().some(processExists), { timeout: 10_000 });
  });

  it("carries the vendor's own reason when a turn fails", async () => {
    const seat = seated([
      [{ say: "Hm." }, spent, { fail: "You have hit your limit.", info: "usageLimitExceeded" }],
      [{ fail: "401", info: "unauthorized" }],
    ]);
    await expect(seat.agent.send("one")).rejects.toThrow("You have hit your limit.");
    await expect(seat.agent.send("two")).rejects.toThrow("run `codex login` in a terminal");
  });

  it("never carries an unanswered question's explanation into the next turn", async () => {
    const options = [{ label: "Rose", description: "warm" }];
    const ask = { questions: [{ id: "colour", question: "Which?", options }] };
    const seat = seated([
      [ask, { say: "Hm." }, spent],
      [ask, { say: "Rose it is." }, spent],
    ]);
    vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
    try {
      seat.answer = async () => ({ approved: true, gate: "user" });
      await seat.agent.send("choose");

      seat.answer = async () => {
        vi.runAllTimers();
        return { approved: true, gate: "user", answers: { colour: ["Rose"] } };
      };
      await seat.agent.send("choose again");
    } finally {
      vi.useRealTimers();
    }

    expect(seat.answers()).toEqual([
      { answers: {} },
      { answers: { colour: { answers: ["Rose"] } } },
    ]);
    expect(seat.steered()).toEqual([]);
  });

  it("puts a steering message into the work under way, without stopping it", async () => {
    const seat = seated([
      [{ say: "I started red." }, spent, { until: "steered" }, { say: "Blue." }, spent],
    ]);
    const turn = seat.agent.send("paint it red");
    await vi.waitUntil(() => seat.events.includes("done"), { timeout: 10_000 });
    await seat.agent.send("no, blue", { behavior: "steer" });
    await turn;

    expect(seat.methods("turn/start")).toBe(1);
    expect(seat.methods("turn/interrupt")).toBe(0);
    expect(seat.steered()).toEqual(["a note left for you\n\nno, blue"]);
    expect(shape(seat.agent.history())).toEqual([
      "user: paint it red",
      "assistant: I started red.",
      "user: no, blue",
      "assistant: Blue.",
    ]);
  });

  it("hands over the keeper's pictures with his words, at the start of a turn and into work under way", async () => {
    const seat = seated([
      [{ say: "Looking." }, spent, { until: "steered" }, { say: "Seen all three." }, spent],
    ]);
    const picture = { type: "image", mediaType: "image/png", data: "aGk=" } as const;
    const turn = seat.agent.send("what is this?", { images: [picture] });
    await vi.waitUntil(() => seat.events.includes("done"), { timeout: 10_000 });
    await seat.agent.send("and these", { behavior: "steer", images: [picture, picture] });
    await turn;

    const sent = { type: "image", url: "data:image/png;base64,aGk=" };
    expect(seat.params("turn/start").input).toEqual([
      { type: "text", text: "a note left for you\n\nwhat is this?", text_elements: [] },
      sent,
    ]);
    expect(seat.params("turn/steer").input).toEqual([
      { type: "text", text: "a note left for you\n\nand these", text_elements: [] },
      sent,
      sent,
    ]);
  });

  it("lets go of an open question when the keeper steers instead of answering", async () => {
    const seat = seated([
      [{ command: "rm old" }, spent, { until: "steered" }, { say: "I kept it." }, spent],
    ]);
    let ask: () => void = () => undefined;
    const asked = new Promise<void>((resolve) => {
      ask = resolve;
    });
    seat.answer = (_ask, signal) =>
      new Promise((resolve) => {
        ask();
        signal?.addEventListener("abort", () => resolve(undefined as never), { once: true });
      });
    const turn = seat.agent.send("tidy");
    await asked;
    await seat.agent.send("keep the old one", { behavior: "steer" });
    await turn;

    expect(results(seat.agent.history())).toHaveLength(1);
    expect(shape(seat.agent.history()).at(-1)).toBe("assistant: I kept it.");
  });

  it("passes on the plan readings the program pushes", async () => {
    const seat = seated([
      [
        { say: "ok" },
        spent,
        {
          pushLimits: {
            limitId: "codex",
            primary: { usedPercent: 86, windowDurationMins: 300, resetsAt: null },
          },
        },
      ],
    ]);
    await seat.agent.send("hello");
    expect(seat.plans).toMatchObject([
      { windows: [{ id: "codex.primary", label: "5 hours", usedPercent: 86 }] },
    ]);
  });
});

describe("the mode a conversation is in", () => {
  const auto = {
    approvalPolicy: "on-request",
    sandboxPolicy: {
      type: "workspaceWrite",
      writableRoots: ["/extra"],
      networkAccess: true,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  };
  const own = {
    approvalPolicy: "on-request",
    sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/own"], networkAccess: true },
  };

  it("is Codex's from the start, changes with the next message and is sent once", async () => {
    const seat = seated([], {
      script: {
        settings: { sandbox_workspace_write: { writable_roots: ["/extra"], network_access: true } },
      },
    });
    seat.mode = "read-only";
    await seat.agent.send("look");
    expect(seat.params("thread/start")).toMatchObject({
      approvalPolicy: "on-request",
      sandbox: "read-only",
    });
    expect(seat.params("turn/start")).not.toHaveProperty("sandboxPolicy");

    seat.mode = "auto";
    await seat.agent.send("now change it");
    expect(seat.params("turn/start")).toMatchObject(auto);
    await seat.agent.send("and again");
    expect(seat.params("turn/start")).not.toHaveProperty("approvalPolicy");

    seat.mode = "full-access";
    await seat.agent.send("all of it");
    expect(seat.params("turn/start")).toMatchObject({
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
    });
  });

  it("goes back to his own settings as Codex itself reports them", async () => {
    const seat = seated([]);
    seat.mode = "full-access";
    await seat.agent.send("all of it");
    seat.mode = "own";
    await seat.agent.send("as I have it");
    expect(seat.params("turn/start")).toMatchObject(own);

    await seat.conversations.release("s1");
    await seat.agent.send("still so");
    expect(seat.params("thread/resume")).not.toHaveProperty("sandbox");
    expect(seat.params("turn/start")).toMatchObject(own);
  });

  it("goes on in the mode it had when Codex has none of that name, and says so once", async () => {
    const seat = seated([]);
    seat.mode = "read-only";
    await seat.agent.send("look around");
    seat.mode = "yolo";
    await seat.agent.send("go");
    await seat.agent.send("and on");

    expect(seat.methods("turn/start")).toBe(3);
    expect(seat.params("turn/start")).not.toHaveProperty("sandboxPolicy");
    expect(seat.notices).toEqual([
      'Codex has no mode "yolo" here, so the mode of this conversation was left as it is.',
    ]);
  });

  it("opens a conversation as Codex is set up when the mode it was given is not one Codex has", async () => {
    const seat = seated([]);
    seat.mode = "yolo";
    await seat.agent.send("go");

    expect(seat.params("thread/start")).not.toHaveProperty("sandbox");
    expect(seat.params("turn/start")).not.toHaveProperty("sandboxPolicy");
    expect(seat.notices).toHaveLength(1);
  });
});

const recall: Tool = {
  name: "recall",
  description: "Looks something up.",
  parameters: { type: "object", properties: { about: { type: "string" } } },
  execute: async (args) => `found ${(args as { about: string }).about}`,
};

interface SeatedOptions {
  readonly tools?: readonly Tool[];
  readonly times?: Partial<OutsideTimes>;
  readonly learn?: () => Promise<void>;
  readonly script?: Partial<FakeScript>;
}

type Answer = (ask: PermissionAsk, signal?: AbortSignal) => Promise<Confirmation>;

interface Seated {
  readonly agent: Agent;
  readonly conversations: OutsideConversations;
  readonly shim: OutsideProgramShim;
  readonly events: string[];
  readonly asks: PermissionAsk[];
  readonly checkpoints: string[];
  readonly decisions: unknown[];
  readonly notices: string[];
  readonly helpers: unknown[];
  readonly plans: PlanReading[];
  interruptions: number;
  answer: Answer;
  mode: string | undefined;
  remembered: string | undefined;
  streamed(): string;
  params(method: string): Readonly<Record<string, unknown>>;
  methods(method: string): number;
  steered(): string[];
  answers(): unknown[];
}

function seated(turns: FakeScript["turns"], options: SeatedOptions = {}): Seated {
  const shim = installOutsideProgram(join(dir, "bin"), "codex", { turns, ...options.script });
  const heard = (method: string) => shim.heard().filter((line) => line.method === method);
  const plans: PlanReading[] = [];
  const conversations = new OutsideConversations({
    notice: () => undefined,
    planRead: (_agent, plan) => plans.push(plan),
    times: options.times,
  });
  closing.push(conversations);
  let said = "";
  const checkpoints: string[] = [];
  const guard: ToolGuard = {
    confirm: async (_call, ask, signal) => {
      if (ask === undefined) throw new Error("asked about nothing");
      seat.asks.push(ask);
      return seat.answer(ask, signal);
    },
    beforeMutation: async () => void checkpoints.push("mutation"),
    beforeOutsideWork: async () => void checkpoints.push("outside work"),
  };
  const agent: Agent = new Agent({
    provider: new MockProvider([]),
    guard,
    tools: options.tools ?? [],
    turns: conversations.turnsFor({
      sessionId: "s1",
      dialect: codexDialect,
      place: { scope: toolScope(work) },
      command: () => shim.command,
      settings: async () => ({ model: "gpt-first", effort: "high", mode: seat.mode }),
      instructions: async () => "You are Moss.",
      notes: async () => "a note left for you",
      earlier: () => agent.history(),
      tools: () => options.tools ?? [],
      remembered: () => seat.remembered,
      remember: async (session) => {
        seat.remembered = session;
      },
      ...(options.learn !== undefined && { learn: options.learn }),
    }),
  });
  const seat: Seated = {
    agent,
    conversations,
    shim,
    events: [],
    asks: [],
    checkpoints,
    decisions: [],
    notices: [],
    helpers: [],
    interruptions: 0,
    plans,
    answer: async () => true,
    mode: undefined,
    remembered: undefined,
    streamed: () => said,
    params: (method) => heard(method).at(-1)?.params ?? {},
    methods: (method) => heard(method).length,
    steered: () =>
      heard("turn/steer").map(
        ({ params }) => (params as { input: { text: string }[] }).input[0]?.text ?? "",
      ),
    answers: () => shim.heard().flatMap(({ method, result }) => (method || !result ? [] : result)),
  };
  agent.bus.on("turn.delta", ({ delta }) => {
    if (delta.type === "text") said += delta.text;
    if (delta.type === "done") seat.events.push("done");
  });
  agent.bus.on("tool.started", ({ call }) => seat.events.push(`tool.started ${call.name}`));
  agent.bus.on("gate.permission", ({ decision }) => seat.decisions.push(decision));
  agent.bus.on("extension.notice", ({ message }) => seat.notices.push(message));
  agent.bus.on("child.started", ({ title }) => seat.helpers.push(["started", title]));
  agent.bus.on("child.finished", ({ usage }) => seat.helpers.push(["finished", usage]));
  agent.bus.on("turn.interrupted", () => {
    seat.interruptions += 1;
  });
  return seat;
}

function shape(history: readonly Message[]): string[] {
  return history.map((message) => {
    const calls = toolCalls(message).map(
      ({ name, arguments: args }) => `[${name} ${(args as { command?: string }).command ?? ""}]`,
    );
    const told = message.role === "tool" ? results([message]) : [messageText(message), ...calls];
    return `${message.role}: ${told.filter((part) => part !== "").join(" ")}`;
  });
}

function results(history: readonly Message[]): string[] {
  return history
    .flatMap(({ parts }) => parts)
    .filter((part): part is ToolResultPart => part.type === "tool-result")
    .map(({ output }) => output);
}
