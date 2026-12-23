import { isEffortLevel } from "../provider.ts";
import { localTimeZone } from "../routines/zone.ts";
import type { LinkLooking, OutsideDialect, OutsideSighting } from "./dialect.ts";
import { type LimitSaid, limitEnd } from "./limit.ts";
import type { ProgramCommand } from "./program.ts";
import type { ReadingShelf } from "./shelf.ts";
import type {
  OutsideAgentReport,
  OutsideAgents,
  OutsideMode,
  OutsideModel,
  PlanReading,
  PlanWindow,
} from "./types.ts";

export interface OutsideReporterOptions {
  readonly dialects: readonly OutsideDialect[];
  readonly cwd: string;
  readonly answerMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  /** The time zone a time is told in. Left out, this machine's own. */
  readonly zone?: string | undefined;
  readonly shelf?: ReadingShelf | undefined;
  find(dialect: OutsideDialect): ProgramCommand | undefined;
  notice(text: string): void;
}

export class OutsideReporter implements OutsideAgents {
  private readonly readings = new Map<string, AgentReading>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly options: OutsideReporterOptions) {}

  report({ fresh = false }: { fresh?: boolean } = {}): Promise<readonly OutsideAgentReport[]> {
    return Promise.all(
      this.options.dialects.map((dialect) => this.readingOf(dialect).report(fresh)),
    );
  }

  last(): readonly OutsideAgentReport[] | undefined {
    const known = this.options.dialects.map((dialect) => this.readingOf(dialect).known());
    return known.some(({ standing }) => standing === "ready") ? known : undefined;
  }

  pushed(agent: string, plan: PlanReading): void {
    const dialect = this.options.dialects.find(({ id }) => id === agent);
    if (dialect === undefined) return;
    this.readingOf(dialect).pushed(plan);
    this.tell();
  }

  follow(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * When the limit a program just ran into starts again, in words. The program's own word for it
   * comes first, then the plan as it was last read, and the plan is read once more when that shows
   * no full window. Nothing when none of them says.
   */
  async limitEnd(agent: string, said: LimitSaid = {}): Promise<string | undefined> {
    const dialect = this.options.dialects.find(({ id }) => id === agent);
    if (dialect === undefined) return undefined;
    const reading = this.readingOf(dialect);
    const { now = Date.now, zone = localTimeZone() } = this.options;
    const asked = now();
    const endIn = (plan: PlanReading | undefined) => limitEnd(said, plan, { now: now(), zone });
    const known = endIn(undefined) ?? endIn((await reading.report(false)).plan);
    if (known !== undefined || reading.readSince(asked)) return known;
    return endIn((await reading.report(true)).plan);
  }

  private tell(): void {
    for (const listener of this.listeners) listener();
  }

  modelsOf(agent: string): readonly OutsideModel[] {
    return this.readings.get(agent)?.models() ?? [];
  }

  /** The modes a program offers. It is started for them only when it never said. */
  async modesOf(agent: string): Promise<readonly OutsideMode[]> {
    const dialect = this.options.dialects.find(({ id }) => id === agent);
    if (dialect === undefined) return [];
    const reading = this.readingOf(dialect);
    return reading.modes() ?? (await reading.report(false)).modes ?? [];
  }

  private readingOf(dialect: OutsideDialect): AgentReading {
    const known = this.readings.get(dialect.id);
    if (known !== undefined) return known;
    const reading = new AgentReading(dialect, this.options, () => this.tell());
    this.readings.set(dialect.id, reading);
    return reading;
  }
}

export const readingKeptMs = 10 * 60_000;

// He may be signing in right now, so whoever looks again soon deserves a new answer.
export const unreadyKeptMs = 3_000;

const reportAnswerMs = 10_000;

class AgentReading {
  private sighting: OutsideSighting | undefined;
  private seenAt = Number.NEGATIVE_INFINITY;
  private planLabel: string | undefined;
  private readonly windows = new Map<string, WindowReading>();
  private looking: Promise<void> | undefined;

  constructor(
    private readonly dialect: OutsideDialect,
    private readonly options: OutsideReporterOptions,
    private readonly learned: () => void,
  ) {
    const kept = options.shelf?.take(dialect.id);
    if (kept === undefined) return;
    const { id: _id, label: _label, program: _program, plan, ...sighting } = kept;
    this.sighting = sighting;
    this.readWhole(plan);
  }

  async report(fresh: boolean): Promise<OutsideAgentReport> {
    const command = this.options.find(this.dialect);
    if (command === undefined) return this.missing();
    if (fresh || this.isOld()) {
      this.looking ??= this.look(command).finally(() => {
        this.looking = undefined;
      });
    }
    await this.looking;
    return this.told(this.sighting ?? unseen);
  }

  known(): OutsideAgentReport {
    if (this.options.find(this.dialect) === undefined) return this.missing();
    return this.told(this.sighting ?? unseen);
  }

  readSince(time: number): boolean {
    return this.seenAt >= time;
  }

