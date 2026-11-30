import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PermissionRule } from "@keywork/shared";
import { z } from "zod";
import type { Tool } from "../tools.ts";
import { brokerHosts, type CredentialBroker } from "./brokers.ts";
import {
  appendEntry,
  type RefusalEntry,
  refusalLogFile,
  tailEntries,
  terminalLogFile,
  type WorkshopDetail,
  type WorkshopOperation,
  workshopDetailOf,
} from "./detail.ts";
import { type DisplayFrame, displayFrames } from "./display.ts";
import type { EverydayHost } from "./egress.ts";
import { bareHostLimitation } from "./host.ts";
import {
  type AskedBy,
  type AskedCall,
  answered,
  answersOf,
  emptyReach,
  forgotten,
  noticedRefusals,
  type ReachAsk,
  type ReachState,
  readReach,
  withRules,
  writeReach,
} from "./reach.ts";
import { everydayIn, workshopKitDir } from "./sbx.ts";
import {
  defaultShareLimits,
  insidePathOf,
  type ShareLimits,
  sharedAlready,
  shareOf,
  sharesOf,
} from "./share.ts";
import { describeIssue, parseWorkshopSpec, type WorkshopSpec, workshopSpecSchema } from "./spec.ts";
import {
  type ChangedFile,
  type FileListing,
  isMissingFile,
  type RaiseStage,
  type RefusalCode,
  type RefusalFacts,
  refusalCodes,
  type SubstrateKind,
  substrateKinds,
  type Workshop,
  type WorkshopHealth,
  type WorkshopPlace,
  WorkshopRefusal,
  type WorkshopSubstrate,
} from "./substrate.ts";
import {
  type TerminalEntry,
  type TerminalInput,
  type TerminalRun,
  terminalAccess,
  terminalCommandOf,
  terminalInputSchema,
  terminalOutcomeOf,
} from "./terminal.ts";
import { type WorkshopReadiness, workshopTools } from "./tools.ts";
import { type TurnLease, TurnRegistry } from "./turns.ts";

export type WorkshopState = "stopped" | "running";

export interface SubstrateSupport extends Partial<Omit<RefusalFacts, "code">> {
  readonly kind: SubstrateKind;
  readonly supported: boolean;
  readonly version: string | null;
  readonly reason: string | null;
  readonly code: RefusalCode | null;
  readonly limitations: readonly string[];
}

export interface SubstrateReport {
  readonly substrates: readonly SubstrateSupport[];
  readonly preferred: SubstrateKind | null;
}

export const substratePreference: readonly SubstrateKind[] = ["sbx", "compose", "host"];

export interface WorkshopView {
  readonly id: string;
  readonly creature: string;
  readonly substrate: SubstrateKind;
  readonly state: WorkshopState;
  readonly workdir: string;
  readonly brokers: readonly string[];
  readonly limitations: readonly string[];
  readonly display: boolean;
  readonly createdAt: string;
}

export interface WorkshopHealthReport {
  readonly id: string;
  readonly substrate: SubstrateKind;
  readonly health: WorkshopHealth;
  readonly limitations: readonly string[];
}

export interface WorkshopRemoval {
  readonly id: string;
  readonly keptDisk: boolean;
}

export type RefusalKind =
  | "invalid"
  | "forbidden"
  | "missing"
  | "conflict"
  | "deferred"
  | "unavailable"
  | "failed";

export interface Refusal {
  readonly refused: RefusalKind;
  readonly error: string;
}

export interface Refused extends Refusal, Partial<RefusalFacts> {}

export interface WorkshopChange {
  readonly change:
    | "created"
    | "started"
    | "stopped"
    | "removed"
    | "shared"
    | "unanswered"
    | "reach";
  readonly workshop: WorkshopView;
}

export interface WorkshopReachAsk extends ReachAsk {
  readonly workshop: string;
}

export interface ReachDone {
  readonly workshop: string;
  readonly host: string;
  readonly sends: boolean;
  readonly allowed: boolean;
  readonly session?: string;
  readonly request?: string;
  readonly call?: AskedCall;
}

export interface SeatPlace {
  readonly folder?: string;
  readonly since?: string;
  readonly session?: string;
}

export interface WorkshopSeat {
  readonly tools: Tool[];
  begin(request?: string): Promise<void>;
  changed(): Promise<readonly ChangedFile[]>;
  end(): Promise<void>;
}

export const fileContentLimit = 256 * 1024;

export type WorkshopFiles = { readonly workshop: string } & (
  | Extract<FileListing, { kind: "directory" }>
  | (Extract<FileListing, { kind: "file" }> & { readonly content: string | null })
);

export type RaiseStep =
  | { readonly stage: RaiseStage; readonly folder?: string }
  | ({ readonly stage: "refused" } & Refused);

export type WorkshopRaise = {
  readonly creature: string;
  readonly substrate: SubstrateKind;
  readonly at: string;
} & RaiseStep;

