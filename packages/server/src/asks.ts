import { randomInt } from "node:crypto";
import {
  type AskChoice,
  type AskRule,
  answersRefusal,
  type Confirmation,
  type Denial,
  type GrantedScope,
  type PermissionAsk,
  type Question,
  type QuestionAnswers,
  type QuestionRefusal,
  type ToolCallPart,
  type ToolGuard,
  type ToolPreview,
} from "@keywork/engine";
import {
  type AskScope,
  type GrantRefusal,
  grantCandidates,
  grantRefusal,
  type PermissionRule,
} from "@keywork/shared";

export interface PendingAsk {
  sessionId: string;
  callId: string;
  tool: string;
  arguments: unknown;
  rules: PermissionRule[];
  preview?: ToolPreview;
  questions?: readonly Question[];
  reason?: string;
  choices?: readonly AskChoice[];
  askedAt: string;
  carried?: true;
}

export interface KeptAsk extends PendingAsk {
  rule: AskRule;
}

export interface AskKeeping {
  read(): readonly KeptAsk[];
  write(asks: readonly KeptAsk[]): void;
}

export interface CarriedAnswer {
  verdict: AskVerdict;
  denial: Denial;
  answers?: QuestionAnswers;
}

// Resolves once the answer's turn has started; rejects when it could not start, and then the
// question waits again as it was.
export type CarriedResume = (ask: KeptAsk, answer: CarriedAnswer) => Promise<void>;

export type AskVerdict = "granted" | "denied";
export type { Denial, DenyReason } from "@keywork/engine";

export type AnswerOutcome =
  | "settled"
  | "missing"
  | "already-settled"
  | "carried-once"
  | "no-questions"
  | "unknown-choice"
  | GrantRefusal
  | QuestionRefusal;

export type AskEnding = "granted" | "denied" | "lapsed";

export interface AskFollower {
  asked(ask: PendingAsk): void;
  settled(ask: PendingAsk, ending: AskEnding): void;
}

export interface GrantSink {
  record(sessionId: string, scope: GrantedScope, rules: readonly PermissionRule[]): void;
  grantsQuietly?(sessionId: string, call: ToolCallPart, rule: AskRule): boolean;
}

export interface AskQueueOptions {
  timeoutMs?: number;
  now?: () => Date;
  grants?: GrantSink;
  decider?: AskDecider;
  keeping?: AskKeeping;
}

export type AskDecider = (
  ask: PendingAsk,
  announced: PermissionAsk | undefined,
) => Promise<Confirmation | undefined>;

// A question waits for its keeper for a week. It used to lapse after two minutes, which left a
// creature's ledger full of questions nobody had been given the time to answer.
export const defaultAskTimeoutMs = 7 * 24 * 60 * 60 * 1000;

export class AskQueue {
  private readonly pending = new Map<string, Waiting>();
  private readonly settled: string[] = [];
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private readonly grants: GrantSink | undefined;
  private readonly followers = new Set<AskFollower>();
  private readonly keeping: AskKeeping | undefined;
  private readonly allowed = new Map<string, string[]>();
  private decider: AskDecider | undefined;
  private resume: CarriedResume | undefined;

  constructor(options: AskQueueOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? defaultAskTimeoutMs;
    this.now = options.now ?? (() => new Date());
    this.grants = options.grants;
    this.decider = options.decider;
    this.keeping = options.keeping;
    for (const kept of this.keeping?.read() ?? []) this.carry(kept);
  }

  decideWith(decider: AskDecider | undefined): void {
    this.decider = decider;
  }

  resumeWith(resume: CarriedResume | undefined): void {
    this.resume = resume;
  }

  follow(follower: AskFollower): () => void {
    this.followers.add(follower);
    for (const { ask } of this.pending.values()) {
      if (ask.carried === true) follower.asked(ask);
    }
    return () => this.followers.delete(follower);
  }

  guardFor(sessionId: string, options: { decide?: boolean } = {}): ToolGuard {
    return {
      newChatCallId: () => this.newChatCallId(),
      confirm: (call, announced, signal) =>
        this.ask(sessionId, call, announced, options.decide !== false, signal),
      grantsQuietly: (call, rule) => this.grants?.grantsQuietly?.(sessionId, call, rule) === true,
      answeredBefore: (call) => this.takeAllowance(sessionId, call),
      takesAnswers: true,
      gate: "headless",
    };
  }

  forgetAllowances(sessionId: string): void {
    this.allowed.delete(sessionId);
  }

  allowOnce(sessionId: string, tool: string, args: unknown): () => void {
    const allowance = callKey(tool, args);
    this.allow(sessionId, allowance);
    return () => void this.spendAllowance(sessionId, allowance);
  }

