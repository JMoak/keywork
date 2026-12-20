import type { FetchLike } from "@keywork/engine";
import type { ModelsPort } from "@keywork/server";
import { scratchDirs } from "@keywork/shared/testing";
import { describe, expect, it } from "vitest";
import { type CredentialMap, readCredentials } from "./auth-store.ts";
import { connectionsPort } from "./inference/connections.ts";
import { readObservations } from "./inference/observations.ts";
import { composeInference } from "./inference/runtime.ts";
import { connectingModels } from "./serve-connect.ts";
import { cannotTalkWords, firstModelSetupFor } from "./setup-model.ts";
import { readUserConfig } from "./user-config.ts";

const scratch = scratchDirs("keywork-serve-connect-");

const key = "sk-spark-not-a-real-key";

const listed = (id: string, input: string[], output: string[]) => ({
  id,
  architecture: { input_modalities: input, output_modalities: output },
});

const sparkList = [
  listed("qwen3.8-27b", ["text"], ["text"]),
  listed("mxbai-embed-large-v1", ["text"], ["embedding"]),
  listed("realvisxl", ["text"], ["image"]),
  listed("kokoro-82m", ["text"], ["audio"]),
  listed("whisper-tiny.en", ["audio"], ["text"]),
];

async function servedConnecting(fetchFn: FetchLike) {
  const dir = await scratch();
  const load = async () => {
    const config = await readUserConfig(dir);
    const observations = await readObservations(dir);
    const credentials: CredentialMap = await readCredentials(dir);
    const runtime = composeInference({ config, observations, env: {}, credentials });
    return { config, observations, credentials, runtime };
  };
  let state = await load();
  const reload = async () => {
    state = await load();
  };
  const connections = connectionsPort({
    env: {},
    userDir: dir,
    config: () => state.config,
    credentials: () => state.credentials,
    observations: () => state.observations,
    fetchFn,
    now: () => new Date("2026-12-17T15:12:26.853Z"),
    changed: reload,
  });
  const refreshes: number[] = [];
  const inventory: ModelsPort = {
    list: async () => ({ nodes: [] }),
    refresh: async () => {
      refreshes.push(refreshes.length);
      return { nodes: [] };
    },
    probe: async () => ({}),
  };
  const firstModel = firstModelSetupFor({ current: () => state, reload }, dir);
  return { models: connectingModels(inventory, { connections, firstModel }), dir, refreshes };
}

function sparkAnswering(listing: readonly unknown[]): FetchLike & { keys: unknown[] } {
  const keys: unknown[] = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    keys.push((init?.headers as Record<string, string> | undefined)?.authorization);
    return url === "https://spark.example:8443/v1/models"
      ? Response.json({ data: listing })
      : new Response("{}", { status: 404 });
  };
  return Object.assign(fetchFn, { keys });
}

const spark = {
  target: "custom",
  name: "spark",
  endpoint: "https://spark.example:8443/v1",
  key,
};

