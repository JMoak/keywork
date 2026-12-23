import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CapabilityCache,
  InferenceRegistry,
  MockProvider,
  meshKeysFile,
  ReplyWatch,
  refusedWaitMs,
  type UsageLedgerEntry,
} from "@keywork/engine";
import { createKeyworkServer, EventLog } from "@keywork/server";
import { scratchDirs } from "@keywork/shared/testing";
import { describe, expect, it, vi } from "vitest";
import { fakeTailnet } from "../../engine/src/mesh/transport/testing/fake-tailnet.ts";
import { nodePaths } from "./node/paths.ts";
import { servedHost } from "./serve.ts";
import { normalizedUsageOf, planTokensIn, servedNode, spentNanos } from "./serve-node.ts";

const tempDir = scratchDirs("keywork-serve-node-");

describe("a served turn's usage", () => {
  it("keeps a provider's metered cost as the provider's", () => {
    expect(
      normalizedUsageOf({ inputTokens: 100, outputTokens: 10, costUsd: 0.25 }, "anything"),
    ).toMatchObject({ inputUncached: 100, output: 10, cost: 0.25, costSource: "provider" });
  });

  it("prices a known model from the table and says so", () => {
    expect(
      normalizedUsageOf({ inputTokens: 1_000_000, outputTokens: 0 }, "gpt-5-mini"),
    ).toMatchObject({ cost: 0.25, costSource: "price_table" });
  });

  it("leaves an unpriced model's cost unknown, never zero", () => {
    expect(normalizedUsageOf({ inputTokens: 5, outputTokens: 5 }, "local-model")).toMatchObject({
      cost: null,
      costSource: null,
    });
  });

  it("never prices what a plan covered", () => {
    const usage = { inputTokens: 5, outputTokens: 5, costUsd: 0.25, billed: "plan" as const };
    expect(normalizedUsageOf(usage, "gpt-5-mini")).toMatchObject({
      cost: null,
      costSource: null,
      billed: "plan",
    });
  });

  it("carries a cloud reply's time to first token, total time and speed", () => {
    let now = 1_000;
    const watch = new ReplyWatch(undefined, () => now);
    now += 400;
    watch.firstToken();
    now += 2_000;
    const usage = watch.finished({ inputTokens: 100, outputTokens: 50 });

    expect(normalizedUsageOf(usage, "gpt-5-mini")).toMatchObject({
      msTtft: 400,
      msTotal: 2_400,
      tokS: 25,
    });
  });
});

describe("what a creature spent", () => {
  it("adds up known costs and turns unknown the moment one turn is unpriced", () => {
    expect(spentNanos([entryCosting(0.002), entryCosting(0.001)])).toBe(3_000_000);
    expect(spentNanos([entryCosting(0.002), entryCosting(null)])).toBeNull();
    expect(spentNanos([entryCosting(0.002), { ...entryCosting(0), usage: null }])).toBeNull();
    expect(spentNanos([])).toBe(0);
  });

  it("adds up what was paid for and counts what a plan covered beside it, never as a cost of zero", () => {
    const paid = entryCosting(0.002);
    const covered = {
      ...paid,
      usage: normalizedUsageOf(
        { inputTokens: 70, outputTokens: 10, cacheReadInputTokens: 20, billed: "plan" },
        "gpt-5",
      ),
    };
    expect(spentNanos([paid, covered])).toBe(2_000_000);
    expect(spentNanos([covered])).toBeNull();
    expect(planTokensIn([paid, covered, covered])).toBe(200);
  });

  it("survives a restart of the served workspace", async () => {
    const place = { cwd: await tempDir(), userRoot: await tempDir() };
    const first = await servedNode({ ...place, log: new EventLog(), notice: () => undefined });
    first.usage.record({
      usage: { inputTokens: 10, outputTokens: 2, costUsd: 0.004 },
      provider: "mock",
      model: "mock",
      creature: "pip",
      session: "s1",
    });
    await first.usage.flush();
    const today = new Date().toISOString().slice(0, 10);

    const second = await servedNode({ ...place, log: new EventLog(), notice: () => undefined });

    expect(await second.usage.workedOn("pip", today)).toEqual({
      sessions: ["s1"],
      costNanos: 4_000_000,
    });
    expect(await second.usage.workedOn("wren", today)).toEqual({ sessions: [], costNanos: 0 });
  });
});

