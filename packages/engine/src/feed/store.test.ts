import { join } from "node:path";
import { scratchDirs } from "@keywork/shared/testing";
import { describe, expect, it } from "vitest";
import { plannedThingsOf } from "./sets.ts";
import {
  type CreatureFeed,
  creatureFeed,
  feedAgesAfterSeenMs,
  feedKeepsSettled,
  feedLineMergeMs,
  feedSayEveryMs,
  feedStaleMs,
} from "./store.ts";
import type { FeedChange, FeedWork, KeptThing } from "./types.ts";

const tempDir = scratchDirs("keywork-feed-");

describe("the feed", () => {
  it("changes an item in place: the state moves stateAt, a line alone does not, and a line within two minutes keeps the run it joins", async () => {
    const { feed, clock, changes } = await opened();
    const added = feed.touch("t", () => thread({ running: true }));
    clock.pass(30_000);
    const said = feed.say("t", "Tests pass; on to the docs.");
    clock.pass(60_000);
    const settled = feed.touch("t", (work) => work && replied(work, "Done: the docs are written."));

    expect(said?.item).toMatchObject({ id: added?.id, state: "working", stateAt: added?.stateAt });
    expect(said?.item.seq).toBeGreaterThan(added?.seq ?? Number.POSITIVE_INFINITY);
    expect(settled).toMatchObject({
      id: added?.id,
      state: "replied",
      settledAt: clock.iso(),
      stateAt: clock.iso(),
      line: { text: "Done: the docs are written.", by: "engine", since: said?.item.line?.at },
    });
    clock.pass(feedLineMergeMs);
    const later = feed.touch(
      "t",
      (work) => work && { ...work, line: { text: "Again.", by: "engine" } },
    );
    expect(later?.line).toMatchObject({ at: clock.iso(), since: clock.iso() });
    expect(later?.stateAt).toBe(settled?.stateAt);
    expect(changes.map(({ change }) => change)).toEqual(["added", "changed", "changed", "changed"]);
  });

  it("pairs the line with the oldest waiting call and keeps the error underneath it", async () => {
    const { feed, changes, clock } = await opened();
    const second = {
      ...askWaiting,
      key: "ledger:q2",
      needs: { kind: "ask" as const, callId: "c2", tool: "write" },
      line: "asks to write plan.md",
    };
    const started = feed.touch("t", () =>
      thread({
        running: true,
        waiting: [askWaiting, second],
        line: { by: "engine", text: second.line },
      }),
    );
    expect(changes.at(-1)?.item).toMatchObject({
      needs: askWaiting.needs,
      line: { text: askWaiting.line },
    });

    clock.pass(1_000);
    const error = { by: "engine" as const, text: "The disk is full." };
    feed.touch("t", (work) => work && { ...work, running: false, outcome: "stopped", line: error });
    const next = feed.touch("t", (work) => work && { ...work, waiting: [second] });
    expect(next).toMatchObject({
      needs: second.needs,
      line: { text: second.line, at: clock.iso(), since: started?.line?.since },
    });
    expect((await feed.putAway(next?.id ?? ""))?.line).toMatchObject(error);
    const answered = feed.touch("t", (work) => work && { ...work, waiting: [] });
    expect(answered).toMatchObject({ state: "stopped", needs: null, line: error });
  });

  it("brings a put-away item back when its state changes, and keeps a line the creature gave in the turn", async () => {
    const { feed } = await opened();
    const added = feed.touch("t", () => thread({ running: true }));
    await feed.putAway(added?.id ?? "");
    feed.say("t", "Halfway there.");
    expect(feed.itemOf("t")?.putAwayAt).not.toBeNull();
    const back = feed.touch("t", (work) => work && { ...work, running: false, outcome: "replied" });
    expect(back).toMatchObject({
      putAwayAt: null,
      line: { text: "Halfway there.", by: "creature" },
    });
  });

  it("takes a creature's line once in thirty seconds and replaces a sooner one without a sound", async () => {
    const { feed, clock } = await opened();
    feed.touch("t", () => thread({ running: true }));
    const first = feed.say("t", "First.");
    clock.pass(12_000);
    const sooner = feed.say("t", "Sooner.");
    clock.pass(feedSayEveryMs);
    const later = feed.say("t", "Later.");
    expect(first?.taken).toBe(true);
    expect(sooner).toMatchObject({
      taken: false,
      secondsAgo: 12,
      item: { line: { text: "Sooner." } },
    });
    expect(sooner?.item.line?.since).toBe(first?.item.line?.at);
    expect(later?.taken).toBe(true);
  });

  it("reads log while quieted until it needs the keeper, and holds what changes state while quiet holds", async () => {
    let quiet: { reason: "do-not-disturb"; since: string; until: null } | null = null;
    const { feed } = await opened({ quiet: () => quiet });
    const added = feed.touch("t", () => thread({ running: true }));
    const done = feed.touch(
      "t",
      (work) => work && { ...work, running: false, outcome: "delivered" },
    );
    expect(done).toMatchObject({ tier: "digest", held: false });
    await feed.quiet(added?.id ?? "", true);
    expect(feed.itemOf("t")).toMatchObject({ tier: "log", held: false });
    quiet = { reason: "do-not-disturb", since: "2026-12-05T00:00:00.000Z", until: null };
    const asking = feed.touch("t", (work) => work && { ...work, waiting: [askWaiting] });
    expect(asking).toMatchObject({
      state: "needs-you",
      quietedAt: null,
      tier: "interrupt",
      held: true,
    });
    feed.quietEnded();
    expect(feed.itemOf("t")?.held).toBe(false);
  });

  it("marks a working item stale after ten minutes without a sign of life, and clears it at the next", async () => {
    const { feed, clock } = await opened();
    feed.touch("t", () => thread({ running: true }));
    clock.pass(feedStaleMs - 1);
    feed.checkStale();
    expect(feed.itemOf("t")?.stale).toBe(false);
    clock.pass(1);
    feed.checkStale();
    expect(feed.itemOf("t")).toMatchObject({ stale: true, state: "working" });
    feed.alive("t");
    expect(feed.itemOf("t")?.stale).toBe(false);
  });

  it("ages a settled item away twenty minutes after it was seen, and never one unseen, one that needs the keeper, or one whose set is out until it is taken in", async () => {
    const { feed, clock, changes } = await opened();
    const seen = feed.touch("seen", () => thread({ outcome: "delivered" }));
    feed.touch("unseen", () => thread({ outcome: "delivered" }));
    const asking = feed.touch("asking", () => thread({ waiting: [askWaiting] }));
    const out = feed.touch("out", () => thread({ outcome: "replied", things: [outThing] }));
    for (const item of [seen, asking, out]) await feed.seen(item?.id ?? "");

    clock.pass(feedAgesAfterSeenMs - 1);
    feed.ageSettled();
    expect(feed.itemOf("seen")?.putAwayAt).toBeNull();
    clock.pass(1);
    feed.ageSettled();
    expect(feed.itemOf("seen")).toMatchObject({ putAwayAt: clock.iso(), aged: true });
    expect(changes.at(-1)).toMatchObject({
      change: "put-away",
      item: { id: seen?.id, aged: true },
    });
    for (const key of ["unseen", "asking", "out"]) expect(feed.itemOf(key)?.putAwayAt).toBeNull();

    feed.touch("out", (work) => work && { ...work, things: [{ ...outThing, standing: "ready" }] });
    feed.ageSettled();
    expect(feed.itemOf("out")).toMatchObject({ aged: true });
    const back = feed.touch("seen", (work) => work && { ...work, running: true });
    expect(back).toMatchObject({ putAwayAt: null, aged: false });
  });

  it("keeps at most a hundred settled items out of history, ageing the oldest away seen or not, past one whose set is out", async () => {
    const { feed, clock } = await opened();
    const keys = Array.from({ length: feedKeepsSettled + 2 }, (_, at) => `t${at}`);
    for (const [at, key] of keys.entries()) {
      const things = at === 0 ? [outThing] : [];
      feed.touch(key, () => thread({ session: key, outcome: "replied", things }));
      clock.pass(1_000);
    }
    expect(keys.slice(0, 4).map((key) => feed.itemOf(key)?.aged)).toEqual([
      false,
      true,
      true,
      false,
    ]);
    const { items } = await feed.list(0, 500);
    expect(items.filter(({ putAwayAt }) => putAwayAt === null)).toHaveLength(feedKeepsSettled);
  });

  it("keeps items, their order and the cursor through a restart, and folds put-away items past the bound into counts", async () => {
    const file = join(await tempDir(), "feed.json");
    const { feed, clock } = await opened({ file, keeps: 2 });
    const ids: string[] = [];
    for (const key of ["a", "b", "c"]) {
      ids.push(feed.touch(key, () => thread({ outcome: "replied" }))?.id ?? "");
      clock.pass(1_000);
    }
    for (const id of ids) {
      await feed.putAway(id);
      clock.pass(1_000);
    }
    const before = await feed.list(0, 200);
    feed.close();

    const { feed: again } = await opened({ file, keeps: 2 });
    const after = await again.list(0, 200);
    expect(after).toEqual(before);
    expect(after.items.map(({ id }) => id)).toEqual([ids[1], ids[2]]);
    expect(after.gone).toEqual([ids[0]]);
    expect(after.folded).toEqual({ osk: 1 });
    const since = await again.list(before.items[0]?.seq ?? 0, 200);
    expect(since.items.map(({ id }) => id)).toEqual([ids[2]]);
    expect(again.keyOf(ids[1] ?? "")).toBe("b");
  });

  it("plans a delivery's default set as up to three diffs of that delivery, the most changed first, beside its conversation", () => {
    const work: FeedWork = {
      ...thread({ outcome: "delivered" }),
      delivery: "d1",
      files: [
        { path: "a.ts", added: 1, deleted: 0 },
        { path: "b.ts", added: 9, deleted: 9 },
        { path: "c.ts", added: 4, deleted: 0 },
        { path: "d.ts", added: 2, deleted: 5 },
      ],
    };
    expect(plannedThingsOf(work, "delivered").map(({ kind, title }) => [kind, title])).toEqual([
      ["diff", "b.ts"],
      ["diff", "d.ts"],
      ["diff", "c.ts"],
      ["thread", "Fix the parser"],
    ]);
    expect(plannedThingsOf(work, "delivered")[0]?.ref).toBe(
      "/sessions/s1/changes/file?path=b.ts&delivery=d1",
    );
  });
});

