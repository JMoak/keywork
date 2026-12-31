import { afterEach, describe, expect, it, vi } from "vitest";
import { toolCheckTokens } from "../adapters/behaviour.ts";
import { type HttpReply, type ProbeHttp, probeHttp } from "../adapters/http.ts";
import { FixtureServer, loadFixture } from "../adapters/testing/fixture-server.ts";
import { CapabilityCache, recognitionMemoryMs } from "./cache.ts";
import { probeServer } from "./probe.ts";
import { knownCapabilities } from "./record.ts";
import { toolCheckRestMs } from "./tool-checks.ts";

const now = () => new Date("2026-11-05T12:00:00.000Z");
const servers: FixtureServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function serve(server: FixtureServer): Promise<string> {
  servers.push(server);
  return server.listen();
}

describe("probeServer", () => {
  it("never marks a capability from /v1/models alone, and keeps an empty record to ask it by", async () => {
    const root = await serve(
      new FixtureServer().route("GET /v1/models", {
        body: {
          object: "list",
          data: [
            { id: "gpt-4o-vision-tools-128k", object: "model" },
            { id: "qwen3.8-27b-instruct-tools", object: "model" },
          ],
        },
      }),
    );
    const cache = new CapabilityCache(now);
    const result = await probeServer(root, { http: probeHttp(), cache, now });
    expect(result).toMatchObject({
      status: "unrecognized",
      root,
      listedOnly: ["gpt-4o-vision-tools-128k", "qwen3.8-27b-instruct-tools"],
    });
    expect(cache.kindOf(root)).toBe("openai-compatible");
    expect(cache.recordsFor(root).map((record) => record.model)).toEqual([
      "gpt-4o-vision-tools-128k",
      "qwen3.8-27b-instruct-tools",
    ]);
    expect(cache.recordsFor(root).flatMap(knownCapabilities)).toEqual([]);
  });

  it("leaves every capability unknown when a recognized server's native routes stay silent", async () => {
    const root = await serve(
      new FixtureServer()
        .route("GET /api/version", { body: { version: "0.40.14" } })
        .route("GET /api/tags", { body: { models: [{ name: "mystery:latest" }] } })
        .route("GET /api/ps", { body: { models: [] } })
        .route("POST /api/show", { status: 500, body: { error: "boom" } })
        .route("GET /v1/models", {
          body: { data: [{ id: "mystery:latest", capabilities: ["tools", "vision"] }] },
        }),
    );
    const result = await probeServer(root, {
      http: probeHttp(),
      cache: new CapabilityCache(now),
      now,
    });
    if (result.status !== "recognized")
      throw new Error(`expected recognized, got ${result.status}`);
    const [record] = result.records;
    expect(record?.tools).toMatchObject({ known: false });
    expect(record?.imageInput).toMatchObject({ known: false });
    expect(knownCapabilities(record ?? fail())).toEqual([
      "protocols",
      "toolChoice",
      "logprobs",
      "usageInStream",
      "prefixCacheReport",
    ]);
  });

  it("probes a recognized server once and serves the cache until the fingerprint changes", async () => {
    const server = new FixtureServer(loadFixture("ollama-0.40.14"));
    const root = await serve(server);
    const cache = new CapabilityCache(now);
    const first = await probeServer(root, { http: probeHttp(), cache, now });
    expect(first.status).toBe("recognized");
    expect(cache.kindOf(root)).toBe("ollama");
    expect(server.requestsTo("POST /api/show")).toHaveLength(2);

    await probeServer(root, { http: probeHttp(), cache, now });
    expect(server.requestsTo("POST /api/show")).toHaveLength(2);

    cache.fieldMemory(root, "qwen3.8:27b").reject("reasoning_effort", 400);
    expect(cache.record(root, "qwen3.8:27b")?.rejectedFields).toEqual([
      { field: "reasoning_effort", status: 400, learnedAt: "2026-11-05T12:00:00.000Z" },
    ]);

    server.route("GET /api/version", { body: { version: "0.40.15" } });
    const upgraded = await probeServer(root, { http: probeHttp(), cache, now });
    expect(upgraded.status === "recognized" && upgraded.fingerprint.id).toBe("ollama@0.40.15");
    expect(server.requestsTo("POST /api/show")).toHaveLength(4);
    expect(cache.record(root, "qwen3.8:27b")?.rejectedFields).toEqual([]);
    expect(cache.fieldMemory(root, "qwen3.8:27b").rejects("reasoning_effort")).toBe(false);
  });

  it("runs the tool-call behaviour probe only when asked", async () => {
    const server = new FixtureServer(loadFixture("llama-server-b12122"));
    const root = await serve(server);
    const cache = new CapabilityCache(now);
    const quiet = await probeServer(root, {
      http: probeHttp(),
      cache,
      now,
      models: ["qwen3.8-27b"],
    });
    expect(quiet.status === "recognized" && quiet.records[0]?.tools.known).toBe(false);
    expect(server.requestsTo("POST /v1/chat/completions")).toHaveLength(0);

    const probed = await probeServer(root, {
      http: probeHttp(),
      cache,
      now,
      models: ["qwen3.8-27b"],
      behaviour: true,
    });
    expect(probed.status === "recognized" && probed.records[0]?.tools).toMatchObject({
      known: true,
      value: true,
    });
    expect(server.requestsTo("POST /v1/chat/completions")).toHaveLength(1);
  });

  it("asks a server known only by its list for its list alone while it is remembered", async () => {
    const server = new FixtureServer().route("GET /v1/models", {
      body: { data: [{ id: "qwen3.8-27b" }] },
    });
    const root = await serve(server);
    let at = Date.parse("2026-12-17T15:12:30.000Z");
    const clock = () => new Date(at);
    const cache = new CapabilityCache(clock);
    const asked = async () => {
      const before = server.seen.length;
      const result = await probeServer(root, {
        http: probeHttp(),
        cache,
        now: clock,
        refresh: true,
      });
      return { status: result.status, requests: server.seen.length - before };
    };

    const first = await asked();
    expect(first.status).toBe("unrecognized");
    expect(first.requests).toBeGreaterThan(1);
    expect(await asked()).toEqual({ status: "unrecognized", requests: 1 });
    at += recognitionMemoryMs;
    expect(await asked()).toEqual(first);

    await server.close();
    expect((await asked()).status).toBe("unreachable");
  });

  it("recognizes a server it has no adapter for by its native route, with no records", async () => {
    const root = await serve(
      new FixtureServer().route("GET /version", { body: { version: "0.32.0" } }),
    );
    const result = await probeServer(root, {
      http: probeHttp(),
      cache: new CapabilityCache(now),
      now,
    });
    expect(result).toMatchObject({
      status: "recognized",
      fingerprint: { id: "vllm@0.32.0", kind: "vllm", routes: ["/version"] },
      inventory: null,
      records: [],
    });
  });
});

