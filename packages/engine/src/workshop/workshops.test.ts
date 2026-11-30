import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { scratchDirs } from "@keywork/shared/testing";
import { describe, expect, it } from "vitest";
import { questionsOf, workshopQuestionId } from "../promises/questions.ts";
import type { Tool } from "../tools.ts";
import { environmentSecrets, modelProviderBrokers } from "./brokers.ts";
import { directReturns, sharedReturns } from "./detail.ts";
import { bareHostLimitation, hostSubstrate } from "./host.ts";
import type { CliRunner } from "./runner.ts";
import { memoryAtRest, sbxSubstrate } from "./sbx.ts";
import { insidePathOf } from "./share.ts";
import { type FakeSbx, fakeSbx, refusingSandboxHost } from "./testing.ts";
import { TurnRegistry } from "./turns.ts";
import {
  isRefused,
  type Refused,
  type WorkshopChange,
  Workshops,
  type WorkshopView,
} from "./workshops.ts";

const tempDir = scratchDirs("keywork-workshops-");
const brokers = modelProviderBrokers(environmentSecrets({ ANTHROPIC_API_KEY: "test-key-a1" }));

interface Node {
  readonly workshops: Workshops;
  readonly changes: WorkshopChange[];
  readonly sbx: FakeSbx;
  readonly stateDir: string;
}

async function node(stateDir?: string): Promise<Node> {
  const dir = stateDir ?? (await tempDir());
  const sbx = fakeSbx();
  const changes: WorkshopChange[] = [];
  const workshops = new Workshops({
    stateDir: dir,
    brokers,
    substrates: {
      host: hostSubstrate({ stateDir: dir, brokers, sandboxHost: refusingSandboxHost }),
      sbx: sbxSubstrate({ run: sbx.run, stateDir: dir, brokers, pause: async () => undefined }),
    },
    now: () => new Date("2026-11-05T09:00:00.000Z"),
    announce: (change) => changes.push(change),
  });
  return { workshops, changes, sbx, stateDir: dir };
}

async function created(
  workshops: Workshops,
  request: Record<string, unknown>,
): Promise<WorkshopView> {
  const view = await workshops.create(request);
  if (isRefused(view)) throw new Error(view.error);
  return view;
}

describe("the node's workshops", () => {
  it("creates, lists and announces a creature's workshop", async () => {
    const { workshops, changes } = await node();

    const view = await created(workshops, { creature: "pip", substrate: "host" });

    expect(view).toMatchObject({
      creature: "pip",
      substrate: "host",
      state: "stopped",
      display: false,
      createdAt: "2026-11-05T09:00:00.000Z",
    });
    expect(await workshops.list()).toEqual([view]);
    expect(changes).toEqual([{ change: "created", workshop: view }]);
  });

  it("never lets one creature hold two workshops", async () => {
    const { workshops } = await node();
    await created(workshops, { creature: "pip", substrate: "host" });

    expect(await workshops.create({ creature: "pip", substrate: "sbx" })).toMatchObject({
      refused: "conflict",
    });
  });

  it.each([
    [{ creature: "Pip!", substrate: "host" }, "invalid"],
    [{ creature: "pip", substrate: "sbx", brokers: ["openai"] }, "unavailable"],
  ])("refuses %j as %s", async (request, refused) => {
    const { workshops } = await node();

    expect(await workshops.create(request)).toMatchObject({ refused });
  });

  it("answers an unknown id as missing", async () => {
    const { workshops } = await node();

    expect(await workshops.start("nobody-000000")).toMatchObject({ refused: "missing" });
    expect(await workshops.health("../escape")).toMatchObject({ refused: "missing" });
  });

  it("starts and stops, announcing each move", async () => {
    const { workshops, changes } = await node();
    const view = await created(workshops, { creature: "pip", substrate: "sbx" });

    expect(await workshops.start(view.id)).toMatchObject({ state: "running", display: true });
    expect(await workshops.health(view.id)).toMatchObject({ health: "up", substrate: "sbx" });
    expect(await workshops.stop(view.id)).toMatchObject({ state: "stopped" });
    expect(changes.map((change) => change.change)).toEqual(["created", "started", "stopped"]);
  });

  it("runs the setup script once, after the first start", async () => {
    const { workshops, sbx } = await node();
    const view = await created(workshops, { creature: "pip", substrate: "sbx", setup: "echo set" });

    await workshops.start(view.id);
    await workshops.stop(view.id);
    await workshops.start(view.id);

    const setups = sbx.calls.filter((call) => call.args.includes("echo set"));
    expect(setups).toHaveLength(1);
  });

  it("reports health with the substrate's limitations", async () => {
    const { workshops } = await node();
    const view = await created(workshops, { creature: "pip", substrate: "host" });

    expect(await workshops.health(view.id)).toEqual({
      id: view.id,
      substrate: "host",
      health: "down",
      limitations: [
        bareHostLimitation,
        "commands run unconfined: the macos sandbox isn't built yet",
      ],
    });
  });

  it("remembers its workshops across a node restart and restarts the running ones", async () => {
    const first = await node();
    const view = await created(first.workshops, { creature: "pip", substrate: "host" });
    await first.workshops.start(view.id);
    await first.workshops.stop(view.id);
    await first.workshops.start(view.id);

    const second = await node(first.stateDir);
    const refusals = await second.workshops.restartRunning();

    expect(refusals).toEqual([]);
    expect(await second.workshops.list()).toMatchObject([{ id: view.id, state: "running" }]);
    expect(second.changes.map((change) => change.change)).toEqual(["started"]);
  });

  it("turns a substrate failure into a refusal instead of a crash", async () => {
    const { workshops, sbx } = await node();
    const view = await created(workshops, { creature: "pip", substrate: "sbx" });
    sbx.sandboxes.clear();

    expect(await workshops.start(view.id)).toMatchObject({ refused: "failed" });
  });
});

