import type { DelegatedOutcome, DelegatedTurn, Permit, ToolOutcome } from "../agent.ts";
import { addUsage } from "../agent.ts";
import type { ChildOutcome } from "../bus.ts";
import type { Message, TextPart, ToolCallPart, Usage, VisibleThinkingPart } from "../messages.ts";
import type { OutsideRequest, VendorCall, VendorEnding, VendorResult } from "./dialect.ts";
import { answersInWords, type GatedStep, gatedTogether, gatedTool, questionTool } from "./tools.ts";
import type { Question } from "./types.ts";

export interface ScribeVoice {
  readonly speaker: string;
  readonly callPrefix: string;
  /** Helpers that outlive the turn that sent them, kept from one turn to the next. */
  readonly sentOff?: Set<string> | undefined;
}

export class TurnScribe {
  readonly outcome: Promise<DelegatedOutcome>;
  private settle: (outcome: DelegatedOutcome) => void = () => undefined;
  private concluded = false;
  private open: Message = emptyReply();
  private piece: string | undefined;
  private lastSaid: Message | undefined;
  private lastUsage: Usage = nothingSpent;
  private spent: Usage = nothingSpent;
  private readonly steps: Step[] = [];
  private readonly calls = new Map<string, HeldCall>();
  private readonly helpers = new Set<string>();
  private readonly engineRuns = new Set<Promise<unknown>>();
  private readonly lettingGo = new AbortController();
  private readonly stopped: AbortSignal;
  private makingWay = false;
  private programEnded = false;
  private stepsTaken = 0;

  constructor(
    private readonly turn: DelegatedTurn,
    private readonly voice: ScribeVoice,
  ) {
    this.outcome = new Promise((settle) => {
      this.settle = settle;
    });
    this.stopped = AbortSignal.any([turn.signal, this.lettingGo.signal]);
  }

  get over(): boolean {
    return this.concluded;
  }

  get didSomething(): boolean {
    return this.stepsTaken > 0;
  }

  makeWay(): void {
    this.makingWay = true;
    this.lettingGo.abort();
    this.yieldWhenQuiet();
  }

  said(text: string, piece: string): void {
    this.add("text", text, piece);
  }

  thought(text: string, piece: string): void {
    this.add("visible-thinking", text, piece);
  }

  async started(call: VendorCall): Promise<void> {
    if (this.calls.has(call.id)) return;
    const part = this.partFor(call.id, call.name, call.arguments);
    if (call.untold === true) {
      this.calls.set(call.id, { call, part, asked: false });
      return;
    }
    const step = await this.stepFor(part);
    this.calls.set(call.id, { call, part, step, asked: false });
    this.turn.bus.emit("tool.started", { call: part });
  }

  printed(id: string, chunk: string): void {
    const held = this.calls.get(id);
    if (held?.step === undefined) return;
    this.turn.bus.emit("tool.output", { chunk, callId: held.part.callId });
  }

  async finished(id: string, result: VendorResult): Promise<void> {
    const held = this.calls.get(id);
    if (held === undefined) return;
    this.calls.delete(id);
    if (!held.asked && result.ran && isOnRecord(held)) this.recordUnasked(held);
    if (held.step === undefined) return;
    const outcome = await this.turn.finish({
      callId: held.part.callId,
      output: held.refusal ? `${result.output}\n${held.refusal}` : result.output,
      isError: held.refusal !== undefined || result.isError,
      ...(result.exitCode !== undefined && { exitCode: result.exitCode }),
    });
    await this.settleStep(held.step, outcome);
  }

  async replied(usage: Usage): Promise<void> {
    this.lastUsage = usage;
    this.spent = addUsage(this.spent, usage);
    this.turn.bus.emit("turn.delta", { delta: { type: "done", usage } });
    await this.closeReply();
    this.yieldWhenQuiet();
  }

  helperStarted(id: string, title: string): void {
    if (this.helpers.has(id)) return;
    this.helpers.add(id);
    this.turn.bus.emit("child.started", { callId: this.callId(id), title });
  }

