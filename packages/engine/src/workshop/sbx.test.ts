import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, parse } from "node:path";
import { scratchDirs } from "@keywork/shared/testing";
import { describe, expect, it } from "vitest";
import { environmentSecrets, modelProviderBrokers } from "./brokers.ts";
import type { CliRunner, Invocation } from "./runner.ts";
import {
  hasSecretService,
  qualifiedSbxVersion,
  refusingReset,
  sbxSubstrate,
  workshopKitDir,
} from "./sbx.ts";
import { insidePathOf } from "./share.ts";
import { workshopSpecSchema } from "./spec.ts";
import { driveLifecycle, fakeSbx } from "./testing.ts";

const tempDir = scratchDirs("keywork-workshop-sbx-");
const secret = "test-anthropic-key-5e0d";
const brokers = modelProviderBrokers(environmentSecrets({ ANTHROPIC_API_KEY: secret }));
const noPause = async () => undefined;

interface TranscriptStep {
  readonly args: readonly string[];
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly input?: string;
  readonly env?: Readonly<Record<string, string>>;
}

interface Transcript {
  readonly sbx: string;
  readonly workshop: string;
  readonly placeholders: readonly string[];
  readonly steps: readonly TranscriptStep[];
}

describe("the sbx adapter against a transcript recorded from the real sbx", () => {
  it("drives create, start, exec, files, display, measure, stop and remove exactly as recorded", async () => {
    const transcript = JSON.parse(
      await readFile(new URL("./fixtures/sbx-lifecycle.transcript.json", import.meta.url), "utf8"),
    ) as Transcript;
    const replay = transcriptRunner(transcript.steps, {
      "{kit}": workshopKitDir,
      "{secret}": secret,
    });
    const placeholders = [...transcript.placeholders];
    const substrate = sbxSubstrate({
      run: replay.run,
      stateDir: await tempDir(),
      brokers: modelProviderBrokers(environmentSecrets({ OPENROUTER_API_KEY: secret })),
      pause: noPause,
      newId: () => transcript.workshop,
      newPlaceholder: () => placeholders.shift() ?? "",
    });

    const seen = await driveLifecycle(substrate);

    expect(transcript.sbx).toBe(qualifiedSbxVersion);
    expect(seen).toMatchObject({
      ready: "ready\n",
      barn: "two doors\n",
      running: "up",
      stopped: "down",
    });
    expect(seen.frame?.png).toMatch(/^iVBORw0KGgo/);
    expect(seen.measured.unmeasured).toEqual([]);
    expect(seen.measured.disk.sizeBytes).toBeGreaterThan(0);
    expect(replay.remaining()).toEqual([]);
  });
});