describe("where a workshop works", () => {
  it("works in the workspace itself on a bare host, jailed to it, with its home kept for its own state", async () => {
    const { workshops, stateDir } = await node();
    const workspace = await tempDir();
    await mkdir(join(workspace, "docs"), { recursive: true });
    await writeFile(join(workspace, "docs", "INDEX.md"), "# Index\n", "utf8");
    const placed = workshops.forWorkspace(workspace);
    const view = await created(placed, { creature: "osk", substrate: "host" });
    await placed.start(view.id);

    const tools = toolsByName(await placed.tools(view.id));
    const read = await tools.read?.execute({ path: "docs/INDEX.md" });
    await tools.write?.execute({ path: "notes/largest.md", content: "docs/INDEX.md\n" });

    expect(view.workdir).toBe(workspace);
    expect(read).toContain("# Index");
    expect(await readFile(join(workspace, "notes", "largest.md"), "utf8")).toBe("docs/INDEX.md\n");
    expect(existsSync(join(stateDir, "workshops", view.id, "home", "notes"))).toBe(false);
    await expect(tools.read?.execute({ path: "../outside.md" })).rejects.toThrow();
    expect(await placed.detail(view.id)).toMatchObject({
      workdir: workspace,
      workspace: { access: "direct", path: workspace, returns: directReturns },
    });
  });

  it("leaves the workspace in place when its bare host workshop is removed", async () => {
    const { workshops } = await node();
    const workspace = await tempDir();
    await writeFile(join(workspace, "keep.md"), "mine\n", "utf8");
    const placed = workshops.forWorkspace(workspace);
    const view = await created(placed, { creature: "osk", substrate: "host" });

    await placed.remove(view.id, false);

    expect(await readFile(join(workspace, "keep.md"), "utf8")).toBe("mine\n");
  });

  it("shares the workspace into a sealed workshop in place and says so", async () => {
    const { workshops } = await node();
    const workspace = await tempDir();
    const placed = workshops.forWorkspace(workspace);
    const view = await created(placed, { creature: "osk", substrate: "sbx" });

    expect(view.workdir).toBe(insidePathOf(workspace));
    expect(await placed.detail(view.id)).toMatchObject({
      workspace: { access: "shared", path: workspace, returns: sharedReturns, unshared: null },
    });
  });
});

