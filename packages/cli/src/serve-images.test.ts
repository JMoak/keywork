import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import {
  formatReference,
  type ImageReference,
  imageParts,
  imageReferenceOf,
  type ModelCapabilities,
  type Provider,
  type ProviderRequest,
  parseReference,
  type ServedMessage,
  withDeclaredCapabilities,
} from "@keywork/engine";
import { pngOf } from "@keywork/engine/testing";
import { createKeyworkServer, EventLog, type SessionInference } from "@keywork/server";
import { scratchDirs } from "@keywork/shared/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileSessionHost } from "./serve.ts";

const tempDir = scratchDirs("keywork-serve-images-");
const token = "serve-images-token";
const closing: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

describe("pictures in a served conversation", () => {
  it("wait in the queue with their message, reach the model at its turn from a file, and stay out of the log and the memory", async () => {
    const model = heldModel(seeing);
    const h = await served(model);
    const window = pngOf(2048);

    await h.prompt({ text: "first" });
    const waiting = await h.prompt({ text: "and this window", images: [window] });

    const [told] = (waiting.body as { images: ImageReference[] }).images;
    expect(waiting.body).toMatchObject({ queued: true });
    expect(h.last("queue.changed")).toMatchObject({ queued: [{ images: [told] }] });
    expect((await h.call(`/sessions/${h.id}/images/${told?.id}`)).status).toBe(404);
    expect(await h.pictureFiles()).toEqual([]);

    model.letGo();
    await h.settled();

    const asked = { type: "text", text: "and this window" };
    expect(model.requests.at(-1)?.messages.at(-1)?.parts).toEqual([asked, ...imageParts([window])]);
    expect((await h.messages()).at(-2)?.parts).toEqual([asked, told]);
    expect((await h.held()).at(-2)?.parts).toEqual([asked, told]);
    expect(await h.pictureFiles()).toEqual([`${told?.id}.png`]);
    expect((await h.picture(told)).toString("base64")).toBe(window.data);
    for (const kept of [await h.logs(), JSON.stringify(h.log.since(0)), h.notices.join()]) {
      expect(kept).not.toContain(window.data.slice(0, 64));
    }
  });

  it("leave for good with a forgotten message, and go where a removed conversation goes", async () => {
    const h = await served(heldModel(seeing, "open"));
    const window = pngOf(2048);
    const sent = await h.prompt({ text: "what is this?", images: [window] });
    await h.settled();
    const [told] = (sent.body as { images: ImageReference[] }).images;
    const picture = `/sessions/${h.id}/images/${told?.id}`;
    expect((await h.call(picture)).status).toBe(200);

    const { entryId } = h.last("turn.started") as { entryId: string };
    const forgotten = await h.post(`/sessions/${h.id}/forget`, { entryId });

    expect(forgotten.status).toBe(200);
    expect((await h.call(picture)).status).toBe(404);
    expect(await h.pictureFiles()).toEqual([]);
    expect(JSON.stringify(await h.messages())).not.toContain(told?.id);

    const again = await h.prompt({ text: "and this?", images: [window] });
    await h.settled();
    expect(again.body).toMatchObject({ images: [told] });
    expect((await h.call(picture)).status).toBe(200);

    await h.call(`/sessions/${h.id}`, { method: "DELETE" });
    expect((await h.call(picture)).status).toBe(404);
    expect(await h.pictureFiles()).toEqual([`${told?.id}.png`]);
    await h.post(`/trash/${h.id}/restore`, {});
    expect((await h.call(picture)).status).toBe(200);

    await h.call(`/sessions/${h.id}`, { method: "DELETE" });
    await h.call(`/trash/${h.id}`, { method: "DELETE" });
    expect(await h.pictureFiles()).toEqual([]);
  });

  it("go with a branch, which keeps its own when the first conversation forgets", async () => {
    const h = await served(heldModel(seeing, "open"));
    const sent = await h.prompt({ text: "what is this?", images: [pngOf(2048)] });
    await h.settled();
    const [told] = (sent.body as { images: ImageReference[] }).images;
    const { entryId } = h.last("turn.started") as { entryId: string };

    const forked = await h.post(`/sessions/${h.id}/fork`, { entryId });
    const { sessionId: branch } = (await forked.json()) as { sessionId: string };
    await h.post(`/sessions/${h.id}/forget`, { entryId });

    expect((await h.call(`/sessions/${h.id}/images/${told?.id}`)).status).toBe(404);
    const kept = await h.call(`/sessions/${branch}/images/${told?.id}`);
    expect(kept.status).toBe(200);
    expect((await kept.arrayBuffer()).byteLength).toBe(2048);
    expect(await h.pictureFiles()).toEqual([`${told?.id}.png`]);
  });

  it("are still read from a log that holds them inline, which is left as it was written", async () => {
    const [window] = imageParts([pngOf(2048)]);
    if (window === undefined) throw new Error("no picture");
    const written = [
      '{"type":"session","version":3,"id":"11111111-1111-4111-8111-111111111111","timestamp":"2026-12-01T10:00:00.000Z","cwd":"."}',
      `{"type":"message","id":"m1","parentId":null,"timestamp":"2026-12-01T10:00:01.000Z","message":{"role":"user","parts":[{"type":"text","text":"what is this?"},{"type":"image","mediaType":"image/png","data":"${window.data}"}]}}`,
      '{"type":"message","id":"m2","parentId":"m1","timestamp":"2026-12-01T10:00:02.000Z","message":{"role":"assistant","parts":[{"type":"text","text":"a window"}]}}',
      "",
    ].join("\n");
    const model = heldModel(seeing, "open");
    const h = await served(model, {
      seed: (sessionDir) => writeFile(join(sessionDir, "1-0001-1.jsonl"), written, "utf8"),
    });
    const old = "11111111-1111-4111-8111-111111111111";
    const told = imageReferenceOf(window);
    const asked = { type: "text", text: "what is this?" };

    const read = (await (await h.call(`/sessions/${old}`)).json()) as { messages: ServedMessage[] };
    const picture = await h.call(`/sessions/${old}/images/${told.id}`);
    await h.post(`/sessions/${old}/prompt`, { text: "and its colour?" });
    await h.settled();

    expect(read.messages[0]?.parts).toEqual([asked, told]);
    expect(Buffer.from(await picture.arrayBuffer()).toString("base64")).toBe(window.data);
    expect(model.requests[0]?.messages[0]?.parts).toEqual([asked, window]);
    expect((await h.logs()).startsWith(written)).toBe(true);
    expect(await h.pictureFiles()).toEqual([]);
  });

  it("whose file is gone leave the conversation working: listed, answered 404, a note to the model, a note in the export", async () => {
    const model = heldModel(seeing, "open");
    const h = await served(model);
    const window = pngOf(2048);
    const sent = await h.prompt({ text: "what is this?", images: [window] });
    await h.settled();
    const [told] = (sent.body as { images: ImageReference[] }).images;
    const exported = async () => (await h.post(`/sessions/${h.id}/export`, {})).text();
    expect(await exported()).toContain(`src="data:image/png;base64,${window.data}"`);

    await rm(join(h.sessionDir, (await h.pictureFiles(true))[0] ?? ""));
    const gone = await h.call(`/sessions/${h.id}/images/${told?.id}`);
    await h.prompt({ text: "and its colour?" });
    await h.settled();

    const asked = { type: "text", text: "what is this?" };
    expect({ status: gone.status, body: await gone.json() }).toEqual({
      status: 404,
      body: { error: "that picture's file is missing, so it cannot be shown" },
    });
    expect((await h.messages())[0]?.parts).toEqual([asked, told]);
    expect(model.requests.at(-1)?.messages[0]?.parts).toEqual([
      asked,
      { type: "text", text: "[A picture was here. Its file is missing.]" },
    ]);
    expect(await exported()).toContain("image (image/png) left out: its file is missing");
  });

  it("stay with a conversation moved to a model that takes none: it is sent a note, and a model that sees gets them back", async () => {
    const eyes = heldModel(seeing, "open");
    const blind = heldModel(textOnly, "open", "blind");
    const h = await served(eyes, {
      models: { "house/big": eyes, "house/blind": withDeclaredCapabilities(blind) },
    });
    const window = pngOf(2048);
    const sent = await h.prompt({ text: "what is this?", images: [window] });
    await h.settled();
    const [told] = (sent.body as { images: ImageReference[] }).images;
    const asked = { type: "text", text: "what is this?" };

    await h.moveTo("house/blind");
    expect(await h.prompt({ text: "and its colour?" })).toMatchObject({ status: 202 });
    await h.settled();
    expect(await h.prompt({ text: "and this?", images: [window] })).toMatchObject({
      status: 422,
      body: { refused: "images" },
    });

    expect(blind.requests).toHaveLength(1);
    expect(blind.requests[0]?.messages[0]?.parts).toEqual([
      asked,
      { type: "text", text: "[A picture was here. This model cannot see pictures.]" },
    ]);
    expect((await h.messages())[0]?.parts).toEqual([asked, told]);
    expect((await h.picture(told)).toString("base64")).toBe(window.data);

    await h.moveTo("house/big");
    await h.prompt({ text: "look again" });
    await h.settled();
    expect(eyes.requests.at(-1)?.messages[0]?.parts).toEqual([asked, ...imageParts([window])]);
  });

  it("are refused for a model that takes none, and no message or file is written", async () => {
    const h = await served(heldModel(textOnly, "open"));

    const refused = await h.prompt({ text: "what is this?", images: [pngOf()] });

    expect(refused).toMatchObject({
      status: 422,
      body: { error: expect.stringMatching(/^house\/big takes no pictures here, /) },
    });
    expect(await h.messages()).toEqual([]);
    expect(await h.logs()).not.toContain('"type":"message"');
    expect(await h.pictureFiles()).toEqual([]);
  });
});

