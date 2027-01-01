import { isDeepStrictEqual } from "node:util";
import { type AskScope, grantCandidates } from "@keywork/shared";
import {
  type AgentHooks,
  proceedWith,
  type ToolCallRuling,
  toolsThroughHooks,
} from "./agent-hooks.ts";
import {
  type EngineEvents,
  EventBus,
  type PromptOrigin,
  type QueuedPrompt,
  type SendBehavior,
  type TurnCompletion,
} from "./bus.ts";
import {
  imageReferenceOf,
  type PictureSource,
  pictureUnseen,
  takesImages,
  withPicturesLoaded,
  withPicturesNoted,
} from "./images.ts";
import {
  type ImagePart,
  type ImageReference,
  type Message,
  promptMessage,
  type ToolCallPart,
  type ToolFact,
  toolCalls,
  type Usage,
} from "./messages.ts";
import type { OutsideRequest } from "./outside/dialect.ts";
import type { Question, QuestionAnswers } from "./outside/types.ts";
import { type CostRollup, carriesUsage, emptyCostRollup, withTurnCost } from "./pricing.ts";
import type { CacheMiss, DoneDelta, EffortLevel, Provider, TurnDelta } from "./provider.ts";
import type { WatchedRequest } from "./providers/retry.ts";
import { ConversationMarks } from "./request-marks.ts";
import { ConversationNotes, carriesNotes, type NoteSource } from "./request-notes.ts";
import {
  type ReportedContext,
  type RequestAnatomy,
  reportedContextOf,
} from "./session/context-map.ts";
import type {
  AskRule,
  ContextInjection,
  DenyReason,
  PermissionAsk,
  PermissionDecision,
  PermissionGate,
} from "./session/journal.ts";
import { clipToolOutput, type SpillStore } from "./session/spill.ts";
import { toolActivityOf } from "./tool-activity.ts";
import { findTool, type Tool, type ToolPreview } from "./tools.ts";

export type ConfirmingGate = Extract<PermissionGate, "user" | "headless">;

export type Confirmation =
  | boolean
  | {
      approved: boolean;
      gate: ConfirmingGate;
      scope?: AskScope | undefined;
      asked?: boolean | undefined;
      reason?: PermissionDecision["reason"];
      note?: string | undefined;
      answers?: QuestionAnswers | undefined;
      choice?: string | undefined;
      timedOut?: true;
      carried?: true;
    };

export interface ToolGuard {
  newChatCallId?: () => string;
  confirm?(call: ToolCallPart, ask?: PermissionAsk, signal?: AbortSignal): Promise<Confirmation>;
  grantsQuietly?(call: ToolCallPart, rule: AskRule): boolean;
  answeredBefore?(call: ToolCallPart): boolean;
  takesAnswers?: boolean;
  gate?: ConfirmingGate;
  declineEndsRun?: boolean;
  beforeOutsideWork?(): Promise<void>;
  beforeMutation?(): Promise<void>;
  beforeTurn?(): void;
}

export type ToolPermission = "allow" | "ask" | "deny";
export type QueueMove = "moved" | "unknown" | "out-of-range" | "crosses-steer";
export type GrantedScope = Exclude<AskScope, "once">;
export type PermissionRuling =
  | { permission: "allow"; gate: "user"; scope: GrantedScope }
  | { permission: ToolPermission; gate: Extract<PermissionGate, "policy" | "trusted"> };
export type PermissionResolver = (
  call: ToolCallPart,
) => ToolPermission | PermissionRuling | undefined;

/** What a chore's posture refuses. It holds the engine's own tools, never an agent program's. */
export const postureRefusal: PermissionRuling = { permission: "deny", gate: "policy" };

export function rulingOf(
  verdict: ToolPermission | PermissionRuling | undefined,
): PermissionRuling | undefined {
  return typeof verdict === "string" ? { permission: verdict, gate: "policy" } : verdict;
}

export function permissionOf(
  verdict: ToolPermission | PermissionRuling | undefined,
): ToolPermission | undefined {
  return rulingOf(verdict)?.permission;
}

export type ToolSource = () => readonly Tool[];

export type ActionRecall = (call: ToolCallPart) => Promise<string | undefined>;
export type SpillSource = () => SpillStore | undefined;
export type PicturesKept = () => PictureSource | undefined;

export interface DelegatedTurn {
  readonly userText: string;
  readonly images: readonly ImagePart[];
  readonly origin?: PromptOrigin;
  readonly signal: AbortSignal;
  readonly bus: EventBus<EngineEvents>;
  checkpoint(): Promise<void>;
  permit(asked: OutsideCall, signal?: AbortSignal): Promise<Permit>;
  run(call: ToolCallPart, signal?: AbortSignal): Promise<ToolOutcome>;
  finish(outcome: ToolOutcome): Promise<ToolOutcome>;
  keep(message: Message): Promise<void>;
  makeWayWith(makeWay: () => void): void;
}

export type GatedTool = Pick<Tool, "mutates" | "alwaysAsks" | "preview">;

export interface OutsideCall {
  readonly call: ToolCallPart;
  readonly tool: GatedTool;
  readonly questions?: readonly Question[];
  readonly request?: OutsideRequest;
  /** The steps one request stands for, when they are more than `call` alone. */
  readonly covers?: readonly ToolCallPart[];
}

export type Permit =
  | { allowed: true; answers?: QuestionAnswers; choice?: string }
  | { allowed: false; told: string; endsRun?: true; choice?: string };

export type ToolOutcome = EngineEvents["tool.finished"];

export interface DelegatedOutcome {
  message: Message;
  usage: Usage;
  spent?: Usage;
  interrupted: boolean;
  madeWay?: true;
  history?: readonly Message[];
  failure?: Error;
}

export type TurnDelegate = (turn: DelegatedTurn) => Promise<DelegatedOutcome>;

