import { afterEach, describe, expect, it } from "vitest";
import { type NodeManifest, parseManifest } from "../../mesh/discovery/manifest.ts";
import { probeHttp } from "../adapters/http.ts";
import { FixtureServer, loadFixture } from "../adapters/testing/fixture-server.ts";
import { CapabilityCache } from "../capabilities/cache.ts";
import { BreakerBoard } from "../health/breaker.ts";
import {
  advertiseLocalServers,
  type DiscoveredServer,
  ModelInventory,
  mergeDiscovered,
  rootOf,
  scanHost,
  serversFromManifest,
} from "./index.ts";

const now = () => new Date("2026-11-05T12:00:00.000Z");
const servers: FixtureServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function started(server: FixtureServer): Promise<FixtureServer> {
  servers.push(server);
  await server.listen();
  return server;
}

function manifestWith(modelServers: NodeManifest["modelServers"]): NodeManifest {
  const manifest = parseManifest({
    manifest: 1,
    product: { name: "keywork", version: "0.0.1" },
    machine: {
      name: "spark-ad4d",
      os: "linux",
      arch: "arm64",
      stableId: null,
      addresses: ["100.64.0.7"],
    },
    roles: ["host"],
    workshop: { substrates: [] },
    gpus: [],
    modelServers,
    capabilities: [],
    generatedAt: "2026-11-05T12:00:00.000Z",
  });
  if (manifest === null) throw new Error("the manifest fixture no longer matches E3a's schema");
  return manifest;
}

describe("discovery by port probing", () => {
  it("fingerprints each hit by its native route before trusting it", async () => {
    const ollama = await started(new FixtureServer(loadFixture("ollama-0.40.14")));
    const llama = await started(new FixtureServer(loadFixture("llama-server-b12122")));
    const lister = await started(
      new FixtureServer().route("GET /v1/models", { body: { data: [{ id: "anything" }] } }),
    );
    const locked = await started(
      new FixtureServer().route("GET /v1/models", { status: 401, body: {} }),
    );
    const found = await scanHost("moak-main", "127.0.0.1", {
      http: probeHttp(),
      now,
      ports: [
        { port: ollama.port, kinds: ["ollama"] },
        { port: llama.port, kinds: ["llama-server"] },
        { port: lister.port, kinds: ["llama-swap"] },
        { port: locked.port, kinds: ["lm-studio"] },
        { port: 1, kinds: ["vllm"] },
      ],
    });
    expect(found.map((server) => [server.kind, server.auth, server.source])).toEqual([
      ["ollama", "none", "probed"],
      ["llama-server", "none", "probed"],
      ["openai-compatible", "none", "probed"],
      ["openai-compatible", "key", "probed"],
    ]);
  });

  it("advertises complete local inventories even when other ports are busy", async () => {
    const ollama = await started(new FixtureServer(loadFixture("ollama-0.40.14")));
    const partial = await started(
      new FixtureServer(loadFixture("ollama-0.40.14")).route("GET /api/tags", { status: 503 }),
    );
    const busy = await started(
      new FixtureServer(loadFixture("llama-server-b12122")).route("GET /props", { status: 429 }),
    );
    const adverts = await advertiseLocalServers({
      http: probeHttp(),
      now,
      ports: [
        { port: ollama.port, kinds: ["ollama"] },
        { port: partial.port, kinds: ["ollama"] },
        { port: busy.port, kinds: ["llama-server"] },
      ],
    });
    expect(adverts).toEqual([
      {
        kind: "ollama",
        port: ollama.port,
        auth: "none",
        installed: ["qwen3.8:27b", "nimble:latest"],
        loaded: ["qwen3.8:27b"],
      },
    ]);
    expect(manifestWith(adverts).modelServers).toEqual(adverts);
  });
});

