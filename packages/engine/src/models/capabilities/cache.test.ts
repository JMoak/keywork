import { describe, expect, it } from "vitest";
import { probeHttp } from "../adapters/http.ts";
import { ollamaAdapter } from "../adapters/ollama/index.ts";
import { CapabilityCache } from "./cache.ts";
import { eligibleClasses, missingFor } from "./eligibility.ts";
import { probeServer } from "./probe.ts";
import { blankRecord, known, withMeasuredDecode } from "./record.ts";
import type { CapabilityRecord, ServerFingerprint } from "./types.ts";

const now = () => new Date("2026-11-05T12:00:00.000Z");
const root = "http://100.101.102.103:11434";
const fingerprint: ServerFingerprint = {
  id: "ollama@0.40.14",
  kind: "ollama",
  version: "0.40.14",
  build: null,
  routes: ["/api/version"],
};

function record(overrides: Partial<CapabilityRecord> = {}): CapabilityRecord {
  return {
    ...blankRecord(root, "qwen3.6:35b-a3b", fingerprint, now().toISOString()),
    ...overrides,
  };
}

const route = { source: "native-route", route: "/api/show" } as const;

describe("CapabilityCache", () => {
  it("does not start a tool check from a description that outlived its server", async () => {
    const cache = new CapabilityCache(now);
    const next = { ...fingerprint, id: "ollama@0.40.15", version: "0.40.15" };
    let requests = 0;
    const result = await probeServer(root, {
      cache,
      models: [record().model],
      behaviour: true,
      adapters: [
        {
          ...ollamaAdapter,
          fingerprint: async () => fingerprint,
          inventory: async () => ({ installed: [], loaded: [] }),
          describe: async () => {
            cache.remember(root, next);
            return record();
          },
        },
      ],
      http: probeHttp({
        fetchFn: async () => {
          requests++;
          return Response.json({}, { status: 429 });
        },
      }),
    });

    expect(requests).toBe(0);
    expect(result.status).toBe("unreachable");
    expect(cache.fingerprintOf(root)).toEqual(next);
  });

  it("rejects a settled tool answer saved after discovery replaced its server", () => {
    const cache = new CapabilityCache(now);
    const answer = record({
      tools: known(true, { source: "behaviour-probe", probe: "tool_calls" }),
    });
    const next = { ...fingerprint, id: "ollama@0.40.15", version: "0.40.15" };
    cache.remember(root, fingerprint);
    cache.remember(root, next);

    expect(() => cache.store(answer)).toThrow("the server changed");
    expect(cache.fingerprintOf(root)).toEqual(next);
    expect(cache.learning().learned).toEqual({});
  });

  it("round-trips through a snapshot with negative capabilities intact", () => {
    const cache = new CapabilityCache(now);
    cache.store(record());
    cache.fieldMemory(root, "qwen3.6:35b-a3b").reject("parallel_tool_calls", 422);
    const restored = CapabilityCache.restore(JSON.parse(JSON.stringify(cache.snapshot())), now);
    expect(restored.kindOf(root)).toBe("ollama");
    expect(restored.record(root, "qwen3.6:35b-a3b")?.rejectedFields).toEqual([
      { field: "parallel_tool_calls", status: 422, learnedAt: "2026-11-05T12:00:00.000Z" },
    ]);
    expect(restored.fieldMemory(root, "qwen3.6:35b-a3b").rejects("parallel_tool_calls")).toBe(true);
  });
});

describe("class eligibility", () => {
  it("never treats unknown tool calls as present, and learns context and decode in use", () => {
    expect(eligibleClasses(record())).toEqual([]);
    expect(missingFor(record(), "loop").map((missing) => missing.capability)).toEqual(["tools"]);
  });

  it("admits loop with tools and no allocated context known short of 64K, whatever its decode", () => {
    const capable = record({ tools: known(true, route) });
    expect(missingFor(capable, "loop")).toEqual([]);
    const short = { ...capable, contextAllocated: known(32_768, route) };
    expect(missingFor(short, "loop").map((missing) => missing.capability)).toEqual([
      "contextAllocated",
    ]);
    const allocated = { ...capable, contextAllocated: known(65_536, route) };
    expect(eligibleClasses(withMeasuredDecode(allocated, 12.5, now().toISOString()))).toEqual([
      "loop",
    ]);
  });

  it("names what a model takes and gives, not its tool calls, when its list says it cannot talk", () => {
    const listed = (input: string[], output: string[]) =>
      record({ modalities: known({ input, output }, route) });
    const missing = (candidate: CapabilityRecord, modelClass: "strong" | "loop") =>
      missingFor(candidate, modelClass).map((gap) => gap.capability);

    expect(missing(listed(["audio"], ["text"]), "strong")).toEqual(["modalities"]);
    expect(missing(listed(["text"], ["image"]), "loop")).toEqual(["modalities"]);
    expect(
      missing(
        { ...listed(["text"], ["embedding"]), contextAllocated: known(512, route) },
        "strong",
      ),
    ).toEqual(["modalities", "contextAllocated"]);
    expect(missing(listed(["text", "image"], ["text"]), "loop")).toEqual(["tools"]);
  });

  it("admits decide on a decision endpoint or on logprobs", () => {
    expect(eligibleClasses(record({ decisionEndpoint: known("/v1/systemone", route) }))).toEqual([
      "decide",
    ]);
    expect(
      eligibleClasses(record({ logprobs: known(true, { source: "server-delta", rule: "S14" }) })),
    ).toEqual(["decide"]);
    expect(eligibleClasses(record({ decisionEndpoint: known(null, route) }))).toEqual([]);
  });
});
