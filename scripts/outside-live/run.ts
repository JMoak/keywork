import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { composeInference } from "../../packages/cli/src/inference/runtime.ts";
import { permissionsResolver } from "../../packages/cli/src/presets.ts";
import { servedHost } from "../../packages/cli/src/serve.ts";
import { type OutsideHosting, outsideHosting } from "../../packages/cli/src/serve-outside.ts";
import { scanSessions } from "../../packages/cli/src/sessions/store.ts";
import {
  CapabilityCache,
  type CreatureHost,
  isEffortLevel,
  type OutsideAgentReport,
  turnsAlong,
} from "../../packages/engine/src/index.ts";
import {
  type BusEnvelope,
  EventLog,
  type PendingAsk,
  type SessionHost,
} from "../../packages/server/src/index.ts";
import { permissionPresets } from "../../packages/shared/src/index.ts";
import { refusalOf } from "./folders.ts";
import { type Answer, type JobName, type LiveJob, liveJobs } from "./jobs.ts";

export interface OutsideLiveOptions {
  readonly folder: string;
  readonly state: string;
  readonly jobs: readonly JobName[];
  readonly limitMs: number;
  readonly env: NodeJS.ProcessEnv;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly mode?: string | undefined;
  print(line: string): void;
}

export async function runOutsideLive(options: OutsideLiveOptions): Promise<number> {
  const { print, env } = options;
  const folder = resolve(options.folder);
  const state = resolve(options.state);
  const refused = refusalOf({ folder, state });
  if (refused !== undefined) {
    print(refused);
    return 2;
  }
  await prepareFolders(folder, state);
  const outside = outsideHosting({ env, home: state, notice: (text) => print(`notice  ${text}`) });
  const reports = await outside.agents.report();
  for (const report of reports) describe(report, print);
  const model = options.model ?? startingModelOf(reports);
  if (model === undefined) {
    print("no agent program here is ready to work");
    return 1;
  }
  const stage = new LiveStage({ ...options, folder, state, model }, outside);
  try {
    await stage.open();
    const unfit = options.mode === undefined ? undefined : await stage.putIn(options.mode);
    if (unfit !== undefined) {
      print(unfit);
      return 1;
    }
    for (const name of options.jobs) await stage.run(name);
  } finally {
    await stage.close();
  }
  return stage.unfinished === 0 ? 0 : 1;
}

class LiveStage {
  unfinished = 0;
  private host: SessionHost | undefined;
  private conversation = "";
  private job: LiveJob = liveJobs.read;
  private startedAt = 0;
  private readonly answered = new Set<string>();
  private saying = "";
  private runningSince: number | undefined;

  constructor(
    private readonly options: OutsideLiveOptions & { readonly model: string },
    private readonly outside: OutsideHosting,
  ) {}

  async open(): Promise<void> {
    const { folder, state, model, effort } = this.options;
    const capabilities = new CapabilityCache();
    const runtime = composeInference({
      env: {},
      config: {},
      credentials: {},
      localServers: capabilities,
      outside: this.outside.registrations(),
    });
    const log = new EventLog();
    log.subscribe((envelope) => this.heard(envelope));
    const host = await servedHost({
      cwd: folder,
      userRoot: state,
      sessionDir: sessionsIn(state),
      projectTrusted: true,
      provider: runtime.open({ override: model }).provider,
      inference: {
        bind: (reference) => runtime.registry.bind(reference),
        provider: runtime.provider,
      },
      inventory: {
        capabilities,
        registrations: () => runtime.registry.all(),
        provider: runtime.provider,
        decider: runtime.decider,
      },
      permissions: permissionsResolver(permissionPresets.standard, folder),
      checkpointsGitDir: join(state, "snapshots"),
      notice: (text) => this.print("notice", text),
      outside: this.outside,
      outsideAgents: this.outside.agents,
      log,
    });
    this.host = host;
    this.conversation = await conversationIn(host);
    if (effort !== undefined && isEffortLevel(effort)) {
      await host.setEffort(this.conversation, effort);
    }
  }

  async putIn(mode: string): Promise<string | undefined> {
    const answer = await this.opened().setMode(this.conversation, mode);
    if (answer === "missing") return "the conversation is gone";
    return "refused" in answer ? answer.refused : undefined;
  }