export interface AgentOptions {
  provider: Provider;
  turns?: TurnDelegate;
  systemPrompt?: string;
  promptInjections?: readonly string[];
  tools?: readonly Tool[] | ToolSource;
  hooks?: AgentHooks;
  bus?: EventBus<EngineEvents>;
  history?: readonly Message[];
  guard?: ToolGuard;
  permissions?: PermissionResolver;
  standingInjections?: readonly ContextInjection[];
  notes?: NoteSource;
  actionRecall?: ActionRecall;
  thinking?: boolean;
  effort?: EffortLevel;
  spills?: SpillStore | SpillSource;
  pictures?: PictureSource | PicturesKept;
}

export interface SendOptions {
  behavior?: SendBehavior;
  signal?: AbortSignal;
  origin?: PromptOrigin;
  images?: readonly ImagePart[];
}

export type TurnOpener = (prompt: Message) => Promise<string | undefined>;

export type TurnCompleter = (reply: Message) => Promise<TurnCompletion>;

export type TurnSettler = () => Promise<void>;

export type ToolBatchSettler = (
  history: readonly Message[],
) => Promise<readonly Message[] | undefined>;

export type MessageKeeper = (history: readonly Message[]) => Promise<void>;

export interface CutReply {
  usage: Usage;
  kept: boolean;
}

export type CutReplyMeter = (cut: CutReply) => void;

export class QueuedPromptCancelledError extends Error {
  constructor(id: string) {
    super(`queued prompt ${id} was cancelled before its turn`);
    this.name = "QueuedPromptCancelledError";
  }
}

export class NestedRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NestedRefusalError";
  }
}

interface PendingPrompt extends Omit<QueuedPrompt, "images"> {
  images: readonly ImagePart[];
  signal: AbortSignal | undefined;
  resolve(message: Message): void;
  reject(error: Error): void;
}

interface AssistantTurn {
  message: Message;
  usage: Usage;
  interrupted: boolean;
  failure?: Error;
}

export class Agent {
  readonly bus: EventBus<EngineEvents>;
  readonly provider: Provider;
  private readonly baseSystemPrompt: string;
  private systemPrompt: string;
  private readonly promptInjections: readonly string[];
  private readonly hooks: AgentHooks;
  private readonly tools: ToolSource;
  private readonly messages: Message[];
  private readonly guard: ToolGuard | undefined;
  private readonly permissions: PermissionResolver | undefined;
  private readonly actionRecall: ActionRecall | undefined;
  private readonly spills: SpillSource;
  private readonly pictures: PicturesKept;
  private readonly turns: TurnDelegate | undefined;
  private readonly pending: PendingPrompt[] = [];
  private running: ToolCallPart | undefined;
  private runningExitCode: number | undefined;
  private runningFact: ToolFact | undefined;
  private origin: PromptOrigin | undefined;
  private asked: Message | undefined;
  private unannouncedInjections: readonly ContextInjection[];
  private totals: Usage = { inputTokens: 0, outputTokens: 0 };
  private costTotals: CostRollup = emptyCostRollup();
  private active: AbortController | undefined;
  private steeredAway: AbortController | undefined;
  private makeWay: (() => void) | undefined;
  private engineCalls: Promise<unknown> = Promise.resolve();
  private holding = false;
  private opener: TurnOpener | undefined;
  private completer: TurnCompleter | undefined;
  private settler: TurnSettler | undefined;
  private toolBatchSettler: ToolBatchSettler | undefined;
  private keeper: MessageKeeper | undefined;
  private cutReplyMeter: CutReplyMeter | undefined;
  private checkpointed = false;
  private declineEndedRun = false;
  private thinkingRequested: boolean;
  private effortRequested: EffortLevel | undefined;
  private readonly marks = new ConversationMarks();
  private readonly noteSource: NoteSource | undefined;
  private readonly notes = new ConversationNotes();
  private previousResponseId: string | null = null;
  private turnCacheMiss: CacheMiss | undefined;
  private reported: ReportedContext | undefined;

  constructor(options: AgentOptions) {
    this.provider = options.provider;
    this.baseSystemPrompt = options.systemPrompt ?? "";
    this.systemPrompt = this.baseSystemPrompt;
    this.promptInjections = options.promptInjections ?? [];
    this.hooks = options.hooks ?? {};
    this.tools = toolsThroughHooks(toolSource(options.tools), this.hooks);
    this.bus = options.bus ?? new EventBus();
    this.messages = [...(options.history ?? [])];
    this.guard = options.guard;
    this.permissions = options.permissions;
    this.actionRecall = options.actionRecall;
    this.spills = spillSource(options.spills);
    this.pictures = picturesKept(options.pictures);
    this.turns = options.turns;
    this.unannouncedInjections = options.standingInjections ?? [];
    this.thinkingRequested = options.thinking ?? false;
    this.effortRequested = options.effort;
    this.noteSource = options.notes;
  }

  thinking(): boolean {
    return this.thinkingRequested;
  }

  setThinking(requested: boolean): void {
    this.thinkingRequested = requested;
  }

  effort(): EffortLevel | undefined {
    return this.effortRequested;
  }

  setEffort(level: EffortLevel): void {
    this.effortRequested = level;
  }

  cacheMiss(): CacheMiss | undefined {
    return this.turnCacheMiss;
  }

  history(): readonly Message[] {
    return [...this.messages];
  }

  anatomy(): RequestAnatomy {
    return {
      systemPrompt: this.systemPrompt,
      injected: [
        ...this.promptInjections,
        hookedAddition(this.baseSystemPrompt, this.systemPrompt),
      ],
      tools: this.tools(),
      history: this.history(),
      reported: this.reported,
    };
  }

  usage(): Usage {
    return { ...this.totals };
  }

  cost(): CostRollup {
    return { ...this.costTotals };
  }

  modelId(): string | undefined {
    return this.provider.modelId;
  }

  busy(): boolean {
    return !this.idle() || this.pending.length > 0;
  }

  queued(): readonly QueuedPrompt[] {
    return this.pending.map(({ id, text, behavior, origin, images }) => ({
      id,
      text,
      behavior,
      ...(origin !== undefined && { origin }),
      ...shownAs(images),
    }));
  }

  interrupt(): void {
    this.active?.abort();
  }