  helperSentOff(id: string): void {
    if (this.voice.sentOff !== undefined && this.helpers.delete(id)) this.voice.sentOff.add(id);
  }

  helperFinished(id: string, outcome: ChildOutcome, usage: Usage): void {
    if (!this.helpers.delete(id) && this.voice.sentOff?.delete(id) !== true) return;
    this.turn.bus.emit("child.finished", { callId: this.callId(id), outcome, usage });
  }

  noticed(text: string): void {
    this.turn.bus.emit("extension.notice", {
      extension: this.voice.speaker,
      level: "warn",
      message: text,
    });
  }

  async permit(ids: readonly string[], request?: OutsideRequest): Promise<Permit> {
    const held = ids.flatMap((id) => this.calls.get(id) ?? []);
    const asked = askedAbout(held);
    if (asked === undefined) return { allowed: false, told: undescribed };
    for (const each of held) {
      each.asked = true;
      each.waiting = true;
    }
    const until = this.until(request?.withdrawn);
    const permit = await this.turn.permit(
      {
        call: asked.part,
        tool: asked.tool,
        covers: held.map(({ part }) => part),
        ...(request !== undefined && { request }),
      },
      until,
    );
    for (const each of held) each.waiting = false;
    if (permit.allowed) return permit;
    if (until.aborted) return { allowed: false, told: "" };
    for (const each of held) each.refusal = permit.told;
    return permit;
  }

  async question(
    id: string,
    questions: readonly Question[],
    withdrawn?: AbortSignal,
  ): Promise<Permit> {
    await this.started({ id, name: "question", arguments: { questions }, changes: false });
    const held = this.calls.get(id);
    if (held === undefined) return { allowed: false, told: undescribed };
    held.asked = true;
    const permit = onlyIfAnswered(
      await this.turn.permit(
        { call: held.part, tool: questionTool(), questions },
        this.until(withdrawn),
      ),
    );
    await this.finished(id, {
      output: permit.allowed
        ? answersInWords(questions, permit.answers)
        : permit.told || "not answered",
      isError: !permit.allowed,
      ran: false,
    });
    return permit;
  }

  private until(withdrawn: AbortSignal | undefined): AbortSignal {
    return withdrawn === undefined ? this.stopped : AbortSignal.any([this.stopped, withdrawn]);
  }

  async run(id: string, name: string, args: unknown): Promise<ToolOutcome> {
    const part = this.partFor(id, name, args);
    const step = await this.stepFor(part);
    const running = this.turn.run(part, this.stopped);
    this.engineRuns.add(running);
    const outcome = await running;
    await this.settleStep(step, outcome);
    this.engineRuns.delete(running);
    return outcome;
  }

  async ended(ending: VendorEnding): Promise<void> {
    if (this.concluded) return;
    this.programEnded = true;
    this.lettingGo.abort();
    await Promise.allSettled(this.engineRuns);
    for (const id of [...this.helpers]) this.helperFinished(id, ending.outcome, nothingSpent);
    for (const [id, held] of [...this.calls]) {
      const waiting = held.waiting === true;
      const output = waiting ? neverRan : leftOpen(ending);
      await this.finished(id, { output, isError: true, ran: !waiting });
    }
    await this.closeReply();
    this.conclude({
      interrupted: ending.outcome === "interrupted",
      ...(ending.outcome === "failed" && { failure: ending.error }),
    });
  }

  fail(failure: Error): void {
    this.conclude({ interrupted: false, failure });
  }

  private add(type: "text" | "visible-thinking", text: string, piece: string): void {
    if (text === "") return;
    const last = this.open.parts.at(-1);
    const continues = last?.type === type;
    const added = continues && this.piece !== piece ? `\n\n${text}` : text;
    this.piece = piece;
    this.turn.bus.emit("turn.delta", { delta: { type, text: added } });
    if (continues) (last as TextPart | VisibleThinkingPart).text += added;
    else this.open.parts.push({ type, text });
  }

  private callId(id: string): string {
    return `${this.voice.callPrefix}.${id}`;
  }

  private partFor(id: string, name: string, args: unknown): ToolCallPart {
    return { type: "tool-call", callId: this.callId(id), name, arguments: args };
  }