  ask(
    sessionId: string,
    call: ToolCallPart,
    announced?: PermissionAsk,
    decide = true,
    stopped?: AbortSignal,
  ): Promise<Confirmation> {
    if (stopped?.aborted === true) return Promise.resolve(declinedAtTheStop);
    if (this.known(call.callId)) {
      return Promise.resolve({ approved: false, gate: "headless", asked: false });
    }
    return new Promise((resolve) => {
      const { preview, questions, reason, choices } = announced ?? {};
      const ask: KeptAsk = {
        sessionId,
        callId: call.callId,
        tool: call.name,
        arguments: call.arguments,
        rules: grantCandidates(call.name, call.arguments),
        ...(preview !== undefined && { preview }),
        ...(questions !== undefined && { questions }),
        ...(reason !== undefined && { reason }),
        ...(choices !== undefined && { choices }),
        askedAt: this.now().toISOString(),
        rule: announced?.rule ?? "default",
      };
      const waiting: Waiting = { ask, resolve, timer: this.lapseAfter(call.callId) };
      this.pending.set(call.callId, waiting);
      this.declineAtAStop(waiting, stopped);
      this.keep();
      for (const follower of [...this.followers]) follower.asked(publicOf(ask));
      if (decide && !keepersAlone.has(ask.rule) && questions === undefined) {
        void this.decide(waiting, announced);
      }
    });
  }

  list(): PendingAsk[] {
    return [...this.pending.values()].map(({ ask }) => publicOf(ask));
  }

  answer(
    callId: string,
    verdict: AskVerdict,
    scope: AskScope = "once",
    denial: Denial = {},
    answers?: QuestionAnswers,
    choice?: string,
  ): AnswerOutcome {
    const waiting = this.pending.get(callId);
    if (waiting === undefined) {
      return this.settled.includes(callId) ? "already-settled" : "missing";
    }
    if (waiting.answered === true) return "already-settled";
    const granted: AskScope = verdict === "granted" ? scope : "once";
    if (granted !== "once" && waiting.ask.carried === true) return "carried-once";
    const given = verdict === "granted" ? answers : undefined;
    const unfit = verdict === "granted" ? answersProblem(waiting.ask, given) : undefined;
    if (unfit !== undefined) return unfit;
    if (choice !== undefined && !offers(waiting.ask, choice, verdict)) return "unknown-choice";
    if (waiting.ask.carried === true) {
      this.carryOn(waiting, {
        verdict,
        denial,
        ...(given !== undefined && { answers: given }),
      });
      return "settled";
    }
    if (granted !== "once") {
      const refusal = grantRefusal(waiting.ask.tool, waiting.ask.rules);
      if (refusal !== undefined) return refusal;
      this.grants?.record(waiting.ask.sessionId, granted, waiting.ask.rules);
    }
    this.settle(callId, verdict, { scope: granted, denial, answers: given, choice });
    return "settled";
  }

  close(): void {
    for (const callId of [...this.pending.keys()]) this.settle(callId, "stopped");
  }

  closeFor(sessionId: string): void {
    for (const [callId, waiting] of this.pending) {
      if (waiting.ask.sessionId === sessionId) this.settle(callId, "closed");
    }
  }

  /** What waited through a stop is over once the keeper goes on without answering it. */
  passOver(sessionId: string): void {
    for (const [callId, { ask, answered }] of this.pending) {
      if (ask.sessionId === sessionId && ask.carried === true && answered !== true) {
        this.settle(callId, "closed");
      }
    }
  }

  stopFor(sessionId: string): void {
    for (const [callId, { ask }] of this.pending) {
      if (ask.sessionId === sessionId && ask.carried !== true) {
        this.settle(callId, "denied", { denial: notNow });
      }
    }
  }

  private newChatCallId(): string {
    let id: string;
    do {
      id = Array.from({ length: 9 }, () => alphabet[randomInt(alphabet.length)]).join("");
    } while (this.known(id));
    return id;
  }

  private known(callId: string): boolean {
    return this.pending.has(callId) || this.settled.includes(callId);
  }

  private declineAtAStop(waiting: Waiting, stopped: AbortSignal | undefined): void {
    if (stopped === undefined) return;
    const decline = () => this.settle(waiting.ask.callId, "denied", { denial: notNow });
    stopped.addEventListener("abort", decline, { once: true });
    waiting.unwatch = () => stopped.removeEventListener("abort", decline);
  }

  private async decide(waiting: Waiting, announced: PermissionAsk | undefined): Promise<void> {
    if (this.decider === undefined) return;
    const { ask } = waiting;
    const decided = await this.decider(publicOf(ask), announced).catch(() => undefined);
    if (decided === undefined || this.pending.get(ask.callId) !== waiting) return;
    this.pending.delete(ask.callId);
    clearTimeout(waiting.timer);
    waiting.unwatch?.();
    this.remember(ask.callId);
    this.keep();
    waiting.resolve(decided);
    this.ended(waiting.ask, approves(decided) ? "granted" : "denied");
  }

  private carry(kept: KeptAsk): void {
    const lapsesIn = Date.parse(kept.askedAt) + this.timeoutMs - this.now().getTime();
    if (!(lapsesIn > 0)) return;
    const { choices: _onlyWhileItRan, ...lasting } = kept;
    const ask: KeptAsk = { ...lasting, carried: true };
    this.pending.set(ask.callId, {
      ask,
      resolve: () => undefined,
      timer: this.lapseAfter(ask.callId, lapsesIn),
    });
  }