  runningCall(): ToolCallPart | undefined {
    return this.running;
  }

  turnOrigin(): PromptOrigin | undefined {
    return this.origin;
  }

  reportToolExit(exitCode: number): void {
    if (this.running !== undefined) this.runningExitCode = exitCode;
  }

  reportToolFact(fact: ToolFact): void {
    if (this.running !== undefined) this.runningFact = fact;
  }

  reportToolOutput(chunk: string): void {
    const callId = this.running?.callId;
    this.bus.emit("tool.output", { chunk, ...(callId !== undefined && { callId }) });
  }

  send(userText: string, options: SendOptions = {}): Promise<Message> {
    const images = options.images ?? [];
    if (this.idle()) return this.runTurn(userText, options.signal, options.origin, images);
    const behavior = options.behavior ?? "queue";
    const settled = this.enqueue(userText, behavior, options.signal, options.origin, images);
    if (behavior === "steer") this.makeWayForSteer();
    return settled;
  }

  openTurnsWith(opener: TurnOpener | undefined): void {
    this.opener = opener;
  }

  completeTurnsWith(completer: TurnCompleter | undefined): void {
    this.completer = completer;
  }

  settleTurnsWith(settler: TurnSettler | undefined): void {
    this.settler = settler;
  }

  settleToolBatchesWith(settler: ToolBatchSettler | undefined): void {
    this.toolBatchSettler = settler;
  }

  keepMessagesWith(keeper: MessageKeeper | undefined): void {
    this.keeper = keeper;
  }

  meterCutRepliesWith(meter: CutReplyMeter | undefined): void {
    this.cutReplyMeter = meter;
  }

  hold(work: () => Promise<void>): Promise<void> {
    if (!this.idle()) return Promise.reject(new Error("agent busy · finish the turn first"));
    return this.holdThenDrain(work);
  }

  adoptNotes(from: Agent): void {
    this.notes.inherit(from.notes, from.messages, this.messages);
  }

  adoptQueue(from: Agent): void {
    if (from === this) return;
    const moved = from.pending.splice(0);
    if (moved.length === 0) return;
    from.announceQueue();
    this.pending.push(...moved);
    this.announceQueue();
    if (this.idle()) this.startNextQueued();
  }

  cancelQueued(id: string): boolean {
    const index = this.pending.findIndex((prompt) => prompt.id === id);
    if (index === -1) return false;
    for (const cancelled of this.pending.splice(index, 1)) {
      cancelled.reject(new QueuedPromptCancelledError(id));
    }
    this.announceQueue();
    return true;
  }

  clearQueue(): readonly QueuedPrompt[] {
    const cleared = this.queued();
    for (const cancelled of this.pending.splice(0)) {
      cancelled.reject(new QueuedPromptCancelledError(cancelled.id));
    }
    if (cleared.length > 0) this.announceQueue();
    return cleared;
  }

  moveQueued(id: string, to: number): QueueMove {
    const from = this.pending.findIndex((prompt) => prompt.id === id);
    if (from === -1) return "unknown";
    if (!Number.isInteger(to) || to < 0 || to >= this.pending.length) return "out-of-range";
    const reordered = movedItem(this.pending, from, to);
    if (!steersLead(reordered)) return "crosses-steer";
    if (from === to) return "moved";
    this.pending.splice(0, this.pending.length, ...reordered);
    this.announceQueue();
    return "moved";
  }

  private makeWayForSteer(): void {
    if (this.makeWay === undefined) this.steeredAway?.abort();
    else this.makeWay();
  }

  private enqueue(
    text: string,
    behavior: SendBehavior,
    signal: AbortSignal | undefined,
    origin: PromptOrigin | undefined,
    images: readonly ImagePart[],
  ): Promise<Message> {
    return new Promise((resolve, reject) => {
      const prompt: PendingPrompt = {
        id: crypto.randomUUID(),
        text,
        behavior,
        ...(origin !== undefined && { origin }),
        images,
        signal,
        resolve,
        reject,
      };
      this.pending.splice(this.queuePositionFor(behavior), 0, prompt);
      this.announceQueue();
    });
  }

  private queuePositionFor(behavior: SendBehavior): number {
    if (behavior === "queue") return this.pending.length;
    return this.pending.findLastIndex((prompt) => prompt.behavior === "steer") + 1;
  }

  private idle(): boolean {
    return this.active === undefined && !this.holding;
  }

  private startNextQueued(): void {
    const next = this.pending.shift();
    if (next === undefined) return;
    this.announceQueue();
    void this.runTurn(next.text, next.signal, next.origin, next.images).then(
      next.resolve,
      next.reject,
    );
  }

  private async holdThenDrain(work: () => Promise<void>): Promise<void> {
    this.holding = true;
    try {
      await work();
    } finally {
      this.holding = false;
      this.startNextQueued();
    }
  }

  private settleThenDrain(): Promise<void> {
    return this.holdThenDrain(async () => {
      try {
        await this.settler?.();
      } catch (cause) {
        this.bus.emit("engine.error", { error: errorOf(cause) });
      }
    });
  }

  private announceQueue(): void {
    this.bus.emit("queue.changed", { queued: this.queued() });
  }

  private async runTurn(
    userText: string,
    signal: AbortSignal | undefined,
    origin?: PromptOrigin,
    images: readonly ImagePart[] = [],
  ): Promise<Message> {
    const controller = new AbortController();
    const steeredAway = new AbortController();
    this.active = controller;
    this.steeredAway = steeredAway;
    this.origin = origin;
    const forwardAbort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    signal?.addEventListener("abort", forwardAbort, { once: true });
    const cut = AbortSignal.any([controller.signal, steeredAway.signal]);
    try {
      this.checkpointed = false;
      this.guard?.beforeTurn?.();
      this.turnCacheMiss = undefined;
      this.marks.restateEffort(this.effortRequested, this.messages.length);
      const prompt = promptMessage(userText, images);
      this.asked = prompt;
      this.remember(prompt);
      const entryId = this.opener === undefined ? undefined : await this.opener(prompt);
      this.announceStandingInjections();
      this.bus.emit("turn.started", {
        userText,
        ...(entryId !== undefined && { entryId }),
        ...(origin !== undefined && { origin }),
        ...shownAs(images),
      });
      return await (this.turns === undefined
        ? this.runUntilFinalMessage(cut)
        : this.runDelegatedTurn(this.turns, { userText, images, signal: cut }));
    } catch (cause) {
      const error = errorOf(cause);
      this.bus.emit("engine.error", { error });
      throw error;
    } finally {
      signal?.removeEventListener("abort", forwardAbort);
      this.active = undefined;
      this.steeredAway = undefined;
      this.origin = undefined;
      this.asked = undefined;
      await this.settleThenDrain();
    }
  }

