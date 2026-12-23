import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type CreatureDeliveries,
  type CreatureLedgerEntry,
  type CreatureScene,
  type CreatureSummary,
  createTailnet,
  type FeedItem,
  type FeedPage,
  formatReference,
  imageParts,
  MockProvider,
  type PermissionResolver,
  type Provider,
  parseReference,
  type Setting,
  textTurn,
  toolCallTurn,
} from "@keywork/engine";
import { installOutsideProgram, pngOf, recordingProvider } from "@keywork/engine/testing";
import {
  EventLog,
  type JobsReport,
  listen,
  type SessionInference,
  writeServerTicket,
} from "@keywork/server";
import { TrustStore } from "@keywork/shared";
import { scratchDirs } from "@keywork/shared/testing";
import { describe, expect, it } from "vitest";
import { pingFailure } from "../../engine/src/mesh/transport/ping.ts";
import { parseStatus } from "../../engine/src/mesh/transport/status.ts";
import { recordedText } from "../../engine/src/mesh/transport/testing/recorded.ts";
import { composeInference } from "./inference/runtime.ts";
import { prepareManagedHome, workspaceIdentity } from "./paths.ts";
import { servedHost, workspaceTicketFile } from "./serve.ts";
import { type OutsideHosting, outsideHosting } from "./serve-outside.ts";
import { keyworkVersion } from "./version.ts";

const tempDir = scratchDirs("keywork-serve-visiting-");
const token = "visiting-token";
const waitLimitMs = 10_000;

