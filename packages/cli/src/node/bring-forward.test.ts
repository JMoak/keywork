import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ManagedRuntime, RuntimeRegistry } from "@keywork/engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeClock } from "../../../engine/src/routines/testing.ts";
import { bringForward, type Forward, forwardOutlook } from "./bring-forward.ts";
import { type NodeFile, nodeFileStore } from "./node-file.ts";
import { type NodePaths, nodePaths } from "./paths.ts";
import { copyState, putBack } from "./state-copy.ts";

const clock = new FakeClock(1_000_000);
let root: string;
let paths: NodePaths;
let registry: RuntimeRegistry;
let did: string[];
let old: ManagedRuntime;
let next: ManagedRuntime;

const history = () => join(paths.userState, "home", "history.jsonl");

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "keywork-bring-forward-"));
  paths = nodePaths(root);
  mkdirSync(join(paths.userState, "home"), { recursive: true });
  mkdirSync(paths.state, { recursive: true });
  writeFileSync(history(), "as the old engine left it\n");
  writeFileSync(paths.config, '{"workspaces":[]}\n');
  did = [];
  old = engine("0.16.1", "1.42");
  next = engine("0.21.0", "1.48");
  registry = await RuntimeRegistry.open(paths.registry);
  registry.install(old, { ...exactly(old), id: "stead:a", product: "stead", installedAt: 1 });
  registry.install(old, { ...exactly(old), id: "keywork:b", product: "keywork", installedAt: 1 });
  serving(old, ["home"]);
});

afterEach(() => {
  registry.close();
  rmSync(root, { recursive: true, force: true });
});

describe("bringing the engine forward", () => {
  it("replaces an engine on another contract and keeps what it had saved", async () => {
    const answer = await bringForward(forward());
    expect(answer).toMatchObject({
      kind: "brought-forward",
      from: { version: "0.16.1", contract: "1.42" },
      to: { version: "0.21.0", contract: "1.48" },
      left: [{ product: "keywork", version: "0.16.1" }],
    });
    expect(did).toEqual(["stage", "stop", "activate 0.21.0"]);
    expect(registry.runtime()).toEqual(next);
    expect(registry.consumers().map(({ id }) => id)).toEqual(["stead:a"]);
    expect(readFileSync(history(), "utf8")).toBe("as the old engine left it\n");
    const { copy } = answer as { copy: string };
    expect(readFileSync(join(copy, "state", "home", "history.jsonl"), "utf8")).toBe(
      "as the old engine left it\n",
    );
  });

  it("puts everything back and starts the old engine when the new one does not start", async () => {
    const failing = forward({
      activate: async () => {
        did.push("activate");
        writeFileSync(history(), "half changed\n");
        writeFileSync(join(paths.userState, "new.json"), "{}");
        throw new Error("the service did not start");
      },
    });
    await expect(bringForward(failing)).rejects.toMatchObject({
      code: "went-back",
      message: expect.stringContaining("0.16.1 runs again with everything as it was"),
    });
    expect(did).toEqual(["stage", "stop", "activate", "stop", "start 0.16.1"]);
    expect(readFileSync(history(), "utf8")).toBe("as the old engine left it\n");
    expect(existsSync(join(paths.userState, "new.json"))).toBe(false);
    expect(registry.runtime()).toEqual(old);
    expect(registry.consumers().map(({ id }) => id)).toEqual(["keywork:b", "stead:a"]);
    expect(registry.pendingInstallation()).toBeUndefined();
  });

  it("goes back when a folder the old engine answered for stays silent", async () => {
    let time = clock.now();
    const silent = forward({
      now: () => time,
      activate: async (runtime) => {
        did.push("activate");
        select(runtime);
        serving(runtime, []);
      },
      pause: async (ms) => {
        time += ms;
      },
    });
    await expect(bringForward(silent)).rejects.toMatchObject({
      code: "went-back",
      message: expect.stringContaining("did not open"),
    });
    expect(time - clock.now()).toBeGreaterThanOrEqual(90_000);
    expect(registry.runtime()).toEqual(old);
    expect(did.at(-1)).toBe("start 0.16.1");
  });

  it("changes nothing while a window is open on the engine", async () => {
    registry.attach(
      {
        ...exactly(old),
        id: "window",
        product: "stead",
        workspace: "home",
        pid: 1,
        expiresAt: clock.now() + 10_000,
      },
      clock.now(),
    );
    await expect(bringForward(forward())).rejects.toMatchObject({ code: "active-clients" });
    expect(did).toEqual([]);
    expect(registry.runtime()).toEqual(old);
  });

  it("stops nothing when the new engine cannot be stored", async () => {
    const unfit = forward({ stage: () => Promise.reject(new Error("not the published file")) });
    await expect(bringForward(unfit)).rejects.toThrow("not the published file");
    expect(did).toEqual([]);
  });

  it("starts the old engine again when its state cannot be copied", async () => {
    writeFileSync(paths.backups, "a file where the folder of copies belongs");
    await expect(bringForward(forward())).rejects.toThrow("0.16.1 runs again");
    expect(did).toEqual(["stage", "stop", "start 0.16.1"]);
    expect(registry.consumers()).toHaveLength(2);
  });

  it("installs in the ordinary way when the engine already fits", async () => {
    next = engine("0.16.1", "1.42");
    await bringForward(forward());
    expect(did).toEqual(["install"]);
  });

  it("never takes an engine backwards", async () => {
    next = engine("0.9.0", "1.35");
    await bringForward(forward());
    expect(did).toEqual(["install"]);
  });
});

