import { basename } from "node:path";
import {
  type ChangesSummary,
  type EventLog,
  type Job,
  type JobProject,
  type JobsPort,
  type PendingAsk,
  type WireEventType,
  type WorkspaceReport,
  waitingIn,
} from "@keywork/server";
import { branchBook } from "./serve-branches.ts";
import type { ProjectJobs } from "./serve-project-jobs.ts";
import type { SessionFacts } from "./serve-session-index.ts";

export interface JobSessions {
  facts(): Promise<readonly SessionFacts[]>;
  working(id: string): boolean;
  parentOf(id: string): string | undefined;
  changesOf(id: string): ChangesSummary | undefined;
  asks(): readonly PendingAsk[];
}

export interface ServedJobsOptions {
  sessions: JobSessions;
  log: Pick<EventLog, "subscribe">;
  workspace(): Promise<WorkspaceReport>;
  projects?: ProjectJobs | undefined;
  gatherMs?: number | undefined;
}

export interface ServedJobs extends JobsPort {
  changed(): void;
  close(): void;
}

export const jobsGatherMs = 500;

export function servedJobs(options: ServedJobsOptions): ServedJobs {
  const { sessions, projects } = options;
  const listeners = new Set<() => void>();
  const changed = gathered(options.gatherMs ?? jobsGatherMs, () => {
    for (const listener of listeners) listener();
  });
  const { branchOf } = branchBook({ changed: changed.tell });
  const unfollow = options.log.subscribe(({ type }) => {
    if (movesJobs.has(type)) changed.tell();
  });
  const own = async (wanted: (facts: SessionFacts) => boolean) => {
    const facts = await sessions.facts();
    const waiting = waitingByJob(facts, sessions);
    return facts
      .filter((each) => isJob(each) && wanted(each))
      .map((each) => jobOf(each, waiting.get(each.id) ?? [], sessions));
  };
  const onBranch = (job: Job): Job => ({ ...job, ...branchIn(branchOf(job.directory)) });
  return {
    list: async () => {
      const [here, elsewhere] = await Promise.all([own(() => true), projects?.list()]);
      return {
        jobs: [...here, ...(elsewhere?.jobs ?? [])].sort(latestFirst).map(onBranch),
        projects: (elsewhere?.projects ?? []).map((project) => ({
          ...project,
          ...branchIn(branchOf(project.root)),
        })),
      };
    },
    visiting: async (visitor) => {
      const jobs = await own((facts) => facts.visiting?.creature.workspace === visitor);
      return {
        jobs: jobs.sort(latestFirst),
        projects: [placeOf(await options.workspace())],
      };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    changed: changed.tell,
    close: () => {
      unfollow();
      changed.stop();
      projects?.close();
    },
  };
}

const movesJobs: ReadonlySet<WireEventType> = new Set<WireEventType>([
  "turn.started",
  "child.finished",
  "session.state",
  "session.removed",
  "session.restored",
  "changes.updated",
  "gate.ask",
  "gate.permission",
  "creature.changed",
]);

function isJob({ parent, tag, ended }: SessionFacts): boolean {
  return parent === undefined && tag?.kind !== "child" && !ended;
}

function jobOf(facts: SessionFacts, asks: readonly PendingAsk[], sessions: JobSessions): Job {
  const changes = sessions.changesOf(facts.id) ?? facts.changes;
  return {
    session: facts.id,
    project: null,
    ...workerOf(facts),
    title: facts.title,
    createdAt: facts.createdAt,
    lastActivityAt: facts.lastActivityAt,
    working: sessions.working(facts.id),
    waiting: waitingIn(asks),
    directory: facts.directory,
    ...(facts.model !== undefined && { model: facts.model }),
    ...(facts.effort !== undefined && { effort: facts.effort }),
    ...(facts.mode !== undefined && { mode: facts.mode }),
    ...(changes !== undefined && { changes }),
  };
}

function workerOf({ tag, visiting }: SessionFacts): Pick<Job, "creature" | "kind"> {
  if (tag !== undefined && tag.kind !== "child") return { creature: tag.creature, kind: tag.kind };
  if (visiting !== undefined) return { creature: visiting.creature.slug, kind: "thread" };
  return { creature: null, kind: "session" };
}

function waitingByJob(
  facts: readonly SessionFacts[],
  sessions: JobSessions,
): Map<string, PendingAsk[]> {
  const stored = new Map(facts.map(({ id, parent }) => [id, parent]));
  const waiting = new Map<string, PendingAsk[]>();
  for (const ask of sessions.asks()) {
    const job = topOf(ask.sessionId, (id) => sessions.parentOf(id) ?? stored.get(id));
    waiting.set(job, [...(waiting.get(job) ?? []), ask]);
  }
  return waiting;
}

function topOf(id: string, parentOf: (id: string) => string | undefined): string {
  const passed = new Set<string>();
  let top = id;
  for (let up = parentOf(top); up !== undefined && !passed.has(up); up = parentOf(top)) {
    passed.add(top);
    top = up;
  }
  return top;
}

function placeOf({ identity, name, slug, anchor }: WorkspaceReport): JobProject {
  return {
    project: identity,
    name: name ?? slug ?? basename(anchor.root),
    root: anchor.root,
    answering: true,
    readAt: new Date().toISOString(),
  };
}

function branchIn(branch: string | undefined): { branch?: string } {
  return branch === undefined ? {} : { branch };
}

function latestFirst(a: Job, b: Job): number {
  return Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt);
}

function gathered(ms: number, act: () => void): { tell(): void; stop(): void } {
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  return {
    tell: () => {
      if (stopped || waiting !== undefined) return;
      waiting = setTimeout(() => {
        waiting = undefined;
        act();
      }, ms);
      waiting.unref?.();
    },
    stop: () => {
      stopped = true;
      clearTimeout(waiting);
    },
  };
}