  private async runUntilFinalMessage(signal: AbortSignal): Promise<Message> {
    while (true) {
      this.systemPrompt = await this.systemPromptThroughHooks();
      this.hearPendingNote();
      const turn = await this.streamAssistantTurn(signal);
      this.totals = addUsage(this.totals, turn.usage);
      this.costTotals = withTurnCost(this.costTotals, turn.usage, this.provider.modelId);
      if (turn.failure !== undefined) {
        this.keepPartialMessage(turn.message);
        this.settleOrphanedToolCalls(turn.message);
        throw turn.failure;
      }
      if (turn.interrupted) {
        this.keepPartialMessage(turn.message);
        return this.finishInterrupted(turn.message);
      }
      this.remember(turn.message);
      this.reported = reportedContextOf(turn.usage, this.messages.length) ?? this.reported;
      await this.keepMessages();

      const calls = toolCalls(turn.message);
      if (calls.length === 0) return this.finishCompleted(turn);
      const ending = await this.executeToolCalls(calls, signal);
      if (signal.aborted) return this.finishInterrupted(turn.message);
      if (ending === "declined") return this.finishDeclined(turn);
      await this.settleToolBatch();
    }
  }

  private async keepMessages(): Promise<void> {
    await this.keeper?.(this.history());
  }

  private async settleToolBatch(): Promise<void> {
    const settler = this.toolBatchSettler;
    if (settler === undefined) return;
    try {
      const rebuilt = await settler(this.history());
      if (rebuilt !== undefined) this.replaceHistory(rebuilt);
    } catch (cause) {
      this.bus.emit("engine.error", { error: errorOf(cause) });
    }
  }

  private async runDelegatedTurn(
    delegate: TurnDelegate,
    asked: Pick<DelegatedTurn, "userText" | "images" | "signal">,
  ): Promise<Message> {
    const outcome = await delegate(this.delegatedTurn(asked)).finally(() => {
      this.makeWay = undefined;
    });
    const spent = outcome.spent ?? outcome.usage;
    this.totals = addUsage(this.totals, spent);
    this.costTotals = withTurnCost(this.costTotals, spent, this.provider.modelId);
    if (outcome.history !== undefined) {
      this.replaceHistory(outcome.history);
      this.hooks.messageAppended?.(outcome.message);
    } else if (!this.messages.includes(outcome.message)) this.keepPartialMessage(outcome.message);
    if (outcome.failure !== undefined) {
      this.settleOrphanedToolCalls(outcome.message);
      throw outcome.failure;
    }
    if (outcome.interrupted) return this.finishInterrupted(outcome.message, outcome.madeWay);
    return this.finishCompleted({ ...outcome, interrupted: false });
  }

  private delegatedTurn(
    asked: Pick<DelegatedTurn, "userText" | "images" | "signal">,
  ): DelegatedTurn {
    return {
      ...asked,
      ...(this.origin !== undefined && { origin: this.origin }),
      bus: this.bus,
      checkpoint: async () => this.guard?.beforeOutsideWork?.(),
      permit: (outside, signal = asked.signal) => this.permitOutside(outside, signal),
      run: (call, signal = asked.signal) => this.runInTurn(call, signal),
      finish: async (outcome) => {
        const result = await this.bounded(outcome);
        this.bus.emit("tool.finished", result);
        return result;
      },
      keep: async (message) => {
        this.remember(message);
        await this.keepMessages();
      },
      makeWayWith: (makeWay) => {
        this.makeWay = makeWay;
      },
    };
  }

  private async permitOutside(asked: OutsideCall, signal: AbortSignal): Promise<Permit> {
    try {
      for (const step of stepsOf(asked)) {
        const refused = refusalInRuling(await this.ruleOnToolCall(step), step);
        if (refused !== undefined) return { allowed: false, told: refused };
      }
      const permit = this.permitByStanding(asked) ?? (await this.permitFromKeeper(asked, signal));
      if (permit.allowed && asked.tool.mutates === true) {
        await this.checkpointOnce().catch(() => undefined);
      }
      return permit.allowed && signal.aborted ? stoppedBeforePermit : permit;
    } catch (cause) {
      return { allowed: false, told: errorOf(cause).message };
    }
  }

  private permitByStanding(asked: OutsideCall): Permit | undefined {
    const ruled = stepsOf(asked).map((step) => ({
      step,
      ruling: rulingOf(this.permissions?.(step)),
    }));
    const barred = ruled.find(({ ruling }) => ruling !== undefined && isBarred(ruling));
    if (barred !== undefined) {
      this.recordDecision(asked, { verdict: "denied", gate: "policy", asked: false });
      return { allowed: false, told: barredBecause(barred.step, asked) };
    }
    const standing = ruled.flatMap(({ ruling }) =>
      ruling !== undefined && isStandingAllow(ruling) ? [ruling] : [],
    );
    const [first] = standing;
    if (asked.questions !== undefined || first === undefined) return undefined;
    if (standing.length < ruled.length) return undefined;
    return this.permitByRule(asked, first);
  }

