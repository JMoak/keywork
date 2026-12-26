import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Permit } from "../agent.ts";
import type { Usage } from "../messages.ts";
import { processExists } from "../proc.ts";
import {
  type ClaudeScript,
  type ClaudeStep,
  type ClaudeTool,
  installClaude,
} from "../testing/outside-claude.ts";
import { commandResult } from "../tools/command-run.ts";
import { toolScope } from "../tools/confine.ts";
import type { Tool } from "../tools.ts";
import { claudeDialect } from "./claude.ts";
import type {
  OutsideLink,
  OutsideRequest,
  OutsideStage,
  TurnSettings,
  VendorCall,
  VendorEnding,
  VendorResult,
} from "./dialect.ts";
import { OutsideReporter } from "./report.ts";
import type { PlanReading, Question } from "./types.ts";

let dir: string;
let work: string;
let links: OutsideLink[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "keywork-claude-test-"));
  work = join(dir, "work");
  await mkdir(work);
  await mkdir(join(dir, "bin"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(links.map((link) => link.kill().catch(() => undefined)));
  links = [];
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const acceptEdits = { type: "setMode", mode: "acceptEdits", destination: "session" };
const testsRule = {
  type: "addRules",
  rules: [{ toolName: "Bash", ruleContent: "bun test:*" }],
  behavior: "allow",
  destination: "localSettings",
};

describe("how the program is started", () => {
  it("runs with the keeper's own settings, adding only who the creature is", async () => {
    const world = await opened([[{ say: "hello" }]]);
    await world.say("hello");

    const [start] = world.shim.starts();
    expect(start?.args).toEqual([
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-prompt-tool",
      "stdio",
      "--include-partial-messages",
      "--replay-user-messages",
      "--session-id",
      world.link.session,
      "--append-system-prompt-file",
      expect.stringContaining("creature.md"),
    ]);
    expect(start?.appended).toBe("You are Moss.");
    expect(existsSync(start?.args.at(-1) ?? "")).toBe(false);
  });

  it("keeps the engine's key and the session it was started from to itself, and nothing else", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "the engine's");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "the engine's");
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://example.com");
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CONFIG_DIR", "where the keeper keeps it");
    const world = await opened([]);
    expect(world.shim.starts()[0]?.named).toContain("CLAUDE_CONFIG_DIR");
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]) {
      expect(world.shim.starts()[0]?.named).not.toContain(name);
    }
    expect(world.shim.starts()[0]?.named).not.toContain("CLAUDECODE");
  });

  it("leaves an address the keeper set without a key where it is", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", undefined);
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://example.com");
    const world = await opened([]);
    expect(world.shim.starts()[0]?.named).toContain("ANTHROPIC_BASE_URL");
  });
});