describe("discovery from manifests", () => {
  it("prefers advertised servers over probed ones at the same root", () => {
    const manifest = manifestWith([
      { kind: "llama-server", port: 9931, auth: "key", installed: ["a"], loaded: [] },
      { kind: "something-new", port: 7777, auth: "none", installed: [], loaded: [] },
    ]);
    const advertised = serversFromManifest("spark-ad4d", "100.64.0.7", manifest);
    expect(advertised.map((server) => [server.root, server.kind, server.auth])).toEqual([
      ["http://100.64.0.7:9931", "llama-server", "key"],
      ["http://100.64.0.7:7777", "openai-compatible", "none"],
    ]);
    const [first] = advertised;
    if (first === undefined) throw new Error("expected an advertised server");
    const probed: DiscoveredServer[] = [
      { ...first, source: "probed", auth: "none", advertised: null },
      {
        node: "spark-ad4d",
        root: "http://100.64.0.7:11434",
        port: 11434,
        kind: "ollama",
        source: "probed",
        auth: "none",
        advertised: null,
      },
    ];
    const merged = mergeDiscovered(advertised, probed);
    expect(merged.map((server) => [server.root, server.source])).toEqual([
      ["http://100.64.0.7:9931", "advertised"],
      ["http://100.64.0.7:7777", "advertised"],
      ["http://100.64.0.7:11434", "probed"],
    ]);
  });

  it("brackets IPv6 tailnet addresses in roots", () => {
    expect(rootOf("fd7a:115c:a1e0::7", 11434)).toBe("http://[fd7a:115c:a1e0::7]:11434");
  });
});

