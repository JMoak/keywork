import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import {
  CapabilityCache,
  type CreatureHost,
  imageParts,
  imageReferenceOf,
  type Message,
  messageText,
  turnProgressAlong,
  turnsAlong,
} from "@keywork/engine";
import {
  type ClaudeScript,
  type FakeScript,
  type FakeStep,
  installClaude,
  installOutsideProgram,
  pngOf,
  recordingProvider,
} from "@keywork/engine/testing";
import { EventLog } from "@keywork/server";
import { type PermissionRule, permissionPresets } from "@keywork/shared";
import { scratchDirs } from "@keywork/shared/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { composeInference } from "./inference/runtime.ts";
import { permissionsResolver } from "./presets.ts";
import { servedHost } from "./serve.ts";
import { outsideHosting, outsideNeverCampaigns, withoutOutside } from "./serve-outside.ts";
import { scanSessions } from "./sessions/store.ts";

const tempDir = scratchDirs("keywork-serve-outside-");
const closing: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

const spent: FakeStep = { usage: [100, 40, 10] };

describe("a creature that works through the keeper's agent program", () => {
  it("keeps its name, its place and its notes, and lends the program only what the engine keeps", async () => {
    const world = await outsideWorld({ turns: [[{ say: "I am Pip." }, spent]] });
    const pip = await world.creature("Pip");

    await world.say(pip, "Who are you?");

    const { developerInstructions, dynamicTools } = world.opened();
    expect(developerInstructions).toMatch(/^You are Pip, /);
    expect(developerInstructions).toContain("Your temperament is ");
    expect(developerInstructions).not.toMatch(/keeper's own rules|without asking|refused/);
    expect(developerInstructions).not.toContain("Project instructions");
    const lent = (dynamicTools as { name: string }[]).map(({ name }) => name);
    expect(lent).toEqual(expect.arrayContaining(["message", "schedule", "show"]));
    for (const own of ["read", "write", "edit", "bash", "delegate"]) {
      expect(lent).not.toContain(own);
    }
    expect(world.spoken(await world.messages(pip))).toEqual(["Who are you?", "I am Pip."]);
  });

  it("puts the program's change through the keeper's requests, and can take it back", async () => {
    const world = await outsideWorld({
      turns: [
        [
          { files: [{ path: "notes.md", kind: "add", diff: "hello\n" }] },
          spent,
          { say: "Written." },
          spent,
        ],
      ],
    });
    const pip = await world.creature("Pip");

    const turn = world.say(pip, "write a note");
    const ask = await world.asked();
    expect(ask).toMatchObject({
      tool: "write",
      arguments: { path: "notes.md", content: "hello\n" },
    });
    await world.host.answerAsk?.(ask.callId, "granted");
    await turn;

    expect(await readFile(join(world.cwd, "notes.md"), "utf8")).toBe("hello\n");
    const facts = turnsAlong((await world.stored(pip)).activePath()).at(-1)?.facts;
    expect(facts).toMatchObject({ files: [{ path: "notes.md" }], outcome: "completed" });

    await world.host.undo(pip);
    await expect(readFile(join(world.cwd, "notes.md"), "utf8")).rejects.toThrow();
  });

  it("shows the answers the program takes, and only a rule that denies speaks before the keeper", async () => {
    const world = await outsideWorld(
      {
        turns: [
          [
            { command: "npm publish" },
            { command: "npm test", because: "it reaches the registry", likeThis: ["npm", "test"] },
            { say: "Tested." },
            spent,
          ],
        ],
      },
      { permissions: [{ action: "bash", resource: "npm publish", effect: "deny" }] },
    );
    const pip = await world.creature("Pip");

    const turn = world.say(pip, "test it");
    const ask = await world.asked();
    expect(ask).toMatchObject({
      arguments: { command: "npm test" },
      reason: "it reaches the registry",
    });
    expect(ask.choices?.map(({ id }) => id)).toContain("acceptWithExecpolicyAmendment");
    const pick = (verdict: "granted" | "denied") =>
      world.host.answerAsk(ask.callId, verdict, "once", {}, undefined, "acceptForSession");
    expect(await pick("denied")).toBe("unknown-choice");
    expect(await pick("granted")).toBe("settled");
    await turn;

    expect(world.payloads("gate.permission")).toMatchObject([
      { decision: { verdict: "denied", gate: "policy", asked: false } },
      { decision: { verdict: "granted", gate: "user", choice: "acceptForSession" } },
    ]);
    const decisions = world.shim.heard().flatMap(({ result }) => {
      const { decision } = (result ?? {}) as { decision?: unknown };
      return decision === undefined ? [] : [decision];
    });
    expect(decisions).toEqual(["decline", "acceptForSession"]);
  });

  it("writes one count with each reply it saves, all covered by the plan", async () => {
    const world = await outsideWorld({
      turns: [
        [
          { say: "Looking." },
          { command: "ls", reads: true, asks: false, prints: "a\n" },
          { usage: [100, 40, 10] },
          { say: "Seen." },
          { usage: [200, 100, 20] },
        ],
        [{ say: "Again." }, { usage: [300, 0, 30] }],
      ],
    });
    const pip = await world.creature("Pip");

    await world.say(pip, "look");
    await world.say(pip, "again");

    const counted = (await world.stored(pip))
      .entries()
      .flatMap((entry) =>
        entry.type === "message" && entry.message.role === "assistant" ? [entry.usage] : [],
      );
    const total = counted.reduce((sum, usage) => sum + (usage?.outputTokens ?? 0), 0);
    expect(total).toBe(60);
    expect(counted.at(-1)).toMatchObject({ outputTokens: 30, billed: "plan" });
  });

  it("tells the next program about a refused write and a failed command without sharing their contents", async () => {
    const world = await outsideWorld(
      {
        turns: [
          [
            { files: [{ path: "notes.md", kind: "add", diff: "private draft\n" }] },
            { command: "bun test", asks: false, exitCode: 2, prints: "private log" },
            { command: "echo private argument", asks: false },
            { say: "I checked." },
            spent,
          ],
        ],
      },
      { claude: { turns: [[{ say: "Understood." }]] } },
    );
    const pip = await world.creature("Pip");
    const turn = world.say(pip, "prepare a note and check it");
    const ask = await world.asked();
    await world.host.answerAsk(ask.callId, "denied");
    await turn;

    await world.host.setModel(pip, "claude/default");
    await world.say(pip, "what happened?");

    const said = world.claude?.heard().flatMap(({ message }) => message?.content ?? []);
    const text = said?.find((part) => part.type === "text")?.text;
    expect(text).toContain("error or refusal: write notes.md");
    expect(text).toContain("exit 2: bash bun test");
    expect(text).toContain("(reported success: bash)");
    expect(text).not.toMatch(/private draft|private log|private argument/);
  });

  it("hands the keeper's pictures to whichever program the conversation works through", async () => {
    const world = await outsideWorld(
      { turns: [[{ say: "A window." }, spent]] },
      { claude: { turns: [[{ say: "A dialog." }]] } },
    );
    const throughCodex = await world.creature("Pip");
    const { id: throughClaude } = await world.host.create();
    await world.host.setModel(throughClaude, "claude/default");
    const [window, dialog] = imageParts([pngOf(300, 1), pngOf(300, 2)]);
    if (window === undefined || dialog === undefined) throw new Error("no pictures");

    expect(await world.host.refusesImages?.(throughCodex)).toBeUndefined();
    await world.host.prompt(throughCodex, "what is this?", undefined, [window]);
    await world.host.prompt(throughClaude, "and this?", undefined, [dialog]);
    await world.settled(throughCodex);
    await world.settled(throughClaude);

    expect(world.turnParams()?.input).toContainEqual({
      type: "image",
      url: `data:image/png;base64,${window.data}`,
    });
    const said = world.claude?.heard().flatMap(({ message }) => message?.content ?? []);
    expect(said).toContainEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: dialog.data },
    });
    expect((await world.messages(throughClaude))[0]?.parts).toEqual([
      { type: "text", text: "and this?" },
      imageReferenceOf(dialog),
    ]);
  });

  it("goes on with the program's own conversation after the engine started again", async () => {
    const world = await outsideWorld({
      turns: [
        [{ say: "one" }, spent],
        [{ say: "two" }, spent],
      ],
    });
    const pip = await world.creature("Pip");
    await world.say(pip, "first");

    await world.restart();
    await world.say(pip, "second");

    const methods = world.shim.heard().map(({ method }) => method);
    expect(methods.filter((method) => method === "thread/start")).toHaveLength(1);
    expect(methods).toContain("thread/resume");
  });

  it("lets a request go that waited through a stop, once the keeper goes on without it", async () => {
    const world = await outsideWorld({
      turns: [
        [{ files: [{ path: "notes.md", kind: "add", diff: "hello\n" }] }, spent],
        [{ say: "Left alone." }, spent],
      ],
    });
    const pip = await world.creature("Pip");
    await world.host.prompt(pip, "write a note");
    const { callId } = await world.asked();
    await world.restart();
    expect(await world.asked()).toMatchObject({ callId, carried: true });

    await world.say(pip, "never mind the note");

    expect(await world.host.asks?.()).toEqual([]);
    expect(await world.host.answerAsk?.(callId, "granted")).toBe("already-settled");
    await expect(readFile(join(world.cwd, "notes.md"), "utf8")).rejects.toThrow();
  });

  it("holds the program to the tools a bot was given", async () => {
    const world = await outsideWorld(
      { turns: [[{ command: "rm notes.md" }, spent, { say: "Refused." }, spent]] },
      { bot: "---\ntools: [read]\n---\nYou only read." },
    );
    const { id } = await world.host.create();
    await world.host.bots?.bindSession(id, "reader");

    await world.say(id, "tidy up");

    expect(world.opened().developerInstructions).toContain("You only read.");
    const results = (await world.messages(id)).flatMap(({ parts }) =>
      parts.flatMap((part) => (part.type === "tool-result" ? [part] : [])),
    );
    expect(results).toEqual([expect.objectContaining({ isError: true })]);
    expect(await world.host.asks?.()).toEqual([]);
  });

  it("does its chores", async () => {
    const world = await outsideWorld({ turns: [[{ say: "All is well." }, spent]] });
    await world.creature("Pip");
    const routines = world.host.routines;
    if (routines === undefined) throw new Error("no chores in this workspace");
    await routines.put("pip", "look", {
      title: "Look around",
      instructions: "Say in one line how things are.",
      trigger: { kind: "manual" },
    });

    await routines.run("pip", "look");

    const run = await vi.waitFor(
      () => {
        const finished = world.payloads("routine.finished").at(-1);
        if (finished === undefined) throw new Error("the run has not finished");
        return finished;
      },
      { timeout: 20_000 },
    );
    expect(run).toMatchObject({ run: { process: "completed", delivery: "delivered" } });
  });

  it("writes down what the program says is worth keeping, once for each stretch of work", async () => {
    const world = await outsideWorld({
      turns: [
        [{ command: "ls", reads: true, asks: false, prints: "a\n" }, { say: "Seen." }, spent],
        [{ say: "The keeper likes short lists." }, spent],
      ],
    });
    const pip = await world.creature("Pip");
    await world.say(pip, "look");
    const messages = await world.messages(pip);

    expect(await world.host.flush(pip)).toEqual({ flushed: 2, notices: [] });
    expect(await world.host.flush(pip)).toMatchObject({ flushed: 0 });

    expect(await world.remembered()).toContain("The keeper likes short lists.");
    expect(await world.messages(pip)).toEqual(messages);
  });

  it("learns by itself when its work has gone quiet", async () => {
    const world = await outsideWorld(
      {
        turns: [
          [{ command: "ls", reads: true, asks: false, prints: "a\n" }, { say: "Seen." }, spent],
          [{ say: "The keeper likes short lists." }, spent],
        ],
      },
      { restAfterMs: 1 },
    );
    await world.say(await world.creature("Pip"), "look");
    await vi.waitFor(
      async () => expect(await world.remembered()).toContain("The keeper likes short lists."),
      { timeout: 20_000 },
    );
  });

  it("shows what the program does by itself as a turn of its own, under the work it belongs to", async () => {
    const world = await outsideWorld(
      { turns: [] },
      {
        model: "claude/default",
        claude: {
          turns: [
            [{ say: "The tests are running." }],
            [{ say: "All green." }, { tool: "Bash", input: { command: "git add ." } }],
          ],
          goesOnByItselfAfter: 1,
        },
      },
    );
    const pip = await world.creature("Pip");
    await world.host.prompt(pip, "run the tests");
    const ask = await world.asked();
    expect(ask).toMatchObject({ sessionId: pip, tool: "bash" });
    await world.host.answerAsk?.(ask.callId, "granted");
    await vi.waitFor(
      async () => {
        expect(world.payloads("turn.completed")).toHaveLength(2);
        expect(world.spoken(await world.messages(pip))).toContain("All green.");
      },
      { timeout: 20_000 },
    );

    const why = 'Background command "bun test" completed (exit code 0)';
    const origin = { kind: "program", agent: "claude" };
    expect(world.payloads("turn.started")).toMatchObject([
      { userText: "run the tests" },
      { userText: why, origin },
    ]);
    const { reports } = (await world.host.read(pip)) ?? {};
    expect(reports?.filter(({ kind }) => kind === "frame")).toMatchObject([{ text: why, origin }]);
    const path = (await world.stored(pip)).activePath();
    const [asked, byItself] = turnsAlong(path).map(({ prompt }) => prompt.id);
    expect(turnProgressAlong(path).get(byItself ?? "")?.request).toBe(asked);
  });

  it("is still at work while helpers the program sent off are out, and counts what they change", async () => {
    const claude: ClaudeScript = {
      turns: [
        [
          { tool: "Write", input: { file_path: "one.txt", content: "1" }, asks: false },
          { helper: { about: "scout", background: true } },
          { say: "Sent." },
        ],
        [{ helperReturns: "completed" }, { say: "Back." }],
      ],
    };
    const world = await outsideWorld({ turns: [] }, { model: "claude/default", claude });
    const pip = await world.creature("Pip");
    const working = async () => (await world.host.jobs?.list())?.jobs.map((job) => job.working);

    await world.say(pip, "send someone");
    expect(await working()).toEqual([true]);
    expect(world.host.work?.inFlight()).toMatchObject({ children: 1, sessions: [{ id: pip }] });
    await writeFile(join(world.cwd, "two.txt"), "2");
    await world.say(pip, "and?");
    expect(await working()).toEqual([false]);
    const turns = turnsAlong((await world.stored(pip)).activePath());
    expect(turns.map(({ facts }) => facts?.files.map(({ path }) => path))).toEqual([
      ["one.txt"],
      ["two.txt"],
    ]);
    expect(world.host.work?.inFlight()).toEqual({ sessions: [], asks: 0, children: 0 });
  });

  it("shortens nothing, and asks nothing about a conversation in which nothing happened", async () => {
    const world = await outsideWorld({ turns: [[{ say: "one" }, spent]] });
    const pip = await world.creature("Pip");
    await world.say(pip, "first");
    // The plan refresh started by this turn also writes to the shim's log.
    await world.agents.report();
    const before = world.shim.heard().length;

    expect(await world.host.compact(pip)).toMatchObject({
      compacted: null,
      notices: [expect.stringContaining("Codex does its work through its own program")],
    });
    expect(await world.host.flush(pip)).toMatchObject({ flushed: 0 });
    expect(world.shim.heard()).toHaveLength(before);
  });
});