  private async permitFromKeeper(asked: OutsideCall, signal: AbortSignal): Promise<Permit> {
    const rule = asked.questions === undefined ? "outside" : "always";
    const { answer, answeredBy } = await this.answerTo(asked, rule, signal);
    const chosen = { ...(answer.choice !== undefined && { choice: answer.choice }) };
    if (answer.approved) {
      const { answers } = answer;
      return { allowed: true, ...(answers !== undefined && { answers }), ...chosen };
    }
    return {
      allowed: false,
      told: saidToTheProgram(answer, answeredBy),
      ...(this.guard?.declineEndsRun === true && { endsRun: true }),
      ...chosen,
    };
  }

  private runInTurn(call: ToolCallPart, signal: AbortSignal): Promise<ToolOutcome> {
    const outcome = this.engineCalls.then(() => this.performCall(call, signal));
    this.engineCalls = outcome.catch(() => undefined);
    return outcome;
  }

  private async finishCompleted(turn: AssistantTurn): Promise<Message> {
    const completion = (await this.completer?.(turn.message)) ?? {};
    this.bus.emit("turn.completed", { message: turn.message, usage: turn.usage, ...completion });
    return turn.message;
  }

  private finishInterrupted(message: Message, madeWay = this.wasSteeredAway()): Message {
    this.settleOrphanedToolCalls(message);
    const onlyMadeWay = madeWay && !this.wasStopped();
    this.bus.emit("turn.interrupted", { message, ...(onlyMadeWay && { madeWay: true }) });
    return message;
  }

  private wasSteeredAway(): boolean {
    return this.steeredAway?.signal.aborted === true;
  }

  private wasStopped(): boolean {
    return this.active?.signal.aborted === true;
  }

  private finishDeclined(turn: AssistantTurn): Promise<Message> {
    this.settleOrphanedToolCalls(turn.message, "skipped: the run ended at a refused call");
    return this.finishCompleted(turn);
  }

  private keepPartialMessage(message: Message): void {
    if (worthKeeping(message)) this.remember(message);
  }

  private settleOrphanedToolCalls(message: Message, output = interruptedBeforeExecution): void {
    const settled = this.settledCallIds();
    for (const call of toolCalls(message)) {
      if (settled.has(call.callId)) continue;
      this.remember({
        role: "tool",
        parts: [{ type: "tool-result", callId: call.callId, output, isError: true }],
      });
    }
  }

  private remember(message: Message): void {
    this.messages.push(message);
    this.hooks.messageAppended?.(message);
  }

  private replaceHistory(messages: readonly Message[]): void {
    this.messages.splice(0, this.messages.length, ...messages);
    this.reported = undefined;
    this.notes.clear();
  }

  private hearPendingNote(): void {
    if (!carriesNotes(this.messages.at(-1))) return;
    const note = this.noteSource?.();
    if (note !== undefined) this.notes.lay(note, this.messages.length - 1);
  }

  private systemPromptThroughHooks(): Promise<string> {
    return (
      this.hooks.systemPrompt?.(this.baseSystemPrompt) ?? Promise.resolve(this.baseSystemPrompt)
    );
  }

  private ruleOnToolCall(call: ToolCallPart): Promise<ToolCallRuling> {
    return this.hooks.toolCall?.(call) ?? Promise.resolve(proceedWith(call));
  }

  private settledCallIds(): Set<string> {
    const ids = new Set<string>();
    for (const message of this.messages) {
      for (const part of message.parts) {
        if (part.type === "tool-result") ids.add(part.callId);
      }
    }
    return ids;
  }

  private announceStandingInjections(): void {
    const injections = this.unannouncedInjections;
    this.unannouncedInjections = [];
    for (const injection of injections) this.bus.emit("context.injected", { injection });
  }

  private async streamAssistantTurn(signal: AbortSignal): Promise<AssistantTurn> {
    const message: Message = { role: "assistant", parts: [] };
    let usage: Usage = { inputTokens: 0, outputTokens: 0 };
    let finished = false;
    const tools = this.tools();
    const request: WatchedRequest = {
      systemPrompt: this.systemPrompt,
      messages: this.notes.layInto(await this.asTheModelIsSent()),
      tools,
      newChatCallId: this.guard?.newChatCallId,
      ...(this.thinkingRequested && { thinking: true }),
      ...this.marks.forRequest(tools, this.effortRequested, this.messages.length),
      cacheDiagnostics: { previousResponseId: this.previousResponseId },
      signal,
      onWait: (wait) => this.bus.emit("turn.waiting", wait),
      onResume: (resume) => this.bus.emit("turn.resumed", resume),
      onUsage: (known) => {
        if (!finished) usage = known;
      },
    };
    try {
      for await (const delta of this.provider.stream(request)) {
        this.bus.emit("turn.delta", { delta });
        if (delta.type === "done") {
          finished = true;
          this.noteResponse(delta);
        }
        usage = applyDelta(message, delta, usage);
      }
    } catch (cause) {
      if (!finished) this.meterCutReply(message, usage);
      if (signal.aborted) return { message, usage, interrupted: true };
      return { message, usage, interrupted: false, failure: errorOf(cause) };
    }
    return { message, usage, interrupted: false };
  }

  private asTheModelIsSent(): Promise<Message[]> {
    return Promise.all(this.messages.map((message) => this.asSent(message)));
  }

  /** A picture sent before the turn must not fail it; one sent with it is refused as ever. */
  private asSent(message: Message): Message | Promise<Message> {
    if (takesImages(this.provider)) return withPicturesLoaded(message, this.pictures());
    return message === this.asked ? message : withPicturesNoted(message, pictureUnseen);
  }

  private meterCutReply(message: Message, usage: Usage): void {
    if (carriesUsage(usage)) this.cutReplyMeter?.({ usage, kept: worthKeeping(message) });
  }

  private noteResponse(done: DoneDelta): void {
    if (done.responseId !== undefined) this.previousResponseId = done.responseId;
    if (done.cacheMiss !== undefined) this.turnCacheMiss = done.cacheMiss;
  }

  private async executeToolCalls(
    calls: ToolCallPart[],
    signal: AbortSignal,
  ): Promise<"continue" | "declined"> {
    this.declineEndedRun = false;
    for (const requested of calls) {
      if (signal.aborted) return "continue";
      const result = await this.performCall(requested, signal);
      this.remember({
        role: "tool",
        parts: [{ type: "tool-result", ...result }],
      });
      await this.keepMessages();
      if (this.declineEndedRun) return "declined";
    }
    return "continue";
  }