describe("the sbx adapter", () => {
  it("refuses an sbx older than the one this engine was released against before creating anything", async () => {
    const sbx = fakeSbx({ version: "0.46.0" });
    const substrate = sbxSubstrate({ run: sbx.run, stateDir: await tempDir(), pause: noPause });

    await expect(substrate.create(spec())).rejects.toThrow(
      `sbx 0.46.0 is older than ${qualifiedSbxVersion}`,
    );
    expect(sbx.sandboxes.size).toBe(0);
  });

  it("blocks a downgrade below a version that already touched the database", async () => {
    const stateDir = await tempDir();
    await writeFile(join(stateDir, "sbx-version"), "0.60.0", "utf8");
    const substrate = sbxSubstrate({ run: fakeSbx().run, stateDir, pause: noPause });

    await expect(substrate.create(spec())).rejects.toThrow("downgrades are blocked");
  });

  it("never lets sbx reset through, wherever the verb sits", async () => {
    const calls: Invocation[] = [];
    const run: CliRunner = async (invocation) => {
      calls.push(invocation);
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    };

    await expect(refusingReset(run)({ args: ["reset", "--force"] })).rejects.toThrow(
      "never scripted",
    );
    await expect(refusingReset(run)({ args: ["--no-input", "reset"] })).rejects.toThrow(
      "never scripted",
    );
    expect(calls).toEqual([]);
  });

  it("stops and wakes a sandbox that is running but not responding, and never restarts the daemon", async () => {
    const sbx = fakeSbx({ startsAs: ["running (not responding)", "running"] });
    const substrate = sbxSubstrate({ run: sbx.run, stateDir: await tempDir(), pause: noPause });
    const workshop = await substrate.create(spec());

    await substrate.start(workshop);

    expect(await substrate.health(workshop)).toBe("up");
    expect(sbx.calls.map((call) => call.args.slice(0, 2).join(" "))).toEqual(
      expect.arrayContaining([`stop ${workshop.handle}`]),
    );
    expect(sbx.daemonRestarts()).toBe(0);
  });

  it("reports a start that never answers as unhealthy", async () => {
    const hung = "running (not responding)" as const;
    const sbx = fakeSbx({ startsAs: [hung, hung, hung] });
    const substrate = sbxSubstrate({ run: sbx.run, stateDir: await tempDir(), pause: noPause });
    const workshop = await substrate.create(spec());

    await expect(substrate.start(workshop)).rejects.toMatchObject({ reason: "unhealthy" });
  });

  it("reads a workshop sbx put to rest as resting and wakes it for the next command", async () => {
    const sbx = fakeSbx();
    const substrate = sbxSubstrate({ run: sbx.run, stateDir: await tempDir(), pause: noPause });
    const workshop = await substrate.create(spec());
    await substrate.start(workshop);

    sbx.idle(workshop.handle);
    const resting = await substrate.health(workshop);
    const answered = await substrate.exec(workshop, { run: "echo awake" });
    await substrate.stop(workshop);

    expect(resting).toBe("resting");
    expect(answered).toMatchObject({ code: 0, stdout: "awake\n", stderr: "" });
    expect(await substrate.health(workshop)).toBe("down");
    await expect(substrate.exec(workshop, { run: "echo late" })).rejects.toMatchObject({
      reason: "not-running",
    });
  });

  it("knows the rules it wrote, and at every wake removes and names any other rule scoped to its sandbox", async () => {
    const sbx = fakeSbx();
    const noticed: string[] = [];
    const substrate = sbxSubstrate({
      run: sbx.run,
      stateDir: await tempDir(),
      pause: noPause,
      noticed: (_workshop, words) => noticed.push(words),
    });
    const workshop = await substrate.create(spec({ egress: [{ host: "pypi.org" }] }));
    await substrate.start(workshop);
    const written = sbx.rules.filter((rule) => rule.scope === workshop.handle);
    sbx.rules.push({
      id: "11111111-2222-4333-8444-555555555555",
      scope: workshop.handle,
      decision: "allow",
      resource: "example.com",
      methods: ["GET"],
      via: "added",
    });

    sbx.idle(workshop.handle);
    await substrate.exec(workshop, { run: "echo awake" });

    expect(sbx.rules.filter((rule) => rule.scope === workshop.handle)).toEqual(written);
    expect(written.map((rule) => rule.resource)).toContain("gateway.docker.internal:3129");
    expect(noticed).toEqual([
      "removed a rule Stead did not write: allow example.com (GET), added outside Stead",
    ]);
  });

  it("stops a command inside the workshop when it outlives its limit, not only the sbx client", async () => {
    const sbx = fakeSbx();
    const substrate = sbxSubstrate({ run: sbx.run, stateDir: await tempDir(), pause: noPause });
    const workshop = await substrate.create(spec());
    await substrate.start(workshop);

    const slow = await substrate.exec(workshop, { run: "sleep 30", timeoutMs: 1_500 });

    expect(slow.timedOut).toBe(true);
    expect(sbx.calls.at(-1)?.args.slice(3, 10)).toEqual([
      ...["env", "-u", "SSH_AUTH_SOCK"],
      ...["timeout", "-k", "5", "1.5"],
    ]);
  });

  it("leaves the keeper's other sandboxes alone and seals this one from deny-all", async () => {
    const sbx = fakeSbx({ globalAllows: ["*.googleapis.com", "*.npmjs.org"] });
    const substrate = sbxSubstrate({
      run: sbx.run,
      stateDir: await tempDir(),
      brokers,
      pause: noPause,
    });

    const workshop = await substrate.create(
      spec({ egress: [{ host: "pypi.org" }], brokers: ["anthropic"] }),
    );

    const reaches = (url: string) => sbx.allows(workshop.handle, "GET", url);
    expect(reaches("https://pypi.org/simple/")).toBe(true);
    expect(reaches("https://api.anthropic.com/v1/messages")).toBe(true);
    expect(reaches("https://storage.googleapis.com/")).toBe(false);
    expect(reaches("https://www.npmjs.org/")).toBe(false);
    expect(sbx.rules.filter((rule) => rule.scope === "global")).toHaveLength(2);
  });

  it("opens the everyday set for reading and a git fetch, and refuses every send to it, on a deny-all machine and on a Balanced one", async () => {
    const balanced = [
      ...["registry.npmjs.org:443", "pypi.org:443", "files.pythonhosted.org:443"],
      ...["github.com:443", "**.github.com:443", "archive.ubuntu.com:80", "api.anthropic.com:443"],
    ];
    const reachOn = async (globalAllows: readonly string[]) => {
      const sbx = fakeSbx({ globalAllows });
      const substrate = sbxSubstrate({ run: sbx.run, stateDir: await tempDir(), pause: noPause });
      const { handle } = await substrate.create(spec());
      return [
        ["GET", "https://registry.npmjs.org/is-number"],
        ["GET", "https://files.pythonhosted.org/packages/six.whl"],
        ["POST", "https://github.com/octocat/Hello-World.git/git-upload-pack"],
        ["GET", "http://archive.ubuntu.com/ubuntu/dists/resolute/InRelease"],
        ["PUT", "https://registry.npmjs.org/is-number"],
        ["POST", "https://pypi.org/legacy/"],
        ["GET", "https://github.com/octocat/Hello-World.git/info/refs?service=git-receive-pack"],
        ["POST", "https://github.com/octocat/Hello-World.git/git-receive-pack"],
        ["POST", "https://github.com/session"],
        ["DELETE", "http://archive.ubuntu.com/ubuntu/"],
        ["GET", "https://api.github.com/user"],
        ["GET", "https://api.anthropic.com/v1/models"],
        ["GET", "https://example.com/"],
      ].map(([method = "", url = ""]) => `${method} ${url} ${sbx.allows(handle, method, url)}`);
    };

    const denyAll = await reachOn([]);
    const balancedMachine = await reachOn(balanced);

    expect(denyAll).toEqual(balancedMachine);
    expect(
      denyAll.filter((line) => line.endsWith("true")).map((line) => line.split(" ")[0]),
    ).toEqual(["GET", "GET", "POST", "GET"]);
  });

  it("refuses before any sandbox exists when an inherited rule would open a wanted host on every port", async () => {
    const sbx = fakeSbx({ globalAllows: ["api.github.com"] });
    const substrate = sbxSubstrate({ run: sbx.run, stateDir: await tempDir(), pause: noPause });

    await expect(
      substrate.create(spec({ egress: [{ host: "api.github.com" }] })),
    ).rejects.toMatchObject({
      reason: "conflict",
    });
    expect(sbx.calls.some((call) => call.args.includes("create"))).toBe(false);
  });

  it("removes a half-sealed sandbox when its egress cannot be applied", async () => {
    const sbx = fakeSbx({
      refuse: (args) => (args[1] === "allow" ? "policy store is locked" : undefined),
    });
    const substrate = sbxSubstrate({ run: sbx.run, stateDir: await tempDir(), pause: noPause });

    await expect(substrate.create(spec({ egress: [{ host: "pypi.org" }] }))).rejects.toThrow(
      "policy store is locked",
    );
    expect(sbx.sandboxes.size).toBe(0);
  });

  it("writes files on stdin through exec, so they stay the creature's own and nothing is staged on the host", async () => {
    const sbx = fakeSbx();
    const substrate = sbxSubstrate({ run: sbx.run, stateDir: await tempDir(), pause: noPause });
    const workshop = await substrate.create(spec());
    await substrate.start(workshop);

    await substrate.files(workshop).write("notes/barn.md", "two doors\n");

    const write = sbx.calls.find((call) => call.input === "two doors\n");
    expect(write?.args.slice(0, 4)).toEqual(["exec", "-i", workshop.handle, "--"]);
    expect(write?.args.at(-1)).toBe("/home/agent/workspace/notes/barn.md");
    expect(sbx.calls.some((call) => call.args[0] === "cp")).toBe(false);
    expect(await substrate.files(workshop).read("/home/agent/workspace/notes/barn.md")).toBe(
      "two doors\n",
    );
  });

  it("says so when brokered credentials would sit in a plain file (RUN-009)", async () => {
    const make = async (secretService: boolean) =>
      sbxSubstrate({
        run: fakeSbx().run,
        stateDir: await tempDir(),
        brokers,
        pause: noPause,
        secretService,
      }).create(spec({ brokers: ["anthropic"] }));

    expect((await make(false)).limitations.join(" ")).toContain("user-readable file (RUN-009)");
    expect((await make(true)).limitations.join(" ")).not.toContain("RUN-009");
  });

  it("finds a Secret Service only where Linux has a session bus", () => {
    expect(hasSecretService("linux", {})).toBe(false);
    expect(
      hasSecretService("linux", { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }),
    ).toBe(true);
    expect(hasSecretService("win32", {})).toBe(true);
    expect(hasSecretService("darwin", {})).toBe(true);
  });
});