describe("the mode of a conversation", () => {
  it("is chosen among the program's own, used from the next message and kept through a restart", async () => {
    const world = await outsideWorld({ turns: [] });
    const { id } = await world.host.create();
    const row = async () => (await world.host.list()).find((session) => session.id === id);
    await world.say(id, "hello");
    expect(await row()).not.toHaveProperty("mode");

    expect(await world.host.setMode(id, "yolo")).toEqual({
      refused: 'Codex has no mode "yolo" here. It has: own, read-only, auto, full-access.',
    });
    expect(await world.host.setMode(id, "read-only")).toEqual({ mode: "read-only" });
    expect(world.payloads("session.state").at(-1)).toMatchObject({ mode: "read-only" });
    await world.say(id, "look around");
    expect(world.turnParams()).toMatchObject({ sandboxPolicy: { type: "readOnly" } });

    await world.restart();
    expect(await row()).toMatchObject({ live: false, mode: "read-only" });
    expect((await world.host.jobs?.list())?.jobs).toMatchObject([{ mode: "read-only" }]);
    await world.say(id, "and again");
    const resumed = world.shim.heard().find(({ method }) => method === "thread/resume");
    expect(resumed?.params).toMatchObject({ sandbox: "read-only" });
  });

  it("is left behind when the conversation moves to a model without that program", async () => {
    const world = await outsideWorld({ turns: [] }, { alongside: "house" });
    const { id } = await world.host.create();
    await world.host.setMode(id, "auto");
    expect(await world.host.setModel(id, "house/big")).not.toHaveProperty("failure");

    expect(await world.host.read(id)).not.toHaveProperty("mode");
    expect(await world.host.setMode(id, "auto")).toEqual({
      refused:
        "This works through no agent program, and only such a program has modes to choose from.",
    });
    await world.host.setModel(id, "codex/gpt-first");
    expect(await world.host.read(id)).not.toHaveProperty("mode");
  });
});