describe("connecting a model provider over the served routes", () => {
  it("saves a custom address and its key as keywork connect does, and offers only models that talk", async () => {
    const fetchFn = sparkAnswering(sparkList);
    const { models, dir, refreshes } = await servedConnecting(fetchFn);

    const outcome = await models.connect?.(spark);

    expect(outcome).toEqual({
      connected: {
        connection: {
          name: "spark",
          endpoint: "https://spark.example:8443/v1",
          verifiedAt: "2026-12-17T15:12:26.853Z",
          models: sparkList.map(({ id }) => id).sort(),
        },
        choices: ["spark/qwen3.8-27b"],
        cannotTalk: [
          "spark/kokoro-82m",
          "spark/mxbai-embed-large-v1",
          "spark/realvisxl",
          "spark/whisper-tiny.en",
        ],
        starting: { model: "spark/qwen3.8-27b", configured: null },
        models: { nodes: [] },
      },
    });
    expect(JSON.stringify(outcome)).not.toContain(key);
    expect(fetchFn.keys).toEqual([`Bearer ${key}`]);
    expect((await readUserConfig(dir)).connections).toEqual({
      spark: { endpoint: "https://spark.example:8443/v1" },
    });
    expect((await readCredentials(dir)).spark).toEqual({ type: "api_key", key });
    expect(refreshes).toHaveLength(1);
  });

  it("saves nothing for plain http beyond the tailnet until allowed, or for a key the server refuses, and keeps the key out of the error", async () => {
    const echoes: FetchLike = async (_url, init) => {
      const { authorization } = (init?.headers ?? {}) as Record<string, string>;
      return new Response(`{"error":"${authorization} is not a key here"}`, { status: 401 });
    };
    const { models, dir } = await servedConnecting(echoes);
    const lab = { target: "custom", name: "lab", endpoint: "http://lab.example/v1", key };

    expect(await models.connect?.(lab)).toEqual({
      refused: "plain-http",
      error: "plain http off loopback is refused until you allow it",
      field: "endpoint",
    });
    const refused = await models.connect?.({ ...lab, insecureTransport: true });

    expect(refused).toMatchObject({ refused: "verification", field: "key" });
    expect(JSON.stringify(refused)).not.toContain(key);
    expect(JSON.stringify(refused)).toContain("Bearer …");
    expect((await readUserConfig(dir)).connections).toBeUndefined();
    expect(await readCredentials(dir)).toEqual({});
  });

  it("connects Anthropic by its API key alone, sent as x-api-key and never as a bearer token", async () => {
    const asked: { url: string; headers: Record<string, string> }[] = [];
    const anthropicAnswering: FetchLike = async (url, init) => {
      asked.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      return Response.json({ data: [{ type: "model", id: "claude-opus-5-5" }] });
    };
    const { models, dir } = await servedConnecting(anthropicAnswering);

    const outcome = await models.connect?.({ target: "anthropic", key });

    expect(outcome).toHaveProperty("connected");
    expect(JSON.stringify(outcome)).not.toContain(key);
    expect(asked.length).toBeGreaterThan(0);
    for (const { url, headers } of asked) {
      expect(url.startsWith("https://api.anthropic.com/v1/")).toBe(true);
      expect(headers).toMatchObject({ "x-api-key": key, "anthropic-version": "2023-06-01" });
      expect(Object.keys(headers).map((name) => name.toLowerCase())).not.toContain("authorization");
    }
    expect((await readCredentials(dir)).anthropic).toEqual({ type: "api_key", key });
  });

  it("names the one input a refusal concerns, and none when it concerns no one input", async () => {
    const silent: FetchLike = async () => {
      throw new TypeError("fetch failed");
    };
    const { models } = await servedConnecting(silent);
    const fieldOf = async (request: Parameters<NonNullable<typeof models.connect>>[0]) => {
      const outcome = await models.connect?.(request);
      return outcome !== undefined && "refused" in outcome ? (outcome.field ?? "none") : "saved";
    };

    expect(
      await Promise.all([
        fieldOf({ target: "custom", name: "Spark!", endpoint: "https://spark.example/v1" }),
        fieldOf({ target: "custom", name: "openai", endpoint: "https://spark.example/v1" }),
        fieldOf({ target: "openai", name: "mine" }),
        fieldOf({ target: "custom", name: "spark" }),
        fieldOf({ target: "openrouter", endpoint: "https://elsewhere.example/v1" }),
        fieldOf({ target: "custom", name: "spark", endpoint: "https://spark.example/v1" }),
        fieldOf({ target: "anthropic" }),
        fieldOf({ target: "anthropic", key }),
        fieldOf({ target: "chatgpt" }),
      ]),
    ).toEqual(["name", "name", "name", "endpoint", "endpoint", "endpoint", "key", "none", "none"]);
  });

  it("chooses the starting model only among models that talk, and not over a change made meanwhile", async () => {
    const { models, dir } = await servedConnecting(sparkAnswering(sparkList));
    await models.connect?.(spark);

    expect(await models.chooseStarting?.({ model: "spark/kokoro-82m" })).toEqual({
      refused: "unusable",
      error: cannotTalkWords("spark/kokoro-82m"),
    });
    expect(
      await models.chooseStarting?.({ model: "spark/qwen3.8-27b", previous: "openrouter/x" }),
    ).toMatchObject({ refused: "changed", configured: null });
    expect(await models.chooseStarting?.({ model: "spark/qwen3.8-27b", previous: null })).toEqual({
      model: "spark/qwen3.8-27b",
    });
    expect((await readUserConfig(dir)).model).toBe("spark/qwen3.8-27b");
  });

  it("says in one sentence that none of a connection's models can hold a conversation", async () => {
    const { models } = await servedConnecting(sparkAnswering(sparkList.slice(1)));

    expect(await models.connect?.(spark)).toMatchObject({
      connected: {
        choices: [],
        starting: {
          model: null,
          configured: null,
          detail:
            "None of spark's models takes text and gives text, so none can hold a conversation.",
        },
      },
    });
  });
});