  async run(name: JobName): Promise<void> {
    this.job = liveJobs[name];
    const { says, looksFor, steers, stops, restartsFirst, goesOn } = this.job;
    this.options.print(`\n== ${name} · look for ${looksFor}`);
    if (restartsFirst) {
      await this.close();
      await this.open();
    }
    const host = this.opened();
    const before = await this.turnCount();
    this.startedAt = Date.now();
    this.print("keeper", says);
    await host.prompt(this.conversation, says);
    if (steers !== undefined && (await this.until(() => this.isRunning()))) {
      this.print("keeper", steers);
      await host.prompt(this.conversation, steers, "steer");
    }
    if (stops && (await this.until(() => this.isRunning()))) {
      this.print("keeper", "(stop)");
      await host.abort(this.conversation);
    }
    const settled =
      (await this.until(async () => !(await this.working()))) &&
      (goesOn !== true || (await this.wentOn(before)));
    if (!settled) {
      this.unfinished += 1;
      this.print("late", "the job took too long and is stopped");
      await host.abort(this.conversation);
    }
    await this.tellWhatWasWritten(before);
  }

  async close(): Promise<void> {
    const host = this.host;
    this.host = undefined;
    await host?.close?.();
  }

  private heard({ type, payload, sessionId }: BusEnvelope): void {
    if (sessionId !== "" && sessionId !== this.conversation) return;
    if (type === "turn.delta") {
      this.streamed(payload);
      return;
    }
    this.flush();
    this.runningSince = this.stillRunningSince(type, payload);
    if (!untold.has(type)) this.print(type, shortened(JSON.stringify(payload)));
  }

  // A step the program asks about waits for its answer first, and one it does not ask about says nothing more.
  private stillRunningSince(type: string, payload: unknown): number | undefined {
    if (type === "tool.started") return Date.now() + timeToAskMs;
    if (type === "gate.permission") return allowed(payload) ? Date.now() : undefined;
    const ends = type === "gate.ask" || type === "tool.finished" || type.startsWith("turn.");
    return ends ? undefined : this.runningSince;
  }

  private isRunning(): boolean {
    return this.runningSince !== undefined && Date.now() >= this.runningSince;
  }

  private streamed(payload: unknown): void {
    const { delta } = payload as { delta: { type: string; text?: string; usage?: unknown } };
    if (delta.type === "text") this.saying += delta.text ?? "";
    if (delta.type !== "done") return;
    this.flush();
    this.print("count", JSON.stringify(delta.usage));
  }

  private flush(): void {
    if (this.saying !== "") this.print("says", shortened(this.saying));
    this.saying = "";
  }

  private async answer(): Promise<void> {
    const host = this.opened();
    for (const ask of await host.asks()) {
      if (this.answered.has(ask.callId)) continue;
      this.answered.add(ask.callId);
      const { verdict, choice } = answerOf(this.job, ask);
      const picked = choice === undefined ? verdict : `${verdict}, ${choice}`;
      this.print("request", `${ask.tool} ${shortened(JSON.stringify(ask.arguments))} → ${picked}`);
      if (ask.reason !== undefined) this.print("reason", shortened(ask.reason));
      for (const { id, label, note, verdict } of ask.choices ?? []) {
        this.print(
          "offers",
          [id, verdict, label, ...(note === undefined ? [] : [note])].join(" · "),
        );
      }
      await host.answerAsk(ask.callId, verdict, "once", {}, undefined, choice);
    }
  }