  private async performCall(requested: ToolCallPart, signal: AbortSignal): Promise<ToolOutcome> {
    const ruling = await this.ruleOnToolCall(requested);
    const call = ruling.kind === "proceed" ? ruling.call : requested;
    this.bus.emit("tool.started", { call });
    this.running = call;
    this.runningExitCode = undefined;
    this.runningFact = undefined;
    const outcome =
      ruling.kind === "refuse"
        ? refusedByExtension(call, ruling.reason)
        : withReported(await this.executeToolCall(call, signal), {
            exitCode: this.runningExitCode,
            fact: this.runningFact,
          });
    const result = await this.bounded(outcome);
    this.running = undefined;
    this.bus.emit("tool.finished", result);
    return result;
  }

  private async bounded(outcome: ToolOutcome): Promise<ToolOutcome> {
    const spills = this.spills();
    if (spills === undefined) return { ...outcome, output: clipToolOutput(outcome.output) };
    const { output, spill } = await spills.keep(outcome.output);
    return { ...outcome, output, ...(spill !== undefined && { spill }) };
  }

  private async executeToolCall(call: ToolCallPart, signal: AbortSignal): Promise<ToolOutcome> {
    try {
      const tool = findTool(this.tools(), call.name);
      const ruled = this.clearanceFor({ call, tool }, signal);
      // A call allowed by rule starts in the same tick as its tool.started, so a stop reaches the tool.
      const clearance = ruled instanceof Promise ? await ruled : ruled;
      if (!clearance.allowed) {
        this.declineEndedRun = clearance.endsRun === true;
        return { callId: call.callId, output: clearance.told, isError: true };
      }
      const remembered = tool.mutates === true ? await this.actionRecall?.(call) : undefined;
      if (signal.aborted) return stoppedBeforeRunning(call);
      const output = await tool.execute(call.arguments, signal);
      return {
        callId: call.callId,
        output: remembered === undefined ? output : `${output}\n\n${remembered}`,
        isError: false,
      };
    } catch (cause) {
      if (cause instanceof NestedRefusalError) {
        this.declineEndedRun = this.guard?.declineEndsRun === true;
      }
      const reason = cause instanceof Error ? cause.message : String(cause);
      return { callId: call.callId, output: reason, isError: true };
    }
  }

  private clearanceFor(subject: AskSubject, signal: AbortSignal): Permit | Promise<Permit> {
    const { call, tool } = subject;
    const ruling = this.rulingFor(call, tool);
    if (ruling.permission === "ask") {
      return this.permitAfterAsking(subject, ruling.gate, signal).then((permit) =>
        this.readyToRun(permit, tool, signal),
      );
    }
    return this.readyToRun(this.permitByRule(subject, ruling), tool, signal);
  }

  private permitByRule(subject: AskSubject, ruling: SettledRuling): Permit {
    const denied = ruling.permission === "deny";
    this.recordDecision(subject, {
      verdict: denied ? "denied" : "granted",
      gate: ruling.gate,
      asked: false,
      ...(!denied && { scope: scopeOf(ruling) }),
    });
    return denied ? { allowed: false, told: deniedByRule } : { allowed: true };
  }

  private readyToRun(
    permit: Permit,
    tool: GatedTool,
    signal: AbortSignal,
  ): Permit | Promise<Permit> {
    if (!permit.allowed) return permit;
    if (signal.aborted) return stoppedBeforePermit;
    if (tool.mutates !== true) return permit;
    return this.checkpointOnce().then(() => (signal.aborted ? stoppedBeforePermit : permit));
  }

  private async permitAfterAsking(
    subject: AskSubject,
    rule: AskRule,
    signal: AbortSignal,
  ): Promise<Permit> {
    const { answer, answeredBy } = await this.answerTo(subject, rule, signal);
    if (answer.approved) {
      return { allowed: true, ...(answer.answers !== undefined && { answers: answer.answers }) };
    }
    return {
      allowed: false,
      told: declinedOutput(answer, answeredBy),
      ...(this.guard?.declineEndsRun === true && { endsRun: true }),
    };
  }

  private async answerTo(
    subject: AskSubject,
    rule: AskRule,
    signal: AbortSignal,
  ): Promise<{ answer: AnsweredConfirmation; answeredBy: ConfirmingGate }> {
    const { call } = subject;
    if (this.guard?.answeredBefore?.(call) === true) {
      this.recordDecision(subject, answeredBeforeTheStop);
      return alreadyAnswered;
    }
    if (rule !== "always" && this.guard?.grantsQuietly?.(call, rule) === true) {
      this.recordDecision(subject, quietlyGranted);
      return alreadyAnswered;
    }
    const ask = this.guard?.confirm === undefined ? undefined : await askAbout(subject, rule);
    if (ask !== undefined) this.bus.emit("gate.ask", { ask });
    const needsSomebody = rule === "always" || rule === "outside";
    const answer =
      needsSomebody && ask === undefined
        ? nobodyToAsk
        : await this.confirmWithGuard(call, ask, signal);
    const answeredBy = answer.gate ?? this.guard?.gate ?? "user";
    this.recordDecision(subject, {
      verdict: answer.approved ? "granted" : "denied",
      gate: ask === undefined && !needsSomebody ? rule : answeredBy,
      asked: ask !== undefined && answer.asked !== false,
      scope: answer.scope,
      answers: answer.answers,
      choice: answer.choice,
      ...(!answer.approved && denialOf(answer)),
    });
    return { answer, answeredBy };
  }

  private rulingFor(call: ToolCallPart, tool: GatedTool): GateRuling {
    const ruling = rulingOf(this.permissions?.(call)) ?? {
      permission: defaultPermission(tool),
      gate: "default",
    };
    return tool.alwaysAsks?.(call.arguments) === true && ruling.permission !== "deny"
      ? alwaysAsked
      : ruling;
  }