describe("the sbx adapter on a machine it has not met", () => {
  it("checks a newer sbx's seal itself, keeps a pass, leaves nothing behind, and names a failed check", async () => {
    const stateDir = await tempDir();
    const sbx = fakeSbx({ version: "0.60.0" });
    const stages: string[] = [];

    const workshop = await sbxSubstrate({ run: sbx.run, stateDir, pause: noPause }).create(
      spec(),
      undefined,
      (stage) => stages.push(stage),
    );
    const checks = sbx.calls.filter((call) => call.args.includes("check")).length;
    await sbxSubstrate({ run: sbx.run, stateDir, pause: noPause }).create(
      spec({ creature: "pim" }),
    );
    const noRoom = fakeSbx({
      version: "0.60.0",
      refuse: (args) =>
        args.includes("create") && args.some((arg) => arg.startsWith("stead-qualify"))
          ? "no room"
          : undefined,
    });

    expect(stages[0]).toBe("qualifying");
    expect([...sbx.sandboxes.keys()].some((name) => name.startsWith("stead-qualify"))).toBe(false);
    expect(sbx.sandboxes.has(workshop.handle)).toBe(true);
    expect(sbx.calls.filter((call) => call.args.includes("check")).length).toBe(checks);
    await expect(
      sbxSubstrate({ run: noRoom.run, stateDir: await tempDir(), pause: noPause }).create(spec()),
    ).rejects.toMatchObject({
      facts: { code: "sbx-selfcheck-failed", check: "create from the kit" },
    });
  });

  it("chooses deny-all when sbx never had a policy, and leaves a chosen one alone", async () => {
    const unset = fakeSbx({ policyUnset: true });
    const chosen = fakeSbx();

    await sbxSubstrate({ run: unset.run, stateDir: await tempDir(), pause: noPause }).create(
      spec(),
    );
    await sbxSubstrate({ run: chosen.run, stateDir: await tempDir(), pause: noPause }).create(
      spec(),
    );

    const inits = (fake: typeof unset) => fake.calls.filter((call) => call.args[1] === "init");
    expect(inits(unset).map((call) => call.args)).toEqual([["policy", "init", "deny-all"]]);
    expect(inits(chosen)).toEqual([]);
  });

  it("shares the workspace it is raised for with .git read-only, and refuses a root, the home or the engine's state", async () => {
    const workspace = await tempDir();
    await mkdir(join(workspace, ".git"));
    const state = join(workspace, "..", "keeper-state");
    const sbx = fakeSbx();
    const substrate = sbxSubstrate({
      run: sbx.run,
      stateDir: await tempDir(),
      pause: noPause,
      shareLimits: { home: "/home/keeper", stateRoots: [state] },
    });
    const refusedFor = async (place: string, home = "/home/keeper") =>
      (
        await sbxSubstrate({
          run: fakeSbx().run,
          stateDir: await tempDir(),
          pause: noPause,
          shareLimits: { home, stateRoots: [state] },
        }).create(spec({ creature: "pim" }), { workspace: place })
      ).unshared?.code;

    const shared = await substrate.create(spec(), { workspace });

    const created = sbx.calls.find((call) => call.args.includes("create"))?.args ?? [];
    const host = workspace.replaceAll("\\", "/");
    expect(shared.workdir).toBe(insidePathOf(workspace));
    expect(created.slice(-2)).toEqual([host, `${host}/.git:${insidePathOf(workspace)}/.git:ro`]);
    expect(await refusedFor(parse(workspace).root)).toBe("share-root");
    expect(await refusedFor(workspace, workspace)).toBe("share-home");
    expect(await refusedFor(join(state, "home"))).toBe("share-state");
  });
});

function spec(extra: Record<string, unknown> = {}) {
  return workshopSpecSchema.parse({ creature: "pip", substrate: "sbx", ...extra });
}

function transcriptRunner(
  steps: readonly TranscriptStep[],
  placeholders: Readonly<Record<string, string>>,
): { run: CliRunner; remaining(): readonly TranscriptStep[] } {
  const queue = [...steps];
  const filled = (text: string) => placeholders[text] ?? text;
  return {
    run: async (invocation) => {
      const step = queue.shift();
      expect(invocation.args).toEqual(step?.args.map(filled));
      if (step?.input !== undefined) expect(invocation.input).toBe(filled(step.input));
      if (step?.env !== undefined) expect(invocation.env).toEqual(step.env);
      return {
        code: step?.exit ?? 1,
        stdout: step?.stdout ?? "",
        stderr: step?.stderr ?? "",
        timedOut: false,
      };
    },
    remaining: () => queue,
  };
}