export interface WorkshopsOptions {
  readonly stateDir: string;
  readonly workspace?: string | undefined;
  readonly substrates: Partial<Record<SubstrateKind, WorkshopSubstrate>>;
  readonly brokers?: readonly CredentialBroker[];
  readonly now?: () => Date;
  readonly announce?: (change: WorkshopChange) => void;
  readonly raising?: (raise: WorkshopRaise) => void;
  readonly turns?: TurnRegistry;
  readonly shareLimits?: ShareLimits;
  readonly everyday?: () => Promise<readonly EverydayHost[]>;
}

export function isRefused(value: unknown): value is Refusal {
  return typeof value === "object" && value !== null && "refused" in value;
}

export class Workshops {
  private readonly brokers: readonly CredentialBroker[];
  private readonly now: () => Date;
  private readonly starting = new Map<string, Promise<Readied>>();
  private readonly reachTurns = new Map<string, Promise<unknown>>();
  private readonly turns: TurnRegistry;

  constructor(private readonly options: WorkshopsOptions) {
    this.brokers = options.brokers ?? [];
    this.now = options.now ?? (() => new Date());
    this.turns = options.turns ?? new TurnRegistry({ stateDir: options.stateDir });
  }

  forWorkspace(workspace: string): Workshops {
    return new Workshops({ ...this.options, workspace });
  }

  async list(): Promise<WorkshopView[]> {
    const records = await this.records();
    return records.map((record) => this.viewOf(record));
  }

  async substrates(): Promise<SubstrateReport> {
    const substrates = await Promise.all(substrateKinds.map((kind) => this.supportOf(kind)));
    const supported = (kind: SubstrateKind): boolean =>
      substrates.some((support) => support.kind === kind && support.supported);
    return { substrates, preferred: substratePreference.find(supported) ?? null };
  }

  async create(
    request: unknown,
    replacing?: string,
    then?: "start",
  ): Promise<WorkshopView | Refused> {
    const spec = parseWorkshopSpec(request);
    if ("invalid" in spec) return refusal("invalid", spec.invalid);
    const raised = await this.raise(spec, replacing, then === "start");
    if (isRefused(raised)) this.raising(spec, { stage: "refused", ...raised });
    return raised;
  }

  async specOf(id: string): Promise<WorkshopSpec | undefined> {
    return (await this.record(id))?.spec;
  }

  private async raise(
    spec: WorkshopSpec,
    replacing: string | undefined,
    startsNext: boolean,
  ): Promise<WorkshopView | Refused> {
    const blocked = await this.creationBlock(spec, replacing);
    if (blocked !== undefined) return blocked;
    const substrate = this.substrateFor(spec.substrate);
    if (isRefused(substrate)) return substrate;
    const availability = await substrate.availability();
    if (!availability.supported) {
      return refusal("unavailable", availability.reason, availability.facts);
    }
    const place = this.place();
    return this.attempt(async () => {
      const created = await substrate.create(spec, place, (stage) => this.raising(spec, { stage }));
      const workshop = place === undefined ? created : { ...created, workspace: place.workspace };
      const record: WorkshopRecord = {
        workshop,
        spec,
        state: "stopped",
        setup: spec.setup === undefined ? "none" : "pending",
        createdAt: this.now().toISOString(),
      };
      await this.save(record);
      await writeReach(this.recordDir(workshop.id), { ...emptyReach, seen: {} });
      if (startsNext) await this.markStarting(workshop.id);
      return this.announced("created", record);
    });
  }

  async start(id: string): Promise<WorkshopView | Refused> {
    try {
      await this.markStarting(id);
      return await this.started(id);
    } finally {
      if (knownId(id)) await rm(join(this.recordDir(id), startingFile), { force: true });
    }
  }

  private async markStarting(id: string): Promise<void> {
    if ((await this.record(id)) === undefined) return;
    await writeFile(join(this.recordDir(id), startingFile), "", "utf8");
  }

  private async healthOf(record: WorkshopRecord, substrate: WorkshopSubstrate) {
    if (record.state === "running") return substrate.health(record.workshop);
    const marker = await stat(join(this.recordDir(record.workshop.id), startingFile)).catch(
      () => undefined,
    );
    const starting = marker !== undefined && Date.now() - marker.mtimeMs < startingMs;
    return starting ? "starting" : "down";
  }

  private async started(id: string): Promise<WorkshopView | Refused> {
    return this.withRecord(id, "start", async (record, substrate) => {
      await this.answering(record, () => substrate.start(record.workshop));
      const reach = await this.inReach(id, (state) => this.reachApplied(record, substrate, state));
      if (isRefused(reach)) {
        await this.noted(
          id,
          `what the workshop may reach was not brought up to date: ${reach.error}`,
        );
      }
      const running: WorkshopRecord = { ...record, state: "running" };
      await this.save(running);
      const settled = await this.runSetup(running, substrate);
      this.announced("started", settled);
      return settled.setup === "pending"
        ? refusal("failed", `workshop ${id} started but its setup script failed`)
        : this.viewOf(settled);
    });
  }