  private recordDecision(subject: AskSubject, ruled: RuledCall): void {
    for (const step of stepsOf(subject)) {
      this.bus.emit("gate.permission", {
        decision: {
          tool: step.name,
          callId: step.callId,
          verdict: ruled.verdict,
          gate: ruled.gate,
          ...(ruled.scope !== undefined && { scope: ruled.scope }),
          ...(ruled.reason !== undefined && { reason: ruled.reason }),
          ...(ruled.note !== undefined && { note: ruled.note }),
          ...(ruled.answers !== undefined && { answers: ruled.answers }),
          ...(ruled.choice !== undefined && { choice: ruled.choice }),
          asked: ruled.asked,
        },
      });
    }
  }

  private async confirmWithGuard(
    call: ToolCallPart,
    ask: PermissionAsk | undefined,
    signal: AbortSignal,
  ): Promise<AnsweredConfirmation> {
    const answer = await (this.guard?.confirm?.(call, ask, signal) ?? Promise.resolve(true));
    return typeof answer === "boolean" ? { approved: answer, gate: undefined } : answer;
  }

  private async checkpointOnce(): Promise<void> {
    if (this.checkpointed) return;
    await this.guard?.beforeMutation?.().catch((cause: unknown) => {
      throw new Error(
        `not run: the checkpoint before this change could not be taken (${errorOf(cause).message}), so nothing changed. Making the call again tries the checkpoint again.`,
      );
    });
    this.checkpointed = true;
  }
}

function withReported(
  outcome: ToolOutcome,
  { exitCode, fact }: { exitCode: number | undefined; fact: ToolFact | undefined },
): ToolOutcome {
  return {
    ...outcome,
    ...(exitCode !== undefined && { exitCode }),
    ...(fact !== undefined && { fact }),
  };
}

