import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createTailnet,
  type FetchLike,
  InferenceRegistry,
  keeperNotifications,
  type Message,
  memoryHeldSource,
  memorySettingsSource,
  messageText,
  OpenAiCompatibleProvider,
  type Provider,
  type ProviderRegistration,
  textTurn,
  toolCallTurn,
  waitingThroughTheStop,
} from "@keywork/engine";
import {
  type AskKeeping,
  AskQueue,
  createKeyworkServer,
  EventLog,
  type KeptAsk,
  keyworkClient,
  type PendingAsk,
  type SessionHost,
} from "@keywork/server";
import { scratchDirs } from "@keywork/shared/testing";
import { describe, expect, it, vi } from "vitest";
import { pingFailure } from "../../engine/src/mesh/transport/ping.ts";
import { parseStatus } from "../../engine/src/mesh/transport/status.ts";
import { recordedText } from "../../engine/src/mesh/transport/testing/recorded.ts";
import { listedChat } from "../../engine/src/models/adapters/listed.ts";
import { sseResponse } from "../../engine/src/providers/stream-fixtures.ts";
import { workspaceStateDir } from "./node/paths.ts";
import { type ServedHostOptions, servedHost } from "./serve.ts";
import { keptAsksFileIn } from "./serve-carried-asks.ts";
import { followNotifications } from "./serve-notifications.ts";
import { exportToolDecisions } from "./sessions/decisions.ts";

const tempDir = scratchDirs("keywork-carried-asks-");

const underLoad = { timeout: 10_000 };

