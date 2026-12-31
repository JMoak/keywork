import { readdir, readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { scratchDirs } from "@keywork/shared/testing";
import { afterEach, describe, expect, it } from "vitest";
import { Agent } from "../../agent.ts";
import {
  type ProviderRequest,
  ProviderRequestControlError,
  type TurnDelta,
} from "../../provider.ts";
import { ProviderHttpError } from "../../providers/errors.ts";
import { sseResponse } from "../../providers/stream-fixtures.ts";
import { toolScope } from "../../tools/confine.ts";
import { writeTool } from "../../tools/write.ts";
import { StreamTimeoutError } from "../health/timeouts.ts";
import { listedChat } from "./listed.ts";
import { localChatProvider } from "./local-chat.ts";
import { ollamaDeltas } from "./ollama/deltas.ts";

const closing: (() => Promise<void>)[] = [];
const tempDir = scratchDirs("keywork-local-chat-");

afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

it.each<Partial<ProviderRequest>>([
  { maxOutputTokens: 10 },
  { retry: "never" },
  { openRouterRouting: { only: ["openai"], maxPrice: { prompt: 1, completion: 1, request: 0 } } },
])(
  "rejects unsupported campaign controls before local auth, dispatch, or staged retry",
  async (controls) => {
    let called = false;
    const provider = localChatProvider(ollamaDeltas, {
      name: "local",
      root: "http://localhost:11434",
      model: "m",
      authHeaders: async () => {
        called = true;
        return {};
      },
      fetchFn: async () => {
        called = true;
        return new Response(null, { status: 400 });
      },
    });
    const iterator = provider
      .stream({ systemPrompt: "", messages: [], tools: [], ...controls })
      [Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toBeInstanceOf(ProviderRequestControlError);
    expect(called).toBe(false);
    expect(provider.requestSupport).toBeUndefined();
  },
);

describe("a server known only by its model list", () => {
  it("keeps the usage but runs none of a cut batch, then accepts a complete retry", async () => {
    const cwd = await tempDir();
    const chunk = (delta: unknown, finish_reason: string | null = null) =>
      JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] });
    const write = (index: number, args: string) => ({
      index,
      id: `write-${index}`,
      function: { name: "write", arguments: args },
    });
    const args = JSON.stringify({ path: "note.txt", content: "ready" });
    const replies = [
      [
        chunk({ tool_calls: [write(0, args), write(1, "{")] }),
        chunk({}, "length"),
        JSON.stringify({ choices: [], usage: { prompt_tokens: 113, completion_tokens: 8 } }),
        "[DONE]",
      ],
      [
        chunk({ tool_calls: [write(0, "{")] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(1) } }] }),
        chunk({}, "tool_calls"),
      ],
      [chunk({ content: "Saved." }, "stop")],
    ];
    const provider = listedChat({
      name: "mill",
      root: "http://localhost:8000",
      model: "puppet",
      fetchFn: async () => sseResponse(replies.shift() ?? []),
    });
    const agent = new Agent({
      provider,
      tools: [writeTool(toolScope(cwd))],
      permissions: () => "allow",
    });
    const started: string[] = [];
    agent.bus.on("tool.started", ({ call }) => started.push(call.callId));

    await expect(agent.send("Write the notes.")).rejects.toThrow(/output limit/);

    expect(started).toEqual([]);
    expect(await readdir(cwd)).toEqual([]);
    expect(agent.history().map(({ role }) => role)).toEqual(["user"]);
    expect(agent.usage()).toEqual({ inputTokens: 113, outputTokens: 8 });
    await agent.send("Just write the first one.");
    expect(started).toEqual(["write-0"]);
    expect(await readFile(join(cwd, "note.txt"), "utf8")).toBe("ready");
  });

  it("ends a reply that goes quiet partway with a plain reason instead of hanging", async () => {
    const root = await standIn((response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hello" } }] })}\n\n`);
    });
    const provider = listedChat({
      name: "spark",
      root,
      model: "qwen3.8-27b",
      timeouts: { connectMs: 1_000, firstTokenMs: 5_000, idleMs: 100, totalMs: 10_000 },
    });

    const { seen, failure } = await streamed(provider.stream(request));

    expect(seen).toEqual([{ type: "text", text: "Hello" }]);
    expect(failure).toBeInstanceOf(StreamTimeoutError);
    expect(failure).toMatchObject({
      phase: "idle",
      message:
        "spark went quiet for 100 ms partway through qwen3.8-27b's reply, so the turn stopped there; send the message again to carry on.",
    });
  });

  it("says an error page as one plain sentence that names the unknown model", async () => {
    const root = await standIn((response) => {
      response.writeHead(404, { "content-type": "text/html;charset=utf-8" });
      response.end(
        "<!DOCTYPE HTML>\n<html><head><title>Error response</title></head><body><h1>Error response</h1><p>Error code: 404</p></body></html>",
      );
    });
    const provider = listedChat({ name: "spark", root, model: "no-such-model" });

    const { failure } = await streamed(provider.stream(request));

    expect(failure).toBeInstanceOf(ProviderHttpError);
    expect(failure).toMatchObject({
      status: 404,
      message:
        'spark has no model named no-such-model (it answered 404 "Not Found"); choose one of the models it lists.',
    });
  });
});

const request: ProviderRequest = {
  systemPrompt: "",
  messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }],
  tools: [],
};

async function streamed(
  stream: AsyncIterable<TurnDelta>,
): Promise<{ seen: TurnDelta[]; failure: unknown }> {
  const seen: TurnDelta[] = [];
  try {
    for await (const delta of stream) seen.push(delta);
  } catch (cause) {
    return { seen, failure: cause };
  }
  return { seen, failure: undefined };
}

async function standIn(answer: (response: ServerResponse) => void): Promise<string> {
  const server = createServer((incoming, response) => {
    incoming.resume();
    incoming.on("end", () => answer(response));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closing.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