  async stop(id: string): Promise<WorkshopView | Refused> {
    return this.withRecord(id, "stop", async (record, substrate) => {
      await substrate.stop(record.workshop);
      const stopped: WorkshopRecord = { ...record, state: "stopped" };
      await this.save(stopped);
      return this.announced("stopped", stopped);
    });
  }

  async health(id: string): Promise<WorkshopHealthReport | Refused> {
    return this.withRecord(id, "health", async (record, substrate) => ({
      id,
      substrate: record.workshop.substrate,
      health: await this.healthOf(record, substrate),
      limitations: record.workshop.limitations,
    }));
  }

  async remove(id: string, keepDisk: boolean): Promise<WorkshopRemoval | Refused> {
    return this.withRecord(id, "remove", async (record, substrate) => {
      await substrate.remove(record.workshop, keepDisk);
      await rm(this.recordDir(id), { recursive: true, force: true });
      this.announced("removed", { ...record, state: "stopped" });
      return { id, keptDisk: keepDisk };
    });
  }

  async display(id: string, signal: AbortSignal): Promise<AsyncIterable<DisplayFrame> | Refused> {
    return this.withRecord(id, "display", async (record, substrate) => {
      const display = substrate.display(record.workshop);
      if (display === undefined) {
        return refusal("unavailable", `a ${record.workshop.substrate} workshop has no display`);
      }
      return displayFrames(display, { signal });
    });
  }

  async files(id: string, path: string): Promise<WorkshopFiles | Refused> {
    return this.withRecord(id, "files", async (record, substrate) => {
      const port = substrate.files(record.workshop);
      try {
        const listing = await port.list(path);
        if (listing.kind === "directory") return { workshop: id, ...listing };
        const fits = listing.sizeBytes <= fileContentLimit;
        return { workshop: id, ...listing, content: fits ? await port.read(path) : null };
      } catch (cause) {
        if (!isMissingFile(cause)) throw cause;
        return refusal("missing", `${path} does not exist in workshop ${id}`);
      }
    });
  }

  async tools(id: string): Promise<Tool[] | Refused> {
    const seat = await this.seat(id);
    return isRefused(seat) ? seat : seat.tools;
  }

  async seat(id: string, place?: SeatPlace): Promise<WorkshopSeat | Refused> {
    const folder = place?.folder;
    return this.withRecord(id, "tools", async (record, substrate) => {
      let turn: SeatedTurn | undefined;
      const current = async (): Promise<Workshop> => {
        const latest = (await this.record(id))?.workshop ?? record.workshop;
        return folder === undefined
          ? latest
          : { ...latest, workdir: insidePathOf(resolve(folder)) };
      };
      const touched = async (): Promise<void> => {
        if (turn === undefined || turn.touched) return;
        turn.touched = true;
        const workshop = await current();
        turn.lease.keepAwake(async () => substrate.awake?.(await current()));
        if (!this.workdirShared(workshop)) turn.mark = await substrate.filesMark?.(workshop);
      };
      const readiness = this.readiness(id);
      const ready = async (): Promise<string | undefined> => {
        const notice = await readiness();
        await touched();
        const told = await this.takeTold(id);
        const lines = [notice, ...told].filter((line) => line !== undefined);
        return lines.length === 0 ? undefined : lines.join("\n");
      };
      const asked = (): AskedBy => ({ session: place?.session, request: turn?.request });
      const tools = workshopTools(this.watched(record, substrate), current, ready);
      return {
        tools:
          record.workshop.substrate === "host"
            ? tools
            : tools.map((tool) =>
                tool.name === "bash"
                  ? this.noticing(record, substrate, tool, current, asked)
                  : tool,
              ),
        begin: async (request) => {
          if (folder !== undefined) await this.sharedForTurn(id, folder);
          turn = { lease: await this.turns.hold(id), touched: false, mark: undefined, request };
        },
        changed: async () => {
          const mark = turn?.mark;
          if (mark === undefined || substrate.filesChangedSince === undefined) return [];
          return substrate.filesChangedSince(await current(), mark);
        },
        end: async () => {
          const ending = turn;
          turn = undefined;
          if (ending?.touched === true) {
            await substrate.awake?.(await current()).catch(() => undefined);
          }
          await ending?.lease.release();
        },
      };
    });
  }

  async share(
    id: string,
    folder: string,
    claimed: () => void = () => undefined,
  ): Promise<WorkshopView | Refused> {
    try {
      return await this.withRecord(id, "share", async (record, substrate) => {
        const verdict = shareOf(folder, this.shareLimits());
        if (verdict.kind === "refused") {
          return refusal("forbidden", verdict.words, { code: verdict.code, folder });
        }
        if (substrate.share === undefined) {
          return refusal(
            "unavailable",
            `a ${record.workshop.substrate} workshop cannot be given another folder`,
            { code: "no-substrate", kind: record.workshop.substrate },
          );
        }
        return this.sharedInto(id, verdict.host, substrate, claimed);
      });
    } finally {
      claimed();
    }
  }

