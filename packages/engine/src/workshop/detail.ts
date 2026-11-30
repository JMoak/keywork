import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { brokerHosts } from "./brokers.ts";
import type { EgressRule, EverydayHost } from "./egress.ts";
import type { ReachState } from "./reach.ts";
import { folderShare, sharesOf } from "./share.ts";
import type { WorkshopSpec } from "./spec.ts";
import type {
  MeasuredResources,
  RefusedConnection,
  SubstrateKind,
  Workshop,
  WorkshopHealth,
} from "./substrate.ts";
import type { TerminalAccess, TerminalEntry } from "./terminal.ts";
import type { RefusalKind, WorkshopView } from "./workshops.ts";

export type WorkshopOperation =
  | "start"
  | "stop"
  | "health"
  | "remove"
  | "display"
  | "tools"
  | "detail"
  | "exec"
  | "files"
  | "move"
  | "seal"
  | "share"
  | "reach";

export interface WorkshopDetail extends WorkshopView {
  readonly health: WorkshopHealth;
  readonly workspace: WorkspaceReach;
  readonly egress: EgressReport;
  readonly resources: ResourceReport;
  readonly refusals: RefusalReport;
  readonly terminal: TerminalReport;
}

export interface WorkspaceReach {
  readonly access: "direct" | "shared" | "working-copy" | "none";
  readonly unshared: Workshop["unshared"] | null;
  readonly path: string | null;
  readonly returns: string;
  readonly shares: readonly SharedFolderView[];
}

export interface SharedFolderView {
  readonly path: string;
  readonly inside: string;
  readonly readOnly: readonly string[];
}

export interface EgressReport {
  readonly policy: "deny-all" | "none";
  readonly enforced: boolean;
  readonly rules: readonly EgressRule[];
  readonly brokerHosts: readonly string[];
  readonly everyday: readonly EverydayHost[];
  readonly allowed: readonly AllowedHost[];
  readonly refused: readonly KeptRefused[];
  readonly asking: readonly AskedHost[];
}

export interface AllowedHost {
  readonly host: string;
  readonly sends: boolean;
  readonly at: string;
  readonly rules: readonly string[];
}

export interface KeptRefused {
  readonly host: string;
  readonly sends: boolean;
  readonly at: string;
}

export interface AskedHost {
  readonly host: string;
  readonly sends: boolean;
  readonly since: string;
}

export interface ResourceReport {
  readonly cpus: number;
  readonly memory: string;
  readonly disks: { readonly rootGb: number; readonly dockerGb: number } | null;
  readonly measured: MeasuredResources;
}

export interface RefusalEntry {
  readonly at: string;
  readonly operation: WorkshopOperation;
  readonly refused: RefusalKind;
  readonly error: string;
}

export interface RefusalReport {
  readonly entries: readonly RefusalEntry[];
  readonly connections: readonly RefusedConnection[];
  readonly unreported: string;
}

export interface TerminalReport extends TerminalAccess {
  readonly log: readonly TerminalEntry[];
}

export interface DetailFacts {
  readonly view: WorkshopView;
  readonly health: WorkshopHealth;
  readonly workshop: Pick<Workshop, "workspace" | "unshared" | "shares" | "substrate" | "workdir">;
  readonly spec: WorkshopSpec;
  readonly measured: MeasuredResources;
  readonly refusals: readonly RefusalEntry[];
  readonly connections: readonly RefusedConnection[];
  readonly access: TerminalAccess;
  readonly terminal: readonly TerminalEntry[];
  readonly everyday?: readonly EverydayHost[];
  readonly reach?: ReachState;
}

export const logTail = 50;

export const refusalLogFile = "refusals.jsonl";

export const terminalLogFile = "terminal.jsonl";

export const unreportedConnections: Readonly<Record<SubstrateKind, string>> = {
  sbx: "sbx keeps one row for each refused host and port, with a count and the first and last time; single attempts are not listed",
  compose: "the Compose box is not qualified on this node, so it refuses and lists nothing",
  host: "a bare host has no egress policy, so no connection is refused and none can be listed",
};

export function workshopDetailOf(facts: DetailFacts): WorkshopDetail {
  const { view, spec } = facts;
  const sealed = view.substrate !== "host";
  return {
    ...view,
    health: facts.health,
    workspace: {
      ...reachOf(view.substrate, facts.workshop.workspace, view.workdir),
      unshared: facts.workshop.unshared ?? null,
      shares: sharesOf(facts.workshop).map((folder) => {
        const share = folderShare(folder);
        return { path: share.host, inside: share.inside, readOnly: share.masked };
      }),
    },
    egress: {
      policy: sealed ? "deny-all" : "none",
      enforced: sealed,
      rules: spec.egress,
      brokerHosts: brokerHosts(view.brokers),
      everyday: sealed ? (facts.everyday ?? []) : [],
      allowed: (facts.reach?.answers ?? [])
        .filter((answer) => answer.allowed)
        .map(({ host, sends, at, rules }) => ({ host, sends, at, rules })),
      refused: (facts.reach?.answers ?? [])
        .filter((answer) => !answer.allowed)
        .map(({ host, sends, at }) => ({ host, sends, at })),
      asking: (facts.reach?.asking ?? []).map(({ host, sends, since }) => ({ host, sends, since })),
    },
    resources: {
      cpus: spec.cpus,
      memory: spec.memory,
      disks: sealed ? spec.disks : null,
      measured: facts.measured,
    },
    refusals: {
      entries: facts.refusals,
      connections: facts.connections,
      unreported: unreportedConnections[view.substrate],
    },
    terminal: { ...facts.access, log: facts.terminal },
  };
}

export const directReturns =
  "in place: a bare host workshop works in the workspace itself, its jail is the workspace path, and its home keeps only the workshop's own state";

export const sealedReturns =
  "through the creature's own file tools and what it delivers: this workspace is not shared into the microVM and nothing of it is copied in, so the creature works on the microVM's own disk; a project it is given a thread in is shared in place and listed in shares";

export const sharedReturns =
  "in place: the workspace is shared into the microVM, so what the creature changes is the workspace itself; its .git, .keywork and .stead stay read-only to it, and nothing else of this machine is shared";

const unsharedWorkdir = "/home/agent/workspace";

export const homelessReturns =
  "nothing: this bare host workshop was raised outside a workspace and works only in its own home; remove it and raise it again from the workspace";

export async function appendEntry(dir: string, file: string, entry: object): Promise<void> {
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, file), `${JSON.stringify(entry)}\n`, "utf8");
}

export async function tailEntries<Entry>(dir: string, file: string): Promise<Entry[]> {
  const text = await readFile(join(dir, file), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-logTail)
    .flatMap((line) => parsedLine<Entry>(line));
}

function reachOf(
  substrate: SubstrateKind,
  workspace: string | undefined,
  workdir: string,
): Omit<WorkspaceReach, "unshared" | "shares"> {
  if (substrate !== "host" && workspace !== undefined && workdir !== unsharedWorkdir) {
    return { access: "shared", path: workspace, returns: sharedReturns };
  }
  if (substrate !== "host") {
    return { access: "working-copy", path: workspace ?? null, returns: sealedReturns };
  }
  return workspace === undefined
    ? { access: "none", path: null, returns: homelessReturns }
    : { access: "direct", path: workspace, returns: directReturns };
}

function parsedLine<Entry>(line: string): Entry[] {
  try {
    return [JSON.parse(line) as Entry];
  } catch {
    return [];
  }
}
