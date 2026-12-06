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
  MockProvider,
  type PermissionResolver,
  type Provider,
  type Setting,
  textTurn,
  toolCallTurn,
} from "@keywork/engine";
import { EventLog, listen, writeServerTicket } from "@keywork/server";
import { TrustStore } from "@keywork/shared";
import { scratchDirs } from "@keywork/shared/testing";
import { describe, expect, it } from "vitest";
import { pingFailure } from "../../engine/src/mesh/transport/ping.ts";
import { parseStatus } from "../../engine/src/mesh/transport/status.ts";
import { recordedText } from "../../engine/src/mesh/transport/testing/recorded.ts";
import { prepareManagedHome, workspaceIdentity } from "./paths.ts";
import { servedHost, workspaceTicketFile } from "./serve.ts";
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
  seat: { managedHome: boolean; permissions: PermissionResolver },
) {
  const log = new EventLog();
  const host = await servedHost({
    ...place,
    managedHome: seat.managedHome,
    projectTrusted: true,
    provider,
    tailnet: recordedTailnet(),
    permissions: seat.permissions,
    checkpoints: "off",
    log,
  });
  const served = await listen({ token, host, log, version: keyworkVersion, port: 0 });
  writeServerTicket(workspaceTicketFile(place.cwd, undefined, place.userRoot), {
    url: served.url,
    token,
  });
  const call = async <Shape>(method: string, path: string, body?: unknown): Promise<Shape> => {
    const response = await fetch(new URL(path, served.url), {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    expect(response.status, `${method} ${path}`).toBeLessThan(300);
    const text = await response.text();
    return (text === "" ? undefined : JSON.parse(text)) as Shape;
  };
  const payloadsOf = (type: string) =>
    log
      .since(0)
      .filter((envelope) => envelope.type === type)
      .map((envelope) => envelope.payload);
  return { call, payloadsOf, close: () => served.close() };
}

async function listeningRuntime(
  place: Place,
  provider: Provider,
  permissions: PermissionResolver = () => "allow",
) {
  const runtime = await listening(place, provider, { managedHome: false, permissions });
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
