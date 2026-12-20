import { MockProvider } from "@keywork/engine";
import { describe, expect, it } from "vitest";
import { fixtureDocument } from "../contract-fixtures.ts";
import { EventLog } from "../events.ts";
import { memorySessionHost } from "../testing.ts";
import type { RouteHandler } from "./family.ts";
import {
  type ModelsFilter,
  type ModelsPort,
  type ModelsProbeRequest,
  modelFamilyFor,
} from "./models.ts";

const origin = "http://127.0.0.1:4770";

const report = {
  generatedAt: "2026-11-05T12:00:00.000Z",
  nodes: [{ node: "spark-ad4d", servers: [] }],
};

function recordingPort() {
  const lists: ModelsFilter[] = [];
  const probes: ModelsProbeRequest[] = [];
  const port: ModelsPort = {
    list: async (filter) => {
      lists.push(filter);
      return report;
    },
    probe: async (request) => {
      probes.push(request);
      return { root: "http://127.0.0.1:9931", status: "recognized", records: [] };
    },
  };
  return { port, lists, probes };
}

function handlers(port: ModelsPort | undefined) {
  const log = new EventLog();
  return modelFamilyFor(() => port).handlers({
    host: memorySessionHost({ log, provider: new MockProvider([]) }),
    log,
    streams: { add: () => () => undefined },
    describe: fixtureDocument,
  });
}

async function call(
  handler: RouteHandler,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await handler(
    new Request(`${origin}${path}`, {
      method,
      ...(body !== undefined && {
        body: typeof body === "string" ? body : JSON.stringify(body),
        headers: { "content-type": "application/json" },
      }),
    }),
    {},
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe("the models routes", () => {
  it("answer 503 on a host that serves no model inventory", async () => {
    const h = handlers(undefined);
    expect((await call(h.listModels, "GET", "/models")).status).toBe(503);
    expect((await call(h.refreshModels, "POST", "/models/refresh")).status).toBe(503);
    expect(
      (await call(h.probeModels, "POST", "/models/probe", { endpoint: "http://127.0.0.1:11434" }))
        .status,
    ).toBe(503);
  });

  it("list every node, or one with ?node=", async () => {
    const { port, lists } = recordingPort();
    const h = handlers(port);
    expect(await call(h.listModels, "GET", "/models")).toEqual({ status: 200, body: report });
    await call(h.listModels, "GET", "/models?node=spark-ad4d");
    await call(h.listModels, "GET", "/models?node=");
    expect(lists).toEqual([{}, { node: "spark-ad4d" }, {}]);
  });

  it("refuses unsupported refresh and never accepts credentials or configuration", async () => {
    const { port } = recordingPort();
    expect((await call(handlers(port).refreshModels, "POST", "/models/refresh")).status).toBe(503);
    let refreshes = 0;
    port.refresh = async () => {
      refreshes += 1;
      return report;
    };
    for (const body of [{ apiKey: "not-a-real-key" }, {}, "not json"]) {
      expect(
        (await call(handlers(port).refreshModels, "POST", "/models/refresh", body)).status,
      ).toBe(400);
    }
    expect(refreshes).toBe(0);
  });

  it("probe a well-formed endpoint and pass only the fields it names", async () => {
    const { port, probes } = recordingPort();
    const h = handlers(port);
    const answer = await call(h.probeModels, "POST", "/models/probe", {
      endpoint: "http://100.64.0.7:9931/v1",
      model: "qwen3.8-27b",
      behaviour: true,
      refresh: false,
    });
    expect(answer).toEqual({
      status: 200,
      body: { root: "http://127.0.0.1:9931", status: "recognized", records: [] },
    });
    expect(probes).toEqual([
      { endpoint: "http://100.64.0.7:9931/v1", model: "qwen3.8-27b", behaviour: true },
    ]);
  });

  it("connect a provider, answering a refusal with 422 and a malformed body with 400 before the port", async () => {
    const { port } = recordingPort();
    const asked: unknown[] = [];
    port.connect = async (request) => {
      asked.push(request);
      if (request.target === "anthropic")
        return { refused: "verification", error: "anthropic refused the key", field: "key" };
      return request.target === "custom"
        ? { connected: { connection: { name: request.name } } }
        : { refused: "verification", error: "openai refused the key · HTTP 401" };
    };
    const h = handlers(port);

    expect(
      await call(h.connectModel, "POST", "/models/connections", {
        target: "custom",
        name: "spark",
        endpoint: "https://spark.example:8443/v1",
        key: "  sk-not-real  ",
      }),
    ).toEqual({ status: 200, body: { connection: { name: "spark" } } });
    expect(
      await call(h.connectModel, "POST", "/models/connections", { target: "openai", key: "" }),
    ).toEqual({
      status: 422,
      body: { error: "openai refused the key · HTTP 401", refused: "verification" },
    });
    expect(
      await call(h.connectModel, "POST", "/models/connections", { target: "anthropic" }),
    ).toEqual({
      status: 422,
      body: { error: "anthropic refused the key", refused: "verification", field: "key" },
    });
    for (const body of [
      {},
      { target: "" },
      { target: "custom", endpoint: "file:///etc/passwd" },
      { target: "custom", key: 42 },
      { target: "custom", insecureTransport: "yes" },
      "not json",
    ]) {
      expect((await call(h.connectModel, "POST", "/models/connections", body)).status).toBe(400);
    }
    expect(asked).toEqual([
      {
        target: "custom",
        name: "spark",
        endpoint: "https://spark.example:8443/v1",
        key: "sk-not-real",
      },
      { target: "openai" },
      { target: "anthropic" },
    ]);
  });

  it("choose the starting model, answering a change made meanwhile with 409", async () => {
    const { port } = recordingPort();
    port.chooseStarting = async ({ model, previous }) => {
      if (previous === "spark/old")
        return { refused: "changed", error: "changed", configured: "spark/newer" };
      return model === "spark/kokoro-82m"
        ? { refused: "unusable", error: "it cannot hold a conversation." }
        : { model };
    };
    const h = handlers(port);
    const choose = (body: unknown) => call(h.chooseStartingModel, "PUT", "/models/starting", body);

    expect(await choose({ model: "spark/qwen3.8-27b", previous: null })).toEqual({
      status: 200,
      body: { model: "spark/qwen3.8-27b" },
    });
    expect(await choose({ model: "spark/qwen3.8-27b", previous: "spark/old" })).toEqual({
      status: 409,
      body: { error: "changed", configured: "spark/newer" },
    });
    expect((await choose({ model: "spark/kokoro-82m" })).status).toBe(422);
    expect((await choose({ model: "" })).status).toBe(400);
    expect((await choose({ model: "spark/x", previous: 1 })).status).toBe(400);
    expect(
      (
        await call(handlers(recordingPort().port).chooseStartingModel, "PUT", "/models/starting", {
          model: "a/b",
        })
      ).status,
    ).toBe(503);
  });

  it("refuse a malformed probe with 400 and never reach the port", async () => {
    const { port, probes } = recordingPort();
    const h = handlers(port);
    for (const body of [
      {},
      { endpoint: "" },
      { endpoint: "file:///etc/passwd" },
      { endpoint: "not a url" },
      { endpoint: "http://127.0.0.1:11434", model: "" },
      { endpoint: "http://127.0.0.1:11434", behaviour: "yes" },
      { endpoint: "http://127.0.0.1:11434", refresh: 1 },
      "not json",
    ]) {
      expect((await call(h.probeModels, "POST", "/models/probe", body)).status).toBe(400);
    }
    expect(probes).toEqual([]);
  });
});