describe("a home creature working in a bound project", () => {
  it("sets things out as itself: its slug, its building for the project it works in, and its temperament", async () => {
    const { project, home } = await steadAndProject({ folders: ["alpha"] });
    const runtime = await listeningRuntime(
      project,
      new MockProvider([
        call("w1", "write", { path: "alpha/plan.md", content: "the plan\n" }),
        call("s1", "show", { what: { kind: "file", ref: "alpha/plan.md" } }),
        textTurn("Set out the plan."),
      ]),
    );
    const stead = await listeningStead(home);
    try {
      await stead.call("POST", "/creatures", { name: "Lark", temperament: "playful" });
      await stead.workIn(project, "lark", "Write the plan in alpha and show it to me.");
      await until(async () => runtime.proposed().length > 0);

      expect(runtime.proposed()).toEqual([
        expect.objectContaining({
          creature: "lark",
          what: { kind: "file", ref: "alpha/plan.md" },
          place: { kind: "project", creature: "lark", directory: project.cwd },
          mood: "playful",
        }),
      ]);
    } finally {
      await stead.close();
      await runtime.close();
    }
  });

  it("takes on another manner of its range there, and its next pane that names no mood carries it", async () => {
    const { project, home } = await steadAndProject({ folders: ["alpha"] });
    const stead = await listeningStead(home);
    const lark = await stead.call<CreatureSummary>("POST", "/creatures", {
      name: "Lark",
      temperament: "playful",
    });
    const other = lark.range.find((temperament) => temperament !== "playful");
    const runtime = await listeningRuntime(
      project,
      new MockProvider([
        call("t1", "arrange", { temperament: other }),
        call("s1", "show", { what: { kind: "note", ref: "The plan." } }),
        textTurn("Set out the plan."),
      ]),
    );
    try {
      await stead.workIn(project, "lark", "Set out the plan, and be quicker about it.");
      await until(async () => runtime.proposed().length > 0);

      expect(runtime.proposed()).toEqual([
        expect.objectContaining({ creature: "lark", mood: other }),
      ]);
      expect(await stead.call<CreatureSummary>("GET", "/creatures/lark")).toMatchObject({
        temperament: "playful",
        manner: other,
      });
    } finally {
      await stead.close();
      await runtime.close();
    }
  });

  it("keeps a scene the home lists, sets out at the keeper's press and forgets", async () => {
    const { project, home } = await steadAndProject({ repository: true });
    await writeFile(join(project.cwd, "notes.md"), "notes\n");
    const runtime = await listeningRuntime(
      project,
      new MockProvider([
        call("s1", "show", { what: { kind: "file", ref: "notes.md" } }),
        call("k1", "arrange", { keep: "Review" }),
        textTurn("Kept the review."),
      ]),
    );
    const stead = await listeningStead(home);
    try {
      await stead.call("POST", "/creatures", { name: "Lark" });
      await stead.workIn(project, "lark", "Keep the notes as a scene.");
      const listed = async () =>
        (await stead.call<{ scenes: CreatureScene[] }>("GET", "/creatures/lark/scenes")).scenes;
      await until(async () => (await listed()).length > 0);

      const review = {
        creature: "lark",
        name: "Review",
        place: { kind: "project", creature: "lark", directory: project.cwd },
        holds: [{ kind: "file", title: "notes.md" }],
        keptAt: expect.any(String),
      };
      expect(await listed()).toEqual([review]);
      expect(stead.sceneEvents()).toEqual([{ creature: "lark", change: "kept", scene: review }]);

      const pressed = runtime.proposed().length;
      expect(await stead.call("POST", "/creatures/lark/scenes/Review/set-out")).toEqual({
        out: 1,
        missing: [],
        asking: [],
        stopped: null,
      });
      expect(runtime.proposed().slice(pressed)).toEqual([
        expect.objectContaining({
          creature: "lark",
          what: expect.objectContaining({ ref: "notes.md" }),
        }),
      ]);

      await stead.call("DELETE", "/creatures/lark/scenes/Review");
      expect(await listed()).toEqual([]);
      expect(stead.sceneEvents()).toEqual([
        { creature: "lark", change: "kept", scene: review },
        { creature: "lark", change: "forgotten", scene: review },
      ]);
    } finally {
      await stead.close();
      await runtime.close();
    }
  });

  it("puts its question and its task on the ledger at home however the turn began, and the question is answered where it was asked", async () => {
    const { project, home } = await steadAndProject({ repository: true });
    const projectId = workspaceIdentity(project.cwd);
    const runtime = await listeningRuntime(
      project,
      new MockProvider([
        call("w1", "write", { path: "plan.md", content: "the plan\n" }),
        textTurn("Wrote the plan."),
        call("w2", "write", { path: "plan.md", content: "the plan, again\n" }),
        textTurn("Wrote it again."),
      ]),
      () => "ask",
    );
    const stead = await listeningStead(home);
    try {
      await stead.call("POST", "/creatures", { name: "Lark" });
      const thread = await stead.workIn(project, "lark", "Write the plan.");
      const ledger = async () =>
        (await stead.call<{ entries: CreatureLedgerEntry[] }>("GET", "/creatures/lark/ledger"))
          .entries;
      await until(async () => (await ledger()).some(({ kind }) => kind === "question"));

      const question = {
        id: expect.any(String),
        kind: "question",
        state: "waiting",
        title: "Allow write plan.md?",
        directory: project.cwd,
        session: thread,
        openedAt: expect.any(String),
        closedAt: null,
        answer: null,
        about: { kind: "ask", callId: "w1", tool: "write" },
        conversation: null,
        project: projectId,
      };
      const task = {
        ...question,
        kind: "task",
        state: "running",
        title: "Write the plan.",
        about: { kind: "thread" },
      };
      expect(await ledger()).toEqual([question, task]);
      expect(stead.ledgerEvents()).toContainEqual(
        expect.objectContaining({ change: "opened", entry: question }),
      );

      await runtime.call("POST", "/asks/w1", { verdict: "granted", scope: "once" });
      await until(async () => (await ledger()).every(({ closedAt }) => closedAt !== null));

      expect(await ledger()).toEqual([
        expect.objectContaining({ kind: "task", state: "finished", title: "Write the plan." }),
        expect.objectContaining({ kind: "question", state: "answered", answer: "granted" }),
      ]);

      await runtime.call("POST", `/sessions/${thread}/prompt`, { text: "Write it again." });
      const again = async () =>
        (await ledger()).find(({ about }) => about.kind === "ask" && about.callId === "w2");
      await until(async () => (await again()) !== undefined);

      expect(await again()).toEqual({
        ...question,
        about: { kind: "ask", callId: "w2", tool: "write" },
      });
      await runtime.call("POST", "/asks/w2", { verdict: "granted", scope: "once" });
      await until(async () => (await again())?.state === "answered");
    } finally {
      await stead.close();
      await runtime.close();
    }
  });

  it("shelves no plain reply of a thread there, and keeps the task running until its work is delivered", async () => {
    const { project, home } = await steadAndProject({ repository: true });
    const runtime = await listeningRuntime(
      project,
      new MockProvider([
        textTurn("May I write the plan?"),
        call("w1", "write", { path: "plan.md", content: "the plan\n" }),
        textTurn("Wrote the plan."),
      ]),
    );
    const stead = await listeningStead(home);
    try {
      await stead.call("POST", "/creatures", { name: "Lark" });
      const thread = await stead.workIn(project, "lark", "Write the plan.");
      const tasks = async () =>
        (
          await stead.call<{ entries: CreatureLedgerEntry[] }>("GET", "/creatures/lark/ledger")
        ).entries.filter(({ kind }) => kind === "task");
      const completed = () =>
        runtime.payloadsOf("turn.completed") as { delivery?: string | null }[];
      await until(async () => completed().length === 1 && (await tasks()).length === 1);

      expect(completed()).toEqual([expect.objectContaining({ delivery: null })]);
      expect(await tasks()).toEqual([
        expect.objectContaining({ state: "running", title: "Write the plan." }),
      ]);

      await runtime.call("POST", `/sessions/${thread}/prompt`, { text: "Yes, go ahead." });
      const shelved = async () =>
        (await stead.call<CreatureDeliveries>("GET", "/creature-deliveries")).deliveries;
      await until(
        async () => (await shelved()).length > 0 && (await tasks())[0]?.closedAt !== null,
      );

      expect(await shelved()).toEqual([
        expect.objectContaining({ id: completed()[1]?.delivery, session: thread }),
      ]);
      expect(await tasks()).toEqual([
        expect.objectContaining({ state: "finished", title: "Write the plan." }),
      ]);
    } finally {
      await stead.close();
      await runtime.close();
    }
  });

  it("reads true on the feed at home as each turn there goes, and its item there sets out and takes in its windows in the project", async () => {
    const { project, home } = await steadAndProject({ repository: true });
    const runtime = await listeningRuntime(
      project,
      new MockProvider([
        textTurn("The plan has two steps. I can write it next."),
        call("w1", "write", { path: "plan.md", content: "the plan\n" }),
        textTurn("Wrote the plan."),
      ]),
      () => "ask",
    );
    const stead = await listeningStead(home);
    try {
      await stead.call("POST", "/creatures", { name: "Lark" });
      const thread = await stead.workIn(project, "lark", "Plan the work.");
      const item = async () =>
        (await stead.call<FeedPage>("GET", "/feed")).items.find(
          ({ session }) => session === thread,
        );
      await until(async () => (await item())?.state === "replied");

      expect(await item()).toMatchObject({
        creature: "lark",
        about: { kind: "thread" },
        title: "Plan the work.",
        state: "replied",
        line: { text: "The plan has two steps.", by: "engine" },
        project: workspaceIdentity(project.cwd),
        session: thread,
        set: { by: "engine", out: false, things: [{ standing: "planned", kind: "thread" }] },
      });

      await runtime.call("POST", `/sessions/${thread}/prompt`, { text: "Write it." });
      await until(async () => (await item())?.state === "needs-you");
      expect(await item()).toMatchObject({
        needs: { kind: "ask", callId: "w1", tool: "write" },
        tier: "interrupt",
        line: { text: "asks to write plan.md" },
      });
      await runtime.call("POST", "/asks/w1", { verdict: "granted", scope: "once" });
      await until(async () => (await item())?.state === "delivered");
      const delivered = await item();
      expect(delivered).toMatchObject({
        line: { text: "Wrote the plan." },
        delivery: expect.any(String),
      });
      const threads = (await stead.call<FeedPage>("GET", "/feed")).items.filter(
        ({ about }) => about.kind === "thread",
      );
      expect(threads.map(({ id }) => id)).toEqual([delivered?.id]);

      const opened = await stead.call<{ item: FeedItem; settings: Setting[] }>(
        "POST",
        `/feed/${delivered?.id}/set-out`,
      );
      const [conversation] = opened.settings;
      expect(runtime.proposed()).toEqual([
        expect.objectContaining({
          id: conversation?.id,
          creature: "lark",
          sessionId: thread,
          what: expect.objectContaining({ kind: "thread", ref: thread }),
          place: { kind: "project", creature: "lark", directory: project.cwd },
        }),
      ]);
      expect(opened.item).toMatchObject({
        id: delivered?.id,
        openedAt: expect.any(String),
        set: { out: true, things: [{ setting: conversation?.id, standing: "out" }] },
      });

      const taken = await stead.call<{ item: FeedItem }>("POST", `/feed/${delivered?.id}/take-in`);
      expect(taken.item.set).toMatchObject({
        out: false,
        things: [{ setting: conversation?.id, standing: "ready" }],
      });
      expect(await runtime.call<{ settings: Setting[] }>("GET", "/show")).toMatchObject({
        settings: [],
      });
    } finally {
      await stead.close();
      await runtime.close();
    }
  });
});

