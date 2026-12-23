import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processExists } from "../proc.ts";
import { type FakeScript, installOutsideProgram } from "../testing/index.ts";
import { codexDialect } from "./codex.ts";
import type { OutsideDialect, OutsideSighting } from "./dialect.ts";
import type { ProgramCommand } from "./program.ts";
import { OutsideReporter } from "./report.ts";
import { type ReadingShelf, readingShelf } from "./shelf.ts";
import type { PlanWindow } from "./types.ts";

const start = Date.parse("2026-12-22T10:00:00Z");
const minute = 60_000;
const here: ProgramCommand = { name: "oracle", file: "oracle", args: [] };

describe("when the program is asked", () => {
  it("is asked once for everyone who wants to know, and again only after ten minutes", async () => {
    const { reporter, look, clock } = watched();
    await Promise.all([reporter.report(), reporter.report()]);
    clock.now += 9 * minute;
    await reporter.report();
    expect(look).toHaveBeenCalledTimes(1);
    clock.now += 2 * minute;
    await reporter.report();
    expect(look).toHaveBeenCalledTimes(2);
  });

  it("is left alone while a conversation keeps saying how the plan stands", async () => {
    const { reporter, look, clock } = watched();
    await reporter.report();
    clock.now += 9 * minute;
    reporter.pushed("oracle", planAt(clock.now, [window("whole", 40), window("deep", 91)]));
    clock.now += 9 * minute;
    await reporter.report();
    expect(look).toHaveBeenCalledTimes(1);
  });

  it("takes part of an update into what it knows, and dates the whole by its oldest part", async () => {
    const { reporter, clock } = watched();
    await reporter.report();
    clock.now += minute;
    const { resetsAt: _unsaid, ...partial } = window("whole", 41);
    reporter.pushed("oracle", planAt(clock.now, [{ ...partial, label: "Limit" }]));
    const [report] = await reporter.report();
    expect(report?.plan).toEqual({
      label: "pro",
      readAt: new Date(start).toISOString(),
      windows: [window("whole", 41), window("deep", 90)],
    });
  });

  it("reads again once a limit has started anew, and never guesses what it would say", async () => {
    const { reporter, look, clock } = watched();
    await reporter.report();
    reporter.pushed(
      "oracle",
      planAt(clock.now, [
        { ...window("whole", 99), resetsAt: new Date(start + minute).toISOString() },
      ]),
    );
    clock.now += 2 * minute;
    look.mockRejectedValueOnce(new Error("spawn C:/Users/keeper/oracle"));
    const [unanswered] = await reporter.report();
    expect(unanswered?.detail).toBe("Oracle was asked how it stands and did not answer");
    expect(unanswered).toMatchObject({ standing: "unknown", models: [{ id: "big" }] });
    expect(unanswered?.plan?.windows[0]?.usedPercent).toBe(99);
    await reporter.report();
    expect(look).toHaveBeenCalledTimes(2);
  });

  it("reads anew when asked to, and joins a reading already under way", async () => {
    const { reporter, look } = watched();
    await reporter.report();
    await Promise.all([reporter.report({ fresh: true }), reporter.report({ fresh: true })]);
    expect(look).toHaveBeenCalledTimes(2);
  });

  it("asks one that could not work again soon, since he may be putting it right", async () => {
    const { reporter, look, clock } = watched();
    look.mockResolvedValueOnce({ standing: "signed-out", models: [] });
    const [signedOut] = await reporter.report();
    expect(signedOut?.standing).toBe("signed-out");
    clock.now += 4_000;
    const [signedIn] = await reporter.report();
    expect(signedIn?.standing).toBe("ready");
    clock.now += minute;
    await reporter.report();
    expect(look).toHaveBeenCalledTimes(2);
  });

  it("starts nothing when the program is not there", async () => {
    const { reporter, look } = watched({ find: () => undefined });
    expect(await reporter.report()).toEqual([
      { id: "oracle", label: "Oracle", program: "oracle", standing: "missing", models: [] },
    ]);
    expect(look).not.toHaveBeenCalled();
  });
});