  private carryOn(waiting: Waiting, answer: CarriedAnswer): void {
    const { ask } = waiting;
    const { verdict, ...said } = answer;
    const allowance = callKey(ask.tool, ask.arguments);
    const allows = verdict === "granted" && ask.questions === undefined;
    waiting.answered = true;
    if (allows) this.allow(ask.sessionId, allowance);
    this.started(ask, answer).then(
      () => {
        if (this.pending.get(ask.callId) === waiting) this.settle(ask.callId, verdict, said);
      },
      () => {
        waiting.answered = false;
        if (allows) this.spendAllowance(ask.sessionId, allowance);
      },
    );
  }

  private async started(ask: KeptAsk, answer: CarriedAnswer): Promise<void> {
    if (this.resume === undefined) throw new Error("nothing here carries the work on");
    await this.resume(ask, answer);
  }

  private allow(sessionId: string, key: string): void {
    this.allowed.set(sessionId, [...(this.allowed.get(sessionId) ?? []), key]);
  }

  private takeAllowance(sessionId: string, call: ToolCallPart): boolean {
    return this.spendAllowance(sessionId, callKey(call.name, call.arguments));
  }

  private spendAllowance(sessionId: string, key: string): boolean {
    const allowed = this.allowed.get(sessionId) ?? [];
    const at = allowed.indexOf(key);
    if (at < 0) return false;
    this.allowed.set(
      sessionId,
      allowed.filter((_, index) => index !== at),
    );
    return true;
  }

  private lapseAfter(callId: string, ms = this.timeoutMs): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => this.settle(callId, "timed-out"), ms);
    timer.unref?.();
    return timer;
  }

  private keep(): void {
    this.keeping?.write([...this.pending.values()].map(({ ask }) => ask));
  }

  private settle(
    callId: string,
    outcome: AskVerdict | Unanswered,
    { scope = "once", denial = {}, answers, choice }: Settlement = {},
  ): void {
    const waiting = this.pending.get(callId);
    if (waiting === undefined) return;
    this.pending.delete(callId);
    clearTimeout(waiting.timer);
    waiting.unwatch?.();
    if (outcome === "stopped") {
      waiting.resolve(unansweredConfirmations.stopped);
      return;
    }
    this.remember(callId);
    this.keep();
    waiting.resolve(
      isUnanswered(outcome)
        ? unansweredConfirmations[outcome]
        : {
            approved: outcome === "granted",
            gate: "user",
            ...(outcome === "granted" && { scope }),
            ...(outcome === "granted" && answers !== undefined && { answers }),
            ...(outcome === "denied" && denial),
            ...(choice !== undefined && { choice }),
          },
    );
    this.ended(waiting.ask, isUnanswered(outcome) ? "lapsed" : outcome);
  }

  private ended(ask: KeptAsk, ending: AskEnding): void {
    for (const follower of [...this.followers]) follower.settled(publicOf(ask), ending);
  }

  private remember(callId: string): void {
    this.settled.push(callId);
    if (this.settled.length > rememberedSettlements) this.settled.shift();
  }
}

const rememberedSettlements = 200;

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

// What an agent program asks, and what always asks, is answered by the keeper and nobody else.
const keepersAlone: ReadonlySet<AskRule> = new Set(["always", "outside"]);

const notNow: Denial = { reason: "not-now" };

const declinedAtTheStop: Confirmation = { approved: false, gate: "user", ...notNow };

interface Settlement {
  scope?: AskScope;
  denial?: Denial;
  answers?: QuestionAnswers | undefined;
  choice?: string | undefined;
}

type Unanswered = "timed-out" | "closed" | "stopped";

const unansweredConfirmations: Readonly<Record<Unanswered, Confirmation>> = {
  "timed-out": { approved: false, gate: "headless", timedOut: true },
  closed: { approved: false, gate: "headless" },
  stopped: { approved: false, gate: "headless", carried: true },
};

function publicOf({ rule: _rule, ...ask }: KeptAsk): PendingAsk {
  return ask;
}

function answersProblem(
  { questions }: KeptAsk,
  answers: QuestionAnswers | undefined,
): QuestionRefusal | "no-questions" | undefined {
  if (questions !== undefined) return answersRefusal(questions, answers);
  return answers === undefined ? undefined : "no-questions";
}

function offers({ choices = [] }: KeptAsk, choice: string, verdict: AskVerdict): boolean {
  return choices.some((offered) => offered.id === choice && offered.verdict === verdict);
}

function callKey(tool: string, args: unknown): string {
  return `${tool}\n${stableJson(args)}`;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function isUnanswered(outcome: AskVerdict | Unanswered): outcome is Unanswered {
  return outcome in unansweredConfirmations;
}

function approves(confirmation: Confirmation): boolean {
  return typeof confirmation === "boolean" ? confirmation : confirmation.approved;
}

interface Waiting {
  ask: KeptAsk;
  resolve: (confirmation: Confirmation) => void;
  timer: ReturnType<typeof setTimeout>;
  answered?: boolean;
  unwatch?: () => void;
}