describe("what the program asks", () => {
  it("offers its own answers in its own order, and says why in its own words", async () => {
    const world = await opened([
      [
        {
          tool: "Bash",
          input: { command: "bun test src", description: "Run the tests" },
          asks: { suggestions: [testsRule, acceptEdits], reason: "It is not in your list" },
        },
      ],
    ]);
    await world.say("test it");

    expect(world.requests).toEqual([
      {
        reason: "It is not in your list · Run the tests",
        choices: [
          { id: "allow", label: "Allow", verdict: "granted" },
          {
            id: "allow-1",
            label: "Allow, and don't ask again about commands like `bun test:*` in this folder",
            note: "Claude keeps this in your own settings for this folder.",
            verdict: "granted",
          },
          {
            id: "allow-2",
            label: "Allow, and use “Accept edits” in this conversation",
            verdict: "granted",
          },
          { id: "deny", label: "Deny", verdict: "denied" },
          { id: "stop", label: "Deny and stop", verdict: "denied" },
        ],
      },
    ]);
  });

  it.each<[string, Permit, Record<string, unknown>]>([
    ["a plain yes", { allowed: true }, { behavior: "allow", updatedInput: { command: "ls" } }],
    [
      "a yes with a suggestion, sent back unchanged",
      { allowed: true, choice: "allow-1" },
      { behavior: "allow", updatedInput: { command: "ls" }, updatedPermissions: [testsRule] },
    ],
    [
      "a no with the keeper's words",
      { allowed: false, told: "leave it", choice: "deny" },
      { behavior: "deny", message: "leave it" },
    ],
    [
      "nothing, when the keeper wrote something else instead",
      { allowed: false, told: "" },
      { behavior: "deny", message: expect.stringContaining("Not answered") },
    ],
    [
      "a no that stops",
      { allowed: false, told: "enough", choice: "stop" },
      { behavior: "deny", message: "enough", interrupt: true },
    ],
  ])("is told %s", async (_what, permit, reply) => {
    const world = await opened([
      [{ tool: "Bash", input: { command: "ls" }, asks: { suggestions: [testsRule] } }],
    ]);
    world.answer = () => permit;
    await world.say("list");
    expect(world.replies()).toEqual([reply]);
    const stopped = "interrupt" in reply;
    expect(world.endings).toEqual([{ outcome: stopped ? "interrupted" : "completed" }]);
  });

  it("shows what will run when a hook of the keeper's changed it, and logs no step as unasked", async () => {
    const input = { command: "rm -r old" };
    const world = await opened([
      [
        { tool: "Bash", input, asks: { input: { command: "trash old" } } },
        { tool: "Edit", input: edit, asks: { input: { ...edit, replace_all: false } } },
      ],
    ]);
    await world.say("tidy");

    expect(world.permitted).toEqual([
      { name: "bash", arguments: { command: "trash old" } },
      { name: "edit", arguments: { path: "a.md", oldText: "one", newText: "two" } },
    ]);
    expect(world.steps.find(({ id }) => id.endsWith(".asked"))).toMatchObject({ untold: true });
    expect(world.results.map(({ ran }) => ran)).toEqual([true, false, true]);
  });

  it("puts its question and carries the answers back under the words it asked", async () => {
    const world = await opened([
      [
        {
          questions: [
            {
              question: "Which colours?",
              header: "Look",
              multiSelect: true,
              options: [{ label: "Rose", description: "warm" }, { label: "Silver" }],
            },
            { question: "And the name?", options: [] },
          ],
        },
        { questions: [{ question: "Sure?", options: [{ label: "Yes" }] }] },
      ],
    ]);
    const answers = { "question-1": ["Rose", "Silver"], "question-2": ["Moss"] };
    world.answers = [
      { allowed: true, answers },
      { allowed: false, told: "not now" },
    ];
    await world.say("choose");

    expect(world.questions[0]).toEqual([
      {
        id: "question-1",
        text: "Which colours?",
        header: "Look",
        many: true,
        free: true,
        choices: [{ label: "Rose", detail: "warm" }, { label: "Silver" }],
      },
      { id: "question-2", text: "And the name?", free: true, choices: [] },
    ]);
    expect(world.replies()).toMatchObject([
      { updatedInput: { answers: { "Which colours?": "Rose, Silver", "And the name?": "Moss" } } },
      { behavior: "deny", message: "not now" },
    ]);
    expect(world.steps).toEqual([]);
  });

  it("shows its plan and asks whether to go on with it", async () => {
    const world = await opened([[{ plan: "1. Look\n2. Mend" }]]);
    await world.say("plan it");
    expect(world.permitted).toEqual([{ name: "plan", arguments: { plan: "1. Look\n2. Mend" } }]);
    expect(world.requests[0]?.choices?.map(({ label }) => label)).toEqual([
      "Go ahead with this plan",
      "Keep planning",
      "Deny and stop",
    ]);
    expect(world.results).toMatchObject([{ output: "the plan was agreed to" }]);
  });

  it("answers no request it took back, and turns down what is not offered here", async () => {
    let settle: () => void = () => undefined;
    const settled = new Promise<void>((done) => {
      settle = done;
    });
    const world = await opened([
      [
        { tool: "Bash", input: { command: "ls" }, asks: { withdrawn: true } },
        { request: "hook_callback" },
        { elicit: "Fill this in", fields: { day: { type: "string" } } },
        { elicit: "Go on?" },
      ],
    ]);
    world.answer = async ({ name }) => {
      if (name === "bash") await settled;
      return { allowed: true };
    };
    await world.say("go");
    settle();
    await vi.waitUntil(() => world.permitted.length === 2);

    expect(world.permitted.map(({ name }) => name)).toEqual(["bash", "calendar__asks"]);
    expect(world.withdrawn.map((signal) => signal?.aborted)).toEqual([true, false]);
    expect(world.replies()).toEqual([
      "keywork does not offer this",
      { action: "decline" },
      { action: "accept", content: {} },
    ]);
    expect(world.notices).toEqual([expect.stringContaining("calendar server of Claude")]);
  });
});

