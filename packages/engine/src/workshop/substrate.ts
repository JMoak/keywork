import { randomBytes } from "node:crypto";
import type { DisplayPort } from "./display.ts";
import type { WorkshopSpec } from "./spec.ts";

export const substrateKinds = ["sbx", "compose", "host"] as const;

export type SubstrateKind = (typeof substrateKinds)[number];

export type WorkshopHealth = "up" | "resting" | "starting" | "unresponsive" | "down";

export type RaiseStage = "qualifying" | "downloading" | "building" | "sealing" | "sharing";

export interface WorkshopSubstrate {
  kind: SubstrateKind;
  availability(): Promise<SubstrateAvailability>;
  create(
    spec: WorkshopSpec,
    place?: WorkshopPlace,
    progress?: (stage: RaiseStage) => void,
  ): Promise<Workshop>;
  share?(workshop: Workshop, spec: WorkshopSpec, folders: readonly string[]): Promise<Workshop>;
  reach?(workshop: Workshop, spec: WorkshopSpec): Promise<ReachApplied>;
  awake?(workshop: Workshop): Promise<void>;
  filesMark?(workshop: Workshop): Promise<string | undefined>;
  filesChangedSince?(workshop: Workshop, mark: string): Promise<readonly ChangedFile[]>;
  start(workshop: Workshop): Promise<void>;
  stop(workshop: Workshop): Promise<void>;
  snapshot(workshop: Workshop, label: string): Promise<Snapshot>;
  fork(snapshot: Snapshot): Promise<Workshop>;
  exec(workshop: Workshop, cmd: Command): Promise<Exit>;
  files(workshop: Workshop): FileSystemPort;
  display(workshop: Workshop): DisplayPort | undefined;
  health(workshop: Workshop): Promise<WorkshopHealth>;
  remove(workshop: Workshop, keepDisk: boolean): Promise<void>;
  resources(workshop: Workshop, health: WorkshopHealth): Promise<MeasuredResources>;
  refusedConnections(workshop: Workshop): Promise<readonly RefusedConnection[]>;
}

export interface ReachApplied {
  readonly readable: readonly string[];
  readonly rules: Readonly<Record<string, readonly string[]>>;
  readonly changed: number;
}

export interface RefusedConnection {
  readonly host: string;
  readonly reason: string;
  readonly count: number;
  readonly firstAt: string;
  readonly lastAt: string;
}

export type SubstrateAvailability =
  | { readonly supported: true; readonly version: string | null }
  | { readonly supported: false; readonly reason: string; readonly facts?: RefusalFacts };

export const refusalCodes = [
  "sbx-missing",
  "sbx-unqualified",
  "sbx-downgrade",
  "sbx-selfcheck-failed",
  "share-home",
  "share-root",
  "share-state",
  "agent-open",
  "sbx-policy-unset",
  "egress-conflict",
  "no-substrate",
  "broker-missing",
  "workshop-held",
  "sbx-failed",
  "unhealthy",
  "busy",
] as const;

export type RefusalCode = (typeof refusalCodes)[number];

export interface EgressConflict {
  readonly host: string;
  readonly rule: string;
}

export interface RefusalFacts {
  readonly code: RefusalCode;
  readonly installed?: string;
  readonly qualified?: string;
  readonly highest?: string;
  readonly conflicts?: readonly EgressConflict[];
  readonly kind?: SubstrateKind;
  readonly broker?: string;
  readonly command?: string;
  readonly check?: string;
  readonly health?: WorkshopHealth;
  readonly workshop?: string;
  readonly folder?: string;
}

export interface MeasuredResources {
  readonly disk: { readonly usedBytes: number | null; readonly sizeBytes: number | null };
  readonly memory: { readonly usedBytes: number | null; readonly totalBytes: number | null };
  readonly at: string | null;
  readonly unmeasured: readonly string[];
}

export interface Workshop {
  readonly id: string;
  readonly creature: string;
  readonly substrate: SubstrateKind;
  readonly handle: string;
  readonly workdir: string;
  readonly workspace?: string | undefined;
  readonly unshared?: { readonly code: RefusalCode; readonly words: string } | undefined;
  readonly shares?: readonly string[] | undefined;
  readonly template?: string | undefined;
  readonly brokers: readonly string[];
  readonly limitations: readonly string[];
  readonly reach?: { readonly reads: readonly string[]; readonly sends: readonly string[] };
}

export interface ChangedFile {
  readonly path: string;
  readonly added: number;
  readonly deleted: number;
}

export interface WorkshopPlace {
  readonly workspace: string;
}

export interface Snapshot {
  readonly workshop: string;
  readonly label: string;
  readonly takenAt: string;
}

export interface Command {
  readonly run: string | readonly string[];
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

export interface Exit {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface FileSystemPort {
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<void>;
  list(path: string): Promise<FileListing>;
}

export interface FileEntry {
  readonly name: string;
  readonly kind: "file" | "directory" | "other";
  readonly sizeBytes: number;
}

export type FileListing =
  | { readonly kind: "directory"; readonly path: string; readonly entries: readonly FileEntry[] }
  | { readonly kind: "file"; readonly path: string; readonly sizeBytes: number };

export class WorkshopRefusal extends Error {
  constructor(
    readonly reason: "deferred" | "not-running" | "unhealthy" | "conflict" | "unavailable",
    message: string,
    readonly facts?: RefusalFacts,
  ) {
    super(message);
    this.name = "WorkshopRefusal";
  }
}

export const defaultExecTimeoutMs = 120_000;

export function deferredSnapshots(kind: SubstrateKind): WorkshopRefusal {
  return new WorkshopRefusal(
    "deferred",
    `snapshots and forks of ${kind} workshops are deferred past milestone one`,
  );
}

export function workshopId(creature: string): string {
  return `${creature}-${randomBytes(3).toString("hex")}`;
}

export function missingFile(path: string, workshop: Workshop): Error {
  return Object.assign(new Error(`${path} does not exist in workshop ${workshop.id}`), {
    code: "ENOENT",
  });
}

export function isMissingFile(cause: unknown): boolean {
  return (cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export function notRunning(workshop: Workshop): WorkshopRefusal {
  return new WorkshopRefusal("not-running", `workshop ${workshop.id} is not running`);
}