const pingCall = {
  id: "call-1",
  type: "function",
  function: { name: "keywork_probe_ping", arguments: "{}" },
};

describe("the tool-call check", () => {
  const ping = { tool_calls: [pingCall] };
  const words = { content: "I will call the tool" };
  const partial = { ...pingCall, function: { ...pingCall.function, arguments: "{" } };
  const unrelated = { ...pingCall, function: { name: "other" } };

  it.each([
    ["a busy server", json({ error: "busy" }, 429)],
    ["a truncated tool call", completion("length", { tool_calls: [partial] })],
    ["a complete-looking call at the output limit", completion("length", ping)],
    ["a cancelled answer", completion("cancelled", words)],
    ["a filtered answer", completion("content_filter", words)],
    ["an unknown finish reason", completion("unexpected", ping)],
    ["a pending finish reason", completion(null, words)],
    ["a malformed finish reason", completion(42, ping)],
    ["an error beside an answer", json({ error: "busy", choices: [{ message: words }] })],
    ["a missing call", completion("tool_calls", words)],
    ["a malformed call beside words", completion("stop", { ...words, tool_calls: {} })],
    ["an unnamed call", completion("tool_calls", { tool_calls: [{}] })],
    ["a malformed call id", completion("tool_calls", { tool_calls: [{ ...pingCall, id: 3 }] })],
    [
      "a different call type",
      completion("stop", { tool_calls: [{ ...pingCall, type: "custom" }] }),
    ],
    ["a different tool", completion("tool_calls", { tool_calls: [unrelated] })],
    ["an incomplete batch", completion("tool_calls", { tool_calls: [pingCall, partial] })],
  ] as const)("learns nothing from %s and can recover on the next check", async (_, reply) => {
    let at = now().getTime();
    const clock = () => new Date(at);
    const cache = new CapabilityCache(clock);
    const post = vi
      .fn<ProbeHttp["post"]>()
      .mockResolvedValueOnce(reply)
      .mockResolvedValue(completion("stop", ping));
    const http = listedWith(post);
    const root = "http://localhost:8080";
    const ask = () => probeServer(root, { http, cache, now: clock, behaviour: true });
    await ask();
    expect(cache.record(root, "small")?.tools).toMatchObject({
      known: false,
      reason: expect.stringContaining("it is asked again shortly"),
    });
    expect(cache.learning().learned).toEqual({});
    at += toolCheckRestMs - 1;
    await ask();
    expect(post).toHaveBeenCalledTimes(1);
    at += 1;
    await ask();
    expect(post).toHaveBeenCalledTimes(2);
    expect(cache.record(root, "small")?.tools).toMatchObject({ known: true, value: true });
  });

  it.each([
    ["a completed call", completion("function_call", ping), true],
    ["a complete answer in words", completion("stop", words), false],
    ["an explicit refusal", json({ error: "tools unsupported" }, 422), false],
  ] as const)("keeps %s through an interrupted recheck and restart", async (_, initial, value) => {
    const post = vi
      .fn<ProbeHttp["post"]>()
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(completion("error", value ? words : ping));
    const root = "http://localhost:8080";
    const http = listedWith(post);
    const cache = new CapabilityCache(now);
    await probeServer(root, { http, cache, now, behaviour: true });
    const fresh = await probeServer(root, { http, cache, now, behaviour: true, refresh: true });
    expect(post).toHaveBeenCalledTimes(2);
    expect(fresh).toMatchObject({ records: [{ tools: { known: false } }] });
    expect(cache.record(root, "small")?.tools).toMatchObject({ known: true, value });
    const resumed = new CapabilityCache(now);
    resumed.absorb(cache.learning());
    await probeServer(root, { http, cache: resumed, now });
    expect(resumed.record(root, "small")?.tools).toMatchObject({ known: true, value });
  });

  it("reports a declined recheck separately from an earlier ping and accepts the next answer", async () => {
    const post = vi
      .fn<ProbeHttp["post"]>()
      .mockResolvedValueOnce(completion("tool_calls", ping))
      .mockResolvedValueOnce(json({ error: "forbidden" }, 403))
      .mockResolvedValueOnce(completion("stop", words));
    const root = "http://localhost:8080";
    const cache = new CapabilityCache(now);
    const options = { http: listedWith(post), cache, now, behaviour: true, refresh: true };
    const ask = () => probeServer(root, options);

    expect(await ask()).toMatchObject({ records: [{ tools: { known: true, value: true } }] });
    expect(await ask()).toMatchObject({
      records: [{ tools: { known: false, reason: expect.stringContaining("403") } }],
    });
    expect(cache.record(root, "small")?.tools).toMatchObject({ known: true, value: true });
    expect(await ask()).toMatchObject({ records: [{ tools: { known: true, value: false } }] });
    expect(cache.record(root, "small")?.tools).toMatchObject({ known: true, value: false });
    expect(post).toHaveBeenCalledTimes(3);
  });

  it("holds nothing against a model that was still thinking when the check ran out of room, and asks it again after a rest", async () => {
    const server = new FixtureServer()
      .route("GET /v1/models", { body: { data: [{ id: "thinker" }] } })
      .route(
        "POST /v1/chat/completions",
        {
          once: true,
          body: {
            choices: [
              {
                message: { role: "assistant", content: null, reasoning: "The user asks me to" },
                finish_reason: "length",
              },
            ],
          },
        },
        {
          body: { choices: [{ message: { tool_calls: [pingCall] }, finish_reason: "tool_calls" }] },
        },
      );
    const root = await serve(server);
    let at = Date.parse("2026-11-30T06:00:00.000Z");
    const clock = () => new Date(at);
    const cache = new CapabilityCache(clock);
    const ask = () =>
      probeServer(root, {
        http: probeHttp(),
        cache,
        now: clock,
        models: ["thinker"],
        behaviour: true,
      });

    const first = await ask();
    expect(first.status).toBe("unrecognized");
    expect(cache.record(root, "thinker")?.tools).toEqual({
      known: false,
      reason:
        "has not answered yet whether it can use tools (the check reached its output limit; it is asked again shortly)",
    });
    expect(Object.values(cache.learning().learned)).toEqual([]);
    expect(server.requestsTo("POST /v1/chat/completions")[0]?.body).toMatchObject({
      max_tokens: toolCheckTokens,
    });

    await ask();
    expect(server.requestsTo("POST /v1/chat/completions")).toHaveLength(1);

    at += toolCheckRestMs;
    await ask();
    expect(server.requestsTo("POST /v1/chat/completions")).toHaveLength(2);
    expect(cache.record(root, "thinker")?.tools).toMatchObject({ known: true, value: true });
  });

  it("says a model is being asked while its check runs, and asks once however many wait for it", async () => {
    const answer = Promise.withResolvers<HttpReply>();
    const posts: unknown[] = [];
    const http: ProbeHttp = {
      get: async (url) =>
        new URL(url).pathname === "/v1/models" ? json({ data: [{ id: "slow" }] }) : json({}, 404),
      post: async (_url, body) => {
        posts.push(body);
        return answer.promise;
      },
    };
    const cache = new CapabilityCache(now);
    const root = "http://spark-ad4d.tail1234.ts.net:8443";
    const ask = () => probeServer(root, { http, cache, now, models: ["slow"], behaviour: true });

    const asked = [ask(), ask()];
    await vi.waitFor(() =>
      expect(cache.record(root, "slow")?.tools).toEqual({
        known: false,
        reason: "is being asked whether it can use tools",
      }),
    );
    answer.resolve(json({ choices: [{ message: { content: "I cannot call tools." } }] }));
    await Promise.all(asked);

    expect(posts).toHaveLength(1);
    expect(cache.record(root, "slow")?.tools).toMatchObject({ known: true, value: false });
  });
});

function listedWith(post: ProbeHttp["post"]): ProbeHttp {
  return {
    get: async (url) =>
      new URL(url).pathname === "/v1/models" ? json({ data: [{ id: "small" }] }) : json({}, 404),
    post,
  };
}

function completion(finish_reason: unknown, message: unknown): HttpReply {
  return json({ choices: [{ finish_reason, message }] });
}

function json(body: unknown, status = 200): HttpReply {
  return { status, ok: status < 400, body, text: JSON.stringify(body) };
}

function fail(): never {
  throw new Error("expected a record");
}