describe("a question that waits through a stop", () => {
  it("waits again after the engine starts, and its answer lets that one call through once", async () => {
    const cwd = await tempDir();
    await mkdir(join(cwd, ".keywork", "memory"), { recursive: true });
    await writeFile(join(cwd, ".keywork", "workspace.json"), JSON.stringify({ name: "carried" }));
    const log = new EventLog();
    const sessionDir = await tempDir();
    const options: ServedHostOptions = {
      cwd,
      sessionDir,
      userRoot: await tempDir(),
      projectTrusted: true,
      provider: planWriter,
      tailnet: recordedTailnet(),
      permissions: () => "ask",
      checkpoints: "off",
      log,
    };
    const before = await servedHost(options);
    const { id } = await before.create();
    await before.prompt(id, "Write the plan.", "queue");
    await vi.waitFor(async () => expect(await before.asks()).toHaveLength(1));
    await before.close?.();
    expect((await exportToolDecisions(sessionDir, { secrets: [] })).records).toEqual([]);

    const after = await servedHost(options);
    try {
      expect(await after.asks()).toEqual([
        expect.objectContaining({ callId: "w1", carried: true }),
      ]);
      expect(await after.answerAsk("w1", "granted", "session")).toBe("carried-once");

      expect(await after.answerAsk("w1", "granted")).toBe("settled");

      await vi.waitFor(async () =>
        expect((await after.asks()).map((ask) => ask.callId)).toEqual(["w3"]),
      );
      expect(existsSync(join(cwd, "plan.md"))).toBe(true);
      const granted = log
        .since(0)
        .filter((envelope) => envelope.type === "gate.permission")
        .map((envelope) => (envelope.payload as { decision: unknown }).decision);
      expect(granted).toContainEqual(
        expect.objectContaining({ callId: "w2", verdict: "granted", gate: "user", scope: "once" }),
      );
      await after.answerAsk("w3", "denied", "once", { reason: "not-now" });
      await vi.waitFor(() => expect(payloadsIn(log, id, "turn.completed")).toHaveLength(1));
    } finally {
      await after.close?.();
    }
    const { records } = await exportToolDecisions(sessionDir, { secrets: [] });
    expect(records).toMatchObject([
      {
        callId: "w1",
        ask: { change: { creates: true } },
        answer: { by: "person", verdict: "granted" },
      },
      { callId: "w2", answer: { by: "grant", scope: "once" }, result: { isError: false } },
      { callId: "w3", answer: { by: "person", reason: "not-now" } },
    ]);
    expect(records[0]).not.toHaveProperty("result");
    expect(records[1]).not.toHaveProperty("ask");
  });

  it("still waits after a stop that winds the work down first, the way the server stops", async () => {
    const cwd = await tempDir();
    await mkdir(join(cwd, ".keywork", "memory"), { recursive: true });
    await writeFile(join(cwd, ".keywork", "workspace.json"), JSON.stringify({ name: "wound" }));
    const options: ServedHostOptions = {
      cwd,
      sessionDir: await tempDir(),
      userRoot: await tempDir(),
      projectTrusted: true,
      provider: planWriter,
      tailnet: recordedTailnet(),
      permissions: () => "ask",
      checkpoints: "off",
      log: new EventLog(),
    };
    const before = await servedHost(options);
    const { id } = await before.create();
    await before.prompt(id, "Write the plan.", "queue");
    await vi.waitFor(async () => expect(await before.asks()).toHaveLength(1), underLoad);
    await before.work?.windDown();
    await before.close?.();

    const after = await servedHost(options);
    try {
      expect(await after.asks()).toEqual([
        expect.objectContaining({ callId: "w1", carried: true }),
      ]);
    } finally {
      await after.close?.();
    }
  });

  it("keeps what a turn did when the engine is killed partway, so the answered question carries on from there and delivers every file", async () => {
    const cwd = await tempDir();
    const sessionDir = await tempDir();
    const userRoot = await tempDir();
    const shadow = await tempDir();
    await mkdir(join(cwd, ".keywork", "memory"), { recursive: true });
    await writeFile(join(cwd, ".keywork", "workspace.json"), JSON.stringify({ name: "cut" }));
    for (const file of renamed) await writeFile(join(cwd, file), "export const largest = 1;\n");
    const heard: Message[][] = [];
    const provider = renamer(heard);
    const models = new InferenceRegistry();
    models.register(registrationOf(provider));
    const served = (log: EventLog) =>
      servedHost({
        cwd,
        sessionDir,
        userRoot,
        projectTrusted: true,
        provider,
        inference: { bind: (reference) => models.bind(reference), provider: () => provider },
        tailnet: recordedTailnet(),
        permissions: (call) => (pathOf(call.arguments) === "c.ts" ? "ask" : "allow"),
        checkpoints: "on",
        checkpointsGitDir: shadow,
        log,
      });
    const killed = await served(new EventLog());
    const pip = await killed.creatures?.create({ name: "Pip" });
    const conversation = (await killed.creatures?.read(pip?.slug ?? ""))?.conversation ?? "";
    await killed.prompt(conversation, "Rename largest to best in a.ts, b.ts and c.ts.", "queue");
    await vi.waitFor(async () => expect(await killed.asks()).toHaveLength(1), underLoad);

    const log = new EventLog({ capacity: 10_000 });
    const after = await served(log);
    try {
      expect(await after.asks()).toEqual([
        expect.objectContaining({ callId: "c1", carried: true }),
      ]);
      expect(await after.answerAsk("c1", "granted")).toBe("settled");
      await vi.waitFor(() => expect(deliveredIn(log, conversation)).toHaveLength(1), underLoad);

      expect(resultsIn(heard.find(carriesTheAnswer) ?? [])).toEqual({
        a1: expect.objectContaining({ isError: false }),
        b1: expect.objectContaining({ isError: false }),
        c1: { output: waitingThroughTheStop, isError: true },
      });
      expect(payloadsIn(log, conversation, "gate.permission")).toContainEqual({
        decision: expect.objectContaining({ callId: "c1", verdict: "granted", scope: "once" }),
      });
      const { deliveries } = (await after.deliveries?.list()) ?? { deliveries: [] };
      expect(deliveries).toEqual([
        expect.objectContaining({
          id: deliveredIn(log, conversation)[0],
          files: renamed.map((path) => ({ path, added: 1, deleted: 1 })),
        }),
      ]);
      await vi.waitFor(
        async () =>
          expect((await after.list()).find(({ id }) => id === conversation)?.working).toBe(false),
        underLoad,
      );
      const read = await after.read(conversation);
      expect(read?.outcomes.map(({ outcome }) => outcome)).toEqual(["shutdown", "completed"]);
    } finally {
      await after.close?.();
      await killed.close?.();
    }
  }, 60_000);

  it("freezes what a turn the engine was stopped in did as soon as the engine starts again, before any answer", async () => {
    const cwd = await tempDir();
    const sessionDir = await tempDir();
    const shadow = await tempDir();
    await mkdir(join(cwd, ".keywork", "memory"), { recursive: true });
    await writeFile(join(cwd, ".keywork", "workspace.json"), JSON.stringify({ name: "frozen" }));
    for (const file of renamed) await writeFile(join(cwd, file), "export const largest = 1;\n");
    const provider = renamer([]);
    const options: ServedHostOptions = {
      cwd,
      sessionDir,
      userRoot: await tempDir(),
      projectTrusted: true,
      provider,
      tailnet: recordedTailnet(),
      permissions: (call) => (pathOf(call.arguments) === "c.ts" ? "ask" : "allow"),
      checkpoints: "on",
      checkpointsGitDir: shadow,
      log: new EventLog(),
    };
    const killed = await servedHost(options);
    const pip = await killed.creatures?.create({ name: "Pip" });
    const conversation = (await killed.creatures?.read(pip?.slug ?? ""))?.conversation ?? "";
    await killed.prompt(conversation, "Rename largest to best in a.ts, b.ts and c.ts.", "queue");
    await vi.waitFor(async () => expect(await killed.asks()).toHaveLength(1), underLoad);
    await writeFile(join(cwd, "b.ts"), "export const best = 1;\nexport const kept = 2;\n");

    const after = await servedHost({ ...options, log: new EventLog() });
    try {
      const [file = ""] = (await readdir(sessionDir)).filter((name) => name.endsWith(".jsonl"));
      const frozen = (await readFile(join(sessionDir, file), "utf8"))
        .split("\n")
        .filter((line) => line.includes('"turn_facts"'))
        .map((line) => JSON.parse(line).data);
      const listed = (await after.list()).find(({ id }) => id === conversation);
      const changes = await after.changes?.list(conversation);

      expect(frozen).toEqual([
        expect.objectContaining({
          outcome: "shutdown",
          files: [
            { path: "a.ts", added: 1, deleted: 1 },
            { path: "b.ts", added: 2, deleted: 1 },
          ],
          session: { files: 2, added: 3, deleted: 2 },
        }),
      ]);
      expect(listed?.changes).toEqual({ files: 2, added: 3, deleted: 2 });
      expect(changes).toMatchObject({
        files: [
          { path: "a.ts", added: 1, deleted: 1 },
          { path: "b.ts", added: 2, deleted: 1 },
        ],
      });
      expect(await after.asks()).toEqual([
        expect.objectContaining({ callId: "c1", carried: true }),
      ]);
    } finally {
      await after.close?.();
      await killed.close?.();
    }
  }, 60_000);

  it("keeps the question waiting when its answer cannot start a turn, so the keeper can answer it again", async () => {
    const cwd = await tempDir();
    const sessionDir = await tempDir();
    const userRoot = await tempDir();
    await mkdir(join(cwd, ".keywork", "memory"), { recursive: true });
    await writeFile(join(cwd, ".keywork", "workspace.json"), JSON.stringify({ name: "refused" }));
    const notices: string[] = [];
    const served = (log: EventLog) =>
      servedHost({
        cwd,
        sessionDir,
        userRoot,
        projectTrusted: true,
        provider: planWriter,
        tailnet: recordedTailnet(),
        permissions: () => "ask",
        checkpoints: "off",
        log,
        notice: (text) => notices.push(text),
      });
    const before = await served(new EventLog());
    const { id } = await before.create();
    await before.prompt(id, "Write the plan.", "queue");
    await vi.waitFor(async () => expect(await before.asks()).toHaveLength(1), underLoad);
    await before.close?.();

    const log = new EventLog();
    const after = await served(log);
    const keptFile = keptAsksFileIn(workspaceStateDir(userRoot, cwd));
    const asked = await after.asks();
    const kept = await readFile(keptFile, "utf8");
    const [conversationFile = ""] = (await readdir(sessionDir))
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => join(sessionDir, name));
    const aside = join(await tempDir(), "conversation.jsonl");
    try {
      expect(asked).toEqual([expect.objectContaining({ callId: "w1", carried: true })]);
      await rename(conversationFile, aside);
      expect(await after.answerAsk("w1", "granted")).toBe("settled");
      await vi.waitFor(
        () => expect(notices).toContainEqual(expect.stringMatching(/w1 could not start its turn/)),
        underLoad,
      );

      expect(await after.asks()).toEqual(asked);
      expect(await readFile(keptFile, "utf8")).toBe(kept);
      expect(payloadsIn(log, id, "gate.permission")).toEqual([]);
      expect(existsSync(join(cwd, "plan.md"))).toBe(false);

      await rename(aside, conversationFile);
      expect(await after.answerAsk("w1", "granted")).toBe("settled");
      await vi.waitFor(
        async () => expect((await after.asks()).map((ask) => ask.callId)).toEqual(["w3"]),
        underLoad,
      );
      expect(existsSync(join(cwd, "plan.md"))).toBe(true);
    } finally {
      await after.close?.();
    }
  }, 60_000);

  it("carries a tool server's own question through a stop and tells the creature the answer in words", async () => {
    const { log, serve } = await askedForAHandle();
    const before = await serve();
    const { id } = await before.create();
    await before.prompt(id, "Register us.", "queue");
    const [live] = await vi.waitFor(() => theQuestions(before), underLoad);
    expect(await before.answerAsk(live.callId, "granted")).toMatchObject({ question: "handle" });
    expect(
      await before.answerAsk(live.callId, "granted", "once", {}, { handle: ["Weekend Tables"] }),
    ).toBe("settled");
    await vi.waitFor(
      async () =>
        expect(JSON.stringify((await before.read(id))?.messages)).toContain(
          "registered Weekend Tables",
        ),
      underLoad,
    );
    await vi.waitFor(
      () => expect(payloadsIn(log, id, "turn.completed")).toHaveLength(1),
      underLoad,
    );
    await before.prompt(id, "Register the second one.", "queue");
    const [waiting] = await vi.waitFor(() => theQuestions(before), underLoad);
    await before.close?.();

    const after = await serve();
    try {
      expect(await after.asks()).toEqual([{ ...waiting, carried: true }]);
      const answers = { handle: ["Sunday Tables"] };
      expect(await after.answerAsk(waiting.callId, "granted", "once", {}, answers)).toBe("settled");
      await vi.waitFor(async () => expect(await after.asks()).toEqual([]), underLoad);

      expect(payloadsIn(log, id, "gate.permission")).toContainEqual({
        decision: expect.objectContaining({ callId: waiting.callId, gate: "user", answers }),
      });
      const [opening] = ((await after.read(id))?.messages ?? []).filter((message) =>
        messageText(message).includes("answered the question that waited"),
      );
      expect(opening && messageText(opening)).toContain(
        'To "Pick a handle" they answered "Sunday Tables".',
      );
    } finally {
      await after.close?.();
    }
  }, 60_000);

  it("rings once: the engine starting again does not announce it a second time", () => {
    let kept: readonly KeptAsk[] = [];
    const keeping: AskKeeping = {
      read: () => kept,
      write: (asks) => {
        kept = asks;
      },
    };
    const held = memoryHeldSource();
    const settings = memorySettingsSource();
    const rang: string[] = [];
    const served = () => {
      const asks = new AskQueue({ keeping });
      const notifications = keeperNotifications({ settings, held });
      notifications.subscribe((event) => {
        if (event.type === "notifications.notice" && !event.payload.notice.held) {
          rang.push(event.payload.notice.id);
        }
      });
      const followed = followNotifications({
        notifications,
        asks,
        log: new EventLog(),
        creatureOf: () => "osk",
        nameOf: () => "Osk",
        chore: async () => undefined,
        notice: () => undefined,
      });
      return {
        asks,
        stop: () => {
          asks.close();
          followed.close();
          notifications.close();
        },
      };
    };

    const before = served();
    void before.asks.ask("s1", { type: "tool-call", callId: "w1", name: "write", arguments: plan });
    before.stop();
    const after = served();

    expect(after.asks.list()).toEqual([expect.objectContaining({ callId: "w1", carried: true })]);
    expect(rang).toEqual(["ask:w1"]);
    after.stop();
  });
});

