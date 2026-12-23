import { basename, join } from "node:path";
import type { Job, JobProject, JobsReport } from "@keywork/server";
import { jsonFileStore } from "@keywork/shared";

export interface ProjectJobsOptions {
  file: string;
  reached(): Promise<ReadonlyMap<string, ReadonlySet<string>>>;
  rootOf(project: string): Promise<string | undefined>;
  read(project: string): void;
  changed(): void;
  notice(text: string): void;
  now?: (() => number) | undefined;
}

export interface ProjectJobs {
  list(): Promise<JobsReport>;
  visited(project: string, answer: unknown): void;
  quiet(project: string): void;
  close(): void;
}

export const askedAgainAfterMs = 3_000;

export const readAgainAfterMs = 15_000;

export function projectJobsFileIn(workspaceState: string): string {
  return join(workspaceState, "project-jobs.json");
}

export function projectJobs(options: ProjectJobsOptions): ProjectJobs {
  const { now = Date.now } = options;
  const store = jsonFileStore<Record<string, KeptProject>>({
    file: options.file,
    mode: "lenient",
    private: true,
    validate: keptProjectsOf,
  });
  const kept = new Map(Object.entries(store.read() ?? {}));
  const answering = new Set<string>();
  const askedAt = new Map<string, number>();
  let saving: ReturnType<typeof setTimeout> | undefined;
  const save = () => {
    clearTimeout(saving);
    saving = undefined;
    try {
      store.write(Object.fromEntries(kept));
    } catch (cause) {
      options.notice(`the jobs last read from bound projects were not kept: ${String(cause)}`);
    }
  };
  const saveSoon = () => {
    saving ??= setTimeout(save, savedAfterMs);
    saving.unref?.();
  };
  const readInTime = (project: string) => {
    const wait = answering.has(project) ? readAgainAfterMs : askedAgainAfterMs;
    if (now() - (askedAt.get(project) ?? Number.NEGATIVE_INFINITY) < wait) return;
    askedAt.set(project, now());
    options.read(project);
  };
  const projectOf = async (project: string): Promise<JobProject | undefined> => {
    const found = kept.get(project);
    if (found !== undefined) {
      const { name, root, readAt } = found;
      return { project, name, root, answering: answering.has(project), readAt };
    }
    const root = await options.rootOf(project);
    return root === undefined
      ? undefined
      : { project, name: basename(root), root, answering: false, readAt: null };
  };
  return {
    list: async () => {
      const reached = await options.reached();
      for (const project of reached.keys()) readInTime(project);
      const projects = await Promise.all([...reached.keys()].map(projectOf));
      return {
        projects: projects.flatMap((project) => project ?? []).sort(byName),
        jobs: [...reached].flatMap(([project, creatures]) =>
          (kept.get(project)?.jobs ?? [])
            .filter(({ creature }) => creature !== null && creatures.has(creature))
            .map((job) => ({ ...job, project, working: job.working && answering.has(project) })),
        ),
      };
    },
    visited: (project, answer) => {
      const found = keptProjectOf(answer, new Date(now()).toISOString());
      if (found === undefined) return;
      const before = kept.get(project);
      const heard = answering.has(project);
      kept.set(project, found);
      answering.add(project);
      askedAt.set(project, now());
      if (heard && before !== undefined && sameWork(before, found)) return;
      saveSoon();
      options.changed();
    },
    quiet: (project) => {
      if (answering.delete(project)) options.changed();
    },
    close: () => {
      if (saving !== undefined) save();
    },
  };
}

interface KeptProject {
  name: string;
  root: string;
  readAt: string;
  jobs: Job[];
}

const savedAfterMs = 5_000;

function byName(a: JobProject, b: JobProject): number {
  return a.name.localeCompare(b.name) || a.project.localeCompare(b.project);
}

function sameWork(a: KeptProject, b: KeptProject): boolean {
  return JSON.stringify({ ...a, readAt: null }) === JSON.stringify({ ...b, readAt: null });
}

function keptProjectOf(answer: unknown, readAt: string): KeptProject | undefined {
  if (!isRecord(answer) || !Array.isArray(answer.jobs) || !Array.isArray(answer.projects))
    return undefined;
  const place: unknown = answer.projects[0];
  if (!isRecord(place) || typeof place.name !== "string" || typeof place.root !== "string")
    return undefined;
  return { name: place.name, root: place.root, readAt, jobs: answer.jobs.filter(isJobRow) };
}

function keptProjectsOf(data: unknown): Record<string, KeptProject> {
  if (!isRecord(data)) return {};
  return Object.fromEntries(Object.entries(data).filter(isKeptEntry));
}

function isKeptEntry(entry: [string, unknown]): entry is [string, KeptProject] {
  const [, project] = entry;
  return (
    isRecord(project) &&
    ["name", "root", "readAt"].every((name) => typeof project[name] === "string") &&
    Array.isArray(project.jobs) &&
    project.jobs.every(isJobRow)
  );
}

function isJobRow(row: unknown): row is Job {
  return (
    isRecord(row) &&
    ["session", "kind", "title", "createdAt", "lastActivityAt", "directory"].every(
      (name) => typeof row[name] === "string",
    ) &&
    typeof row.working === "boolean" &&
    isRecord(row.waiting) &&
    typeof row.waiting.asks === "number"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