const askWaiting = {
  key: "ledger:q1",
  needs: { kind: "ask" as const, callId: "c1", tool: "bash" },
  tier: "interrupt" as const,
  line: "asks to run bun test",
};

const outThing: KeptThing = {
  setting: "set-1",
  standing: "out",
  kind: "thread",
  ref: "s1",
  title: null,
  by: "creature",
};

function thread(overrides: Partial<FeedWork> = {}): FeedWork {
  return {
    creature: "osk",
    about: { kind: "thread" },
    title: "Fix the parser",
    session: "s1",
    project: null,
    directory: "/work",
    delivery: null,
    files: [],
    running: false,
    waiting: [],
    outcome: null,
    runTier: null,
    line: null,
    said: null,
    things: [],
    ...overrides,
  };
}

function replied(work: FeedWork, text: string): FeedWork {
  return { ...work, running: false, outcome: "replied", line: { text, by: "engine" } };
}

interface Opening {
  file?: string;
  keeps?: number;
  quiet?: () => null | { reason: "do-not-disturb"; since: string; until: null };
}

const clocks = new Map<string, ReturnType<typeof testClock>>();

async function opened(options: Opening = {}): Promise<{
  feed: CreatureFeed;
  clock: ReturnType<typeof testClock>;
  changes: FeedChange[];
}> {
  const file = options.file ?? join(await tempDir(), "feed.json");
  const clock = clocks.get(file) ?? testClock();
  clocks.set(file, clock);
  const feed = creatureFeed({
    file,
    quiet: options.quiet ?? (() => null),
    notice: (line) => {
      throw new Error(line);
    },
    now: () => new Date(clock.now()),
    keeps: options.keeps,
  });
  const changes: FeedChange[] = [];
  feed.subscribe((change) => changes.push(change));
  return { feed, clock, changes };
}

function testClock() {
  let now = Date.parse("2026-12-05T10:00:00.000Z");
  return {
    now: () => now,
    iso: () => new Date(now).toISOString(),
    pass: (ms: number) => {
      now += ms;
    },
  };
}