  async shareFailure(id: string, folder: string): Promise<ShareFailure | undefined> {
    const text = await readFile(join(this.recordDir(id), shareFailureFile), "utf8").catch(() => "");
    const failure = shareFailureSchema.safeParse(text === "" ? undefined : JSON.parse(text));
    if (!failure.success) return undefined;
    return sameFolder(failure.data.folder, folder) ? failure.data : undefined;
  }

  private async sharedInto(
    id: string,
    folder: string,
    substrate: WorkshopSubstrate,
    claimed: () => void,
  ): Promise<WorkshopView | Refused> {
    for (;;) {
      const latest = await this.record(id);
      if (latest === undefined) return refusal("missing", `no workshop has id ${id}`);
      const shares = sharesOf(latest.workshop);
      if (sharedAlready(shares, folder)) return this.viewOf(latest);
      const claim = await this.turns.claimSharing(id);
      claimed();
      if (claim === undefined) {
        const waited = this.now().toISOString();
        await this.turns.untilNotSharing(id);
        const failed = await this.shareFailure(id, folder);
        if (failed !== undefined && failed.at >= waited) {
          return refusal("failed", failed.error, { code: "sbx-failed", folder });
        }
        continue;
      }
      try {
        await this.turns.untilNoTurns(id);
        this.raising(latest.spec, { stage: "sharing", folder });
        const remade = await substrate.share?.(await this.reaching(latest), latest.spec, [
          ...shares,
          folder,
        ]);
        const saved: WorkshopRecord = { ...latest, workshop: plainOf(remade ?? latest.workshop) };
        await this.save(saved);
        await this.reachRemade(saved, substrate);
        await rm(join(this.recordDir(id), shareFailureFile), { force: true });
        return this.announced("shared", saved);
      } catch (cause) {
        const refused = await this.attempt(async () => {
          throw cause;
        });
        if (!isRefused(refused)) throw cause;
        this.raising(latest.spec, { stage: "refused", ...refused, folder });
        const failure: ShareFailure = {
          folder,
          error: refused.error,
          at: this.now().toISOString(),
        };
        await writeFile(
          join(this.recordDir(id), shareFailureFile),
          JSON.stringify(failure),
          "utf8",
        );
        return refused;
      } finally {
        await claim.release();
      }
    }
  }

  private async sharedForTurn(id: string, folder: string): Promise<void> {
    const latest = await this.record(id);
    if (latest !== undefined && sharedAlready(sharesOf(latest.workshop), resolve(folder))) return;
    const failed = (await this.turns.sharing(id)) ? undefined : await this.shareFailure(id, folder);
    if (failed !== undefined) throw new Error(unsharedMessage(folder, failed.error));
    const shared = await this.share(id, folder);
    if (isRefused(shared)) throw new Error(unsharedMessage(folder, shared.error));
  }

  private workdirShared(workshop: Workshop): boolean {
    return sharesOf(workshop).some((folder) =>
      sameInside(insidePathOf(resolve(folder)), workshop.workdir),
    );
  }

  private shareLimits(): ShareLimits {
    return this.options.shareLimits ?? defaultShareLimits(this.options.stateDir);
  }

  async detail(
    id: string,
    grants: readonly PermissionRule[] = [],
  ): Promise<WorkshopDetail | Refused> {
    return this.withRecord(id, "detail", async (record, substrate) => {
      const health = await this.healthOf(record, substrate);
      return workshopDetailOf({
        view: this.viewOf(record),
        health,
        workshop: record.workshop,
        spec: record.spec,
        measured: await substrate.resources(record.workshop, health),
        refusals: await tailEntries<RefusalEntry>(this.recordDir(id), refusalLogFile),
        connections: await substrate.refusedConnections(record.workshop),
        access: terminalAccess(record.workshop, grants),
        terminal: await tailEntries<TerminalEntry>(this.recordDir(id), terminalLogFile),
        everyday: await this.everydayOf(record.workshop.substrate),
        reach: await readReach(this.recordDir(id)),
      });
    });
  }

  async exec(
    id: string,
    request: unknown,
    grants: readonly PermissionRule[] = [],
  ): Promise<TerminalRun | Refused> {
    const parsed = terminalInputSchema.safeParse(request);
    if (!parsed.success)
      return refusal("invalid", parsed.error.issues.map(describeIssue).join("; "));
    const input = parsed.data;
    return this.withRecord(id, "exec", async (record, substrate) => {
      const access = terminalAccess(record.workshop, grants);
      const outcome = access.allowed
        ? await this.attempt(() => substrate.exec(record.workshop, terminalCommandOf(input)))
        : refusal("forbidden", access.reason);
      await this.logTerminal(id, input, outcome);
      return isRefused(outcome) ? outcome : { workshop: id, ...outcome };
    });
  }