describe("the served node", () => {
  it("keeps its chores under the workspace beneath the node state root", async () => {
    const place = { cwd: await tempDir(), userRoot: await tempDir() };
    const node = await servedNode({ ...place, log: new EventLog(), notice: () => undefined });

    expect(node.state).toBe(nodePaths(place.userRoot).state);
    expect(node.routines.database.startsWith(join(node.state, "workspaces"))).toBe(true);
    expect(node.routines.database.endsWith(join("routines", "routines.db"))).toBe(true);
  });

  it("serves the house mesh console over the node's keys unless the node config turns the mesh off", async () => {
    const on = await tempDir();
    const served = await servedNode({
      cwd: await tempDir(),
      userRoot: on,
      log: new EventLog(),
      notice: () => undefined,
    });
    expect(served.mesh?.pairing.claimState()).toBe("unclaimed");
    expect(existsSync(meshKeysFile(nodePaths(on).state))).toBe(true);

    const off = await tempDir();
    await mkdir(nodePaths(off).state, { recursive: true });
    await writeFile(nodePaths(off).config, JSON.stringify({ mesh: { enabled: false } }));
    const quiet = await servedNode({
      cwd: await tempDir(),
      userRoot: off,
      log: new EventLog(),
      notice: () => undefined,
    });
    expect(quiet.mesh).toBeUndefined();
    expect(existsSync(meshKeysFile(nodePaths(off).state))).toBe(false);
  });

  it("says why the mesh is not served when the node config cannot be read", async () => {
    const broken = await tempDir();
    await mkdir(nodePaths(broken).state, { recursive: true });
    await writeFile(nodePaths(broken).config, "{ not json");
    const notices: string[] = [];
    const node = await servedNode({
      cwd: await tempDir(),
      userRoot: broken,
      log: new EventLog(),
      notice: (text) => notices.push(text),
    });

    expect(node.mesh).toBeUndefined();
    expect(notices).toEqual([
      expect.stringMatching(/^the mesh is not served: .*is not valid JSON/),
    ]);
  });
});

describe("a served node's model stewardship", () => {
  it("keeps a license acknowledgement in the node state across serves", async () => {
    const place = { cwd: await tempDir(), userRoot: await tempDir() };
    const serve = () => servedNode({ ...place, log: new EventLog(), notice: () => undefined });
    const request = {
      endpoint: "http://127.0.0.1:11434/v1",
      model: "qwen3.8-flash-next",
      license: "qwen-community-1.0",
    };

    const first = await (await serve()).models.acknowledge?.(request);
    const again = await (await serve()).models.acknowledge?.(request);

    expect(first).toMatchObject({ model: request.model, license: request.license });
    expect(again).toEqual(first);
  });
});

describe("what a served engine asks of other machines", () => {
  it("asks nothing beyond this machine at start with no cloud connected, and asks a machine that refused again only after its wait", async () => {
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        asked.push(input instanceof Request ? input.url : String(input));
        throw new TypeError("fetch failed");
      }),
    );
    const cwd = await tempDir();
    await mkdir(join(cwd, ".keywork", "memory"), { recursive: true });
    await writeFile(join(cwd, ".keywork", "workspace.json"), JSON.stringify({ name: "asks" }));
    const local = new MockProvider([]);
    const models = new InferenceRegistry();
    models.register({
      name: "mill",
      protocol: "chat-completions",
      endpoint: "http://127.0.0.1:11434/v1",
      credential: { kind: "none" },
      models: [{ id: "puppet", origin: "declared" }],
      openCatalog: false,
      enabled: true,
    });
    const log = new EventLog();
    try {
      const host = await servedHost({
        cwd,
        sessionDir: await tempDir(),
        userRoot: await tempDir(),
        projectTrusted: true,
        provider: local,
        inference: { bind: (reference) => models.bind(reference), provider: () => local },
        inventory: {
          capabilities: new CapabilityCache(),
          registrations: () => models.all(),
          provider: () => local,
          decider: () => {
            throw new Error("no decider here");
          },
        },
        tailnet: fakeTailnet(),
        permissions: () => "deny",
        checkpoints: "off",
        log,
      });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(asked.filter(leavesThisMachine)).toEqual([]);

      const server = createKeyworkServer({ token: "asks", host, log, version: "test" });
      const look = () =>
        server.fetch(
          new Request("http://keywork.test/mesh/peers", {
            headers: { authorization: "Bearer asks" },
          }),
        );
      const probesOfThePeer = () => asked.filter((url) => url.includes("100.88.77.66")).length;
      await look();
      await look();
      expect(probesOfThePeer()).toBe(1);

      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + refusedWaitMs + 1_000 });
      await look();
      await look();
      expect(probesOfThePeer()).toBe(2);
      await server.close();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

function leavesThisMachine(url: string): boolean {
  return !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
}

function entryCosting(cost: number | null): UsageLedgerEntry {
  return {
    at: "2026-11-05T09:00:00.000Z",
    node: "moak-main",
    provider: "mock",
    model: "mock",
    servedModel: null,
    creature: "pip",
    session: "s1",
    usage: {
      inputUncached: 1,
      cacheRead: 0,
      cacheWrite: [],
      output: 1,
      reasoning: null,
      images: null,
      decisionQuestions: null,
      msTtft: null,
      msTotal: null,
      tokS: null,
      cost,
      costSource: cost === null ? null : "provider",
    },
    flags: [],
  };
}