  models(): readonly OutsideModel[] {
    return this.sighting?.models ?? [];
  }

  modes(): readonly OutsideMode[] | undefined {
    return this.sighting?.modes;
  }

  pushed(plan: PlanReading): void {
    this.takeIn(plan);
    this.keep();
  }

  private takeIn(plan: PlanReading): void {
    if (this.sighting?.standing === "signed-out") {
      const { detail: _outdated, ...sighting } = this.sighting;
      this.sighting = { ...sighting, standing: "ready" };
    }
    this.planLabel = plan.label ?? this.planLabel;
    const readAt = Date.parse(plan.readAt);
    for (const window of plan.windows) {
      const known = this.windows.get(window.id)?.window;
      this.windows.set(window.id, { readAt, window: { ...known, ...window, ...lasting(known) } });
    }
  }

  private told(sighting: OutsideSighting): OutsideAgentReport {
    const plan = this.plan();
    return { ...this.about(), ...sighting, ...(plan !== undefined && { plan }) };
  }

  /** Only a program that can work is kept: one that could not may be put right before the next start. */
  private keep(): void {
    const { shelf, notice } = this.options;
    const { sighting } = this;
    if (shelf === undefined || sighting === undefined || sighting.standing === "unknown") return;
    try {
      if (sighting.standing === "ready") shelf.put(this.told(sighting));
      else shelf.clear(this.dialect.id);
    } catch (cause) {
      notice(`what ${this.dialect.label} last said could not be kept · ${String(cause)}`);
    }
  }

  private about(): Pick<OutsideAgentReport, "id" | "label" | "program"> {
    const { id, label, program } = this.dialect;
    return { id, label, program };
  }

  private missing(): OutsideAgentReport {
    return { ...this.about(), standing: "missing", models: [] };
  }

  private async look(command: ProgramCommand): Promise<void> {
    const { cwd, answerMs = reportAnswerMs, notice } = this.options;
    const looking: LinkLooking = { command, cwd, answerMs, notice };
    const { plan, planLater, ...sighting } = await this.dialect
      .look(looking)
      .catch((cause: unknown) => this.unanswered(cause));
    this.sighting = { ...sighting, models: sighting.models.map(withKnownEfforts) };
    this.seenAt = this.now();
    this.readWhole(plan);
    this.keep();
    this.learned();
    void planLater?.then(
      (late) => {
        if (late === undefined) return;
        this.readWhole(late);
        this.keep();
        this.learned();
      },
      () => undefined,
    );
  }

  private readWhole(plan: PlanReading | undefined): void {
    if (plan === undefined) return;
    this.windows.clear();
    this.planLabel = undefined;
    this.takeIn(plan);
  }

  private unanswered(cause: unknown): OutsideSighting {
    const { label } = this.dialect;
    const why = cause instanceof Error ? cause.message : String(cause);
    this.options.notice(`${label} was asked how it stands and did not say · ${why}`);
    const { version, models = [], modes } = this.sighting ?? {};
    return {
      ...(version !== undefined && { version }),
      standing: "unknown",
      detail: `${label} was asked how it stands and did not answer`,
      models,
      ...(modes !== undefined && { modes }),
    };
  }

  private plan(): PlanReading | undefined {
    const readings = [...this.windows.values()];
    if (readings.length === 0) return undefined;
    return {
      ...(this.planLabel !== undefined && { label: this.planLabel }),
      windows: readings.map(({ window }) => window),
      readAt: new Date(Math.min(...readings.map(({ readAt }) => readAt))).toISOString(),
    };
  }

  private isOld(): boolean {
    const now = this.now();
    const readings = [...this.windows.values()];
    if (readings.some((reading) => hasStartedAnew(reading, this.seenAt, now))) return true;
    if (this.sighting?.standing !== "ready") return now - this.seenAt > unreadyKeptMs;
    const planReadAt = Math.min(...readings.map(({ readAt }) => readAt));
    const latest = readings.length === 0 ? this.seenAt : Math.max(this.seenAt, planReadAt);
    return now - latest > readingKeptMs;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

interface WindowReading {
  readonly window: PlanWindow;
  readonly readAt: number;
}

const unseen: OutsideSighting = { standing: "unknown", models: [] };

function lasting(known: PlanWindow | undefined): Partial<PlanWindow> {
  if (known === undefined) return {};
  const { label, model } = known;
  return { label, ...(model !== undefined && { model }) };
}

function hasStartedAnew({ window, readAt }: WindowReading, seenAt: number, now: number): boolean {
  if (window.resetsAt === undefined) return false;
  const resetsAt = Date.parse(window.resetsAt);
  return Math.max(readAt, seenAt) < resetsAt && resetsAt <= now;
}

function withKnownEfforts({ startingEffort, ...model }: OutsideModel): OutsideModel {
  return {
    ...model,
    efforts: model.efforts.filter(isEffortLevel),
    ...(startingEffort !== undefined && isEffortLevel(startingEffort) && { startingEffort }),
  };
}