describe("a home creature's jobs in a bound project", () => {
  it("lists the project once bound, then its work as it stands, and what was last read once its server is gone", async () => {
    const { project, home } = await steadAndProject({ repository: true });
    await writeFile(join(project.cwd, ".git", "HEAD"), "ref: refs/heads/sundays\n");
    const runtime = await listeningRuntime(
      project,
      new MockProvider([]),
      ({ name }) => (name === "write" ? "ask" : "allow"),
      inferenceOver({
        "house/big": new MockProvider([call("w1", "write", { path: "plan.md", content: "plan" })]),
      }),
    );
    const stead = await listeningStead(home);
    const jobs = () => stead.call<JobsReport>("GET", "/jobs");
    const id = workspaceIdentity(project.cwd);
    try {
      await stead.call("POST", "/creatures", { name: "Lark" });
      await stead.call("PUT", `/creatures/lark/projects/${id}`);
      await until(async () => (await jobs()).projects[0]?.branch !== undefined);
      expect(await jobs()).toEqual({
        jobs: [],
        projects: [
          {
            project: id,
            name: "visiting",
            root: project.cwd,
            branch: "sundays",
            answering: true,
            readAt: expect.any(String),
          },
        ],
      });

      const { session } = await stead.call<{ session: { session: string } }>(
        "POST",
        `/creatures/lark/projects/${id}/threads`,
        { requestId: "job-1", text: "Write the plan.", model: "house/big", effort: "high" },
      );
      const asking = {
        session: session.session,
        project: id,
        creature: "lark",
        kind: "thread",
        title: "Write the plan.",
        createdAt: expect.any(String),
        lastActivityAt: expect.any(String),
        working: true,
        waiting: { asks: 1, tools: ["write"] },
        directory: project.cwd,
        branch: "sundays",
        model: { provider: "house", model: "big" },
        effort: "high",
      };
      await until(async () => (await jobs()).jobs[0]?.waiting.asks === 1);
      expect((await jobs()).jobs).toEqual([asking]);
      expect(stead.payloadsOf("jobs.changed")).toContainEqual({});

      await runtime.close();
      await until(async () => (await jobs()).projects[0]?.answering === false);
      expect((await jobs()).jobs).toMatchObject([{ session: session.session, working: false }]);
    } finally {
      await stead.close();
      await runtime.close();
    }
  });

  it("puts a job in the mode it was given, and says which there are when it has none of that name", async () => {
    const { project, home } = await steadAndProject({ repository: true });
    const shim = installOutsideProgram(await tempDir(), "codex", { turns: [] });
    const outside = outsideHosting({
      env: { PATH: shim.searchPath },
      home: home.userRoot,
      notice: () => undefined,
    });
    await outside.agents.report();
    const { registry, provider } = composeInference({
      env: {},
      config: {},
      credentials: {},
      outside: outside.registrations(),
    });
    const inference = { bind: (reference: string) => registry.bind(reference), provider };
    const runtime = await listeningRuntime(
      project,
      new MockProvider([]),
      () => "allow",
      inference,
      outside,
    );
    const stead = await listeningStead(home);
    const threads = `/creatures/lark/projects/${workspaceIdentity(project.cwd)}/threads`;
    const work = { requestId: "job-1", text: "Look.", model: "codex/gpt-first" };
    const jobs = () => stead.call<JobsReport>("GET", "/jobs");
    try {
      await stead.call("POST", "/creatures", { name: "Lark" });
      await stead.call("PUT", threads.replace("/threads", ""));

      expect(await stead.answer("POST", threads, { ...work, mode: "yolo" })).toEqual({
        status: 422,
        body: {
          error: 'Codex has no mode "yolo" here. It has: own, read-only, auto, full-access.',
          code: "unusable-mode",
        },
      });
      expect(await runtime.call("GET", "/sessions")).toMatchObject({ sessions: [] });

      const answer = await stead.answer("POST", threads, { ...work, mode: "read-only" });
      expect(answer).toMatchObject({ status: 202 });
      await until(async () => (await jobs()).jobs[0]?.mode === "read-only");
      await until(async () => shim.heard().some(({ method }) => method === "thread/start"));
      expect(shim.heard().find(({ method }) => method === "thread/start")?.params).toMatchObject({
        approvalPolicy: "on-request",
        sandbox: "read-only",
      });
    } finally {
      await stead.close();
      await runtime.close();
      await outside.close();
    }
  });

  it("refuses a model the project cannot use, makes no thread, and takes the same request with another", async () => {
    const { project, home } = await steadAndProject({ repository: true });
    const runtime = await listeningRuntime(
      project,
      new MockProvider([]),
      () => "allow",
      inferenceOver({ "house/big": new MockProvider([textTurn("Done.")]) }),
    );
    const stead = await listeningStead(home);
    const threads = `/creatures/lark/projects/${workspaceIdentity(project.cwd)}/threads`;
    const work = { requestId: "job-1", text: "Say hello." };
    try {
      await stead.call("POST", "/creatures", { name: "Lark" });
      await stead.call("PUT", threads.replace("/threads", ""));

      expect(await stead.answer("POST", threads, { ...work, model: "house/gone" })).toEqual({
        status: 422,
        body: { error: "no model matches house/gone", code: "unusable-model" },
      });
      const inAMode = { ...work, model: "house/big", mode: "auto" };
      expect(await stead.answer("POST", threads, inAMode)).toEqual({
        status: 422,
        body: {
          error:
            "This works through no agent program, and only such a program has modes to choose from.",
          code: "unusable-mode",
        },
      });
      expect(await runtime.call("GET", "/sessions")).toMatchObject({ sessions: [] });

      expect(await stead.answer("POST", threads, { ...work, model: "house/big" })).toMatchObject({
        status: 202,
      });
      expect(await stead.answer("POST", threads, work)).toMatchObject({ status: 409 });
    } finally {
      await stead.close();
      await runtime.close();
    }
  });

  it("gives a job the pictures sent with it, and refuses them for a model that takes none before any thread is made", async () => {
    const { project, home } = await steadAndProject({ repository: true });
    const seeing = {
      ...recordingProvider([textTurn("The title is cut off.")], { name: "house", modelId: "eyes" }),
      capabilities: { input: ["text", "image"], toolCalls: true } as const,
    };
    const blind = {
      ...recordingProvider([], { name: "house", modelId: "blind" }),
      capabilities: { input: ["text"], toolCalls: true } as const,
    };
    const runtime = await listeningRuntime(
      project,
      new MockProvider([]),
      () => "allow",
      inferenceOver({ "house/eyes": seeing, "house/blind": blind }),
    );
    const stead = await listeningStead(home);
    const threads = `/creatures/lark/projects/${workspaceIdentity(project.cwd)}/threads`;
    const [window, other] = [pngOf(2048, 1), pngOf(2048, 2)];
    const work = { requestId: "job-1", text: "", images: [window] };
    try {
      await stead.call("POST", "/creatures", { name: "Lark" });
      await stead.call("PUT", threads.replace("/threads", ""));

      expect(await stead.answer("POST", threads, { ...work, model: "house/blind" })).toEqual({
        status: 422,
        body: {
          error:
            "house/blind takes no pictures here, so nothing was sent; send the message without them, or choose a model that takes pictures.",
          code: "unusable-images",
        },
      });
      expect(await runtime.call("GET", "/sessions")).toMatchObject({ sessions: [] });

      const seen = { ...work, model: "house/eyes" };
      const started = await stead.answer("POST", threads, seen);
      expect(started).toMatchObject({ status: 202 });
      await until(async () => runtime.payloadsOf("turn.completed").length > 0);
      expect(seeing.requests[0]?.messages.at(-1)?.parts).toEqual(imageParts([window]));
      expect(await stead.answer("POST", threads, seen)).toEqual(started);
      expect(await stead.answer("POST", threads, { ...seen, images: [other] })).toMatchObject({
        status: 409,
      });
    } finally {
      await stead.close();
      await runtime.close();
    }
  });

  it("never moves a job off the model it was put on to the server's own when that model has gone", async () => {
    const { project, home } = await steadAndProject({ repository: true });
    const before = await listeningRuntime(
      project,
      new MockProvider([]),
      () => "allow",
      inferenceOver({ "house/big": new MockProvider([textTurn("Done.")]) }),
    );
    const stead = await listeningStead(home);
    const id = workspaceIdentity(project.cwd);
    let after: typeof before | undefined;
    try {
      await stead.call("POST", "/creatures", { name: "Lark" });
      await stead.call("PUT", `/creatures/lark/projects/${id}`);
      const { session } = await stead.call<{ session: { session: string } }>(
        "POST",
        `/creatures/lark/projects/${id}/threads`,
        { requestId: "job-1", text: "Say hello.", model: "house/big" },
      );
      await until(async () => before.payloadsOf("turn.completed").length > 0);
      await before.close();

      const serversOwn = new MockProvider([textTurn("Paid for by the token.")]);
      after = await listeningRuntime(project, serversOwn, () => "allow", inferenceOver({}));
      const reopened = after;
      await reopened.call("POST", `/sessions/${session.session}/prompt`, { text: "Go on." });
      await until(async () => reopened.payloadsOf("engine.error").length > 0);
      expect(reopened.payloadsOf("engine.error")).toMatchObject([
        { error: { message: "no model matches house/big" } },
      ]);
      expect(reopened.payloadsOf("turn.completed")).toEqual([]);
    } finally {
      await stead.close();
      await before.close();
      await after?.close();
    }
  });
});