  async noted(id: string, words: string): Promise<void> {
    if ((await this.record(id)) === undefined) return;
    await this.logRefusal(id, "seal", { refused: "forbidden", error: words });
  }

  async reachAsks(id: string): Promise<WorkshopReachAsk[]> {
    if ((await this.record(id)) === undefined) return [];
    const state = await readReach(this.recordDir(id));
    return state.asking.map((ask) => ({ ...ask, workshop: id }));
  }

  async answerReach(
    id: string,
    host: string,
    sends: boolean,
    allowed: boolean,
  ): Promise<ReachDone | Refused> {
    return this.withRecord(id, "reach", async (record, substrate) => {
      let asked: ReachAsk | undefined;
      const done = await this.inReach(id, async (state) => {
        asked = state.asking.find((ask) => ask.host === host && ask.sends === sends);
        const next = answered(state, { host, sends }, allowed, this.now().toISOString());
        return allowed ? this.reachApplied(record, substrate, next) : next;
      });
      if (isRefused(done)) return done;
      this.announced("reach", record);
      const { session, request, call } = asked ?? {};
      return {
        workshop: id,
        host,
        sends,
        allowed,
        ...(session !== undefined && { session }),
        ...(request !== undefined && { request }),
        ...(call !== undefined && { call }),
      };
    });
  }

  async forgetReach(
    id: string,
    host: string,
    sendingOnly: boolean,
  ): Promise<WorkshopDetail | Refused> {
    const outcome = await this.withRecord(id, "reach", async (record, substrate) => {
      const done = await this.inReach(id, async (state) => {
        return this.reachApplied(record, substrate, forgotten(state, host, sendingOnly));
      });
      if (isRefused(done)) return done;
      this.announced("reach", record);
      return undefined;
    });
    return isRefused(outcome) ? outcome : this.detail(id);
  }

  private inReach(
    id: string,
    act: (state: ReachState) => Promise<ReachState | Refused>,
  ): Promise<ReachState | Refused> {
    const previous = this.reachTurns.get(id) ?? Promise.resolve();
    const next = previous.then(async () => {
      const dir = this.recordDir(id);
      const before = await readReach(dir);
      const outcome = await this.attempt(() => act(before));
      const changed = JSON.stringify(outcome) !== JSON.stringify(before);
      if (!isRefused(outcome) && changed && (await this.record(id)) !== undefined) {
        await writeReach(dir, outcome);
      }
      return outcome;
    });
    this.reachTurns.set(
      id,
      next.catch(() => undefined),
    );
    return next;
  }

  private async reachApplied(
    record: WorkshopRecord,
    substrate: WorkshopSubstrate,
    state: ReachState,
  ): Promise<ReachState> {
    if (substrate.reach === undefined) return state;
    const workshop = { ...record.workshop, reach: answersOf(state) };
    return withRules(state, (await substrate.reach(workshop, record.spec)).rules);
  }

  private async reachRemade(record: WorkshopRecord, substrate: WorkshopSubstrate): Promise<void> {
    const id = record.workshop.id;
    const done = await this.inReach(id, (state) =>
      this.reachApplied(record, substrate, { ...state, seen: {} }),
    );
    if (isRefused(done)) await this.noted(id, `what the workshop may reach: ${done.error}`);
  }

  private async reaching(record: WorkshopRecord): Promise<Workshop> {
    return {
      ...record.workshop,
      reach: answersOf(await readReach(this.recordDir(record.workshop.id))),
    };
  }

  toldLines(id: string): Promise<string[]> {
    return this.takeTold(id);
  }

  private async takeTold(id: string): Promise<string[]> {
    let told: string[] = [];
    await this.inReach(id, async (state) => {
      told = [...state.told];
      return told.length === 0 ? state : { ...state, told: [] };
    });
    return told;
  }

  private noticing(
    record: WorkshopRecord,
    substrate: WorkshopSubstrate,
    tool: Tool,
    current: () => Promise<Workshop>,
    asked: () => AskedBy,
  ): Tool {
    return {
      ...tool,
      execute: async (args, signal) => {
        const output = await tool.execute(args, signal);
        const by = { ...asked(), call: { tool: tool.name, arguments: args } };
        const notices = await this.refusalsNoticed(record, substrate, await current(), by).catch(
          (): string[] => [],
        );
        if (notices.length === 0) return output;
        const gap = output === "" || output.endsWith("\n") ? "" : "\n";
        return `${output}${gap}${notices.join("\n")}\n`;
      },
    };
  }

