import {
  type ImageReference,
  MockProvider,
  type Provider,
  type ProviderRequest,
  type TurnDelta,
  textTurn,
} from "@keywork/engine";
import { pngOf } from "@keywork/engine/testing";
import { describe, expect, it } from "vitest";
import { EventLog } from "../events.ts";
import { createKeyworkServer } from "../server.ts";
import { memorySessionHost } from "../testing.ts";

const token = "pictures-test-token";

describe("pictures sent with a prompt", () => {
  it("are taken with words or alone, and told back by reference", async () => {
    const h = await conversation(new MockProvider([textTurn("one"), textTurn("two")]));

    const withWords = await h.prompt({ text: "what is this?", images: [pngOf(300)] });
    const alone = await h.prompt({ text: "", behavior: "queue", images: [pngOf(300), pngOf(20)] });

    const told = { type: "image", mediaType: "image/png", bytes: 300, id: expect.any(String) };
    expect(withWords).toMatchObject({ status: 202, body: { accepted: true, images: [told] } });
    expect(alone.body).toMatchObject({ images: [told, { ...told, bytes: 20 }] });
    expect(await h.prompt({ text: "no pictures", images: [] })).toMatchObject({ status: 202 });
    expect((await h.prompt({ text: "no pictures" })).body).not.toHaveProperty("images");
  });

  it.each<[string, Record<string, unknown>]>([
    ["no words and no picture", { text: "", images: [] }],
    ["pictures and no text at all", { images: [pngOf()] }],
    ["more than eight", { text: "look", images: Array.from({ length: 9 }, () => pngOf()) }],
    ["one over 5 MiB", { text: "look", images: [pngOf(5 * 1024 * 1024 + 1)] }],
    [
      "a kind that is not taken",
      { text: "look", images: [{ ...pngOf(), mediaType: "text/html" }] },
    ],
    ["a field a picture does not have", { text: "look", images: [{ ...pngOf(), path: "C:/a" }] }],
    ["pictures that are no list", { text: "look", images: pngOf() }],
  ])("are refused before anything starts: %s", async (_what, body) => {
    const h = await conversation(new MockProvider([textTurn("never")]));

    expect(await h.prompt(body)).toMatchObject({
      status: 400,
      body: { error: expect.any(String) },
    });
    expect(h.log.since(0).map(({ type }) => type)).not.toContain("turn.started");
  });

  it("stay off every read and event however large, and are handed over one at a time", async () => {
    const h = await conversation(new MockProvider([textTurn("three windows")]));
    const fourMiB = 4 * 1024 * 1024;
    const screenshots = [pngOf(fourMiB, 1), pngOf(fourMiB, 2), pngOf(fourMiB, 3)];

    const sent = await h.prompt({ text: "compare these", images: screenshots });
    await h.settled();

    const [first] = (sent.body as { images: ImageReference[] }).images;
    const read = await h.call(`/sessions/${h.id}`);
    const entries = await h.call(`/sessions/${h.id}/entries`);
    const events = JSON.stringify(h.log.since(0));
    for (const told of [await read.text(), await entries.text(), events]) {
      expect(told.length).toBeLessThan(4_000);
      expect(told).toContain(first?.id);
    }
    const picture = await h.call(`/sessions/${h.id}/images/${first?.id}`);
    expect(picture.headers.get("content-type")).toBe("image/png");
    expect(picture.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await picture.arrayBuffer()).toString("base64")).toBe(screenshots[0]?.data);
    expect((await h.call(`/sessions/${h.id}/images/${"0".repeat(32)}`)).status).toBe(404);
    expect((await h.call(`/sessions/nope/images/${first?.id}`)).status).toBe(404);
  });

  it("are refused for a model that takes none, in a sentence that names it, with the queue left alone", async () => {
    const h = await conversation(textOnly(waitingUntilStopped()));
    await h.prompt({ text: "work" });
    await h.prompt({ text: "then this" });

    const refused = await h.prompt({ text: "look", behavior: "now", images: [pngOf()] });

    expect(refused).toEqual({
      status: 422,
      body: {
        error:
          "house/small takes no pictures here, so nothing was sent; send the message without them, or choose a model that takes pictures.",
        refused: "images",
      },
    });
    const queued = h.log.since(0).findLast(({ type }) => type === "queue.changed")?.payload;
    expect(queued).toMatchObject({ queued: [{ text: "then this" }] });
  });
});

async function conversation(provider: Provider) {
  const log = new EventLog();
  const host = memorySessionHost({ log, provider });
  const server = createKeyworkServer({ token, host, log, version: "test" });
  const call = (path: string, init: RequestInit = {}) =>
    server.fetch(
      new Request(`http://keywork.test${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}` },
      }),
    );
  const { id } = (await (await call("/sessions", { method: "POST" })).json()) as { id: string };
  return {
    id,
    log,
    call,
    prompt: async (body: Record<string, unknown>) => {
      const answer = await call(`/sessions/${id}/prompt`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return { status: answer.status, body: (await answer.json()) as unknown };
    },
    settled: async () => {
      while ((await host.list()).some(({ working }) => working)) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
  };
}

function textOnly(provider: Provider): Provider {
  return {
    ...provider,
    name: "house",
    modelId: "small",
    capabilities: { input: ["text"], toolCalls: true },
  };
}

function waitingUntilStopped(): Provider {
  return {
    name: "waiting",
    async *stream({ signal }: ProviderRequest): AsyncIterable<TurnDelta> {
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
      signal?.throwIfAborted();
    },
  };
}