describe("a creature's first tool call", () => {
  it("starts its stopped workshop and says so in one line of that call's output", async () => {
    const { workshops, changes } = await node();
    const placed = workshops.forWorkspace(await tempDir());
    const view = await created(placed, { creature: "osk", substrate: "host" });
    const tools = toolsByName(await placed.tools(view.id));

    const first = await tools.write?.execute({ path: "notes/a.md", content: "a\n" });
    const second = await tools.write?.execute({ path: "notes/b.md", content: "b\n" });

    expect(first).toBe(
      `workshop ${view.id} was stopped · started it for this call\nWrote notes/a.md`,
    );
    expect(second).toBe("Wrote notes/b.md");
    expect((await placed.list())[0]?.state).toBe("running");
    expect(changes.map((change) => change.change)).toEqual(["created", "started"]);
  });

  it("starts it once when several calls arrive together", async () => {
    const { workshops, changes } = await node();
    const placed = workshops.forWorkspace(await tempDir());
    const view = await created(placed, { creature: "osk", substrate: "host" });
    const tools = toolsByName(await placed.tools(view.id));

    const outputs = await Promise.all(
      ["a", "b", "c"].map((name) =>
        tools.write?.execute({ path: `notes/${name}.md`, content: name }),
      ),
    );

    expect(outputs.filter((output) => output?.includes("started it for this call"))).toHaveLength(
      1,
    );
    expect(changes.filter((change) => change.change === "started")).toHaveLength(1);
  });

  it("answers in words when the workshop cannot start, telling the creature to tell the keeper", async () => {
    const { workshops, sbx } = await node();
    const placed = workshops.forWorkspace(await tempDir());
    const view = await created(placed, { creature: "osk", substrate: "sbx" });
    const tools = toolsByName(await placed.tools(view.id));
    sbx.sandboxes.clear();

    await expect(tools.bash?.execute({ command: "ls" })).rejects.toThrow(
      new RegExp(
        `^workshop ${view.id} is stopped and could not start \\(.+\\) · no file or shell tool runs until it does; tell the keeper so in words`,
      ),
    );
  });
});