interface Place {
  cwd: string;
  sessionDir: string;
  userRoot: string;
}

interface ProjectShape {
  repository?: boolean;
  folders?: readonly string[];
}

async function steadAndProject(shape: ProjectShape): Promise<{ project: Place; home: Place }> {
  const userRoot = await tempDir();
  const project = await placeIn(userRoot);
  if (shape.repository === true) await mkdir(join(project.cwd, ".git"));
  for (const folder of shape.folders ?? []) await mkdir(join(project.cwd, folder));
  new TrustStore({ home: userRoot }).trust(project.cwd);
  const home = { ...(await placeIn(userRoot)), cwd: prepareManagedHome(userRoot) };
  return { project, home };
}

async function placeIn(userRoot: string): Promise<Place> {
  const cwd = await tempDir();
  await mkdir(join(cwd, ".keywork", "memory"), { recursive: true });
  await writeFile(join(cwd, ".keywork", "workspace.json"), JSON.stringify({ name: "visiting" }));
  return { cwd, sessionDir: await tempDir(), userRoot };
}

function inferenceOver(providers: Readonly<Record<string, Provider>>): SessionInference {
  return {
    bind: (named) => {
      const reference = parseReference(named);
      if (reference === undefined || providers[named] === undefined) {
        const message = `no model matches ${named}`;
        const known = Object.keys(providers);
        const failure = { code: "unknown-model", message, reference: named, known } as const;
        return { ok: false, failure: { ...failure, provider: reference?.provider } };
      }
      const spec = { id: reference.model, origin: "declared" } as const;
      const protocol = "chat-completions" as const;
      const registration = {
        name: reference.provider,
        protocol,
        endpoint: "https://example.test/v1",
        credential: { kind: "none" } as const,
        models: [spec],
        openCatalog: true,
        enabled: true,
      };
      const capabilities = { input: ["text" as const], toolCalls: true };
      const credential = undefined;
      return {
        ok: true,
        binding: { reference, registration, spec, protocol, capabilities, credential },
      };
    },
    provider: ({ reference }) => providers[formatReference(reference)] ?? new MockProvider([]),
  };
}