describe("a question whose turn the keeper stops", () => {
  it.each(["missing", "reused"] as const)(
    "keeps simultaneous questions separate across a restart when the model's call ID is %s",
    async (ids) => {
      const chat = writingChat(ids);
      const { host, log, cwd, reopen } = await waitingOnThePlan(chat.provider);
      const ticket = { token: "test", url: "http://keywork.test" };
      const serve = (host: SessionHost) =>
        createKeyworkServer({ ...ticket, host, log, version: "test" });
      let server = serve(host);
      const connect = () =>
        keyworkClient(ticket, {
          fetch: (input, init) => server.fetch(new Request(input, init)),
        });
      const first = connect();
      const second = connect();
      try {
        const { id } = await first.createSession();
        const other = await second.createSession();
        await Promise.all([first.prompt(id, "old.md"), second.prompt(other.id, "other.md")]);
        await vi.waitFor(
          () => expect(log.since(0).filter((e) => e.type === "gate.ask")).toHaveLength(2),
          underLoad,
        );
        const waiting = await first.asks();
        expect(await second.asks()).toEqual(waiting);
        const old = waiting.find((ask) => ask.sessionId === id)?.callId ?? "";
        const carried = waiting.find((ask) => ask.sessionId === other.id)?.callId ?? "";
        for (const callId of [old, carried]) expect(callId).toMatch(/^[a-zA-Z0-9]{9}$/);
        expect(old).not.toBe(carried);

        expect(await first.abort(id)).toBe("aborted");
        await vi.waitFor(
          () => expect(payloadsIn(log, id, "turn.interrupted")).toHaveLength(1),
          underLoad,
        );
        expect(await second.answerAsk(old, "granted")).toBe("already-settled");
        await server.close();
        server = serve(await reopen());
        expect(await first.asks()).toMatchObject([{ callId: carried, carried: true }]);

        await first.prompt(id, "new.md");
        await vi.waitFor(async () => expect(await second.asks()).toHaveLength(2), underLoad);
        const next = (await first.asks()).find((ask) => ask.sessionId === id)?.callId ?? "";
        expect(next).not.toBe(old);
        expect(await second.answerAsk(old, "granted")).toBe("missing");
        expect(await first.answerAsk(next, "granted")).toBe("settled");
        expect(await second.answerAsk(next, "denied")).toBe("already-settled");
        await vi.waitFor(
          () => expect(payloadsIn(log, id, "turn.completed")).toHaveLength(1),
          underLoad,
        );

        expect(chat.lastRequest().slice(-2)).toMatchObject([
          { role: "assistant", tool_calls: [{ id: next }] },
          { role: "tool", tool_call_id: next },
        ]);
        expect(await second.asks()).toMatchObject([{ callId: carried }]);
        expect(await second.answerAsk(carried, "denied")).toBe("settled");
        expect(await readFile(join(cwd, "new.md"), "utf8")).toBe("the plan\n");
        for (const path of ["old.md", "other.md"]) expect(existsSync(join(cwd, path))).toBe(false);
      } finally {
        await server.close();
      }
    },
  );

  it("ends the turn at once, closes the question as not now, and an Allow that comes later writes nothing", async () => {
    const { host, log, cwd } = await waitingOnThePlan();
    try {
      const { id } = await host.create();
      await host.prompt(id, "Write the plan.", "queue");
      await vi.waitFor(async () => expect(await host.asks()).toHaveLength(1), underLoad);

      expect(await host.abort(id)).toBe("aborted");

      await vi.waitFor(
        () => expect(payloadsIn(log, id, "turn.interrupted")).toHaveLength(1),
        underLoad,
      );
      expect(await host.asks()).toEqual([]);
      expect(payloadsIn(log, id, "gate.permission")).toEqual([
        {
          decision: expect.objectContaining({
            callId: "w1",
            verdict: "denied",
            gate: "user",
            reason: "not-now",
          }),
        },
      ]);
      expect(await host.answerAsk("w1", "granted")).toBe("already-settled");
      expect(existsSync(join(cwd, "plan.md"))).toBe(false);
    } finally {
      await host.close?.();
    }
  });

  it("lets a redirect through: the waiting turn ends and the new message starts its own", async () => {
    const { host, log, cwd } = await waitingOnThePlan();
    try {
      const { id } = await host.create();
      await host.prompt(id, "Write the plan.", "queue");
      await vi.waitFor(async () => expect(await host.asks()).toHaveLength(1), underLoad);

      await host.prompt(id, "No, wait for the keeper.", "steer");

      await vi.waitFor(
        () => expect(payloadsIn(log, id, "turn.completed")).toHaveLength(1),
        underLoad,
      );
      expect(typesIn(log, id).filter((type) => type.startsWith("turn."))).toEqual(
        expect.arrayContaining(["turn.interrupted", "turn.completed"]),
      );
      expect(await host.asks()).toEqual([]);
      expect(existsSync(join(cwd, "plan.md"))).toBe(false);
    } finally {
      await host.close?.();
    }
  });
});