describe("a sealed creature's work in a project", () => {
  it("runs a project thread inside its one workshop: the folder is shared in by making the workshop again from its own disk, and a folder that may never be shared refuses the thread", async () => {
    const { workshops, sbx } = await node();
    const view = await created(workshops, { creature: "osk", substrate: "sbx" });
    await workshops.start(view.id);
    const homeSeat = await workshops.seat(view.id);
    if (isRefused(homeSeat)) throw new Error(homeSeat.error);
    await toolsByName(homeSeat.tools).write?.execute({ path: "kept.md", content: "mine\n" });
    const project = await tempDir();
    const since = "2026-11-05T09:00:00.000Z";

    const seat = await workshops.seat(view.id, { folder: project, since });
    if (isRefused(seat)) throw new Error(seat.error);
    await seat.begin();
    await toolsByName(seat.tools).write?.execute({ path: "note.md", content: "inside\n" });
    const ran = await toolsByName(seat.tools).bash?.execute({ command: "pwd" });
    await seat.end();
    const home = await workshops.seat(view.id, { folder: homedir(), since });
    if (isRefused(home)) throw new Error(home.error);

    const remade = `stead-${view.id}-1`;
    expect([...sbx.sandboxes.keys()]).toEqual([remade]);
    expect(sbx.sandboxes.get(remade)?.createdWith.args).toEqual(
      expect.arrayContaining([
        "--pull",
        "never",
        `image=stead-${view.id}:1`,
        project.replaceAll("\\", "/"),
      ]),
    );
    expect(sbx.sandboxes.get(remade)?.files.get("/home/agent/workspace/kept.md")).toBe("mine\n");
    expect(sbx.sandboxes.get(remade)?.files.get(`${insidePathOf(project)}/note.md`)).toBe(
      "inside\n",
    );
    expect(ran).toBe(`${insidePathOf(project)}\n`);
    expect(await workshops.detail(view.id)).toMatchObject({
      workdir: "/home/agent/workspace",
      workspace: { shares: [{ path: project, inside: insidePathOf(project) }] },
    });
    await expect(home.begin()).rejects.toThrow(/could not be shared .* keeper's home folder/);
    expect([...sbx.templates.keys()]).toEqual([`stead-${view.id}:1`]);
  });

  it("keeps its workshop awake for the whole of a turn that used it, and lets it rest after", async () => {
    const stateDir = await tempDir();
    const sbx = fakeSbx();
    const workshops = new Workshops({
      stateDir,
      substrates: { sbx: sbxSubstrate({ run: sbx.run, stateDir, pause: async () => undefined }) },
      turns: new TurnRegistry({ stateDir, beatMs: 5 }),
    });
    const view = await created(workshops, { creature: "osk", substrate: "sbx" });
    await workshops.start(view.id);
    const seat = await workshops.seat(view.id);
    if (isRefused(seat)) throw new Error(seat.error);
    const handle = `stead-${view.id}`;
    const resting = () => sbx.sandboxes.get(handle)?.status === "stopped";

    await seat.begin();
    await toolsByName(seat.tools).bash?.execute({ command: "echo started a server" });
    sbx.idle(handle);
    const wokenDuringTurn = await within(() => !resting());
    await seat.end();
    sbx.idle(handle);
    const wokenAfterTurn = await within(() => !resting(), 100);

    expect(wokenDuringTurn).toBe(true);
    expect(wokenAfterTurn).toBe(false);
  });
});

describe("what a sealed workshop may reach", () => {
  it("asks the keeper once about a host its workshop refused, lets it through on his answer, and keeps the answer across a wake and a re-make", async () => {
    const { workshops, sbx, changes } = await node();
    const view = await created(workshops, { creature: "osk", substrate: "sbx" });
    await workshops.start(view.id);
    const bash = async (command: string) => {
      const seat = await workshops.seat(view.id);
      if (isRefused(seat)) throw new Error(seat.error);
      return toolsByName(seat.tools).bash?.execute({ command });
    };

    const refused = await bash("curl -s https://example.com/");
    const again = await bash("curl -s https://example.com/");
    const asks = await workshops.reachAsks(view.id);
    const [question] = questionsOf({
      creature: "osk",
      name: "Osk",
      stopped: [],
      silentTalk: [],
      choreModel: undefined,
      reach: asks,
      findingOf: () => undefined,
      usable: () => [],
    });
    const done = await workshops.answerReach(view.id, "example.com", false, true);
    const told = await bash("curl -s https://example.com/");
    sbx.idle(`stead-${view.id}`);
    const afterWake = await bash("curl -s https://example.com/");
    await workshops.remake(view.id);
    const afterRemake = await bash("curl -s https://example.com/");
    const detail = await workshops.detail(view.id);

    expect(refused).toContain("the keeper has been asked whether you may read from it");
    expect(again).toContain("the keeper has not answered about it yet");
    expect(asks).toEqual([expect.objectContaining({ host: "example.com", sends: false })]);
    expect(question).toMatchObject({
      id: `reach-${view.id}-read-example.com`,
      promise: "gates-valid",
      sentence:
        "Osk tried to reach example.com, which its workshop does not reach. Let it read from example.com from now on?",
      choices: [
        { id: "allow", label: "Let it read from there" },
        { id: "refuse", label: "Keep it refused" },
      ],
      about: { workshop: view.id, host: "example.com", sends: false },
    });
    expect(done).toEqual({
      workshop: view.id,
      host: "example.com",
      sends: false,
      allowed: true,
      call: { tool: "bash", arguments: { command: "curl -s https://example.com/" } },
    });
    expect(told).toMatch(
      /^the keeper let you read from example\.com from now on · try it again\n200/,
    );
    expect([afterWake, afterRemake]).toEqual(["200\n", "200\n"]);
    expect(sbx.sandboxes.has(`stead-${view.id}-1`)).toBe(true);
    expect(await workshops.reachAsks(view.id)).toEqual([]);
    if (isRefused(detail)) throw new Error(detail.error);
    const ids = detail.egress.allowed[0]?.rules ?? [];
    expect(detail.egress.allowed).toEqual([
      expect.objectContaining({ host: "example.com", sends: false }),
    ]);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(sbx.rules.find((rule) => rule.id === id)?.scope).toBe(`stead-${view.id}-1`);
    }
    expect(changes.filter((change) => change.change === "reach")).toHaveLength(2);
  });

  it("asks again before anything is sent to a host it may only read from, and keeps a send refused until the keeper takes his answer back", async () => {
    const stateDir = await tempDir();
    const sbx = fakeSbx({ globalAllows: ["registry.npmjs.org:443"] });
    const workshops = new Workshops({
      stateDir,
      substrates: { sbx: sbxSubstrate({ run: sbx.run, stateDir, pause: async () => undefined }) },
    });
    const view = await created(workshops, { creature: "osk", substrate: "sbx" });
    await workshops.start(view.id);
    const bash = async (command: string) => {
      const seat = await workshops.seat(view.id);
      if (isRefused(seat)) throw new Error(seat.error);
      return toolsByName(seat.tools).bash?.execute({ command });
    };
    const publish = "curl -s -X PUT https://registry.npmjs.org/stead-q-nothing";

    const read = await bash("curl -s https://registry.npmjs.org/is-number");
    const sent = await bash(publish);
    const asked = await workshops.reachAsks(view.id);
    await workshops.answerReach(view.id, "registry.npmjs.org", true, false);
    const kept = await bash(publish);
    const keptAsks = await workshops.reachAsks(view.id);
    await workshops.forgetReach(view.id, "registry.npmjs.org", false);
    const askedAgain = await bash(publish);

    expect(read).toBe("200\n");
    expect(sent).toContain("403");
    expect(sent).toContain(
      "the workshop refused sending to registry.npmjs.org, where you may only read",
    );
    expect(asked).toEqual([expect.objectContaining({ host: "registry.npmjs.org", sends: true })]);
    expect(kept).toMatch(/^the keeper kept sending to registry\.npmjs\.org refused/);
    expect(kept).toContain("sending to registry.npmjs.org stays refused: the keeper said so");
    expect(keptAsks).toEqual([]);
    expect(askedAgain).toContain("the keeper has been asked whether you may send there too");
    expect(
      sbx.allows(`stead-${view.id}`, "PUT", "https://registry.npmjs.org/stead-q-nothing"),
    ).toBe(false);
  });
});