describe("when a limit was reached", () => {
  const starts = "starts again at 2027-01-01 00:00 UTC";

  it("says when the full window starts again from what it holds, and asks nobody", async () => {
    const { reporter, look, clock } = watched();
    await reporter.report();
    reporter.pushed("oracle", planAt(clock.now, [window("deep", 100)]));
    expect(await reporter.limitEnd("oracle")).toBe(`That limit (Weekly, Deep) ${starts}`);
    expect(look).toHaveBeenCalledTimes(1);
  });

  it("reads anew when what it holds shows no full window, and says nothing when that shows none either", async () => {
    const { reporter, look, clock } = watched();
    await reporter.report();
    clock.now += minute;
    look.mockResolvedValueOnce({
      standing: "ready",
      models: [],
      plan: planAt(clock.now, [
        { ...window("hours", 100), label: "5 hours", resetsAt: "2026-12-22T15:00:00.000Z" },
        window("whole", 100),
        window("deep", 99),
      ]),
    });
    expect(await reporter.limitEnd("oracle")).toBe(`That limit (Weekly) ${starts}`);
    expect(look).toHaveBeenCalledTimes(2);

    clock.now = Date.parse("2027-01-01T00:00:01Z");
    expect(await reporter.limitEnd("oracle")).toBeUndefined();
    expect(look).toHaveBeenCalledTimes(3);
  });

  it("takes the program's own word for the window and the time before any reading", async () => {
    const { reporter, look } = watched();
    const said = { id: "hours", label: "5 hours", resetsAt: "2026-12-22T15:00:00.000Z" };
    expect(await reporter.limitEnd("oracle", said)).toBe(
      "That limit (5 hours) starts again at 2026-12-22 15:00 UTC",
    );
    expect(await reporter.limitEnd("oracle", { id: "deep" })).toBe(
      `That limit (Weekly, Deep) ${starts}`,
    );
    expect(look).toHaveBeenCalledTimes(1);
  });
});

