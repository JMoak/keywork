import type { EffortLevel, ModelReference } from "@keywork/engine";
import type { ChangesSummary, WaitingAsks } from "./host.ts";

export type JobKind = "conversation" | "thread" | "routine" | "session";

export interface Job {
  session: string;
  project: string | null;
  creature: string | null;
  kind: JobKind;
  title: string;
  createdAt: string;
  lastActivityAt: string;
  working: boolean;
  waiting: WaitingAsks;
  directory: string;
  branch?: string;
  model?: ModelReference;
  effort?: EffortLevel;
  mode?: string;
  changes?: ChangesSummary;
}

export interface JobProject {
  project: string;
  name: string;
  root: string;
  branch?: string;
  answering: boolean;
  readAt: string | null;
}

export interface JobsReport {
  jobs: readonly Job[];
  projects: readonly JobProject[];
}

export interface JobsPort {
  list(): Promise<JobsReport>;
  visiting(visitor: string): Promise<JobsReport>;
  subscribe(listener: () => void): () => void;
}