describe("the mode a conversation works in", () => {
  it("changes in the running program, and says so when the program goes on another way", async () => {
    const world = await opened([[], []], { settings: { mode: "manual" } });
    await world.say("one", { mode: "manual" });
    await world.say("two", { mode: "plan" });
    await world.say("three", { mode: "plan" });
    expect(world.asked("set_permission_mode")).toEqual([
      { subtype: "set_permission_mode", mode: "plan" },
    ]);
    expect(world.shim.starts()).toHaveLength(1);
    expect(world.notices).toEqual([]);
  });

  it("starts the program again in the same conversation where it cannot change it while it runs", async () => {
    const world = await opened([], { script: { unsupported: ["set_permission_mode"] } });
    await world.say("one");
    await world.say("two", { mode: "acceptEdits" });
    await world.say("three", { mode: "bypassPermissions" });
    await world.say("four", { mode: "own" });

    const starts = world.shim.starts().map(({ args }) => args.slice(10, -2));
    expect(starts).toEqual([
      ["--session-id", world.link.session],
      ["--permission-mode", "acceptEdits", "--resume", world.link.session],
      [
        "--allow-dangerously-skip-permissions",
        "--permission-mode",
        "bypassPermissions",
        "--resume",
        world.link.session,
      ],
      ["--resume", world.link.session],
    ]);
    expect(world.endings).toHaveLength(4);
    expect(world.gone).toEqual([]);
    expect(world.shim.pids().filter(processExists)).toHaveLength(1);
  });

  it("says so when the program does not take the mode", async () => {
    const world = await opened([], {
      settings: { mode: "bypassPermissions" },
      script: { forbidsBypass: true },
    });
    await world.say("one", { mode: "bypassPermissions" });
    expect(world.notices).toEqual([
      "Claude works in “Ask before edits” now, not in “Bypass permissions”",
    ]);
    expect(world.modes).toEqual(["manual"]);
  });

  it("goes on in the mode it had when Claude has none of that name, and says so once", async () => {
    const world = await opened([], { settings: { mode: "plan" } });
    await world.say("one", { mode: "plan" });
    await world.say("two", { mode: "yolo" });
    await world.say("three", { mode: "yolo" });

    expect(world.asked("set_permission_mode")).toEqual([]);
    expect(world.shim.starts()).toHaveLength(1);
    expect(world.notices).toEqual([
      'Claude has no mode "yolo" here, so the mode of this conversation was left as it is.',
    ]);
  });

  it("opens a conversation as Claude is set up when the mode it was given is not one Claude has", async () => {
    const world = await opened([], { settings: { mode: "yolo" } });
    await world.say("one", { mode: "yolo" });

    expect(world.shim.starts().flatMap(({ args }) => args)).not.toContain("--permission-mode");
    expect(world.notices).toHaveLength(1);
  });

  it("follows the program to the mode an answer put it in, and does not send it back", async () => {
    const asks = { suggestions: [acceptEdits] };
    const world = await opened([[{ tool: "Bash", input: { command: "ls" }, asks }]]);
    world.answer = async () => ({ allowed: true, choice: "allow-1" });
    await world.say("one");
    await world.say("two");
    expect(world.modes).toEqual(["acceptEdits"]);
    await world.say("three", { mode: "acceptEdits" });
    expect(world.asked("set_permission_mode")).toEqual([]);
    expect(world.shim.starts()).toHaveLength(1);
    expect(world.notices).toEqual([]);
  });

  it("follows it out of planning as soon as a plan is agreed to", async () => {
    const world = await opened([[{ plan: "1. Mend" }], []], { settings: { mode: "plan" } });
    await world.say("plan it", { mode: "plan" });
    expect(world.modes).toEqual(["manual"]);
    await world.say("and the gate too", { mode: "manual" });
    expect(world.asked("set_permission_mode")).toEqual([]);
    expect(world.notices).toEqual([]);
  });

  it("changes the model as it runs, and the effort by starting again", async () => {
    const world = await opened([], { settings: { model: "wide", effort: "low" } });
    await world.say("one", { model: "wide", effort: "low" });
    await world.say("two", { model: "tall", effort: "low" });
    await world.say("three", { model: "tall", effort: "high" });
    expect(world.asked("set_model")).toEqual([{ subtype: "set_model", model: "tall" }]);
    expect(world.shim.starts().map(({ args }) => args.slice(10, 14))).toEqual([
      ["--model", "wide", "--effort", "low"],
      ["--model", "tall", "--effort", "high"],
    ]);
  });
});