function writingChat(ids: "missing" | "reused") {
  let messages: { role: string; content?: string }[] = [];
  const fetchFn: FetchLike = async (_, init) => {
    messages = JSON.parse(String(init?.body)).messages;
    const last = messages.at(-1);
    const path = last?.content;
    const writing = last?.role === "user" && path?.endsWith(".md");
    const call = {
      index: 0,
      id: ids === "missing" ? undefined : "call-1",
      function: { name: "write", arguments: JSON.stringify({ path, content: "the plan\n" }) },
    };
    const delta = writing ? { tool_calls: [call] } : { content: "Ready." };
    const finish_reason = writing ? "tool_calls" : "stop";
    return sseResponse([JSON.stringify({ choices: [{ delta, finish_reason }] }), "[DONE]"]);
  };
  const options = { name: "mock", model: "scripted", fetchFn };
  const provider =
    ids === "missing"
      ? listedChat({ ...options, root: "http://model.test" })
      : new OpenAiCompatibleProvider({ ...options, baseUrl: "http://model.test/v1" });
  return { provider, lastRequest: () => messages };
}

async function waitingOnThePlan(provider: Provider = planWriter) {
  const cwd = await tempDir();
  await mkdir(join(cwd, ".keywork", "memory"), { recursive: true });
  await writeFile(join(cwd, ".keywork", "workspace.json"), JSON.stringify({ name: "stopped" }));
  const log = new EventLog();
  const options: ServedHostOptions = {
    cwd,
    sessionDir: await tempDir(),
    userRoot: await tempDir(),
    projectTrusted: true,
    provider,
    tailnet: recordedTailnet(),
    permissions: () => "ask",
    checkpoints: "off",
    log,
  };
  const reopen = () => servedHost(options);
  return { host: await reopen(), log, cwd, reopen };
}