describe("a newer engine on the same contract", () => {
  beforeEach(() => {
    next = engine("0.16.2", "1.42");
  });

  it("takes over, and a product that speaks the contract stays", async () => {
    speaksTheContract("keywork:b", "keywork");
    const answer = await bringForward(forward());
    expect(answer).toMatchObject({
      kind: "brought-forward",
      from: { version: "0.16.1", contract: "1.42" },
      to: { version: "0.16.2", contract: "1.42" },
      left: [],
    });
    expect(did).toEqual(["stage", "stop", "activate 0.16.2"]);
    expect(registry.runtime()).toEqual(next);
    expect(registry.consumers().map(({ id }) => id)).toEqual(["keywork:b", "stead:a"]);
    expect(readFileSync(history(), "utf8")).toBe("as the old engine left it\n");
    const { copy } = answer as { copy: string };
    expect(readFileSync(join(copy, "state", "home", "history.jsonl"), "utf8")).toBe(
      "as the old engine left it\n",
    );
  });

  it("lets go of a product registered for exactly the old version, and names it", async () => {
    expect(await bringForward(forward())).toMatchObject({
      kind: "brought-forward",
      left: [{ product: "keywork", version: "0.16.1" }],
    });
    expect(registry.consumers().map(({ id }) => id)).toEqual(["stead:a"]);
  });

  it("goes back to the old engine, with its state and its products, when it fails after it was selected", async () => {
    speaksTheContract("keywork:b", "keywork");
    const before = registry.consumers();
    const failing = forward({
      activate: async (runtime) => {
        did.push("activate");
        select(runtime);
        writeFileSync(history(), "half changed\n");
        writeFileSync(join(paths.userState, "new.json"), "{}");
        throw new Error("the service did not start");
      },
    });
    await expect(bringForward(failing)).rejects.toMatchObject({
      code: "went-back",
      message: expect.stringContaining("0.16.1 runs again with everything as it was"),
    });
    expect(did).toEqual(["stage", "stop", "activate", "stop", "start 0.16.1"]);
    expect(readFileSync(history(), "utf8")).toBe("as the old engine left it\n");
    expect(existsSync(join(paths.userState, "new.json"))).toBe(false);
    expect(registry.runtime()).toEqual(old);
    expect(registry.consumers()).toEqual(before);
    expect(registry.pendingInstallation()).toBeUndefined();
  });

  it("goes back when the newer engine stops by itself before its folders answer", async () => {
    const stopping = forward({
      activate: async (runtime) => {
        did.push("activate");
        select(runtime);
        stopped(runtime, "it could not read what the old engine saved");
      },
    });
    await expect(bringForward(stopping)).rejects.toMatchObject({
      code: "went-back",
      message: expect.stringContaining("it could not read what the old engine saved"),
    });
    expect(registry.runtime()).toEqual(old);
    expect(did.at(-1)).toBe("start 0.16.1");
  });

  it("changes nothing while a window is open on the engine", async () => {
    registry.attach(
      {
        ...exactly(old),
        compatibility: "contract",
        id: "window",
        product: "stead",
        workspace: "home",
        pid: 1,
        expiresAt: clock.now() + 10_000,
      },
      clock.now(),
    );
    await expect(bringForward(forward())).rejects.toMatchObject({ code: "active-clients" });
    expect(did).toEqual([]);
    expect(registry.runtime()).toEqual(old);
    expect(existsSync(paths.backups)).toBe(false);
  });

  it("changes nothing while an older console holds a folder open", async () => {
    const held = forward({ consoleOpen: () => true });
    await expect(bringForward(held)).rejects.toMatchObject({
      code: "active-clients",
      message: expect.stringContaining("keywork still has a window on the engine"),
    });
    expect(did).toEqual([]);
    expect(registry.runtime()).toEqual(old);
  });

  it("is said beforehand with both engines on the one contract, and changes nothing", async () => {
    expect(await forwardOutlook(forward())).toEqual({
      kind: "needed",
      from: { version: "0.16.1", contract: "1.42" },
      to: { version: "0.16.2", contract: "1.42" },
      open: [],
      working: [],
      serves: 1,
    });
    expect(did).toEqual([]);
    expect(registry.runtime()).toEqual(old);
    expect(existsSync(paths.backups)).toBe(false);
  });

  it.each(["0.16.1", "0.16.0", "0.9.9"])(
    "never takes over for %s, which is not newer",
    async (version) => {
      next = engine(version, "1.42");
      expect(await forwardOutlook(forward())).toEqual({
        kind: "not-needed",
        runtime: { version: "0.16.1", contract: "1.42" },
      });
      await bringForward(forward());
      expect(did).toEqual(["install"]);
      expect(registry.runtime()).toEqual(old);
      expect(existsSync(paths.backups)).toBe(false);
    },
  );

  it("is not in the way of an engine whose version cannot be put in order, as before", async () => {
    next = engine("0.16.2-local.1", "1.42");
    expect(await forwardOutlook(forward())).toEqual({
      kind: "not-needed",
      runtime: { version: "0.16.1", contract: "1.42" },
    });
    expect(did).toEqual([]);
  });
});