describe("the effort of a conversation", () => {
  it("is sent only when the keeper chose one the model takes, and never the model's own default", async () => {
    const world = await outsideWorld({ turns: [] });
    await world.agents.report();
    const { id } = await world.host.create();

    await world.say(id, "hello");
    expect(world.turnParams()).not.toHaveProperty("effort");

    await world.host.setEffort?.(id, "high");
    await world.say(id, "think harder");
    expect(world.turnParams()).toMatchObject({ effort: "high" });

    await world.host.setEffort?.(id, "max");
    await world.say(id, "harder still");
    expect(world.turnParams()).not.toHaveProperty("effort");
  });
});

describe("a limit of the plan that is reached", () => {
  const fullUntil2100 = { usedPercent: 100, windowDurationMins: 300, resetsAt: 4_102_444_800 };
  const hit: FakeStep = { fail: "You've hit your usage limit.", info: "usageLimitExceeded" };
  const when = String.raw`starts again at 2\d{3}-\d\d-\d\d \d\d:\d\d \S+$`;

  it("says until when after Codex's own words, from the plan it reads at that moment, and tries nothing again", async () => {
    const world = await outsideWorld({
      turns: [[hit]],
      limits: { codex: { limitId: "codex", primary: fullUntil2100 } },
    });
    const { id } = await world.host.create();

    await world.say(id, "go on");

    expect(world.failures()).toEqual([
      expect.stringMatching(
        new RegExp(
          `^Codex could not finish this turn · You've hit your usage limit\\. · That limit \\(5 hours\\) ${when}`,
        ),
      ),
    ]);
    expect(world.shim.heard().filter(({ method }) => method === "turn/start")).toHaveLength(1);
  });

  it("starts no program for it when a reading it holds already shows the full window", async () => {
    const world = await outsideWorld({
      turns: [[{ pushLimits: { limitId: "codex", primary: fullUntil2100 } }, hit]],
    });
    await world.agents.report();
    const { id } = await world.host.create();

    await world.say(id, "go on");

    expect(world.failures()).toEqual([expect.stringMatching(new RegExp(when))]);
    expect(world.shim.pids()).toHaveLength(2);
  });

  it("leaves Codex's words as they are when no reading shows a full window", async () => {
    const world = await outsideWorld({ turns: [[hit]] });
    const { id } = await world.host.create();

    await world.say(id, "go on");

    expect(world.payloads("engine.error")).toEqual([
      {
        error: expect.objectContaining({
          name: "LimitReachedError",
          message: "Codex could not finish this turn · You've hit your usage limit.",
        }),
      },
    ]);
  });

  it("says it for Claude by the window and the time Claude itself names", async () => {
    const rejected = { status: "rejected", rateLimitType: "five_hour", resetsAt: 4_102_444_800 };
    const world = await outsideWorld(
      { turns: [] },
      {
        claude: {
          turns: [
            [
              { limits: { ...rejected, unifiedWindows: {} } },
              { fail: "You've hit your limit · resets 3pm", marked: "rate_limit" },
            ],
          ],
        },
      },
    );
    const { id } = await world.host.create();
    await world.host.setModel(id, "claude/default");

    await world.say(id, "go on");

    expect(world.failures()).toEqual([
      expect.stringMatching(
        new RegExp(
          `^Claude could not finish this turn · You've hit your limit · resets 3pm · That limit \\(5 hours\\) ${when}`,
        ),
      ),
    ]);
  });
});

