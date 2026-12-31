import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  isRefused,
  type Message,
  type PermissionResolver,
  type Provider,
  sbxSubstrate,
  textTurn,
  toolCallTurn,
  Workshops,
} from "@keywork/engine";
import { EventLog } from "@keywork/server";
import { scratchDirs } from "@keywork/shared/testing";
import { describe, expect, it, vi } from "vitest";
import { fakeSbx } from "../../engine/src/workshop/testing.ts";
import { servedHost } from "./serve.ts";

const tempDir = scratchDirs("keywork-serve-reach-");

const allowedLine = "the keeper let you read from example.invalid from now on · try it again";

describe("a creature whose turn ended after its workshop was refused a host", () => {
  it("gets one follow-on turn carrying the keeper's answer when he lets the host through", async () => {
    const heard: Message[][] = [];
    const { host, workshops, conversation, idle, close } = await refusedOnce(fetcher(heard));
    try {
      const [question] = (await host.promises?.view("pip"))?.questions ?? [];
      const before = heard.length;

      const answered = await host.promises?.answer("pip", question?.id ?? "", { choice: "allow" });
      await vi.waitFor(() =>
        expect(heard.some((messages) => saidLast(messages, "200"))).toBe(true),
      );
      await idle();

      const followOn = heard.slice(before).filter((messages) => messages.at(-1)?.role === "user");
      expect(answered).toMatchObject({ done: "Pip may read from example.invalid from now on." });
      expect(followOn).toHaveLength(1);
      expect(JSON.stringify(followOn[0]?.at(-1))).toContain(allowedLine);
      expect(await workshops.toldLines(conversation.workshop)).toEqual([]);
    } finally {
      await close();
    }
  }, 60_000);

  it("names what let it through on its turn and its frame, after a reload too, and is titled by the request it was refused in", async () => {
    const reach = { kind: "reach", host: "example.invalid", sends: false };
    const scenario = await refusedOnce(fetcher([]));
    const { host, log, conversation, idle } = scenario;
    try {
      const [question] = (await host.promises?.view("pip"))?.questions ?? [];
      await host.promises?.answer("pip", question?.id ?? "", { choice: "allow" });
      await vi.waitFor(async () =>
        expect((await host.deliveries?.list())?.deliveries).toHaveLength(2),
      );
      await idle();

      const origins = log
        .since(0)
        .filter(({ sessionId, type }) => sessionId === conversation.id && type === "turn.started")
        .map(({ payload }) => (payload as { origin?: unknown }).origin);
      expect(origins.at(-1)).toEqual(reach);
      expect((await host.deliveries?.list())?.deliveries.map(({ title }) => title)).toEqual([
        "Fetch example.invalid.",
        "Fetch example.invalid.",
      ]);
    } finally {
      await scenario.close();
    }
    const reloaded = await scenario.reopened();
    try {
      const reports = (await reloaded.read(conversation.id))?.reports ?? [];
      expect(reports.filter(({ kind }) => kind === "frame")).toEqual([
        expect.objectContaining({ origin: reach, text: allowedLine }),
      ]);
    } finally {
      await reloaded.close?.();
    }
  }, 60_000);

  it("is not asked again for the very command whose result carried the refusal, and only once", async () => {
    const asking: PermissionResolver = () => "ask";
    const { host, conversation, idle, close } = await refusedOnce(fetcher([]), asking);
    try {
      const [question] = (await host.promises?.view("pip"))?.questions ?? [];
      await host.promises?.answer("pip", question?.id ?? "", { choice: "allow" });
      await vi.waitFor(async () => {
        const messages = (await host.read(conversation.id))?.messages ?? [];
        expect(messages.some((message) => resultOf(message, "again")?.startsWith("200"))).toBe(
          true,
        );
      });
      await idle();
      const askedAfterTheAnswer = await host.asks();

      await host.prompt(conversation.id, "Fetch example.invalid.", "queue");
      await vi.waitFor(async () => expect(await host.asks()).toHaveLength(1));

      expect(askedAfterTheAnswer).toEqual([]);
      expect(await host.answerAsk("request-1", "granted")).toBe("already-settled");
      expect((await host.asks()).map(({ callId }) => callId)).toEqual(["request-2"]);
    } finally {
      await close();
    }
  }, 60_000);
});

async function refusedOnce(provider: Provider, permissions: PermissionResolver = () => "allow") {
  const cwd = await tempDir();
  await mkdir(join(cwd, ".keywork", "memory"), { recursive: true });
  await writeFile(join(cwd, ".keywork", "workspace.json"), JSON.stringify({ name: "reach" }));
  const stateDir = await tempDir();
  const sbx = fakeSbx();
  const workshops = new Workshops({
    stateDir,
    substrates: { sbx: sbxSubstrate({ run: sbx.run, stateDir, pause: async () => undefined }) },
  });
  const place = { cwd, sessionDir: await tempDir(), userRoot: await tempDir() };
  const serve = (log: EventLog, given: Provider) =>
    servedHost({
      ...place,
      projectTrusted: true,
      provider: given,
      permissions,
      checkpoints: "off",
      log,
      workshops,
    });
  const log = new EventLog({ capacity: 10_000 });
  const host = await serve(log, provider);
  const raised = await workshops.forWorkspace(cwd).create({ creature: "pip", substrate: "sbx" });
  if (isRefused(raised)) throw new Error(raised.error);
  await workshops.start(raised.id);
  const pip = await host.creatures?.create({ name: "Pip", workshop: raised.id });
  const id = (await host.creatures?.read(pip?.slug ?? ""))?.conversation ?? "";
  const idle = async () =>
    vi.waitFor(async () => {
      const row = (await host.list()).find((each) => each.id === id);
      expect(row?.working).toBe(false);
    });
  await host.prompt(id, "Fetch example.invalid.", "queue");
  await vi.waitFor(async () => {
    const asked = await host.asks();
    if (asked.length > 0) await host.answerAsk(asked[0]?.callId ?? "", "granted");
    expect((await host.promises?.view("pip"))?.questions).toHaveLength(1);
  });
  await idle();
  return {
    host,
    log,
    workshops,
    conversation: { id, workshop: raised.id },
    idle,
    close: async () => host.close?.(),
    reopened: () => serve(new EventLog({ capacity: 10_000 }), fetcher([])),
  };
}

function fetcher(heard: Message[][]): Provider {
  let requests = 0;
  const fetch = (callId: string) =>
    toolCallTurn({
      type: "tool-call",
      callId,
      name: "bash",
      arguments: { command: "curl -s https://example.invalid/" },
    });
  return {
    name: "mock",
    modelId: "scripted",
    async *stream(request) {
      heard.push([...request.messages]);
      const last = request.messages.at(-1);
      const said = JSON.stringify(last);
      if (last?.role === "user") {
        yield* said.includes(allowedLine) ? fetch("again") : fetch(`request-${++requests}`);
        return;
      }
      yield* said.includes('"callId":"again"')
        ? textTurn("It answers now.")
        : textTurn("I will wait for the keeper.");
    },
  };
}

function saidLast(messages: readonly Message[], text: string): boolean {
  const last = messages.at(-1);
  return last?.role === "tool" && JSON.stringify(last).includes(`"output":"${text}`);
}

function resultOf(message: Message, callId: string): string | undefined {
  const part = message.parts.find((each) => each.type === "tool-result" && each.callId === callId);
  return part?.type === "tool-result" ? part.output : undefined;
}
