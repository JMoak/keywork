import { EventLog, type PendingAsk } from "@keywork/server";
import { describe, expect, it, vi } from "vitest";
import { type JobSessions, servedJobs } from "./serve-jobs.ts";
import type { SessionFacts } from "./serve-session-index.ts";

const home = "aaaaaaaaaaaa";

describe("servedJobs", () => {
  it("lists each conversation once, newest first, and leaves out helpers and ended side talks", async () => {
    const { jobs } = served([
      facts("talk", "09:00", { tag: { creature: "pip", kind: "conversation" } }),
      facts("chore", "10:00", { tag: { creature: "pip", kind: "routine" } }),
      facts("plain", "11:00"),
      facts("helper", "12:00", { parent: "talk", tag: { creature: "pip", kind: "child" } }),
      facts("aside", "13:00", { tag: { creature: "pip", kind: "thread" }, ended: true }),
    ]);

    const { jobs: listed, projects } = await jobs.list();

    expect(listed.map(({ session, creature, kind }) => ({ session, creature, kind }))).toEqual([
      { session: "plain", creature: null, kind: "session" },
      { session: "chore", creature: "pip", kind: "routine" },
      { session: "talk", creature: "pip", kind: "conversation" },
    ]);
    expect(projects).toEqual([]);
  });

  it("counts a helper's requests on the job that sent it, whether the helper still runs or not", async () => {
    const { jobs } = served([facts("talk", "09:00"), facts("done", "09:30", { parent: "talk" })], {
      parentOf: (id) => (id === "running" ? "talk" : undefined),
      asks: () => [asking("running", "bash"), asking("done", "write"), asking("talk", "bash")],
    });

    expect((await jobs.list()).jobs).toMatchObject([
      { session: "talk", waiting: { asks: 3, tools: ["bash", "write"] } },
    ]);
  });

  it("answers a home only its own creatures' work, and names itself", async () => {
    const visiting = (workspace: string) => ({
      visiting: { key: "k", creature: { workspace, slug: "lark" } },
    });
    const { jobs } = served([
      facts("ours", "09:00", visiting(home)),
      facts("theirs", "10:00", visiting("bbbbbbbbbbbb")),
      facts("plain", "11:00"),
    ]);

    expect(await jobs.visiting(home)).toMatchObject({
      jobs: [{ session: "ours", project: null, creature: "lark", kind: "thread" }],
      projects: [{ project: "cccccccccccc", name: "booking-api", answering: true }],
    });
  });

  it("gathers a busy turn into one change", () => {
    vi.useFakeTimers();
    try {
      const { jobs, log } = served([]);
      const told = vi.fn();
      jobs.subscribe(told);
      log.record("talk", "session.state", {} as never);
      log.record("talk", "changes.updated", {} as never);
      expect(told).not.toHaveBeenCalled();
      vi.runAllTimers();
      expect(told).toHaveBeenCalledTimes(1);

      log.record("talk", "turn.delta", {} as never);
      vi.runAllTimers();
      expect(told).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

function served(stored: readonly SessionFacts[], sessions: Partial<JobSessions> = {}) {
  const log = new EventLog();
  const jobs = servedJobs({
    log,
    sessions: {
      facts: async () => stored,
      working: () => false,
      parentOf: () => undefined,
      changesOf: () => undefined,
      asks: () => [],
      ...sessions,
    },
    workspace: async () => ({
      anchor: { root: "/src/booking-api", source: "launch" },
      identity: "cccccccccccc",
      declared: false,
      contextDirs: [],
      missingContextDirs: [],
      focusDirs: [],
      trust: "trusted",
      readiness: "ready",
    }),
  });
  return { jobs, log };
}

function facts(id: string, time: string, more: Partial<SessionFacts> = {}): SessionFacts {
  const at = `2026-12-22T${time}:00.000Z`;
  return {
    id,
    directory: "/no/such/folder",
    title: id,
    createdAt: at,
    lastActivityAt: at,
    ended: false,
    ...more,
  };
}

function asking(sessionId: string, tool: string): PendingAsk {
  const askedAt = "2026-12-22T09:00:00.000Z";
  return { sessionId, callId: `${sessionId}-${tool}`, tool, arguments: {}, rules: [], askedAt };
}
