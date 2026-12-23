import { join } from "node:path";
import type { Job } from "@keywork/server";
import { scratchDirs } from "@keywork/shared/testing";
import { describe, expect, it, vi } from "vitest";
import { askedAgainAfterMs, projectJobs, readAgainAfterMs } from "./serve-project-jobs.ts";

const tempDir = scratchDirs("keywork-project-jobs-");
const project = "a1b2c3d4e5f6";
const root = "/src/booking-api";

describe("projectJobs", () => {
  it("keeps what a project last answered across a restart, with nothing working until it answers", async () => {
    const { open } = await book();
    const before = open();
    before.visited(project, answer([job("one", "lark"), job("two", "robin")]));
    expect(await before.list()).toMatchObject({
      jobs: [{ session: "one", project, working: true }],
      projects: [{ project, name: "booking-api", root, answering: true }],
    });
    before.close();

    const { jobs, projects } = await open().list();
    expect(jobs).toMatchObject([{ session: "one", project, working: false }]);
    expect(projects).toEqual([
      { project, name: "booking-api", root, answering: false, readAt: "2026-12-22T09:00:00.000Z" },
    ]);
  });

  it("tells when a project's work moved or it fell silent, not when a read found the same", async () => {
    const { open, changed } = await book();
    const jobs = open();
    jobs.visited(project, answer([job("one", "lark")]));
    jobs.visited(project, answer([job("one", "lark")]));
    expect(changed).toHaveBeenCalledTimes(1);
    jobs.visited(project, answer([{ ...job("one", "lark"), working: false }]));
    expect(changed).toHaveBeenCalledTimes(2);
    jobs.quiet(project);
    jobs.quiet(project);
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it("asks a project again when the list is read, sooner while it is silent", async () => {
    const { open, read, pass } = await book();
    const jobs = open();
    await jobs.list();
    await jobs.list();
    expect(read).toHaveBeenCalledTimes(1);
    pass(askedAgainAfterMs);
    await jobs.list();
    expect(read).toHaveBeenCalledTimes(2);

    jobs.visited(project, answer([]));
    pass(askedAgainAfterMs);
    await jobs.list();
    expect(read).toHaveBeenCalledTimes(2);
    pass(readAgainAfterMs);
    await jobs.list();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("shows a project it never read by the folder work was done in, or not at all", async () => {
    const { open } = await book();
    expect(await open({ rootOf: async () => root }).list()).toEqual({
      jobs: [],
      projects: [{ project, name: "booking-api", root, answering: false, readAt: null }],
    });
    expect(await open().list()).toEqual({ jobs: [], projects: [] });
  });
});

async function book() {
  const file = join(await tempDir(), "project-jobs.json");
  let at = Date.parse("2026-12-22T09:00:00.000Z");
  const changed = vi.fn();
  const read = vi.fn();
  const open = (more: { rootOf?: () => Promise<string | undefined> } = {}) =>
    projectJobs({
      file,
      reached: async () => new Map([[project, new Set(["lark"])]]),
      rootOf: async () => undefined,
      read,
      changed,
      notice: (text) => expect.fail(text),
      now: () => at,
      ...more,
    });
  return {
    open,
    changed,
    read,
    pass: (ms: number) => {
      at += ms;
    },
  };
}

function answer(jobs: readonly Job[]) {
  const readAt = "2026-12-22T08:59:59.000Z";
  return { jobs, projects: [{ project, name: "booking-api", root, answering: true, readAt }] };
}

function job(session: string, creature: string): Job {
  return {
    session,
    project: null,
    creature,
    kind: "thread",
    title: session,
    createdAt: "2026-12-22T08:00:00.000Z",
    lastActivityAt: "2026-12-22T08:30:00.000Z",
    working: true,
    waiting: { asks: 0, tools: [] },
    directory: root,
  };
}