describe("where the program is not used", () => {
  it("is offered by its models, but never chosen for the keeper", async () => {
    const world = await outsideWorld({ turns: [] }, { model: undefined });
    expect(world.runtime.registry.all().map(({ name }) => name)).toContain("codex");
    expect(world.runtime.resolve({}).ok).toBe(false);
    expect(world.runtime.registry.bind("gpt-first").ok).toBe(false);
    expect(world.runtime.registry.bind("codex/gpt-first").ok).toBe(true);
    expect(world.shim.pids()).toEqual([]);
  });

  it("leaves the keeper's own connection of that name alone", async () => {
    const shim = installOutsideProgram(await tempDir(), "codex", { turns: [] });
    const hosting = outsideHosting({ env: { PATH: shim.searchPath }, notice: () => undefined });
    const runtime = composeInference({
      env: {},
      config: { connections: { codex: { endpoint: "http://127.0.0.1:9/v1" } } },
      credentials: {},
      outside: hosting.registrations(),
    });
    expect(runtime.registry.all().filter(({ name }) => name === "codex")).toEqual([
      expect.objectContaining({ endpoint: "http://127.0.0.1:9/v1" }),
    ]);
    expect(runtime.warnings).toEqual([expect.stringContaining("connections.codex")]);
  });

  it("waits for its program to come back, and never moves to a model paid by the token", async () => {
    const world = await outsideWorld({
      turns: [
        [{ say: "one" }, spent],
        [{ say: "two" }, spent],
      ],
    });
    const { id } = await world.host.create();
    await world.say(id, "first");

    await world.restart({ installed: false });
    await world.say(id, "second");

    expect(world.paid.requests).toEqual([]);
    expect(world.failures()).toEqual([
      "This conversation works through Codex, which is not on this machine now. It goes on when Codex is back, or when you choose another model for it.",
    ]);

    await world.restart();
    await world.say(id, "third");
    expect(world.spoken(await world.messages(id)).at(-1)).toBe("two");
  });

  it("keeps a bot that works on a plan from starting on another model", async () => {
    const world = await outsideWorld(
      { turns: [] },
      { bot: "---\nmodel: codex/gpt-first\n---\nYou only read." },
    );
    await world.restart({ installed: false });
    const { id } = await world.host.create();
    await world.host.bots?.bindSession(id, "reader");
    await world.say(id, "tidy up");
    expect(world.paid.requests).toEqual([]);
    expect(world.failures()).toEqual([
      expect.stringMatching(/^This conversation works through Codex/),
    ]);
  });

  it("refuses decisions and pictures in one plain sentence", async () => {
    const world = await outsideWorld({ turns: [] });
    await world.creature("Pip");
    const codex = { provider: "codex", model: "gpt-first" };
    await expect(world.creatures.update("pip", { models: { decide: codex } })).rejects.toThrow(
      "codex/gpt-first cannot answer for its decisions: Codex does its work through its own program, so it cannot be asked for a single decision.",
    );
    await expect(world.creatures.update("pip", { models: { vision: codex } })).rejects.toThrow(
      "so it cannot be asked what a picture shows",
    );
    await world.creatures.update("pip", { models: { strong: codex, loop: codex } });
  });

  it("is refused for a campaign, where every other model binds as before", async () => {
    const { registry, provider } = (await outsideWorld({ turns: [] })).runtime;
    const inference = { bind: (reference: string) => registry.bind(reference), provider };
    const campaigns = withoutOutside(inference, outsideNeverCampaigns);
    expect(campaigns.bind("codex/gpt-first")).toMatchObject({
      failure: {
        message: "Codex does its work through its own program, so it cannot work in a campaign",
      },
    });
    expect(campaigns.bind("openai/gpt-first")).toEqual(inference.bind("openai/gpt-first"));
  });

  it("does not start for a creature whose workshop may be sealed, whichever way it was chosen", async () => {
    const world = await outsideWorld({ turns: [[{ say: "no" }]] });
    const pip = await world.creature("Pip", "gone");
    const sealed =
      "Codex does its work through its own program, which runs on this machine and cannot be kept inside a sealed workshop";

    await expect(
      world.creatures.update("pip", {
        models: { strong: { provider: "codex", model: "gpt-first" } },
      }),
    ).rejects.toThrow(sealed);
    expect(await world.host.setModel(pip, "codex/gpt-first")).toMatchObject({
      failure: { message: sealed },
    });
    await world.say(pip, "hello");
    expect(world.failures()).toEqual([sealed]);
    expect(world.shim.pids()).toEqual([]);
  });

  it("works for a creature whose workshop is this host itself", async () => {
    const world = await outsideWorld({ turns: [[{ say: "here" }, spent]] });
    const made = await world.host.workshops?.create({ creature: "pip", substrate: "host" });
    if (made === undefined || !("id" in made)) throw new Error("no host workshop");
    const pip = await world.creature("Pip", made.id);

    await world.say(pip, "hello");

    expect(world.spoken(await world.messages(pip))).toEqual(["hello", "here"]);
  });

  it("does not start in a folder the keeper has not trusted", async () => {
    const world = await outsideWorld({ turns: [[{ say: "no" }]] }, { trusted: false });
    const { id } = await world.host.create();

    expect(await world.host.setModel(id, "codex/gpt-first")).toMatchObject({
      failure: {
        message:
          "Codex does its work through its own program, so it works only in a folder you have trusted",
      },
    });
    await world.say(id, "hello");
    expect(world.failures()).toEqual([
      "Codex does its work through its own program, so it works only in a folder you have trusted",
    ]);
    expect(world.shim.pids()).toEqual([]);
  });
});