  private async stepFor(part: ToolCallPart): Promise<Step> {
    this.turn.bus.emit("turn.delta", { delta: { type: "tool-call", call: part } });
    this.open.parts.push(part);
    this.stepsTaken += 1;
    const step: Step = { message: this.takeOpen(), answered: false };
    this.steps.push(step);
    await this.writeSteps();
    return step;
  }

  private async settleStep(step: Step, outcome: ToolOutcome): Promise<void> {
    step.result = { role: "tool", parts: [{ type: "tool-result", ...outcome }] };
    step.answered = true;
    await this.writeSteps();
    this.yieldWhenQuiet();
  }

  private async closeReply(): Promise<void> {
    if (this.open.parts.length === 0) return;
    this.steps.push({ message: this.takeOpen(), answered: true });
    await this.writeSteps();
  }

  private takeOpen(): Message {
    const message = this.open;
    this.open = emptyReply();
    return message;
  }

  private async writeSteps(): Promise<void> {
    for (let step = this.steps[0]; step !== undefined; step = this.steps[0]) {
      if (step.written !== true) {
        step.written = true;
        this.lastSaid = step.message;
        await this.turn.keep(step.message);
      }
      if (!step.answered || this.steps[0] !== step) return;
      this.steps.shift();
      if (step.result !== undefined) await this.turn.keep(step.result);
    }
  }

  private recordUnasked({ call, part }: HeldCall): void {
    this.turn.bus.emit("gate.permission", {
      decision: {
        tool: call.name,
        callId: part.callId,
        verdict: "granted",
        gate: "outside",
        asked: false,
      },
    });
  }

  private yieldWhenQuiet(): void {
    if (!this.makingWay || this.programEnded) return;
    const quiet = this.steps.length === 0 && this.open.parts.length === 0;
    if (quiet) this.conclude({ interrupted: true, madeWay: true });
  }

  private conclude(ending: Pick<DelegatedOutcome, "interrupted" | "madeWay" | "failure">): void {
    if (this.concluded) return;
    this.concluded = true;
    this.settle({
      message: this.lastSaid ?? emptyReply(),
      usage: this.lastUsage,
      spent: this.spent,
      ...ending,
    });
  }
}

export const nothingSpent: Usage = { inputTokens: 0, outputTokens: 0, billed: "plan" };

interface Step {
  readonly message: Message;
  result?: Message;
  answered: boolean;
  written?: true;
}

interface HeldCall {
  readonly call: VendorCall;
  readonly part: ToolCallPart;
  readonly step?: Step;
  asked: boolean;
  waiting?: boolean;
  refusal?: string;
}

function askedAbout(held: readonly HeldCall[]): GatedStep | undefined {
  const [first] = held;
  if (first === undefined) return undefined;
  const steps = held.map(({ call, part }) => ({ part, tool: gatedTool(call) }));
  return steps.length === 1 ? steps[0] : gatedTogether(first.part.callId, steps);
}

function onlyIfAnswered(permit: Permit): Permit {
  if (!permit.allowed) return permit;
  const answered = Object.values(permit.answers ?? {}).some((given) => given.length > 0);
  return answered ? permit : { allowed: false, told: leftUnanswered };
}

const leftUnanswered =
  "not answered: the keeper let the question pass without choosing anything, so nothing was decided. Go on without the answer, or say plainly what you need to know";

const undescribed = "refused: permission was asked for a step that was never described";

function emptyReply(): Message {
  return { role: "assistant", parts: [] };
}

function isOnRecord({ call, step }: HeldCall): boolean {
  return step !== undefined || (call.changes && call.onlyReads !== true);
}

function leftOpen(ending: VendorEnding): string {
  return ending.outcome === "completed" ? stillRunning : cutWhileItRan;
}

const neverRan = "not run: the turn ended while this waited for an answer, so it changed nothing";

const stillRunning = "still running when the turn ended, so its result is not known here";

const cutWhileItRan =
  "stopped: the turn ended while this was under way, so it may have done some or all of its work. Look at what it changed before you make it again.";
