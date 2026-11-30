import { MockProvider } from "@keywork/engine";
import type { PermissionRule } from "@keywork/shared";
import { describe, expect, it } from "vitest";
import { EventLog } from "../events.ts";
import type { SessionHost } from "../host.ts";
import { openApiDocument } from "../openapi.ts";
import { memorySessionHost, sseReader } from "../testing.ts";
import {
  type WorkshopDetailRecord,
  type WorkshopFrame,
  type WorkshopRecord,
  type WorkshopRefusalRecord,
  type WorkshopsPort,
  workshopFamily,
} from "./workshops.ts";

const pip: WorkshopRecord = {
  id: "pip-0a1b2c",
  creature: "pip",
  substrate: "sbx",
  state: "stopped",
  workdir: "/home/agent/workspace",
  brokers: ["anthropic"],
  limitations: [],
  display: true,
  createdAt: "2026-11-05T09:00:00.000Z",
};

const missing: WorkshopRefusalRecord = { refused: "missing", error: "no workshop has id nope" };

const pipDetail: WorkshopDetailRecord = {
  ...pip,
  health: "resting",
  workspace: {
    access: "working-copy",
    path: "/home/keeper/project",
    returns: "through the creature's own file tools and what it delivers",
    unshared: null,
    shares: [],
  },
  egress: {
    policy: "deny-all",
    enforced: true,
    rules: [],
    brokerHosts: ["api.anthropic.com"],
    everyday: [{ host: "pypi.org", for: "the Python package index" }],
    allowed: [],
    refused: [],
    asking: [],
  },
  resources: {
    cpus: 2,
    memory: "4g",
    disks: { rootGb: 20, dockerGb: 10 },
    measured: {
      disk: { usedBytes: 248_934_400, sizeBytes: 20_957_446_144 },
      memory: { usedBytes: null, totalBytes: null },
      at: "2026-11-29T19:42:10.000Z",
      unmeasured: [
        "the microVM is resting, so nothing in it uses memory; its disk is as last measured",
      ],
    },
  },
  refusals: {
    entries: [],
    connections: [
      {
        host: "download.docker.com:443",
        reason: "No matching allow rule (default deny)",
        count: 1,
        firstAt: "2026-11-29T14:42:09.3145551-05:00",
        lastAt: "2026-11-29T14:42:09.3145551-05:00",
      },
    ],
    unreported: "sbx keeps one row for each refused host and port",
  },
  terminal: { allowed: true, reason: "its own machine", log: [] },
};

interface Recorded {
  readonly calls: string[];
  readonly grants: PermissionRule[][];
}

function fakePort(frames: readonly WorkshopFrame[] = []): WorkshopsPort & Recorded {
  const calls: string[] = [];
  const grants: PermissionRule[][] = [];
  const known = async <Value>(id: string, value: Value) => (id === pip.id ? value : missing);
  return {
    calls,
    grants,
    list: async () => [pip],
    substrates: async () => ({
      substrates: [
        {
          kind: "sbx",
          supported: false,
          version: null,
          reason: "not installed",
          code: "sbx-missing",
          limitations: [],
        },
        {
          kind: "host",
          supported: true,
          version: null,
          reason: null,
          code: null,
          limitations: ["bare"],
        },
      ],
      preferred: "host",
    }),
    detail: async (id, held = []) => {
      grants.push([...held]);
      return known(id, pipDetail);
    },
    exec: async (id, request, held = []) => {
      grants.push([...held]);
      calls.push(`exec ${JSON.stringify(request)}`);
      if (held.some((rule) => rule.effect === "deny")) {
        return { refused: "forbidden", error: "the keeper's rule says deny" };
      }
      return known(id, { workshop: id, code: 0, stdout: "ok\n", stderr: "", timedOut: false });
    },
    create: async (request) => {
      calls.push(`create ${JSON.stringify(request)}`);
      return (request as { gpu?: boolean }).gpu === true
        ? { refused: "deferred", error: "GPU passthrough is deferred past milestone one" }
        : pip;
    },
    start: (id) => known(id, { ...pip, state: "running" as const }),
    stop: (id) => known(id, pip),
    health: (id) =>
      known(id, { id, substrate: "sbx" as const, health: "up" as const, limitations: [] }),
    remove: async (id, keepDisk) => {
      calls.push(`remove ${id} keepDisk=${keepDisk}`);
      return known(id, { id, keptDisk: keepDisk });
    },
    files: (id, path) => known(id, { workshop: id, kind: "directory" as const, path, entries: [] }),
    specOf: async () => undefined,
    forgetReach: async (id, host, sendingOnly) => {
      calls.push(`forget ${host} sendingOnly=${sendingOnly}`);
      return known(id, pipDetail);
    },
    display: async (id, signal) => {
      if (id !== pip.id) return missing;
      return (async function* () {
        for (const frame of frames) {
          if (signal.aborted) return;
          yield frame;
        }
      })();
    },
  };
}

function handlersFor(port: WorkshopsPort | undefined, workspace: PermissionRule[] = []) {
  const log = new EventLog();
  const base: SessionHost = memorySessionHost({ log, provider: new MockProvider([]) });
  const host: SessionHost = {
    ...base,
    permissions: async () => ({ ...(await base.permissions()), workspace }),
  };
  return workshopFamily(() => port).handlers({
    host,
    log,
    streams: { add: () => () => undefined },
    describe: () => openApiDocument("http://127.0.0.1:4770", "test"),
  });
}