  private async refusalsNoticed(
    record: WorkshopRecord,
    substrate: WorkshopSubstrate,
    workshop: Workshop,
    asked: AskedBy,
  ): Promise<string[]> {
    const id = record.workshop.id;
    const connections = await substrate.refusedConnections(workshop);
    const everyday = await this.everydayOf(record.workshop.substrate);
    let notices: readonly string[] = [];
    let raised = 0;
    await this.inReach(id, async (state) => {
      const readable = readableHosts(record.spec, everyday, state);
      const noticed = noticedRefusals(
        state,
        connections,
        (host) => readable.has(host),
        this.now().toISOString(),
        asked,
      );
      notices = noticed.notices;
      raised = noticed.raised.length;
      return noticed.state;
    });
    if (raised > 0) this.announced("reach", record);
    return [...notices];
  }

  private async everydayOf(kind: SubstrateKind): Promise<readonly EverydayHost[]> {
    if (kind === "host") return [];
    return (await this.options.everyday?.()) ?? everydayIn(workshopKitDir);
  }

  async trouble(id: string): Promise<WorkshopTrouble | undefined> {
    const text = await readFile(join(this.recordDir(id), troubleFile), "utf8").catch(() => "");
    const found = troubleSchema.safeParse(text === "" ? undefined : JSON.parse(text));
    return found.success ? { workshop: id, ...found.data } : undefined;
  }

  async remake(id: string): Promise<WorkshopView | Refused> {
    return this.withRecord(id, "start", async (record, substrate) => {
      if (substrate.share === undefined) {
        return refusal(
          "unavailable",
          `a ${record.workshop.substrate} workshop cannot be made again`,
          {
            code: "no-substrate",
            kind: record.workshop.substrate,
          },
        );
      }
      const claim = await this.turns.claimSharing(id);
      if (claim === undefined) {
        return refusal("conflict", `workshop ${id} is being made again already`, { code: "busy" });
      }
      try {
        await this.turns.untilNoTurns(id);
        const latest = (await this.record(id)) ?? record;
        const remade = await substrate.share(
          await this.reaching(latest),
          latest.spec,
          sharesOf(latest.workshop),
        );
        const saved: WorkshopRecord = { ...latest, workshop: plainOf(remade) };
        await this.save(saved);
        await this.reachRemade(saved, substrate);
      } finally {
        await claim.release();
      }
      return this.start(id);
    });
  }

  async restartRunning(): Promise<Refused[]> {
    const troubled = await Promise.all(
      (await this.records()).map(
        async (record) => (await this.trouble(record.workshop.id)) !== undefined,
      ),
    );
    const running = (await this.records()).filter(
      (record, index) => record.state === "running" && troubled[index] !== true,
    );
    const outcomes = await Promise.all(running.map((record) => this.start(record.workshop.id)));
    return outcomes.filter(isRefused);
  }

  private place(): WorkshopPlace | undefined {
    const { workspace } = this.options;
    return workspace === undefined ? undefined : { workspace };
  }

  private readiness(id: string): WorkshopReadiness {
    return async () => {
      const pending = this.starting.get(id);
      if (pending !== undefined) return startedNotice(id, (await pending).outcome, false);
      const ready = this.startIfStopped(id).finally(() => this.starting.delete(id));
      this.starting.set(id, ready);
      const { outcome, started } = await ready;
      return startedNotice(id, outcome, started);
    };
  }

  private async startIfStopped(id: string): Promise<Readied> {
    const trouble = await this.trouble(id);
    if (trouble !== undefined) {
      return { outcome: refusal("unavailable", unansweredWords(trouble)), started: false };
    }
    if ((await this.record(id))?.state === "running") return { outcome: undefined, started: false };
    return { outcome: await this.start(id), started: true };
  }

  private async answering<Result>(
    record: WorkshopRecord,
    act: () => Promise<Result>,
  ): Promise<Result> {
    const file = join(this.recordDir(record.workshop.id), troubleFile);
    try {
      const result = await act();
      await rm(file, { force: true });
      return result;
    } catch (cause) {
      if (cause instanceof WorkshopRefusal && cause.facts?.health === "unresponsive") {
        const trouble = { since: this.now().toISOString(), failure: cause.message };
        await writeFile(file, JSON.stringify(trouble), "utf8");
        this.announced("unanswered", record);
      }
      throw cause;
    }
  }

  private watched(record: WorkshopRecord, substrate: WorkshopSubstrate): WorkshopSubstrate {
    return {
      ...substrate,
      exec: (workshop, command) => this.answering(record, () => substrate.exec(workshop, command)),
      files: (workshop) => {
        const port = substrate.files(workshop);
        return {
          read: (path) => this.answering(record, () => port.read(path)),
          write: (path, content) => this.answering(record, () => port.write(path, content)),
          list: (path) => this.answering(record, () => port.list(path)),
        };
      },
    };
  }

  private raising(spec: WorkshopSpec, step: RaiseStep): void {
    this.options.raising?.({
      creature: spec.creature,
      substrate: spec.substrate,
      at: this.now().toISOString(),
      ...step,
    });
  }

