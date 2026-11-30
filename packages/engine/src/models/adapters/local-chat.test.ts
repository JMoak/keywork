import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ProviderRequest,
  ProviderRequestControlError,
  type TurnDelta,
} from "../../provider.ts";
import { ProviderHttpError } from "../../providers/errors.ts";
import { StreamTimeoutError } from "../health/timeouts.ts";
import { listedChat } from "./listed.ts";
import { localChatProvider } from "./local-chat.ts";
import { ollamaDeltas } from "./ollama/deltas.ts";

const closing: (() => Promise<void>)[] = [];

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
