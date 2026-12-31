import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  creatureFeed,
  type FeedItem,
  type FeedPage,
  type FeedWork,
  MockProvider,
  type Provider,
  type Setting,
  textTurn,
  toolCallTurn,
} from "@keywork/engine";
import { createKeyworkServer, EventLog } from "@keywork/server";
import { scratchDirs } from "@keywork/shared/testing";
import { describe, expect, it, vi } from "vitest";
import { servedHost } from "./serve.ts";
import { followFeed } from "./serve-feed.ts";

const tempDir = scratchDirs("keywork-serve-feed-");
const token = "feed-token";

describe("the feed", () => {
  it("makes one item per turn of a creature's conversation, ends its line on what the turn delivered rather than the creature's working line, sets out and takes in its windows, waits them ready while the stead is behind, and keeps all of it through a restart", async () => {
    const place = await homePlace();
    const before = await served(
      place,
      new MockProvider([
        call("show", { say: "Writing the note now." }),
        call("write", { path: "note.md", content: "a note\n" }),
        textTurn("The note is written."),
        textTurn("Hello."),
        call("show", { what: { kind: "file", ref: "note.md" } }),
        textTurn("It waits for you."),
      ]),
    );
    const { kept, wrote, setting, shown } = await closing(before, async () => {
      await before.send("POST", "/creatures", { name: "Pip" });
      const { conversation } = await before.send<{ conversation: string }>("GET", "/creatures/pip");
      await before.host.prompt(conversation, "Write the note.");
      const delivery = await before.completed(conversation, 1);
      await before.host.prompt(conversation, "Hi.");
      await before.completed(conversation, 2);

      const work = (await before.feed()).items.filter(({ about }) => about.kind === "conversation");
      const [wrote, greeted] = work;
      expect(typeof delivery).toBe("string");
      expect(wrote).toMatchObject({
        creature: "pip",
        about: { kind: "conversation" },
        title: "Write the note.",
        state: "delivered",
        tier: "digest",
        delivery,
        session: conversation,
        line: { text: "The note is written.", by: "engine" },
        set: { by: "engine", out: false, things: [{ standing: "planned", kind: "thread" }] },
      });
      expect(greeted).toMatchObject({
        state: "replied",
        tier: "log",
        line: { text: "Hello.", by: "engine" },
        set: { things: [{ standing: "planned", kind: "thread", ref: conversation }] },
      });
      expect(before.toolSaid("show")[0]).toContain("His feed reads your line");

      const opened = await before.send<{ item: FeedItem; settings: Setting[] }>(
        "POST",
        `/feed/${wrote?.id}/set-out`,
      );
      const [setting] = opened.settings;
      expect(opened.item).toMatchObject({ openedAt: expect.any(String), set: { out: true } });
      expect(await before.out()).toEqual([setting?.id]);
      const taken = await before.send<{ item: FeedItem }>("POST", `/feed/${wrote?.id}/take-in`);
      expect(taken.item.set?.things).toEqual([
        expect.objectContaining({ setting: setting?.id, standing: "ready" }),
      ]);
      expect(await before.out()).toEqual([]);

      await before.send("PUT", "/show/front", { front: false });
      await before.host.prompt(conversation, "Show me the note.");
      await before.completed(conversation, 3);
      const shown = (await before.feed()).items.find(({ title }) => title === "Show me the note.");
      expect(before.toolSaid("show")[1]).toContain("Ready on his feed; he has not opened it");
      expect(shown?.set?.things).toEqual([
        expect.objectContaining({ kind: "file", ref: "note.md", standing: "ready" }),
      ]);
      expect(await before.out()).toEqual([]);
      return { kept: await before.feed(), wrote, setting, shown };
    });

    const after = await served(place, new MockProvider([]));
    try {
      expect(await after.feed()).toEqual(kept);
      const again = await after.send<{ settings: Setting[] }>("POST", `/feed/${wrote?.id}/set-out`);
      expect(again.settings.map(({ id }) => id)).toEqual([setting?.id]);
      const ready = await after.send<{ settings: Setting[] }>("POST", `/feed/${shown?.id}/set-out`);
      expect(await after.out()).toEqual([setting?.id, ...ready.settings.map(({ id }) => id)]);
    } finally {
      await after.close();
    }
  });

  it("keeps the file beside the question that waits through a server restart", async () => {
    const place = await homePlace();
    const writer = new MockProvider([call("write", { path: "plan.md", content: "private draft" })]);
    const before = await served(place, writer, "ask");
    const waiting = await closing(before, async () => {
      await before.send("POST", "/creatures", { name: "Pip" });
      const { conversation } = await before.send<{ conversation: string }>("GET", "/creatures/pip");
      await before.host.prompt(conversation, "Write the plan.");
      return vi.waitFor(
        async () => {
          const [ask] = await before.host.asks();
          const question = {
            session: conversation,
            state: "needs-you",
            needs: { kind: "ask", callId: ask?.callId, tool: "write" },
            line: { by: "engine", text: "asks to write plan.md" },
          };
          const row = (await before.feed()).items.find((item) => item.session === conversation);
          expect(row).toMatchObject(question);
          return question;
        },
        { timeout: waitLimitMs },
      );
    });

    const after = await served(place, new MockProvider([]), "ask");
    await closing(after, async () => {
      expect(await after.host.asks()).toMatchObject([
        { callId: waiting.needs.callId, carried: true },
      ]);
      const row = (await after.feed()).items.find((item) => item.session === waiting.session);
      expect(row).toMatchObject(waiting);
    });
  });

  it("brings back no project item the home folded away after the home restarts and reads that project's feed from the start, unless its state changed there", async () => {
    let now = Date.parse("2026-12-05T10:00:00.000Z");
    const clock = { now: () => new Date(now) };
    const there = creatureFeed({ file: join(await tempDir(), "feed.json"), ...quietly, ...clock });
    for (const session of ["s1", "s2", "s3"]) there.touch(session, () => projectThread(session));
    const homeFile = join(await tempDir(), "feed.json");

    const before = homeFeedAt(homeFile, clock);
    before.followed.visited("p1", (await there.list(0, 500)).items);
    for (const { id } of (await before.feed.list(0, 500)).items) {
      await before.feed.putAway(id);
      now += 1_000;
    }
    before.close();
    there.touch("s2", (work) => work && { ...work, waiting: [askWaiting] });

    const after = homeFeedAt(homeFile, clock);
    after.followed.visited("p1", (await there.list(0, 500)).items);
    const { items } = await after.feed.list(0, 500);
    after.close();
    expect(items.map(({ session, state, putAwayAt }) => [session, state, putAwayAt])).toEqual([
      ["s3", "replied", expect.any(String)],
      ["s2", "needs-you", null],
    ]);
  });
});