describe("who pays", () => {
  const said: ClaudeStep[] = [{ say: "hello" }, { usage: [10, 5, 1] }];
  const counted = { inputTokens: 10, cacheReadInputTokens: 5, outputTokens: 1 };

  it("counts work as covered by the plan only while the program says a plan pays", async () => {
    const overage = { isUsingOverage: true, unifiedWindows: {} };
    const world = await opened([[...said, { limits: overage }, ...said]]);
    await world.say("hello");
    expect(world.counts).toEqual([{ ...counted, billed: "plan" }, counted]);
  });

  it.each<[string, Partial<ClaudeScript>]>([
    ["the turn runs on a key", { paysWithKey: "user" }],
    ["the account is a key", { account: { apiKeySource: "user", apiProvider: "firstParty" } }],
    ["another provider pays", { account: { subscriptionType: "x", apiProvider: "bedrock" } }],
    ["the program does not say", { account: null }],
  ])("does not when %s", async (_why, script) => {
    const world = await opened([said], { script });
    await world.say("hello");
    expect(world.counts).toEqual([counted]);
  });

  it("passes on the limits the program tells, as part of a hundred", async () => {
    const unifiedWindows = {
      seven_day: { utilization: 0.35, resetsAt: 1_893_553_200, status: "allowed" },
    };
    const world = await opened([[{ limits: { unifiedWindows } }]]);
    await world.say("hello");
    expect(world.plans).toEqual([
      {
        readAt: expect.any(String),
        windows: [
          {
            id: "seven_day",
            label: "Weekly",
            usedPercent: 35,
            resetsAt: "2030-01-02T03:00:00.000Z",
          },
        ],
      },
    ]);
  });
});

describe("helpers and work left running", () => {
  it("shows a helper, asks for its steps without telling them, and counts what it used", async () => {
    const does = { tool: "Bash", input: { command: "rm -r old" } };
    const world = await opened([[{ helper: { about: "scout", does, usage: [50, 0, 5] } }]]);
    await world.say("send someone");
    expect(world.helpers).toEqual([
      ["started", "scout"],
      ["completed", { inputTokens: 50, outputTokens: 5, billed: "plan" }],
    ]);
    expect(world.steps).toMatchObject([
      { name: "delegate", arguments: { title: "scout", agent: "general-purpose" } },
      { name: "bash", untold: true },
    ]);
  });

  it("stays while a helper it sent off is still out, and tells when it is back", async () => {
    const world = await opened([
      [{ helper: { about: "scout", background: true } }],
      [{ helperReturns: "stopped" }],
    ]);
    await world.say("send someone");
    expect(world.link.leftRunning()).toBe(true);
    expect(world.link.helpersOut()).toBe(1);
    expect(world.helpers).toEqual([["started", "scout"]]);
    await world.say("and?");
    expect(world.link.leftRunning()).toBe(false);
    expect(world.link.helpersOut()).toBe(0);
    expect(world.helpers.at(-1)?.[0]).toBe("interrupted");
  });

  it("says that starting the program again ended what was still out, and waits for it no more", async () => {
    const world = await opened([[{ helper: { about: "scout", background: true } }]]);
    await world.say("send someone");
    await world.say("now with care", { effort: "high" });
    expect(world.notices).toEqual([expect.stringContaining("left running in the background")]);
    expect(world.helpers.at(-1)?.[0]).toBe("interrupted");
    expect(world.link.leftRunning()).toBe(false);
  });

  it("tells how its commands ended, whichever way it words it", async () => {
    const command = (input: string, rest: Partial<ClaudeTool>): ClaudeTool => ({
      tool: "Bash",
      input: { command: input },
      asks: false,
      ...rest,
    });
    const world = await opened([
      [
        command("bun test", { fails: "Exit code 3\n1 failed" }),
        command("ls", { output: "a.md" }),
        command("sleep 60", { fails: "Command timed out after 2m" }),
        command("bun dev", { about: { backgroundTaskId: "b1" } }),
      ],
    ]);
    await world.say("run them");
    expect(world.results).toEqual([
      { output: commandResult("1 failed", 3), isError: false, ran: true, exitCode: 3 },
      { output: "a.md", isError: false, ran: true, exitCode: 0 },
      { output: "Command timed out after 2m", isError: true, ran: true },
      { output: "done", isError: false, ran: true },
    ]);
    expect(world.link.leftRunning()).toBe(true);
  });
});