describe("a sealed workshop that will not answer", () => {
  it("ends in one question after its one stop and wake, tries nothing more on its own, and answers again when the keeper wakes it", async () => {
    const hung = "running (not responding)" as const;
    const stateDir = await tempDir();
    const sbx = fakeSbx({ startsAs: [hung, hung] });
    const changes: WorkshopChange[] = [];
    const workshops = new Workshops({
      stateDir,
      substrates: { sbx: sbxSubstrate({ run: sbx.run, stateDir, pause: async () => undefined }) },
      announce: (change) => changes.push(change),
    });
    const view = await created(workshops, { creature: "osk", substrate: "sbx" });

    const first = await workshops.start(view.id);
    const trouble = await workshops.trouble(view.id);
    const tools = toolsByName(await workshops.tools(view.id));
    const callsBefore = sbx.calls.length;
    await expect(tools.bash?.execute({ command: "ls" })).rejects.toThrow(
      /a question about it waits/,
    );
    const triedAgain = sbx.calls.length - callsBefore;
    const asked = questionsOf({
      creature: "osk",
      name: "Osk",
      stopped: [],
      silentTalk: [],
      choreModel: undefined,
      troubled: trouble,
      findingOf: () => undefined,
      usable: () => [],
    });
    const woken = await workshops.start(view.id);

    expect(first).toMatchObject({
      refused: "unavailable",
      code: "unhealthy",
      health: "unresponsive",
    });
    expect(changes.map((change) => change.change)).toEqual(["created", "unanswered", "started"]);
    expect(triedAgain).toBe(0);
    expect(asked).toEqual([
      expect.objectContaining({
        id: workshopQuestionId(view.id),
        promise: "workshop-healthy",
        choices: [
          { id: "retry", label: "Wake it again" },
          { id: "remake", label: "Make it again from its disk" },
        ],
        about: {
          chores: [],
          conversation: false,
          model: null,
          workshop: view.id,
          host: null,
          sends: null,
        },
      }),
    ]);
    expect(isRefused(woken)).toBe(false);
    expect(await workshops.trouble(view.id)).toBeUndefined();
  });
});

