import type { MemoryDecision } from "./memory/decider.ts";
import type {
  ImageReference,
  Message,
  SpillReference,
  ToolCallPart,
  ToolFact,
  Usage,
} from "./messages.ts";
import type { FallbackTrigger } from "./models/policy/fallback.ts";
import type { ModelClass } from "./models/policy/types.ts";
import type { QuestionAnswers } from "./outside/types.ts";
import type { TurnDelta } from "./provider.ts";
import type { ProviderResume, ProviderWait } from "./providers/retry.ts";
import type {
  ContextInjection,
  DenyReason,
  PermissionAsk,
  PermissionDecision,
} from "./session/journal.ts";

export type SendBehavior = "steer" | "queue";

export interface ExternalOrigin {
  kind: "external";
  client: string;
}

export interface CreatureOrigin {
  kind: "creature";
  creature: string;
  thread: string;
}

export interface KeeperOrigin {
  kind: "keeper";
}

export interface AnswerOrigin {
  kind: "answer";
  callId: string;
  tool: string;
  verdict: "granted" | "denied";
  reason?: DenyReason;
  note?: string;
  answers?: QuestionAnswers;
}

export interface ReachOrigin {
  kind: "reach";
  host: string;
  sends: boolean;
}

/** An agent program went on by itself, because something it had left running was done. */
export interface ProgramOrigin {
  kind: "program";
  agent: string;
}

export type PromptOrigin =
  | ExternalOrigin
  | CreatureOrigin
  | KeeperOrigin
  | AnswerOrigin
  | ReachOrigin
  | ProgramOrigin;

export interface ModelFallback {
  class: ModelClass;
  from: string;
  to: string;
  trigger: FallbackTrigger;
  cloud: boolean;
}

export interface QueuedPrompt {
  id: string;
  text: string;
  behavior: SendBehavior;
  origin?: PromptOrigin;
  images?: readonly ImageReference[];
}

export type ChildOutcome = "completed" | "interrupted" | "failed" | "denied";

export interface RefusedCall {
  tool: string;
  callId: string;
}

export interface ChildStarted {
  callId: string;
  sessionId?: string;
  title: string;
  bot?: string;
}

export interface ChildFinished {
  callId: string;
  sessionId?: string;
  outcome: ChildOutcome;
  usage: Usage;
  costNanos?: number;
  refused?: readonly RefusedCall[];
}

export interface TurnCompletion {
  delivery?: string | null;
}

interface LiveEvents {
  "turn.started": {
    userText: string;
    entryId?: string;
    origin?: PromptOrigin;
    images?: readonly ImageReference[];
  };
  "turn.delta": { delta: TurnDelta };
  "turn.completed": { message: Message; usage: Usage } & TurnCompletion;
  "turn.interrupted": { message: Message; madeWay?: true };
  "turn.waiting": ProviderWait;
  "turn.resumed": ProviderResume;
  "queue.changed": { queued: readonly QueuedPrompt[] };
  "tool.started": { call: ToolCallPart };
  "tool.output": { chunk: string; callId?: string };
  "tool.finished": {
    callId: string;
    output: string;
    isError: boolean;
    spill?: SpillReference;
    exitCode?: number;
    fact?: ToolFact;
  };
  "gate.ask": { ask: PermissionAsk };
  "gate.permission": { decision: PermissionDecision };
  "gate.preset": { from: string; to: string };
  "session.mode": { mode: string };
  "context.injected": { injection: ContextInjection };
  "memory.decided": { decision: MemoryDecision };
  "model.fallback": ModelFallback;
  "child.started": ChildStarted;
  "child.finished": ChildFinished;
  "diagnostics.published": { path: string; count: number };
  "shell.reset": Record<never, never>;
  "extension.notice": {
    extension: string;
    level: "info" | "warn" | "error";
    message: string;
    detail?: unknown;
  };
  "engine.error": { error: Error };
}

export type EngineEvents = {
  [K in keyof LiveEvents]: LiveEvents[K] & { replay?: boolean };
};

type Listener<T> = (payload: T) => void;

const failureEvent = "engine.error";

interface ReportsFailures {
  [failureEvent]: { error: Error };
}

interface Registration {
  listener: Listener<never>;
}

export class EventBus<Events extends ReportsFailures = EngineEvents> {
  private readonly registrations = new Map<keyof Events, Registration[]>();

  on<K extends keyof Events>(type: K, listener: Listener<Events[K]>): () => void {
    const registration: Registration = { listener: listener as Listener<never> };
    const existing = this.registrations.get(type) ?? [];
    existing.push(registration);
    this.registrations.set(type, existing);
    return () => this.forget(type, registration);
  }

  emit<K extends keyof Events>(type: K, payload: Events[K]): void {
    for (const { listener } of [...(this.registrations.get(type) ?? [])]) {
      try {
        (listener as Listener<Events[K]>)(payload);
      } catch (cause) {
        this.reportListenerFailure(type, cause);
      }
    }
  }

  listenerCount(type?: keyof Events): number {
    if (type !== undefined) return this.registrations.get(type)?.length ?? 0;
    let total = 0;
    for (const registrations of this.registrations.values()) total += registrations.length;
    return total;
  }

  private forget(type: keyof Events, registration: Registration): void {
    const existing = this.registrations.get(type);
    const index = existing?.indexOf(registration) ?? -1;
    if (existing === undefined || index === -1) return;
    existing.splice(index, 1);
  }

  private reportListenerFailure(type: keyof Events, cause: unknown): void {
    if (type === failureEvent) return;
    const error = cause instanceof Error ? cause : new Error(String(cause));
    this.emit(failureEvent, { error });
  }
}