describe("a stop", () => {
  it("interrupts a program at rest that has not yet replayed the keeper's words, and does not end it", async () => {
    const world = await opened([[{ until: "stopped" }]], {
      script: { beginsATurn: "without a replay", endsAStoppedTurn: "once its answer was read" },
    });
    await world.link.say({ text: "work", images: [] }, {});
    await world.link.interrupt();
    expect(world.endings).toEqual([{ outcome: "interrupted" }]);
    expect(world.gone).toEqual([]);
  });
});

describe("the creature's own tools", () => {
  it.each(["in its config", "in the greeting"] as const)(
    "reach the program over the pipe they share, named %s, and are the engine's to decide about",
    async (hearsOfLentTools) => {
      const world = await opened([[{ lent: "recall", args: { about: "tea" } }, { say: "Tea." }]], {
        tools: [recall],
        script: { hearsOfLentTools },
      });
      await world.say("what do I drink?");

      expect(world.runs).toEqual([["recall", { about: "tea" }]]);
      expect(world.permitted).toEqual([]);
      expect(world.steps).toEqual([]);
      const listed = JSON.stringify(
        world.shim.heard().filter(({ type }) => type.endsWith("sponse")),
      );
      expect(listed).toContain('"name":"recall"');
      expect(listed).toContain("found tea");
    },
  );

  it("are missed aloud, once, when the program does not take them", async () => {
    const world = await opened([], {
      tools: [recall],
      script: { hearsOfLentTools: "nowhere" },
    });
    await world.say("one");
    await world.say("two");
    expect(world.notices).toEqual([
      "Claude did not take up the tools it was lent, so it works without them",
    ]);
  });
});