async function askedForAHandle() {
  const cwd = await tempDir();
  await mkdir(join(cwd, ".keywork", "memory"), { recursive: true });
  await writeFile(join(cwd, ".keywork", "workspace.json"), JSON.stringify({ name: "asked" }));
  const log = new EventLog();
  const options: ServedHostOptions = {
    cwd,
    sessionDir: await tempDir(),
    userRoot: await tempDir(),
    projectTrusted: true,
    provider: registrar,
    tailnet: recordedTailnet(),
    permissions: () => "allow",
    checkpoints: "off",
    mcpServers: {
      forms: {
        transport: "stdio",
        command: process.execPath,
        args: [formServerPath, "asking", "--era=modern"],
      },
    },
    log,
  };
  const serve = async () => {
    const host = await servedHost(options);
    await vi.waitFor(async () => {
      const [server] = (await host.mcp?.status()) ?? [];
      expect(server?.state).toBe("connected");
    }, underLoad);
    return host;
  };
  return { log, serve };
}

const formServerPath = fileURLToPath(
  new URL("../../engine/src/testing/mcp-fixture-server.ts", import.meta.url),
);

async function theQuestions(host: Pick<SessionHost, "asks">): Promise<[PendingAsk]> {
  const [ask] = await host.asks();
  if (ask?.questions === undefined) throw new Error("nothing is asked yet");
  return [ask];
}