  private async creationBlock(
    spec: WorkshopSpec,
    replacing: string | undefined,
  ): Promise<Refused | undefined> {
    if (spec.gpu) return refusal("deferred", "GPU passthrough is deferred past milestone one");
    const existing = (await this.records()).find(
      (record) => record.workshop.creature === spec.creature,
    );
    if (existing !== undefined && existing.workshop.id !== replacing) {
      return refusal(
        "conflict",
        `${spec.creature} already has workshop ${existing.workshop.id}; two creatures never share one and a creature keeps one`,
        { code: "workshop-held", workshop: existing.workshop.id },
      );
    }
    for (const name of spec.brokers) {
      const broker = this.brokers.find((candidate) => candidate.name === name);
      if (broker === undefined || (await broker.reveal()) === undefined) {
        return refusal("unavailable", `the node holds no ${name} credential to broker`, {
          code: "broker-missing",
          broker: name,
        });
      }
    }
    return undefined;
  }

  private substrateFor(kind: SubstrateKind): WorkshopSubstrate | Refused {
    return (
      this.options.substrates[kind] ??
      refusal("unavailable", `this node has no ${kind} substrate`, { code: "no-substrate", kind })
    );
  }

  private async supportOf(kind: SubstrateKind): Promise<SubstrateSupport> {
    const limitations = kind === "host" ? [bareHostLimitation] : [];
    const substrate = this.options.substrates[kind];
    const availability = (await substrate?.availability()) ?? {
      supported: false as const,
      reason: `this node has no ${kind} substrate`,
    };
    if (availability.supported) {
      return {
        kind,
        supported: true,
        version: availability.version,
        reason: null,
        code: null,
        limitations,
      };
    }
    const { code = "no-substrate", ...facts } = availability.facts ?? {};
    return {
      kind,
      supported: false,
      version: null,
      reason: availability.reason,
      code,
      ...facts,
      limitations,
    };
  }

  private async withRecord<Result>(
    id: string,
    operation: WorkshopOperation,
    act: (record: WorkshopRecord, substrate: WorkshopSubstrate) => Promise<Result | Refused>,
  ): Promise<Result | Refused> {
    const record = await this.record(id);
    if (record === undefined) return refusal("missing", `no workshop has id ${id}`);
    const substrate = this.substrateFor(record.workshop.substrate);
    const outcome = isRefused(substrate)
      ? substrate
      : await this.attempt(() => act(record, substrate));
    if (isRefused(outcome) && operation !== "remove") await this.logRefusal(id, operation, outcome);
    return outcome;
  }

  private async logRefusal(
    id: string,
    operation: WorkshopOperation,
    refused: Refused,
  ): Promise<void> {
    const entry: RefusalEntry = { at: this.now().toISOString(), operation, ...refused };
    await appendEntry(this.recordDir(id), refusalLogFile, entry);
  }

  private async logTerminal(
    id: string,
    input: TerminalInput,
    outcome: Parameters<typeof terminalOutcomeOf>[0],
  ): Promise<void> {
    const entry: TerminalEntry = {
      at: this.now().toISOString(),
      tool: "bash",
      origin: "keeper",
      input,
      outcome: terminalOutcomeOf(outcome),
    };
    await appendEntry(this.recordDir(id), terminalLogFile, entry);
  }

  private async attempt<Result>(act: () => Promise<Result | Refused>): Promise<Result | Refused> {
    try {
      return await act();
    } catch (cause) {
      if (cause instanceof WorkshopRefusal) {
        return refusal(refusalKindOf(cause), cause.message, cause.facts);
      }
      if (cause instanceof Error) return refusal("failed", cause.message, factsCarriedBy(cause));
      throw cause;
    }
  }

  private async runSetup(
    record: WorkshopRecord,
    substrate: WorkshopSubstrate,
  ): Promise<WorkshopRecord> {
    if (record.setup !== "pending" || record.spec.setup === undefined) return record;
    const exit = await substrate.exec(record.workshop, { run: record.spec.setup });
    if (exit.code !== 0 || exit.timedOut) return record;
    const done: WorkshopRecord = { ...record, setup: "done" };
    await this.save(done);
    return done;
  }

  private announced(change: WorkshopChange["change"], record: WorkshopRecord): WorkshopView {
    const workshop = this.viewOf(record);
    this.options.announce?.({ change, workshop });
    return workshop;
  }

  private viewOf(record: WorkshopRecord): WorkshopView {
    const { workshop } = record;
    return {
      id: workshop.id,
      creature: workshop.creature,
      substrate: workshop.substrate,
      state: record.state,
      workdir: workshop.workdir,
      brokers: workshop.brokers,
      limitations: workshop.limitations,
      display: this.options.substrates[workshop.substrate]?.display(workshop) !== undefined,
      createdAt: record.createdAt,
    };
  }

  private workshopsDir(): string {
    return join(this.options.stateDir, "workshops");
  }

  private recordDir(id: string): string {
    return join(this.workshopsDir(), id);
  }