function request(method: string, path: string, body?: unknown): Request {
  return new Request(`http://127.0.0.1:4770${path}`, {
    method,
    ...(body !== undefined && {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  });
}

describe("the workshop routes", () => {
  it("create from the posted spec and answer 201", async () => {
    const port = fakePort();
    const body = { creature: "pip", substrate: "sbx", brokers: ["anthropic"] };

    const response = await handlersFor(port).createWorkshop(
      request("POST", "/workshops", body),
      {},
    );

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(pip);
    expect(port.calls).toEqual([`create ${JSON.stringify(body)}`]);
  });

  it("map a refusal to its status", async () => {
    const handlers = handlersFor(fakePort());

    const deferred = await handlers.createWorkshop(
      request("POST", "/workshops", { creature: "pip", substrate: "sbx", gpu: true }),
      {},
    );
    const unknown = await handlers.startWorkshop(request("POST", "/workshops/nope/start"), {
      id: "nope",
    });

    expect(deferred.status).toBe(501);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual(missing);
  });

  it("remove, keeping the disk only when asked", async () => {
    const port = fakePort();
    const handlers = handlersFor(port);
    const params = { id: pip.id };

    await handlers.removeWorkshop(request("DELETE", `/workshops/${pip.id}?keepDisk=true`), params);
    const removed = await handlers.removeWorkshop(
      request("DELETE", `/workshops/${pip.id}`),
      params,
    );

    expect(await removed.json()).toEqual({ id: pip.id, keptDisk: false });
    expect(port.calls).toEqual([
      `remove ${pip.id} keepDisk=true`,
      `remove ${pip.id} keepDisk=false`,
    ]);
  });

  it("stream display frames as server-sent events and say when the display ends", async () => {
    const frames = [
      { png: "AAAA", at: "2026-11-05T09:00:00.000Z" },
      { png: "BBBB", at: "2026-11-05T09:00:01.000Z" },
    ];
    const response = await handlersFor(fakePort(frames)).streamWorkshopDisplay(
      request("GET", `/workshops/${pip.id}/display`),
      { id: pip.id },
    );
    const reader = sseReader(response);

    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(await reader.next()).toMatchObject({ event: "frame", data: JSON.stringify(frames[0]) });
    expect(await reader.next()).toMatchObject({ event: "frame", data: JSON.stringify(frames[1]) });
    expect(await reader.next()).toMatchObject({ event: "ended", data: "{}" });
  });

  it("answer 503 when this host serves no workshops", async () => {
    const response = await handlersFor(undefined).listWorkshops(request("GET", "/workshops"), {});

    expect(response.status).toBe(503);
  });
});

describe("the workshop detail routes", () => {
  it("read one workshop's detail under the keeper's workspace grants", async () => {
    const grant: PermissionRule = { action: "workshop.exec", resource: "pip", effect: "allow" };
    const port = fakePort();
    const handlers = handlersFor(port, [grant]);

    const response = await handlers.readWorkshop(request("GET", `/workshops/${pip.id}`), {
      id: pip.id,
    });
    const unknown = await handlers.readWorkshop(request("GET", "/workshops/nope"), { id: "nope" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(pipDetail);
    expect(port.grants[0]).toEqual([grant]);
    expect(unknown.status).toBe(404);
  });

  it("read a workshop's files from its workdir by default, and answer a missing path or a stopped workshop with its status", async () => {
    const asked: string[] = [];
    const port: WorkshopsPort = {
      ...fakePort(),
      files: async (id, path) => {
        asked.push(path);
        if (id === "stopped-pip") return { refused: "conflict", error: "workshop is not running" };
        if (path === "gone.md") return { refused: "missing", error: "gone.md does not exist" };
        if (path === "note.md") {
          return { workshop: id, kind: "file", path: "/w/note.md", sizeBytes: 3, content: "hi\n" };
        }
        return { workshop: id, kind: "directory", path: "/w", entries: [] };
      },
    };
    const handlers = handlersFor(port);
    const read = (id: string, query: string) =>
      handlers.readWorkshopFiles(request("GET", `/workshops/${id}/files${query}`), { id });

    const listing = await read(pip.id, "");
    const file = await read(pip.id, "?path=note.md");
    const gone = await read(pip.id, "?path=gone.md");
    const stopped = await read("stopped-pip", "");

    expect(asked).toEqual([".", "note.md", "gone.md", "."]);
    expect(listing.status).toBe(200);
    expect(await file.json()).toMatchObject({ kind: "file", content: "hi\n" });
    expect(gone.status).toBe(404);
    expect(stopped.status).toBe(409);
  });

  it("answer 403 when the keeper's rules refuse the terminal", async () => {
    const deny: PermissionRule = { action: "workshop.exec", resource: "*", effect: "deny" };

    const response = await handlersFor(fakePort(), [deny]).execInWorkshop(
      request("POST", `/workshops/${pip.id}/exec`, { command: "ls" }),
      { id: pip.id },
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      refused: "forbidden",
      error: "the keeper's rule says deny",
    });
  });
});