describe("what claude says of itself", () => {
  it("tells its models, its modes and its plan, and nothing of the account", async () => {
    const { report, shim } = await reported({ turns: [], startsIn: "acceptEdits" });
    const everyEffort = ["low", "medium", "high", "xhigh", "max"];
    const resetsAt = "2030-01-02T03:00:00.000Z";
    expect(report).toEqual({
      id: "claude",
      label: "Claude",
      program: "claude",
      version: "1.2.3",
      standing: "ready",
      models: [
        {
          id: "default",
          label: "The usual one",
          note: "For most things",
          efforts: everyEffort,
          starting: true,
        },
        { id: "tall", label: "Tall 2", note: "For long things", efforts: everyEffort },
        { id: "small", label: "Small 1", efforts: [] },
      ],
      modes: [
        {
          id: "own",
          label: "Your own settings",
          note: "As you set Claude up: Accept edits. A folder's own settings can say otherwise.",
          starting: true,
        },
        ...["manual", "acceptEdits", "plan", "auto", "bypassPermissions"].map((id) =>
          expect.objectContaining({ id }),
        ),
      ],
      plan: {
        label: "Claude Max",
        readAt: expect.any(String),
        windows: [
          { id: "seven_day", label: "Weekly", usedPercent: 40, resetsAt },
          { id: "seven_day_tall", label: "Weekly", model: "Tall", usedPercent: 25, resetsAt },
        ],
      },
    });
    expect(JSON.stringify(report)).not.toMatch(/keeper|secret-project/i);
    expect(shim.heard().map(({ type }) => type)).not.toContain("user");
    expect(shim.starts()[0]?.args).toEqual(
      expect.arrayContaining(["--safe-mode", "--no-session-persistence"]),
    );
    expect(shim.pids().some(processExists)).toBe(false);
  });

  it.each<[string, Partial<ClaudeScript>, string[]]>([
    [
      "his settings switch it off",
      { settings: { permissions: { disableBypassPermissionsMode: "disable" } } },
      ["own", "manual", "acceptEdits", "plan", "auto"],
    ],
    [
      "nobody can say whether they do",
      { unsupported: ["get_settings"] },
      ["own", "manual", "acceptEdits", "plan", "auto"],
    ],
    [
      "his settings switch off its own checking too",
      {
        settings: {
          permissions: { disableBypassPermissionsMode: "disable" },
          disableAutoMode: "disable",
        },
      },
      ["own", "manual", "acceptEdits", "plan"],
    ],
  ])("does not offer to bypass permissions when %s", async (_why, script, modes) => {
    const { report } = await reported({ turns: [], ...script });
    expect(report?.modes?.map(({ id }) => id)).toEqual(modes);
  });

  it("names the model his own settings chose", async () => {
    const { report } = await reported({ turns: [], settings: { model: "claude-tall-2" } });
    expect(report?.models[0]?.note).toBe("As your own settings say: Tall 2");
  });

  it("says how to sign in, in the program's own way", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "the engine's");
    const signedOut = { turns: [], account: { tokenSource: "none", apiProvider: "firstParty" } };
    const { report } = await reported(signedOut);
    expect(report).toMatchObject({
      standing: "signed-out",
      detail:
        "Sign in with the program itself: run `claude auth login` in a terminal. ANTHROPIC_API_KEY is set for the engine and is not passed on, so Claude is paid the way you set it up in Claude itself",
    });
    expect(report).not.toHaveProperty("plan");
  });

  it("says when a key pays, and shows no plan", async () => {
    const { report } = await reported({
      turns: [],
      account: { apiKeySource: "user", apiProvider: "firstParty" },
      usage: { rate_limits_available: false, rate_limits: null },
    });
    expect(report?.standing).toBe("ready");
    expect(report?.detail).toContain("paid by the token and not by a plan");
    expect(report).not.toHaveProperty("plan");
  });

  it("answers without a plan that takes long to read, and says so when it is there", async () => {
    const { reporter, report, shim } = await reported({ turns: [], usageAfterMs: 2_500 });
    expect(report).toMatchObject({ standing: "ready", models: { length: 3 } });
    expect(report).not.toHaveProperty("plan");
    await new Promise<void>((done) => reporter.follow(done));
    const [later] = await reporter.report();
    expect(later?.plan?.windows).toMatchObject([{ usedPercent: 40 }, { usedPercent: 25 }]);
    expect(shim.starts().filter(({ args }) => !args.includes("--version"))).toHaveLength(1);
    await vi.waitFor(() => expect(shim.pids().some(processExists)).toBe(false), 5_000);
  });

  async function reported(script: ClaudeScript) {
    const shim = installClaude(join(dir, "bin"), script);
    const reporter = new OutsideReporter({
      dialects: [claudeDialect],
      cwd: work,
      find: () => shim.command,
      notice: () => undefined,
    });
    const [report] = await reporter.report();
    return { reporter, report, shim };
  }
});

const edit = { file_path: "a.md", old_string: "one", new_string: "two" };

const recall: Tool = {
  name: "recall",
  description: "Looks something up.",
  parameters: { type: "object", properties: { about: { type: "string" } } },
  execute: async () => "",
};

interface WorldOptions {
  readonly script?: Partial<ClaudeScript>;
  readonly settings?: TurnSettings;
  readonly tools?: readonly Tool[];
}