const nobodyThere = { endpoint: "http://127.0.0.1:9/v1" };

interface WorldChoices {
  readonly restAfterMs?: number;
  model?: string | undefined;
  trusted?: boolean;
  bot?: string;
  permissions?: PermissionRule[];
  alongside?: string;
  claude?: ClaudeScript;
}

async function outsideWorld(script: FakeScript, choices: WorldChoices = {}) {
  const {
    model,
    trusted = true,
    bot,
    alongside,
    permissions = permissionPresets.careful,
    restAfterMs = 120_000,
    claude,
  } = { model: "codex/gpt-first", ...choices };
  const shim = installOutsideProgram(await tempDir(), "codex", script);
  const claudeShim = claude && installClaude(await tempDir(), claude);
  const searchPath = [shim.searchPath, claudeShim?.searchPath].filter(Boolean).join(delimiter);
  const userRoot = await tempDir();
  const cwd = await tempDir();
  const sessionDir = await tempDir();
  await mkdir(join(cwd, ".keywork", "memory"), { recursive: true });
  await writeFile(join(cwd, ".keywork", "workspace.json"), JSON.stringify({ name: "outside" }));
  if (bot !== undefined) {
    const reader = join(cwd, ".keywork", "bots", "reader");
    await mkdir(reader, { recursive: true });
    await writeFile(join(reader, "bot.md"), bot);
  }
  const paid = recordingProvider(undefined, { name: "paid", modelId: "m1" });
  const open = async (installed = true) => {
    const outside = outsideHosting({
      env: { PATH: installed ? searchPath : "" },
      home: userRoot,
      notice: () => undefined,
      times: { restAfterMs },
    });
    const capabilities = new CapabilityCache();
    const runtime = composeInference({
      env: {},
      config: alongside === undefined ? {} : { connections: { [alongside]: nobodyThere } },
      credentials: {},
      localServers: capabilities,
      outside: outside.registrations(),
    });
    const starting = runtime.resolve({ default: model });
    const log = new EventLog();
    const host = await servedHost({
      cwd,
      sessionDir,
      userRoot,
      projectTrusted: trusted,
      provider: starting.ok
        ? runtime.provider(starting.binding)
        : installed
          ? recordingProvider(undefined, { name: "none" })
          : paid,
      inference: {
        bind: (reference) => runtime.registry.bind(reference),
        provider: runtime.provider,
      },
      inventory: {
        capabilities,
        registrations: () => runtime.registry.all(),
        provider: runtime.provider,
        decider: runtime.decider,
      },
      permissions: permissionsResolver(permissions),
      checkpointsGitDir: join(userRoot, "snapshots"),
      outside,
      outsideAgents: outside.agents,
      log,
    });
    closing.push(() => host.close?.() ?? Promise.resolve());
    return { host, log, runtime, agents: outside.agents };
  };
  let current = await open();
  const settled = (id: string) =>
    vi.waitFor(
      async () =>
        expect((await current.host.list()).find((session) => session.id === id)?.working).toBe(
          false,
        ),
      { timeout: 20_000 },
    );
  const payloads = (wanted: string): unknown[] =>
    current.log
      .since(0)
      .filter(({ type }) => type === wanted)
      .map(({ payload }) => payload);
  return {
    cwd,
    shim,
    claude: claudeShim,
    settled,
    get host() {
      return current.host;
    },
    get runtime() {
      return current.runtime;
    },
    get agents() {
      return current.agents;
    },
    get creatures() {
      return current.host.creatures as CreatureHost;
    },
    paid,
    restart: async ({ installed = true } = {}) => {
      await closing.pop()?.();
      current = await open(installed);
    },
    creature: async (name: string, workshop?: string) => {
      const creatures = current.host.creatures as CreatureHost;
      const made = await creatures.create({ name, ...(workshop !== undefined && { workshop }) });
      const detail = await creatures.read(made.slug);
      if (detail === undefined) throw new Error("creature missing");
      return detail.conversation;
    },
    say: async (id: string, text: string) => {
      await current.host.prompt(id, text);
      await settled(id);
    },
    asked: () =>
      vi.waitFor(
        async () => {
          const [ask] = (await current.host.asks?.()) ?? [];
          if (ask === undefined) throw new Error("nothing was asked");
          return ask;
        },
        { timeout: 20_000 },
      ),
    remembered: async () => {
      const memory = join(cwd, ".keywork", "memory");
      const names = await readdir(memory, { recursive: true });
      const notes = names.filter((name) => name.endsWith(".md"));
      return (await Promise.all(notes.map((name) => readFile(join(memory, name), "utf8")))).join();
    },
    stored: async (id: string) => {
      const { stores } = await scanSessions(sessionDir);
      const store = stores.find(({ header }) => header.id === id);
      if (store === undefined) throw new Error("no such session on disk");
      return store;
    },
    messages: async (id: string) => (await current.host.read(id))?.messages ?? [],
    spoken: (messages: readonly Message[]) => messages.map(messageText),
    opened: () =>
      shim.heard().find(({ method }) => method === "thread/start")?.params as Record<
        string,
        unknown
      >,
    turnParams: () => shim.heard().findLast(({ method }) => method === "turn/start")?.params,
    payloads,
    failures: () =>
      payloads("engine.error").map(
        (payload) => (payload as { error: { message: string } }).error.message,
      ),
  };
}