  private async until(done: () => boolean | Promise<boolean>): Promise<boolean> {
    while (!(await done())) {
      await this.answer();
      if (Date.now() - this.startedAt > this.options.limitMs) return false;
      if (!(await this.working())) return done();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return true;
  }

  private async wentOn(before: number): Promise<boolean> {
    while ((await this.turnCount()) < before + 2 || (await this.working())) {
      await this.answer();
      if (Date.now() - this.startedAt > this.options.limitMs) return false;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return true;
  }

  private async working(): Promise<boolean> {
    const sessions = await this.opened().list();
    return sessions.find(({ id }) => id === this.conversation)?.working === true;
  }

  private async turnCount(): Promise<number> {
    return (await this.turns()).length;
  }

  private async tellWhatWasWritten(before: number): Promise<void> {
    for (const { turn, facts } of (await this.turns()).slice(before)) {
      const files = (facts?.files ?? []).map(
        ({ path, added, deleted }) => `${path} +${added} -${deleted}`,
      );
      const what = files.length === 0 ? "no file changed" : files.join(", ");
      this.print("turn", `${turn} · ${facts?.outcome ?? "open"} · ${what}`);
    }
  }

  private async turns() {
    const { stores } = await scanSessions(sessionsIn(this.options.state));
    const store = stores.find(({ header }) => header.id === this.conversation);
    return store === undefined ? [] : turnsAlong(store.activePath());
  }

  private opened(): SessionHost {
    if (this.host === undefined) throw new Error("the engine is not open");
    return this.host;
  }

  private print(kind: string, text: string): void {
    const seconds = this.startedAt === 0 ? 0 : (Date.now() - this.startedAt) / 1_000;
    this.options.print(`${seconds.toFixed(1).padStart(6)}s  ${kind.padEnd(16)} ${text}`);
  }
}

function allowed(payload: unknown): boolean {
  return (payload as { decision: { verdict: string } }).decision.verdict === "granted";
}

const untold: ReadonlySet<string> = new Set(["session.state", "tool.output", "changes.updated"]);

const creatureName = "Wren";

async function prepareFolders(folder: string, state: string): Promise<void> {
  await mkdir(join(folder, ".keywork", "memory"), { recursive: true });
  await mkdir(sessionsIn(state), { recursive: true });
  const workspace = join(folder, ".keywork", "workspace.json");
  if (!existsSync(workspace)) {
    await writeFile(workspace, `${JSON.stringify({ name: "outside-live" })}\n`);
  }
}

async function conversationIn(host: SessionHost): Promise<string> {
  const creatures = host.creatures as CreatureHost;
  const slug = creatureName.toLowerCase();
  if ((await creatures.read(slug)) === undefined) await creatures.create({ name: creatureName });
  const creature = await creatures.read(slug);
  if (creature === undefined) throw new Error(`${creatureName} could not be made in this folder`);
  return creature.conversation;
}

function describe(report: OutsideAgentReport, print: (line: string) => void): void {
  const { label, version, standing, detail, models, modes, plan } = report;
  print([label, version, standing, detail].filter((part) => part !== undefined).join(" · "));
  for (const { id, efforts, startingEffort, starting } of models) {
    const mark = starting === true ? " · where it starts" : "";
    print(`  ${id} · ${efforts.join(" ")} · ${startingEffort ?? "no effort named"}${mark}`);
  }
  for (const { id, label, note, starting } of modes ?? []) {
    const mark = starting === true ? " · where it starts" : "";
    print(`  mode ${id} · ${label}${note === undefined ? "" : ` · ${note}`}${mark}`);
  }
  for (const { label: limit, usedPercent, resetsAt, model } of plan?.windows ?? []) {
    print(`  ${limit}${model === undefined ? "" : ` (${model})`} · ${usedPercent}% · ${resetsAt}`);
  }
}

function startingModelOf(reports: readonly OutsideAgentReport[]): string | undefined {
  const ready = reports.find(({ standing, models }) => standing === "ready" && models.length > 0);
  const model = ready?.models.find(({ starting }) => starting === true) ?? ready?.models[0];
  return ready === undefined || model === undefined ? undefined : `${ready.id}/${model.id}`;
}

function answerOf(
  { answers, picks }: LiveJob,
  ask: PendingAsk,
): { verdict: Answer; choice: string | undefined } {
  const verdict = typeof answers === "function" ? answers(ask) : answers;
  const picked = ask.choices?.find((choice) => choice.id === picks && choice.verdict === verdict);
  return { verdict, choice: picked?.id };
}

function sessionsIn(state: string): string {
  return join(state, "sessions");
}

function shortened(text: string): string {
  return text.length > longest ? `${text.slice(0, longest)}…` : text;
}

const longest = 600;

const timeToAskMs = 1_500;