const seeing: ModelCapabilities = { input: ["text", "image"], toolCalls: true };

const textOnly: ModelCapabilities = { input: ["text"], toolCalls: true };

function heldModel(
  capabilities: ModelCapabilities,
  from: "held" | "open" = "held",
  modelId = "big",
) {
  const requests: ProviderRequest[] = [];
  let letGo: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  if (from === "open") letGo();
  const model: Provider & { requests: ProviderRequest[]; letGo(): void } = {
    name: "house",
    modelId,
    capabilities,
    requests,
    letGo,
    async *stream(request) {
      requests.push(request);
      await held;
      yield { type: "text", text: "seen" };
      yield { type: "done", usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  return model;
}

function inferenceOver(models: Readonly<Record<string, Provider>>): SessionInference {
  return {
    bind: (named) => {
      const reference = parseReference(named);
      const chosen = models[named];
      if (reference === undefined || chosen === undefined) {
        const message = `no model matches ${named}`;
        const known = Object.keys(models);
        const failure = { code: "unknown-model", message, reference: named, known } as const;
        return { ok: false, failure: { ...failure, provider: reference?.provider } };
      }
      const spec = { id: reference.model, origin: "declared" } as const;
      const protocol = "chat-completions" as const;
      const registration = {
        name: reference.provider,
        protocol,
        endpoint: "https://example.test/v1",
        credential: { kind: "none" } as const,
        models: [spec],
        openCatalog: true,
        enabled: true,
      };
      const capabilities = chosen.capabilities ?? textOnly;
      const credential = undefined;
      return {
        ok: true,
        binding: { reference, registration, spec, protocol, capabilities, credential },
      };
    },
    provider: ({ reference }) => models[formatReference(reference)] ?? heldModel(textOnly),
  };
}

interface Served {
  models?: Readonly<Record<string, Provider>>;
  seed?(sessionDir: string): Promise<void>;
}

async function served(provider: Provider, { models, seed }: Served = {}) {
  const log = new EventLog();
  const sessionDir = await tempDir();
  await seed?.(sessionDir);
  const notices: string[] = [];
  const host = fileSessionHost({
    cwd: await tempDir(),
    sessionDir,
    userRoot: await tempDir(),
    projectTrusted: false,
    provider,
    permissions: () => "allow",
    checkpoints: "off",
    notice: (line) => notices.push(line),
    ...(models !== undefined && { inference: inferenceOver(models) }),
    log,
  });
  closing.push(() => host.close());
  const server = createKeyworkServer({ token, host, log, version: "test" });
  const call = (path: string, init: RequestInit = {}) =>
    server.fetch(
      new Request(`http://keywork.test${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}` },
      }),
    );
  const post = (path: string, body: Record<string, unknown>) =>
    call(path, { method: "POST", body: JSON.stringify(body) });
  const { id } = (await (await call("/sessions", { method: "POST" })).json()) as { id: string };
  const filesUnder = async (wanted: (path: string) => boolean) => {
    await mkdir(sessionDir, { recursive: true });
    const names = await readdir(sessionDir, { recursive: true, withFileTypes: true });
    const files = names.filter((entry) => entry.isFile());
    return files.map((entry) => join(entry.parentPath, entry.name)).filter(wanted);
  };
  const pictureFiles = () => filesUnder((path) => /\.pictures[\\/]/.test(path));
  return {
    id,
    log,
    call,
    post,
    notices,
    sessionDir,
    prompt: async (body: Record<string, unknown>) => {
      const answer = await post(`/sessions/${id}/prompt`, body);
      return { status: answer.status, body: (await answer.json()) as unknown };
    },
    moveTo: async (reference: string) => {
      expect((await post(`/sessions/${id}/model`, { reference })).status).toBe(200);
    },
    settled: () =>
      vi.waitFor(
        async () => expect((await host.list()).some(({ working }) => working)).toBe(false),
        { timeout: 20_000 },
      ),
    messages: async () => {
      const detail = (await (await call(`/sessions/${id}`)).json()) as {
        messages?: ServedMessage[];
      };
      return detail.messages ?? [];
    },
    held: async () => (await host.read(id))?.messages ?? [],
    last: (type: string) => log.since(0).findLast((envelope) => envelope.type === type)?.payload,
    logs: async () => {
      const logs = await filesUnder((path) => path.endsWith(".jsonl"));
      return (await Promise.all(logs.map((path) => readFile(path, "utf8")))).join("");
    },
    pictureFiles: async (whole = false) =>
      (await pictureFiles()).map((path) =>
        whole ? relative(sessionDir, path) : (path.split(/[\\/]/).at(-1) ?? ""),
      ),
    picture: async (told: ImageReference | undefined) => {
      const [path] = (await pictureFiles()).filter((each) => each.includes(told?.id ?? "-"));
      return readFile(path ?? "");
    },
  };
}