function call(callId: string, name: string, args: Record<string, unknown>) {
  return toolCallTurn({ type: "tool-call", callId, name, arguments: args });
}

async function until(holds: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + waitLimitMs;
  while (!(await holds())) {
    if (Date.now() > deadline) throw new Error("the two servers never came to rest");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Recorded so the stead starts the same on a machine without Tailscale.
function recordedTailnet() {
  return createTailnet({
    name: "recorded",
    status: async () => parseStatus(recordedText("status-running")),
    whois: async () => null,
    ping: async () => pingFailure("unused"),
    serve: async () => ({ serving: false, funnel: [] }),
  });
}

async function listening(
  place: Place,
  provider: Provider,
  seat: {
    managedHome: boolean;
    permissions: PermissionResolver;
    inference?: SessionInference;
    outside?: OutsideHosting;
  },
) {
  const log = new EventLog();
  const host = await servedHost({
    ...place,
    managedHome: seat.managedHome,
    projectTrusted: true,
    provider,
    tailnet: recordedTailnet(),
    permissions: seat.permissions,
    ...(seat.inference !== undefined && { inference: seat.inference }),
    ...(seat.outside !== undefined && { outside: seat.outside }),
    checkpoints: "off",
    log,
  });
  const served = await listen({ token, host, log, version: keyworkVersion, port: 0 });
  writeServerTicket(workspaceTicketFile(place.cwd, undefined, place.userRoot), {
    url: served.url,
    token,
  });
  const answer = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(new URL(path, served.url), {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text === "" ? undefined : JSON.parse(text) };
  };
  const call = async <Shape>(method: string, path: string, body?: unknown): Promise<Shape> => {
    const answered = await answer(method, path, body);
    expect(answered.status, `${method} ${path}`).toBeLessThan(300);
    return answered.body as Shape;
  };
  const payloadsOf = (type: string) =>
    log
      .since(0)
      .filter((envelope) => envelope.type === type)
      .map((envelope) => envelope.payload);
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= served.close();
    return closing;
  };
  return { answer, call, payloadsOf, close };
}

async function listeningRuntime(
  place: Place,
  provider: Provider,
  permissions: PermissionResolver = () => "allow",
  inference?: SessionInference,
  outside?: OutsideHosting,
) {
  const runtime = await listening(place, provider, {
    managedHome: false,
    permissions,
    ...(inference !== undefined && { inference }),
    ...(outside !== undefined && { outside }),
  });
  return {
    ...runtime,
    proposed: () =>
      runtime
        .payloadsOf("show.proposed")
        .map((payload) => (payload as { setting: Setting }).setting),
  };
}

async function listeningStead(place: Place) {
  const stead = await listening(place, new MockProvider([]), {
    managedHome: true,
    permissions: () => "allow",
  });
  return {
    ...stead,
    workIn: async (project: Place, creature: string, text: string): Promise<string> => {
      const id = workspaceIdentity(project.cwd);
      await stead.call("PUT", `/creatures/${creature}/projects/${id}`);
      const { session } = await stead.call<{ session: { session: string } }>(
        "POST",
        `/creatures/${creature}/projects/${id}/threads`,
        { requestId: "visit-1", text },
      );
      return session.session;
    },
    sceneEvents: () => stead.payloadsOf("creature.scenes"),
    ledgerEvents: () => stead.payloadsOf("creature.ledger"),
  };
}