describe("what is kept for the next start", () => {
  const places: string[] = [];
  const shelfDir = async () => {
    const dir = await mkdtemp(join(tmpdir(), "keywork-shelf-"));
    places.push(dir);
    return dir;
  };

  afterEach(async () => {
    await Promise.all(places.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("is there before any program is asked, with the age it has", async () => {
    const dir = await shelfDir();
    const before = watched({ shelf: readingShelf(dir) });
    expect(before.reporter.last()).toBeUndefined();
    const [said] = await before.reporter.report();

    const after = watched({ shelf: readingShelf(dir) });
    after.clock.now += 60 * minute;
    expect(after.reporter.last()).toEqual([said]);
    expect(after.reporter.modelsOf("oracle")).toEqual(said?.models);
    expect(await after.reporter.modesOf("oracle")).toEqual([{ id: "own", label: "Your own" }]);
    expect(after.look).not.toHaveBeenCalled();
    const [anew] = await after.reporter.report();
    expect(after.look).toHaveBeenCalledTimes(1);
    expect(anew?.plan?.readAt).toBe(new Date(after.clock.now).toISOString());
  });

  it("names a program that has not answered yet, once another is known to be ready", async () => {
    const answer = Promise.withResolvers<OutsideSighting>();
    const { reporter } = watched({ slower: () => answer.promise });
    const asked = reporter.report();
    await vi.waitFor(() => expect(reporter.last()).toHaveLength(2));
    expect(reporter.last()?.[1]).toEqual({
      ...{ id: "sphinx", label: "Sphinx", program: "sphinx" },
      ...{ standing: "unknown", models: [] },
    });
    answer.reject(new Error("busy"));
    expect((await asked)[1]?.detail).toBe("Sphinx was asked how it stands and did not answer");
  });

  it("saves asking again when the engine opens twice within ten minutes", async () => {
    const dir = await shelfDir();
    await watched({ shelf: readingShelf(dir) }).reporter.report();
    const beside = watched({ shelf: readingShelf(dir) });
    beside.clock.now += 5 * minute;
    await beside.reporter.report();
    expect(beside.look).not.toHaveBeenCalled();
  });

  it("follows what a conversation says of the plan, and holds nothing of the account", async () => {
    const dir = await shelfDir();
    const { reporter, look, clock } = watched({ shelf: readingShelf(dir) });
    const account = { email: "keeper@example.com" };
    look.mockResolvedValueOnce({ standing: "ready", models: [], ...account });
    await reporter.report();
    reporter.pushed("oracle", planAt(clock.now, [{ ...window("whole", 44), ...account }]));

    const next = watched({ shelf: readingShelf(dir) }).reporter.last();
    expect(next?.[0]?.plan?.windows).toEqual([window("whole", 44)]);
    expect(await readFile(join(dir, "oracle.json"), "utf8")).not.toContain("keeper@example");
  });

  it("is only what could work: a program that was signed out is asked first", async () => {
    const dir = await shelfDir();
    const { reporter, look } = watched({ shelf: readingShelf(dir) });
    await reporter.report();
    look.mockResolvedValueOnce({ standing: "signed-out", models: [] });
    await reporter.report({ fresh: true });
    expect(watched({ shelf: readingShelf(dir) }).reporter.last()).toBeUndefined();
  });

  it("outlives a program that did not answer once, and is nothing when it cannot be read", async () => {
    const dir = await shelfDir();
    const { reporter, look } = watched({ shelf: readingShelf(dir) });
    await reporter.report();
    look.mockRejectedValueOnce(new Error("busy"));
    await reporter.report({ fresh: true });
    expect(watched({ shelf: readingShelf(dir) }).reporter.last()).toHaveLength(1);

    await writeFile(join(dir, "oracle.json"), '{"id":"oracle","standing":"ready"}');
    expect(watched({ shelf: readingShelf(dir) }).reporter.last()).toBeUndefined();
  });
});

describe("what codex says of itself", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "keywork-report-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("names every limit, the models that may be chosen and nothing of the account", async () => {
    const weekly = { usedPercent: 85, windowDurationMins: 10_080, resetsAt: 1_798_322_317 };
    const { report, pids } = await reported({
      turns: [],
      limits: {
        codex: {
          limitId: "codex",
          limitName: null,
          planType: "pro",
          primary: { ...weekly, usedPercent: 12, windowDurationMins: 300 },
          secondary: weekly,
          individualLimit: null,
        },
        codex_deep: {
          limitId: "codex_deep",
          limitName: "GPT-Deep",
          planType: "pro",
          primary: { ...weekly, usedPercent: 97 },
          secondary: null,
          individualLimit: null,
        },
      },
    });
    const resetsAt = new Date(1_798_322_317_000).toISOString();
    expect(report).toEqual({
      id: "codex",
      label: "Codex",
      program: "codex",
      version: "0.145.0",
      standing: "ready",
      models: [
        {
          id: "gpt-first",
          label: "GPT-FIRST",
          note: "about gpt-first",
          efforts: ["low", "high"],
          startingEffort: "low",
          starting: true,
        },
        expect.objectContaining({ id: "gpt-second" }),
      ],
      modes: [
        {
          id: "own",
          label: "Your own settings",
          note: "What Codex does by itself: your settings name no approvals and no sandbox.",
          starting: true,
        },
        { id: "read-only", label: "Read only", note: expect.any(String) },
        { id: "auto", label: "Auto", note: expect.any(String) },
        { id: "full-access", label: "Full access", note: expect.any(String) },
      ],
      plan: {
        label: "pro",
        readAt: expect.any(String),
        windows: [
          { id: "codex.primary", label: "5 hours", usedPercent: 12, resetsAt },
          { id: "codex.secondary", label: "Weekly", usedPercent: 85, resetsAt },
          {
            id: "codex_deep.primary",
            label: "Weekly",
            usedPercent: 97,
            resetsAt,
            model: "GPT-Deep",
          },
        ],
      },
    });
    expect(JSON.stringify(report)).not.toContain("keeper@");
    expect(JSON.stringify(report)).not.toContain(JSON.stringify(dir).slice(1, -1));
    expect(pids.some(processExists)).toBe(false);
  });

  it("says what his own settings are, and leaves out the modes he may not have", async () => {
    const { report } = await reported({
      turns: [],
      settings: {
        approval_policy: "on-request",
        approvals_reviewer: "user",
        sandbox_mode: "read-only",
        model_provider: "a-private-thing",
      },
      requirements: {
        allowedApprovalPolicies: ["untrusted", "on-request"],
        allowedSandboxModes: ["read-only", "workspace-write"],
      },
    });
    expect(report?.modes?.map(({ id }) => id)).toEqual(["own", "read-only", "auto"]);
    expect(report?.modes?.[0]?.note).toBe(
      "As your Codex settings say: approvals on-request, reviewed by user, sandbox read-only.",
    );
    expect(JSON.stringify(report)).not.toContain("private");
  });

  it("still says how it stands when it does not know its own settings", async () => {
    const refuses = {
      "config/read": "unknown method",
      "configRequirements/read": "unknown method",
    };
    const { report } = await reported({ turns: [], refuses });
    expect(report).toMatchObject({ standing: "ready", modes: { length: 4 } });
  });

  it("says how to sign in, in the program's own way", async () => {
    const { report } = await reported({ turns: [], signedOut: true });
    expect(report).toMatchObject({
      standing: "signed-out",
      detail: "Sign in with the program itself: run `codex login` in a terminal",
    });
    expect(report).not.toHaveProperty("plan");
  });

  async function reported(script: FakeScript) {
    const shim = installOutsideProgram(dir, "codex", script);
    const reporter = new OutsideReporter({
      dialects: [codexDialect],
      cwd: dir,
      find: () => shim.command,
      notice: () => undefined,
    });
    const [report] = await reporter.report();
    return { report, pids: shim.pids() };
  }
});