describe("what bringing it forward would mean", () => {
  it("names both engines, who is open and what is at work, and changes nothing", async () => {
    const asked = forward({ working: async () => ["C:/work/tea-shop"], consoleOpen: () => true });
    expect(await forwardOutlook(asked)).toEqual({
      kind: "needed",
      from: { version: "0.16.1", contract: "1.42" },
      to: { version: "0.21.0", contract: "1.48" },
      open: ["keywork"],
      working: ["C:/work/tea-shop"],
      serves: 1,
    });
    expect(did).toEqual([]);
    expect(existsSync(paths.backups)).toBe(false);
  });

  it("is not needed when the engine fits", async () => {
    next = engine("0.16.1", "1.42");
    expect(await forwardOutlook(forward())).toMatchObject({ kind: "not-needed" });
  });
});

describe("the copy", () => {
  it("can be put back when there was nothing to copy yet", async () => {
    for (const each of [join(paths.userState, "home"), paths.nodeFile, paths.config]) {
      rmSync(each, { recursive: true });
    }
    const empty = await copyState(paths, "before-0.21.0");
    writeFileSync(join(paths.userState, "new.json"), "{}");
    await putBack(paths, empty);
    expect(existsSync(join(paths.userState, "new.json"))).toBe(false);
  });

  it("carries a conversation's pictures with its log, into the copy and back", async () => {
    const sessions = join(paths.userState, "sessions", "home");
    const picture = join(sessions, "1-0001-1.pictures", `${"a".repeat(32)}.png`);
    mkdirSync(join(sessions, "1-0001-1.pictures"), { recursive: true });
    writeFileSync(join(sessions, "1-0001-1.jsonl"), "a log that names the picture\n");
    writeFileSync(picture, "png bytes");

    const copy = await copyState(paths, "before-0.21.0");
    rmSync(sessions, { recursive: true });
    await putBack(paths, copy);

    const copied = join(copy.dir, "state", "sessions", "home", "1-0001-1.pictures");
    expect(readFileSync(join(copied, `${"a".repeat(32)}.png`), "utf8")).toBe("png bytes");
    expect(readFileSync(picture, "utf8")).toBe("png bytes");
  });

  it("leaves out the engines, the logs, earlier copies and the databases held open", async () => {
    mkdirSync(paths.runtime, { recursive: true });
    mkdirSync(paths.logs, { recursive: true });
    writeFileSync(join(paths.runtime, "keywork.exe"), "large");
    writeFileSync(paths.nodeLog, "lines");
    const first = await copyState(paths, "before-0.21.0");
    const second = await copyState(paths, "before-0.21.0");
    expect(second.dir).not.toBe(first.dir);
    for (const left of ["runtime", "backups", "node/logs", "node/runtime.sqlite"]) {
      expect(existsSync(join(second.dir, "state", left))).toBe(false);
    }
    expect(existsSync(join(second.dir, "state", "node", "config.json"))).toBe(true);
    expect(existsSync(join(second.dir, "state", "node.json"))).toBe(true);
  });
});