  private async save(record: WorkshopRecord): Promise<void> {
    const dir = this.recordDir(record.workshop.id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, recordFile), `${JSON.stringify(record, null, 2)}\n`, "utf8");
  }

  private async record(id: string): Promise<WorkshopRecord | undefined> {
    if (!knownId(id)) return undefined;
    try {
      const text = await readFile(join(this.recordDir(id), recordFile), "utf8");
      return workshopRecordSchema.parse(JSON.parse(text));
    } catch {
      return undefined;
    }
  }

  private async records(): Promise<WorkshopRecord[]> {
    const ids = await readdir(this.workshopsDir()).catch(() => []);
    const records = await Promise.all(ids.map((id) => this.record(id)));
    return records
      .filter((record): record is WorkshopRecord => record !== undefined)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }
}

const recordFile = "workshop.json";

const startingFile = "starting";

const startingMs = 10 * 60_000;

function knownId(id: string): boolean {
  return /^[a-z0-9-]+$/.test(id);
}

const workshopRecordSchema = z.object({
  workshop: z.object({
    id: z.string(),
    creature: z.string(),
    substrate: z.enum(substrateKinds),
    handle: z.string(),
    workdir: z.string(),
    workspace: z.string().optional(),
    unshared: z.object({ code: z.enum(refusalCodes), words: z.string() }).optional(),
    shares: z.array(z.string()).optional(),
    template: z.string().optional(),
    brokers: z.array(z.string()),
    limitations: z.array(z.string()),
  }),
  spec: workshopSpecSchema,
  state: z.enum(["stopped", "running"]),
  setup: z.enum(["none", "pending", "done"]),
  createdAt: z.string(),
});

interface WorkshopRecord {
  readonly workshop: Workshop;
  readonly spec: WorkshopSpec;
  readonly state: WorkshopState;
  readonly setup: "none" | "pending" | "done";
  readonly createdAt: string;
}

function refusal(refused: RefusalKind, error: string, facts?: RefusalFacts): Refused {
  return { refused, error, ...facts };
}

function plainOf(workshop: Workshop): Workshop {
  const { reach: _reach, ...plain } = workshop;
  return plain;
}

function readableHosts(
  spec: WorkshopSpec,
  everyday: readonly EverydayHost[],
  state: ReachState,
): Set<string> {
  const answers = answersOf(state);
  return new Set([
    ...everyday.map(({ host }) => host),
    ...spec.egress.flatMap((rule) => ("port" in rule ? [] : [rule.host])),
    ...brokerHosts(spec.brokers),
    ...answers.reads,
    ...answers.sends,
  ]);
}

function factsCarriedBy(cause: Error): RefusalFacts | undefined {
  const facts = (cause as { facts?: unknown }).facts;
  return typeof facts === "object" && facts !== null && "code" in facts
    ? (facts as RefusalFacts)
    : undefined;
}

interface Readied {
  readonly outcome: WorkshopView | Refused | undefined;
  readonly started: boolean;
}

interface SeatedTurn {
  readonly lease: TurnLease;
  touched: boolean;
  mark: string | undefined;
  readonly request: string | undefined;
}

export interface ShareFailure {
  readonly folder: string;
  readonly error: string;
  readonly at: string;
}

const shareFailureFile = "share-failed.json";

const troubleFile = "unanswered.json";

const troubleSchema = z.object({ since: z.string(), failure: z.string() });

export interface WorkshopTrouble {
  readonly workshop: string;
  readonly since: string;
  readonly failure: string;
}

function unansweredWords(trouble: WorkshopTrouble): string {
  return `workshop ${trouble.workshop} does not answer even after it was stopped and woken once (${trouble.failure}), and a question about it waits for the keeper at the porch`;
}

const shareFailureSchema = z.object({ folder: z.string(), error: z.string(), at: z.string() });

function sameFolder(left: string, right: string): boolean {
  return sharedAlready([left], right) && sharedAlready([right], left);
}

function unsharedMessage(folder: string, error: string): string {
  return `this thread's folder ${folder} could not be shared into the creature's sealed workshop (${error}), so the thread runs nowhere: nothing of it runs on this machine outside the workshop`;
}

function sameInside(inside: string, workdir: string): boolean {
  return workdir === inside || workdir.startsWith(`${inside}/`);
}

function startedNotice(
  id: string,
  outcome: WorkshopView | Refused | undefined,
  startedHere: boolean,
): string | undefined {
  if (isRefused(outcome)) throw new Error(unstartableMessage(id, outcome.error));
  return startedHere ? `workshop ${id} was stopped · started it for this call` : undefined;
}

function unstartableMessage(id: string, error: string): string {
  return `workshop ${id} is stopped and could not start (${error}) · no file or shell tool runs until it does; tell the keeper so in words, who can start it from the workshop pane, and call no more tools`;
}

function refusalKindOf(cause: WorkshopRefusal): RefusalKind {
  switch (cause.reason) {
    case "deferred":
      return "deferred";
    case "conflict":
      return "conflict";
    case "not-running":
      return "conflict";
    default:
      return "unavailable";
  }
}