function watched({
  find = () => here,
  shelf,
  slower,
}: {
  find?: () => ProgramCommand | undefined;
  shelf?: ReadingShelf;
  slower?: OutsideDialect["look"];
} = {}) {
  const clock = { now: start };
  const look = vi.fn(
    async (): Promise<OutsideSighting> => ({
      standing: "ready",
      models: [{ id: "big", label: "Big", efforts: ["high"] }],
      modes: [{ id: "own", label: "Your own" }],
      plan: planAt(clock.now, [window("whole", 39), window("deep", 90)]),
    }),
  );
  const oracle: OutsideDialect = {
    id: "oracle",
    label: "Oracle",
    program: "oracle",
    open: () => Promise.reject(new Error("not here")),
    look,
  };
  const reporter = new OutsideReporter({
    dialects: slower
      ? [oracle, { ...oracle, id: "sphinx", label: "Sphinx", program: "sphinx", look: slower }]
      : [oracle],
    cwd: ".",
    now: () => clock.now,
    zone: "UTC",
    find,
    notice: () => undefined,
    shelf,
  });
  return { reporter, look, clock };
}

function window(id: string, usedPercent: number): PlanWindow {
  return {
    id,
    label: "Weekly",
    usedPercent,
    resetsAt: "2027-01-01T00:00:00.000Z",
    ...(id === "deep" && { model: "Deep" }),
  };
}

function planAt(at: number, windows: readonly PlanWindow[]) {
  return { label: "pro", windows, readAt: new Date(at).toISOString() };
}