const quietly = {
  quiet: () => null,
  notice: (line: string) => {
    throw new Error(line);
  },
};

const askWaiting = {
  key: "ledger:q1",
  needs: { kind: "ask" as const, callId: "c1", tool: "bash" },
  tier: "interrupt" as const,
  line: "asks to run bun test",
};

function projectThread(session: string): FeedWork {
  return {
    creature: "wren",
    about: { kind: "thread" },
    title: `Thread ${session}`,
    session,
    project: null,
    directory: "/work/app",
    delivery: null,
    files: [],
    running: false,
    waiting: [],
    outcome: "replied",
    runTier: null,
    line: null,
    said: null,
    things: [],
  };
}

function homeFeedAt(file: string, clock: { now: () => Date }) {
  const feed = creatureFeed({ file, keeps: 1, ...quietly, ...clock });
  const followed = followFeed({
    feed,
    log: new EventLog(),
    sessionOf: () => undefined,
    carried: () => false,
    choreTitle: async () => undefined,
    notice: quietly.notice,
  });
  return {
    feed,
    followed,
    close: () => {
      followed.close();
      feed.close();
    },
  };
}

async function closing<Done>(server: { close(): Promise<void> }, run: () => Promise<Done>) {
  try {
    return await run();
  } finally {
    await server.close();
  }
}

function call(name: string, args: Record<string, unknown>) {
  return toolCallTurn({ type: "tool-call", callId: `${name}-${calls++}`, name, arguments: args });
}

let calls = 0;

interface Place {
  cwd: string;
  sessionDir: string;
  userRoot: string;
}

async function homePlace(): Promise<Place> {
  const cwd = await tempDir();
  await mkdir(join(cwd, ".keywork", "memory"), { recursive: true });
  await writeFile(join(cwd, ".keywork", "workspace.json"), JSON.stringify({ name: "feed" }));
  return { cwd, sessionDir: await tempDir(), userRoot: await tempDir() };
}

async function served(place: Place, provider: Provider, permission: "allow" | "ask" = "allow") {
  const log = new EventLog({ capacity: 10_000 });
  const host = await servedHost({
    ...place,
    projectTrusted: true,
    provider,
    permissions: () => permission,
    checkpoints: "off",
    log,
  });
  const server = createKeyworkServer({ token, host, log, version: "test" });
  const send = async <Shape>(method: string, path: string, body?: unknown): Promise<Shape> => {
    const response = await server.fetch(
      new Request(`http://keywork.test${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );
    expect(response.status).toBeLessThan(300);
    return (response.status === 204 ? undefined : await response.json()) as Shape;
  };
  const completed = async (session: string, turn: number): Promise<string | null | undefined> => {
    const deadline = Date.now() + waitLimitMs;
    for (;;) {
      const done = log
        .since(0)
        .filter((envelope) => envelope.sessionId === session && envelope.type === "turn.completed");
      const payload = done[turn - 1]?.payload as { delivery?: string | null } | undefined;
      if (payload !== undefined) return payload.delivery;
      if (Date.now() > deadline) throw new Error(`turn ${turn} of ${session} did not complete`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const toolSaid = (name: string): string[] =>
    log.since(0).flatMap(({ type, payload }) => {
      if (type !== "tool.finished") return [];
      const { callId, output } = payload as { callId: string; output: string };
      return callId.startsWith(`${name}-`) ? [output] : [];
    });
  return {
    host,
    send,
    completed,
    toolSaid,
    feed: () => send<FeedPage>("GET", "/feed"),
    out: async () =>
      (await send<{ settings: Setting[] }>("GET", "/show")).settings.map(({ id }) => id),
    close: () => server.close(),
  };
}

const waitLimitMs = 3_000;