describe("reading a sealed workshop", () => {
  it("runs nothing inside its microVM and answers what was last measured there, with when, its disk kept while it rests", async () => {
    const dir = await tempDir();
    const sbx = fakeSbx();
    const wokenAt = "2026-11-05T09:00:07.000Z";
    const workshops = new Workshops({
      stateDir: dir,
      substrates: {
        sbx: sbxSubstrate({
          run: sbx.run,
          stateDir: dir,
          pause: async () => undefined,
          now: () => new Date(wokenAt),
        }),
      },
    });
    const view = await created(workshops, { creature: "osk", substrate: "sbx" });
    await workshops.start(view.id);
    const insideBefore = sbx.calls.filter(({ args }) => args.includes("exec")).length;

    const awake = await workshops.detail(view.id);
    await workshops.health(view.id);
    sbx.idle(`stead-${view.id}`);
    const resting = await workshops.detail(view.id);
    await workshops.health(view.id);

    const ranInside = sbx.calls.filter(({ args }) => args.includes("exec")).length - insideBefore;
    if (isRefused(awake) || isRefused(resting)) throw new Error("the workshop was not read");
    const disk = { usedBytes: 1_048_576 * 1024, sizeBytes: 20_511_312 * 1024 };
    expect(ranInside).toBe(0);
    expect(awake.resources.measured).toEqual({
      disk,
      memory: { usedBytes: (4_028_736 - 3_004_736) * 1024, totalBytes: 4_028_736 * 1024 },
      at: wokenAt,
      unmeasured: [],
    });
    expect(resting.health).toBe("resting");
    expect(resting.resources.measured).toEqual({
      disk,
      memory: { usedBytes: null, totalBytes: null },
      at: wokenAt,
      unmeasured: [memoryAtRest],
    });
  });

  it("reads starting from its making until its start answers, never resting, and down when it is not running", async () => {
    const dir = await tempDir();
    const sbx = fakeSbx();
    let waking: () => void = () => undefined;
    const woken = new Promise<void>((resolve) => {
      waking = resolve;
    });
    let held: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const run: CliRunner = async (invocation) => {
      const [verb, sandbox = ""] = invocation.args;
      if (verb === "exec" && sbx.sandboxes.get(sandbox)?.status === "stopped") {
        held();
        await woken;
      }
      return sbx.run(invocation);
    };
    const workshops = new Workshops({
      stateDir: dir,
      substrates: { sbx: sbxSubstrate({ run, stateDir: dir, pause: async () => undefined }) },
    });
    const healthOf = async (id: string) => {
      const report = await workshops.health(id);
      return isRefused(report) ? report.error : report.health;
    };

    const made = await workshops.create({ creature: "osk", substrate: "sbx" }, undefined, "start");
    if (isRefused(made)) throw new Error(made.error);
    const justMade = await healthOf(made.id);
    const starting = workshops.start(made.id);
    await holding;
    const whileWaking = await healthOf(made.id);
    waking();
    await starting;
    const started = await healthOf(made.id);
    await workshops.stop(made.id);
    const stopped = await healthOf(made.id);
    const neverStarted = await created(workshops, { creature: "pim", substrate: "sbx" });

    expect([justMade, whileWaking, started, stopped, await healthOf(neverStarted.id)]).toEqual([
      "starting",
      "starting",
      "up",
      "down",
      "down",
    ]);
  });
});

async function within(holds: () => boolean, ms = 2_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (holds()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return holds();
}

function toolsByName(tools: Tool[] | Refused): Partial<Record<string, Tool>> {
  if (isRefused(tools)) throw new Error(tools.error);
  return Object.fromEntries(tools.map((tool) => [tool.name, tool]));
}