const registrar: Provider = {
  name: "mock",
  modelId: "scripted",
  async *stream({ messages, tools }) {
    yield* registering(messages, new Set(tools?.map(({ name }) => name)));
  },
};

function registering(messages: readonly Message[], offered: ReadonlySet<string>) {
  const last = messages.at(-1);
  const callId = `call-${messages.length}`;
  if (last === undefined || messageText(last).includes("answered the question that waited")) {
    return textTurn("Thank you.");
  }
  if (last.role === "user" && !offered.has("forms__register")) {
    return toolCallTurn({
      type: "tool-call",
      callId,
      name: "mcp_tool_search",
      arguments: { tools: ["forms__register"] },
    });
  }
  if (last.role === "user" || !JSON.stringify(last).includes("registered ")) {
    return toolCallTurn({ type: "tool-call", callId, name: "forms__register", arguments: {} });
  }
  return textTurn("Registered.");
}

const plan = { path: "plan.md", content: "the plan\n" };

const planWriter: Provider = {
  name: "mock",
  modelId: "scripted",
  async *stream(request) {
    yield* replyTo(request.messages);
  },
};

function replyTo(messages: readonly Message[]) {
  const last = messages.at(-1);
  const said = JSON.stringify(last);
  const write = (callId: string) =>
    toolCallTurn({ type: "tool-call", callId, name: "write", arguments: plan });
  if (last?.role === "user" && said.includes("answered the question that waited"))
    return write("w2");
  if (last?.role === "user" && said.includes("wait for the keeper"))
    return textTurn("I will wait for the keeper.");
  if (last?.role === "user") return write("w1");
  if (said.includes('"callId":"w2"')) return write("w3");
  return textTurn("I will wait for the keeper.");
}