function errorOf(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function shownAs(images: readonly ImagePart[]): { images?: ImageReference[] } {
  return images.length === 0 ? {} : { images: images.map(imageReferenceOf) };
}

type AskSubject = OutsideCall;

function stepsOf({ call, covers }: AskSubject): readonly ToolCallPart[] {
  return covers ?? [call];
}

function isBarred(ruling: PermissionRuling): boolean {
  return ruling.permission === "deny" && ruling !== postureRefusal;
}

function isStandingAllow(ruling: PermissionRuling): boolean {
  return ruling.permission === "allow" && ruling.gate !== "trusted";
}

function barredBecause(step: ToolCallPart, asked: OutsideCall): string {
  if (stepsOf(asked).length === 1) return deniedByRule;
  return `${toolActivityOf(step.name, step.arguments)} is ${deniedByRule}, so none of this change was made`;
}

function saidToTheProgram(answer: AnsweredConfirmation, gate: ConfirmingGate): string {
  if (answer.carried === true) return waitingThroughTheStop;
  if (answer.note !== undefined) return answer.note;
  return answer.timedOut === true || gate === "headless" ? refusalOf(answer, gate) : "";
}

const deniedByRule = "denied by permission policy";

async function askAbout(
  { call, tool, questions, request }: AskSubject,
  rule: AskRule,
): Promise<PermissionAsk> {
  const preview = await bestEffortPreview(tool, call);
  const { reason, choices } = request ?? {};
  return {
    tool: call.name,
    callId: call.callId,
    arguments: call.arguments,
    rule,
    rules: grantCandidates(call.name, call.arguments),
    ...(preview !== undefined && { preview }),
    ...(questions !== undefined && { questions }),
    ...(reason !== undefined && { reason }),
    ...(choices !== undefined && { choices }),
  };
}

async function bestEffortPreview(
  tool: GatedTool,
  call: ToolCallPart,
): Promise<ToolPreview | undefined> {
  try {
    return await tool.preview?.(call.arguments);
  } catch {
    return undefined;
  }
}

function refusalInRuling(ruling: ToolCallRuling, asked: ToolCallPart): string | undefined {
  if (ruling.kind === "refuse") return refusedByExtension(asked, ruling.reason).output;
  return isDeepStrictEqual(ruling.call, asked) ? undefined : rewrittenByExtension;
}

function hookedAddition(base: string, hooked: string): string {
  return hooked.startsWith(base) ? hooked.slice(base.length) : "";
}

function toolSource(tools: readonly Tool[] | ToolSource | undefined): ToolSource {
  if (typeof tools === "function") return tools;
  const fixed = tools ?? [];
  return () => fixed;
}

function picturesKept(pictures: PictureSource | PicturesKept | undefined): PicturesKept {
  if (typeof pictures === "function") return pictures;
  return () => pictures;
}

function spillSource(spills: SpillStore | SpillSource | undefined): SpillSource {
  if (typeof spills === "function") return spills;
  return () => spills;
}

type GateRuling =
  | PermissionRuling
  | { permission: ToolPermission; gate: "default" }
  | { permission: "ask"; gate: "always" };

type SettledRuling = Exclude<GateRuling, { gate: "always" }>;

const alwaysAsked: GateRuling = { permission: "ask", gate: "always" };

const nobodyToAsk: AnsweredConfirmation = { approved: false, gate: "headless" };

const alreadyAnswered: { answer: AnsweredConfirmation; answeredBy: ConfirmingGate } = {
  answer: { approved: true, gate: "user" },
  answeredBy: "user",
};

interface RuledCall {
  verdict: PermissionDecision["verdict"];
  gate: PermissionDecision["gate"];
  asked: boolean;
  scope?: AskScope | undefined;
  reason?: PermissionDecision["reason"];
  note?: string | undefined;
  answers?: QuestionAnswers | undefined;
  choice?: string | undefined;
}

interface AnsweredConfirmation {
  approved: boolean;
  gate: ConfirmingGate | undefined;
  scope?: AskScope | undefined;
  asked?: boolean | undefined;
  reason?: PermissionDecision["reason"];
  note?: string | undefined;
  answers?: QuestionAnswers | undefined;
  choice?: string | undefined;
  timedOut?: true;
  carried?: true;
}

const answeredBeforeTheStop: RuledCall = {
  verdict: "granted",
  gate: "user",
  asked: true,
  scope: "once",
};

const quietlyGranted: RuledCall = {
  verdict: "granted",
  gate: "quiet",
  asked: false,
  scope: "session",
};

function movedItem<Item>(items: readonly Item[], from: number, to: number): Item[] {
  const reordered = [...items];
  const [item] = reordered.splice(from, 1);
  if (item !== undefined) reordered.splice(to, 0, item);
  return reordered;
}

function steersLead(prompts: readonly Pick<QueuedPrompt, "behavior">[]): boolean {
  const firstQueued = prompts.findIndex((prompt) => prompt.behavior === "queue");
  return (
    firstQueued === -1 || prompts.slice(firstQueued).every(({ behavior }) => behavior === "queue")
  );
}

function scopeOf(ruling: SettledRuling): GrantedScope | undefined {
  return ruling.gate === "user" ? ruling.scope : undefined;
}

function defaultPermission(tool: GatedTool): ToolPermission {
  return tool.mutates === true ? "ask" : "allow";
}

function worthKeeping(message: Message): boolean {
  return message.parts.length > 0;
}

function stoppedBeforeRunning(call: ToolCallPart): ToolOutcome {
  return { callId: call.callId, output: interruptedBeforeExecution, isError: true };
}

function refusedByExtension(call: ToolCallPart, reason: string): ToolOutcome {
  return { callId: call.callId, output: `refused by extension ${reason}`, isError: true };
}

function denialOf({ reason, note }: AnsweredConfirmation): Pick<RuledCall, "reason" | "note"> {
  return {
    ...(reason !== undefined && { reason }),
    ...(note !== undefined && { note }),
  };
}

function declinedOutput(answer: AnsweredConfirmation, gate: ConfirmingGate): string {
  if (answer.carried === true) return waitingThroughTheStop;
  const said = answer.note === undefined ? [] : [`The user said: "${answer.note}"`];
  const answered = answer.timedOut !== true && gate !== "headless";
  return [refusalOf(answer, gate), ...said, answered ? declinedThisTurn : declineIsFinal].join(
    "\n",
  );
}

function refusalOf(answer: AnsweredConfirmation, gate: ConfirmingGate): string {
  if (answer.timedOut === true) return unansweredRefusal;
  return gate === "headless" ? unattendedRefusal : declinedBecause(answer.reason);
}

function declinedBecause(reason: DenyReason | undefined): string {
  return reason === undefined ? "declined by user" : declineReasons[reason];
}

const interruptedBeforeExecution = "interrupted before execution";

const stoppedBeforePermit: Permit = { allowed: false, told: interruptedBeforeExecution };

const rewrittenByExtension =
  "refused: an extension would change this call before it runs, and a call made by an outside agent program can only run exactly as it was made";

const unattendedRefusal = "not approved: this run has no one to ask, so the call was refused";

export const waitingThroughTheStop =
  "not run yet: the engine stopped while this call waited for the keeper's answer, so it changed nothing. The question still waits for them, and you will be told when they answer. Until then, do not make this call or a variant of it.";

export const stoppedBeforeItRan =
  "not run: the engine stopped before this call ran, so it changed nothing.";

export const stoppedWhileItRan =
  "stopped: the engine stopped while this call was running, so it may have done some or all of its work. Look at what it changed before you make it again.";

const unansweredRefusal =
  "not approved: nobody answered the ask in time, so the person probably stepped away and the call was refused";

const declineReasons: Readonly<Record<DenyReason, string>> = {
  unsafe: "declined by user · they judged this call unsafe",
  "not-now": "declined by user · not now",
  other: "declined by user",
};

const declinedThisTurn =
  "The user declined this call, so it did not run and changed nothing; do not ask for it again in this turn, in this form or another, unless they ask you to, and never report it as done.";

const declineIsFinal =
  "The call did not run, so nothing it would have changed was changed. Do not retry it or a variant of it unless the user asks you to, and never report it as done.";

export function addUsage(left: Usage, right: Usage): Usage {
  const cacheCreation =
    (left.cacheCreationInputTokens ?? 0) + (right.cacheCreationInputTokens ?? 0);
  const cacheRead = (left.cacheReadInputTokens ?? 0) + (right.cacheReadInputTokens ?? 0);
  const metered = left.costUsd !== undefined || right.costUsd !== undefined;
  const billed = billedAs([left, right]);
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    ...(cacheCreation > 0 && { cacheCreationInputTokens: cacheCreation }),
    ...(cacheRead > 0 && { cacheReadInputTokens: cacheRead }),
    ...(metered && { costUsd: (left.costUsd ?? 0) + (right.costUsd ?? 0) }),
    ...(billed !== undefined && { billed }),
  };
}

function billedAs(sides: readonly Usage[]): Usage["billed"] {
  const counted = sides.filter(carriesUsage);
  if (counted.some(({ billed }) => billed === "unknown")) return "unknown";
  return counted.length > 0 && counted.every(({ billed }) => billed === "plan")
    ? "plan"
    : undefined;
}

function applyDelta(message: Message, delta: TurnDelta, usage: Usage): Usage {
  switch (delta.type) {
    case "text":
      appendText(message, delta.text);
      return usage;
    case "tool-call":
      message.parts.push(delta.call);
      return usage;
    case "redacted-thinking":
      message.parts.push(delta.part);
      return usage;
    case "visible-thinking":
      appendVisibleThinking(message, delta.text);
      return usage;
    case "progress":
      return usage;
    case "done":
      return delta.usage;
  }
}

function appendText(message: Message, text: string): void {
  const last = message.parts.at(-1);
  if (last?.type === "text") {
    last.text += text;
    return;
  }
  message.parts.push({ type: "text", text });
}

function appendVisibleThinking(message: Message, text: string): void {
  const last = message.parts.at(-1);
  if (last?.type === "visible-thinking") {
    last.text += text;
    return;
  }
  message.parts.push({ type: "visible-thinking", text });
}