function forward(steps: Partial<Forward["steps"]> = {}): Forward {
  const requirement = { ...exactly(next), compatibility: "contract" as const };
  return {
    registry,
    paths,
    requirement,
    consumer: { ...requirement, id: "stead:a", product: "stead", installedAt: 2 },
    steps: {
      stage: async () => {
        did.push("stage");
        return next;
      },
      stop: async () => {
        did.push("stop");
      },
      activate: async (runtime) => {
        did.push(`activate ${runtime.version}`);
        select(runtime);
        serving(runtime, ["home"]);
      },
      startAgain: async (runtime) => {
        did.push(`start ${runtime.version}`);
      },
      install: async () => {
        did.push("install");
      },
      working: async () => [],
      consoleOpen: () => false,
      now: () => clock.now(),
      pause: async () => undefined,
      ...steps,
    },
  };
}

function select(runtime: ManagedRuntime): void {
  const consumer = {
    ...exactly(runtime),
    id: "stead:a",
    product: "stead" as const,
    installedAt: 2,
  };
  registry.prepareInstallation({ runtime, consumer });
  registry.completeInstallation();
}

function serving(runtime: ManagedRuntime, folders: readonly string[]): void {
  const unit = { state: "running", pid: null, restarts: 0, since: null } as const;
  nodeFileStore(paths.nodeFile).write({
    schema: 1,
    state: "running",
    version: runtime.version,
    contract: runtime.contract,
    pid: null,
    core: unit,
    workspaces: folders.map((identity) => ({
      ...unit,
      cwd: join(root, identity),
      slug: null,
      identity,
      ticket: "",
      url: "http://127.0.0.1:1",
    })),
  } as unknown as NodeFile);
}

function stopped(runtime: ManagedRuntime, reason: string): void {
  nodeFileStore(paths.nodeFile).write({
    schema: 1,
    state: "stopped",
    version: runtime.version,
    contract: runtime.contract,
    pid: null,
    workspaces: [],
    stopped: { at: "2026-12-23T00:00:00.000Z", reason, item: null },
  } as unknown as NodeFile);
}

function speaksTheContract(id: string, product: "keywork" | "stead"): void {
  const consumer = { ...exactly(old), compatibility: "contract" as const, id, product };
  registry.install(old, { ...consumer, installedAt: 1 });
}

function exactly({ version, contract }: ManagedRuntime) {
  return { version, contract };
}

function engine(version: string, contract: string): ManagedRuntime {
  const sha256 = createHash("sha256").update(version).digest("hex");
  return { version, contract, binary: join(root, version), sha256, platform: "win32", arch: "x64" };
}