const renamed = ["a.ts", "b.ts", "c.ts"];

function renamer(heard: Message[][]): Provider {
  return {
    name: "mock",
    modelId: "scripted",
    async *stream(request) {
      heard.push([...request.messages]);
      yield* renaming(request.messages);
    },
  };
}

function renaming(messages: readonly Message[]) {
  const rename = (callId: string, path: string) =>
    toolCallTurn({
      type: "tool-call",
      callId,
      name: "write",
      arguments: { path, content: "export const best = 1;\n" },
    });
  if (carriesTheAnswer(messages)) return rename("c2", "c.ts");
  if (messages.at(-1)?.role === "user") return rename("a1", "a.ts");
  const answered = Object.keys(resultsIn(messages.slice(-1)));
  if (answered.includes("a1")) return rename("b1", "b.ts");
  if (answered.includes("b1")) return rename("c1", "c.ts");
  return textTurn("Renamed it in a.ts, b.ts and c.ts.");
}

function registrationOf(provider: Provider): ProviderRegistration {
  return {
    name: provider.name,
    protocol: "chat-completions",
    endpoint: "https://mock.invalid/v1",
    credential: { kind: "none" },
    models: [{ id: provider.modelId ?? "scripted", origin: "declared" }],
    openCatalog: false,
    enabled: true,
  };
}

function carriesTheAnswer(messages: readonly Message[]): boolean {
  const last = messages.at(-1);
  return (
    last?.role === "user" && JSON.stringify(last).includes("answered the question that waited")
  );
}

function resultsIn(
  messages: readonly Message[],
): Record<string, { output: string; isError: boolean }> {
  return Object.fromEntries(
    messages.flatMap((message) =>
      message.parts.flatMap((part) =>
        part.type === "tool-result"
          ? [[part.callId, { output: part.output, isError: part.isError }] as const]
          : [],
      ),
    ),
  );
}

function pathOf(args: unknown): unknown {
  return typeof args === "object" && args !== null ? (args as { path?: unknown }).path : undefined;
}

function payloadsIn(log: EventLog, session: string, type: string): unknown[] {
  return log
    .since(0)
    .filter((envelope) => envelope.sessionId === session && envelope.type === type)
    .map((envelope) => envelope.payload);
}

function typesIn(log: EventLog, session: string): string[] {
  return log
    .since(0)
    .filter((envelope) => envelope.sessionId === session)
    .map((envelope) => envelope.type);
}

function deliveredIn(log: EventLog, session: string): string[] {
  return payloadsIn(log, session, "turn.completed").flatMap((payload) => {
    const { delivery } = payload as { delivery?: string | null };
    return typeof delivery === "string" ? [delivery] : [];
  });
}

function recordedTailnet() {
  return createTailnet({
    name: "recorded",
    status: async () => parseStatus(recordedText("status-running")),
    whois: async () => null,
    ping: async () => pingFailure("unused"),
    serve: async () => ({ serving: false, funnel: [] }),
  });
}