describe("ModelInventory", () => {
  it("does not let a late tool check replace the server now at that address", async () => {
    const endpoint = "http://localhost:8080";
    const model = "small";
    const cache = new CapabilityCache(now);
    const previous = pendingCheck("0.32.0");
    const replacement = pendingCheck("0.33.0");
    let server = previous;
    let busy = false;
    const inventory = new ModelInventory({
      cache,
      now,
      nodes: async () => [],
      http: probeHttp({
        fetchFn: async (url, init) => {
          if (init?.method === "POST") {
            server.checking.resolve();
            return server.answer.promise;
          }
          if (url === `${endpoint}/version`) return Response.json({ version: server.version });
          if (url === `${endpoint}/v1/models`) {
            return Response.json({ data: [{ id: model }] }, { status: busy ? 429 : 200 });
          }
          return Response.json({}, { status: 404 });
        },
      }),
    });

    const old = inventory.probe({ endpoint, model, behaviour: true });
    await previous.checking.promise;
    busy = true;
    expect(await inventory.probe({ endpoint })).toMatchObject({ health: { state: "saturated" } });
    busy = false;
    server = replacement;
    await inventory.probe({ endpoint });
    expect(cache.toolChecks.isAsking(endpoint, model)).toBe(false);
    const current = inventory.probe({ endpoint, model, behaviour: true });
    await replacement.checking.promise;

    previous.answer.resolve(Response.json({ choices: [{ message: { content: "No tool." } }] }));
    expect(await old).toMatchObject({ status: "unreachable", records: [] });
    expect(cache.fingerprintOf(endpoint)?.id).toBe("vllm@0.33.0");
    expect(cache.toolChecks.isAsking(endpoint, model)).toBe(true);
    expect(cache.record(endpoint, model)?.tools.known).toBe(false);
    expect(cache.learning().learned).toEqual({});

    const ping = { type: "function", function: { name: "keywork_probe_ping", arguments: "{}" } };
    replacement.answer.resolve(Response.json({ choices: [{ message: { tool_calls: [ping] } }] }));
    await current;
    expect(cache.record(endpoint, model)?.tools).toMatchObject({ known: true, value: true });
  });

  it("keeps learned tool calls across a busy fingerprint read and retires them on a real replacement", async () => {
    const server = await started(
      new FixtureServer(loadFixture("llama-server-b12122")).route("GET /models", { status: 404 }),
    );
    const { cache, inventory, root, listed } = connectedTo(server);
    const model = "qwen3.8-27b";
    await inventory.probe({ endpoint: root, model, behaviour: true });
    const learned = cache.learning();
    expect(cache.record(root, model)?.tools).toMatchObject({ known: true, value: true });

    server.route("GET /props", { once: true, status: 429 });
    expect(await listed()).toMatchObject({
      fingerprint: "llama-server@b12122",
      health: { state: "saturated", resident: null },
      models: [],
    });
    expect(cache.learning()).toEqual(learned);
    expect(await listed()).toMatchObject({
      fingerprint: "llama-server@b12122",
      health: { state: "up" },
      models: expect.arrayContaining([
        expect.objectContaining({ id: model, classes: expect.arrayContaining(["strong"]) }),
      ]),
    });

    server.route("GET /props", { status: 404 });
    expect(await listed()).toMatchObject({ kind: "openai-compatible", health: { state: "up" } });
    expect(cache.record(root, model)?.tools.known).toBe(false);
    expect(cache.learning().learned).toEqual({});
    expect(server.requestsTo("POST /v1/chat/completions")).toHaveLength(1);
  });

  it("distinguishes an unavailable model list from an empty one without retrying or calling a model", async () => {
    const server = await started(
      new FixtureServer().route(
        "GET /v1/models",
        { once: true, body: { data: [{ id: "small" }] } },
        { once: true, status: 429, body: { data: [{ id: "misleading" }] } },
        { once: true, status: 503 },
        { once: true, status: 502 },
        { body: { data: [] } },
      ),
    );
    const { inventory, root, listed } = connectedTo(server);
    expect(await listed()).toMatchObject({ models: [{ id: "small" }] });
    expect(await listed()).toMatchObject({ health: { state: "saturated" }, models: [] });
    expect(
      await inventory.probe({ endpoint: root, model: "small", behaviour: true }),
    ).toMatchObject({
      status: "unreachable",
      health: { state: "saturated", detail: expect.stringContaining("503") },
      records: [],
      listedOnly: [],
    });
    expect(await listed()).toMatchObject({ health: { state: "down" }, models: [] });
    expect(await listed()).toMatchObject({ health: { state: "up" }, models: [] });
    expect(server.requestsTo("GET /v1/models")).toHaveLength(5);
    expect(server.requestsTo("POST /v1/chat/completions")).toEqual([]);
  });

  it("lists loaded, installed, eligible classes, license and cost per node", async () => {
    const ollama = await started(new FixtureServer(loadFixture("ollama-0.40.14")));
    const inventory = new ModelInventory({
      cache: new CapabilityCache(now),
      now,
      nodes: async () => [
        {
          node: "moak-main",
          address: "127.0.0.1",
          manifest: manifestWith([
            {
              kind: "ollama",
              port: ollama.port,
              auth: "none",
              installed: ["qwen3.8:27b", "nimble:latest"],
              loaded: ["qwen3.8:27b"],
            },
          ]),
        },
      ],
    });
    const report = await inventory.list();
    expect(report.generatedAt).toBe("2026-11-05T12:00:00.000Z");
    const [server] = report.nodes[0]?.servers ?? [];
    expect(server).toMatchObject({
      kind: "ollama",
      source: "advertised",
      fingerprint: "ollama@0.40.14",
      health: { state: "up" },
    });
    expect(server?.models).toEqual([
      {
        id: "qwen3.8:27b",
        installed: true,
        loaded: true,
        contextAllocated: 32768,
        decodeTokensPerSecond: null,
        health: expect.objectContaining({ state: "up", resident: true }),
        classes: ["vision"],
        ineligible: [
          { class: "strong", missing: ["contextAllocated"] },
          { class: "loop", missing: ["contextAllocated"] },
          { class: "decide", missing: ["decisionEndpoint"] },
        ],
        license: "apache-2.0",
        licenseAcknowledgement: "not-required",
        cost: { source: "local_estimate", usdPerMillionInput: 0, usdPerMillionOutput: 0 },
      },
      expect.objectContaining({
        id: "nimble:latest",
        loaded: false,
        classes: ["decide"],
        licenseAcknowledgement: "unknown",
        health: expect.objectContaining({ resident: false }),
      }),
    ]);
  });

  it("shows an advertised server it cannot reach as down with its advertised models", async () => {
    const gone = new FixtureServer();
    const port = (await started(gone)).port;
    await gone.close();
    servers.splice(servers.indexOf(gone), 1);
    const inventory = new ModelInventory({
      cache: new CapabilityCache(now),
      now,
      http: probeHttp({ timeoutMs: 1000 }),
      nodes: async () => [
        {
          node: "spark-ad4d",
          address: "127.0.0.1",
          manifest: manifestWith([
            { kind: "llama-server", port, auth: "none", installed: ["gpt-oss-120b"], loaded: [] },
          ]),
        },
      ],
    });
    const [server] = (await inventory.list({ node: "spark-ad4d" })).nodes[0]?.servers ?? [];
    expect(server?.health.state).toBe("down");
    expect(server?.models).toMatchObject([
      { id: "gpt-oss-120b", installed: true, loaded: false, classes: [] },
    ]);
    expect(server?.models[0]?.ineligible[0]).toEqual({
      class: "strong",
      missing: ["capability record"],
    });
  });

  it("reads a connected server that says it is vLLM by its model list, with the list's context length and the tool check", async () => {
    const vllm = await started(
      new FixtureServer()
        .route("GET /version", { body: { version: "0.24.0" } })
        .route("GET /v1/models", {
          body: { data: [{ id: "qwen3.8-27b", owned_by: "vllm", max_model_len: 262_144 }] },
        })
        .route("POST /v1/chat/completions", {
          body: {
            choices: [
              {
                message: {
                  tool_calls: [
                    { id: "c1", type: "function", function: { name: "keywork_probe_ping" } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
        }),
    );
    const root = `http://127.0.0.1:${vllm.port}`;
    const inventory = new ModelInventory({
      cache: new CapabilityCache(now),
      now,
      nodes: async () => [],
      connections: async () => [{ name: "spark", node: "spark-ad4d", root, auth: "none" }],
    });

    await inventory.probe({ endpoint: root, model: "qwen3.8-27b", behaviour: true });
    const [server] = (await inventory.list()).nodes[0]?.servers ?? [];

    expect(server).toMatchObject({ kind: "vllm", fingerprint: "vllm@0.24.0", connection: "spark" });
    expect(server?.models).toMatchObject([
      { id: "qwen3.8-27b", contextAllocated: 262_144, classes: ["strong", "loop"] },
    ]);
  });

  it("says what a listed model takes and gives as what it misses, and asks tools only of one that talks", async () => {
    const listed = (id: string, input: string[], output: string[]) => ({
      id,
      architecture: { input_modalities: input, output_modalities: output },
    });
    const spark = await started(
      new FixtureServer()
        .route("GET /v1/models", {
          body: {
            data: [
              listed("qwen3.8-27b", ["text"], ["text"]),
              { ...listed("mxbai-embed-large-v1", ["text"], ["embedding"]), context_length: 512 },
              listed("realvisxl", ["text"], ["image"]),
              listed("kokoro-82m", ["text"], ["audio"]),
              listed("whisper-tiny.en", ["audio"], ["text"]),
            ],
          },
        })
        .route("POST /v1/chat/completions", {
          body: {
            choices: [
              {
                message: {
                  tool_calls: [
                    { id: "c1", type: "function", function: { name: "keywork_probe_ping" } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
        }),
    );
    const root = `http://127.0.0.1:${spark.port}`;
    const inventory = new ModelInventory({
      cache: new CapabilityCache(now),
      now,
      nodes: async () => [],
      connections: async () => [{ name: "spark", node: "spark-ad4d", root, auth: "none" }],
    });

    await inventory.probe({ endpoint: root, behaviour: true });
    const models = (await inventory.list()).nodes[0]?.servers[0]?.models ?? [];
    const missing = (id: string) =>
      models
        .find((model) => model.id === id)
        ?.ineligible.filter((gap) => gap.class === "strong" || gap.class === "loop")
        .map((gap) => gap.missing);

    expect(missing("realvisxl")).toEqual([["modalities"], ["modalities"]]);
    expect(missing("kokoro-82m")).toEqual([["modalities"], ["modalities"]]);
    expect(missing("whisper-tiny.en")).toEqual([["modalities"], ["modalities"]]);
    expect(missing("mxbai-embed-large-v1")).toEqual([
      ["modalities", "contextAllocated"],
      ["modalities", "contextAllocated"],
    ]);
    expect(models.find((model) => model.id === "qwen3.8-27b")?.classes).toEqual(["strong", "loop"]);
    expect(spark.requestsTo("POST /v1/chat/completions")).toHaveLength(1);
  });

  it("marks a model down while its breaker is open", async () => {
    const ollama = await started(new FixtureServer(loadFixture("ollama-0.40.14")));
    const breakers = new BreakerBoard({ failureThreshold: 1 });
    breakers.for("moak-main", "qwen3.8:27b").failed("failure");
    const inventory = new ModelInventory({
      cache: new CapabilityCache(now),
      now,
      breakers,
      nodes: async () => [
        {
          node: "moak-main",
          address: "127.0.0.1",
          scan: false,
          manifest: manifestWith([
            { kind: "ollama", port: ollama.port, auth: "none", installed: [], loaded: [] },
          ]),
        },
      ],
    });
    const [server] = (await inventory.list()).nodes[0]?.servers ?? [];
    expect(server?.models.find((model) => model.id === "qwen3.8:27b")?.health.state).toBe("down");
  });
});

function pendingCheck(version: string) {
  return {
    version,
    checking: Promise.withResolvers<void>(),
    answer: Promise.withResolvers<Response>(),
  };
}

function connectedTo(server: FixtureServer) {
  const root = `http://127.0.0.1:${server.port}`;
  const cache = new CapabilityCache(now);
  const inventory = new ModelInventory({
    cache,
    now,
    nodes: async () => [],
    connections: async () => [{ name: "local", root, node: "self", auth: "none" }],
  });
  const listed = async () => (await inventory.list()).nodes[0]?.servers[0];
  return { root, inventory, cache, listed };
}