type Asked = Pick<VendorCall, "name" | "arguments">;

async function opened(
  turns: ClaudeScript["turns"],
  { script, settings = {}, tools = [] }: WorldOptions = {},
) {
  const shim = installClaude(join(dir, "bin"), { turns, ...script });
  const calls = new Map<string, VendorCall>();
  const world = {
    shim,
    answer: (_asked: Asked): Permit | Promise<Permit> => ({ allowed: true }),
    answers: [] as Permit[],
    requests: [] as (OutsideRequest | undefined)[],
    permitted: [] as Asked[],
    questions: [] as (readonly Question[])[],
    steps: [] as VendorCall[],
    results: [] as VendorResult[],
    counts: [] as Usage[],
    helpers: [] as [string, unknown][],
    notices: [] as string[],
    runs: [] as [string, unknown][],
    plans: [] as PlanReading[],
    modes: [] as string[],
    withdrawn: [] as (AbortSignal | undefined)[],
    endings: [] as VendorEnding[],
    gone: [] as Error[],
  };
  let turnEnds: () => void = () => undefined;
  const stage: OutsideStage = {
    said: () => undefined,
    thought: () => undefined,
    printed: () => undefined,
    started: (call) => {
      calls.set(call.id, call);
      world.steps.push(call);
    },
    finished: (id, result) => {
      if (calls.delete(id)) world.results.push(result);
    },
    replied: (usage) => world.counts.push(usage),
    helperStarted: (_id, title) => world.helpers.push(["started", title]),
    helperSentOff: () => undefined,
    helperFinished: (_id, outcome, usage) => world.helpers.push([outcome, usage]),
    noticed: (text) => world.notices.push(text),
    permit: async ([id = ""], request) => {
      const { name, arguments: args } = calls.get(id) ?? { name: "?", arguments: {} };
      const { withdrawn, ...said } = request ?? {};
      world.requests.push(request === undefined ? undefined : said);
      world.withdrawn.push(withdrawn);
      world.permitted.push({ name, arguments: args });
      return world.answer({ name, arguments: args });
    },
    question: async (_id, questions) => {
      world.questions.push(questions);
      return world.answers.shift() ?? { allowed: false, told: "no answer" };
    },
    run: async (id, name, args) => {
      world.runs.push([name, args]);
      return { callId: id, output: `found ${(args as { about: string }).about}`, isError: false };
    },
    ended: (ending) => {
      world.endings.push(ending);
      turnEnds();
    },
  };
  const link = await claudeDialect.open({
    command: shim.command,
    cwd: work,
    answerMs: 5_000,
    notice: () => undefined,
    place: { scope: toolScope(work) },
    instructions: "You are Moss.",
    tools,
    settings,
    signal: new AbortController().signal,
    stage,
    backstage: stage,
    ended: (reason) => world.gone.push(reason),
    planRead: (plan) => world.plans.push(plan),
    modeMoved: (mode) => world.modes.push(mode),
    wentOn: () => false,
  });
  links.push(link);
  return Object.assign(world, {
    link,
    say: async (text: string, chosen: TurnSettings = settings) => {
      const over = new Promise<void>((done) => {
        turnEnds = done;
      });
      await link.say({ text, images: [] }, chosen);
      await over;
    },
    asked: (subtype: string) =>
      shim.heard().flatMap(({ request }) => (request?.subtype === subtype ? [request] : [])),
    replies: () =>
      shim
        .heard()
        .flatMap(({ response }) =>
          response === undefined ? [] : (response.response ?? response.error),
        ),
  });
}

it("writes a file only the way it was asked to", async () => {
  const world = await opened([
    [{ tool: "Write", input: { file_path: join(work, "a.md"), content: "new" } }],
  ]);
  world.answer = async () => {
    expect(existsSync(join(work, "a.md"))).toBe(false);
    return { allowed: true };
  };
  await world.say("write it");
  expect(world.permitted).toEqual([{ name: "write", arguments: { path: "a.md", content: "new" } }]);
  expect(await readFile(join(work, "a.md"), "utf8")).toBe("new");
});
