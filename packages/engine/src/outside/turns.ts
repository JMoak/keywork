import type { DelegatedOutcome, DelegatedTurn, TurnDelegate } from "../agent.ts";
import { messageText } from "../messages.ts";
import type { Tool } from "../tools.ts";
import { asideTurn } from "./aside.ts";
import { betweenTurns } from "./backstage.ts";
import {
  type OutsideDialect,
  type OutsideLink,
  type OutsideWords,
  SessionUnknownError,
  type TurnSettings,
} from "./dialect.ts";
import { LimitReachedError, type LimitSaid } from "./limit.ts";
import { PeerSilentError } from "./lines.ts";
import type { ProgramCommand } from "./program.ts";
import { inSections, retellingOf } from "./prompt.ts";
import { nothingSpent, type ScribeVoice, TurnScribe } from "./scribe.ts";
import type { EarlierMessage } from "./session.ts";
import { Stage } from "./stage.ts";
import type { OutsidePlace } from "./tools.ts";
import type { PlanReading } from "./types.ts";

export interface OutsideSeat {
  readonly sessionId: string;
  readonly dialect: OutsideDialect;
  readonly place: OutsidePlace;
  command(): ProgramCommand | undefined;
  settings(): Promise<TurnSettings>;
  instructions(): Promise<string>;
  notes(): Promise<string | undefined>;
  earlier(): readonly EarlierMessage[];
  tools(): readonly Tool[];
  remembered(): string | undefined;
  remember(session: string): Promise<void>;
  learn?(): Promise<void>;
  modeMoved?(mode: string): Promise<void>;
  /** Opens a turn for what the program does by itself, unless the keeper's own turn took it up. */
  goOn?(why: string, stillUnheard: () => boolean): Promise<void>;
}

export interface OutsideTimes {
  readonly learnAfterMs: number;
  readonly restAfterMs: number;
  readonly stopWithinMs: number;
  readonly answerWithinMs: number;
}

export interface ConversationsOptions {
  readonly times?: Partial<OutsideTimes> | undefined;
  notice(text: string): void;
  planRead?(agent: string, plan: PlanReading): void;
  /** When the limit a program ran into starts again, in words, as far as anything says. */
  limitEnd?(agent: string, said: LimitSaid): Promise<string | undefined>;
}

export class OutsideConversations {
  private readonly held = new Map<string, OutsideConversation>();

  constructor(private readonly options: ConversationsOptions) {}

  turnsFor(seat: OutsideSeat): TurnDelegate {
    return (turn) =>
      this.latest(seat.sessionId)
        .take(turn, seat)
        .finally(() => this.restTheOldest());
  }

  async askAside(sessionId: string, text: string): Promise<string> {
    return (await this.held.get(sessionId)?.askAside(text)) ?? "";
  }

  helpersOut(sessionId: string): number {
    return this.held.get(sessionId)?.helpersOut() ?? 0;
  }

  async stopHelpers(sessionId: string): Promise<boolean> {
    return (await this.held.get(sessionId)?.stopHelpers()) ?? false;
  }

  async release(sessionId: string): Promise<void> {
    const conversation = this.held.get(sessionId);
    this.held.delete(sessionId);
    await conversation?.leave();
  }

  async close(): Promise<void> {
    await Promise.all([...this.held.keys()].map((sessionId) => this.release(sessionId)));
  }

  private latest(sessionId: string): OutsideConversation {
    const conversation = this.held.get(sessionId) ?? new OutsideConversation(this.options);
    this.held.delete(sessionId);
    this.held.set(sessionId, conversation);
    return conversation;
  }

  private restTheOldest(): void {
    const quiet = [...this.held.values()].filter((conversation) => conversation.quiet);
    for (const conversation of quiet.slice(0, -mostKeptQuiet)) conversation.restNow();
  }
}

// What the keeper allowed "for this session" lasts as long as the program does.
const usualTimes: OutsideTimes = {
  learnAfterMs: 120_000,
  restAfterMs: 1_800_000,
  stopWithinMs: 3_000,
  answerWithinMs: 10_000,
};

const mostKeptQuiet = 6;

const turnsWorthLearningFrom = 3;

class OutsideConversation {
  private readonly stage = new Stage();
  private readonly backstage = new Stage();
  private readonly sentOff = new Set<string>();
  private readonly times: OutsideTimes;
  private connected: { link: OutsideLink; program: string; model: string | undefined } | undefined;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private wentOnUnheard = false;
  private stopping = false;
  private engaged = false;
  private seat: OutsideSeat | undefined;
  private latest: DelegatedTurn | undefined;
  private stretch: Stretch = freshStretch;
  private aside: Aside | undefined;
  private leaving: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: ConversationsOptions) {
    this.times = { ...usualTimes, ...options.times };
  }

  private get link(): OutsideLink | undefined {
    return this.connected?.link;
  }

  private rememberedBy(seat: OutsideSeat, session: string | undefined): OutsideLink | undefined {
    const active = this.connected;
    return active?.program === seat.dialect.id && active.link.session === session
      ? active.link
      : undefined;
  }

  get quiet(): boolean {
    return !this.engaged && this.link !== undefined && !this.occupied();
  }

  helpersOut(): number {
    return this.link?.helpersOut() ?? 0;
  }

  async stopHelpers(): Promise<boolean> {
    return (await this.link?.stopHelpers()) ?? false;
  }

  restNow(): void {
    void this.rest().catch((cause: unknown) => this.options.notice(String(cause)));
  }

  async take(turn: DelegatedTurn, seat: OutsideSeat): Promise<DelegatedOutcome> {
    this.engaged = true;
    this.stopTimers();
    await this.endAside();
    const scribe = new TurnScribe(turn, this.voiceIn(seat));
    const stop = () => void this.stop(scribe, seat);
    turn.makeWayWith(() => scribe.makeWay());
    try {
      await this.deliver(turn, seat, scribe, stop);
      return await this.withLimitEnd(await scribe.outcome, seat);
    } catch (cause) {
      return await this.undelivered(turn, seat, cause);
    } finally {
      turn.signal.removeEventListener("abort", stop);
      this.stage.detach(scribe);
      if (this.latest === turn) {
        this.stretch = {
          turns: this.stretch.turns + 1,
          didSomething: this.stretch.didSomething || scribe.didSomething,
        };
      }
      this.engaged = false;
      this.restLater();
    }
  }

  async askAside(text: string): Promise<string> {
    const seat = this.seat;
    const stretch = this.stretch;
    const engaged = this.engaged || this.link?.working() === true || this.helpersOut() > 0;
    if (seat === undefined || engaged || !worthLearningFrom(stretch)) return "";
    await this.endAside();
    const ending = new AbortController();
    const answer = this.answerAside(text, seat, ending.signal);
    const aside: Aside = {
      end: () => ending.abort(),
      over: answer.then(nothing, nothing),
    };
    this.aside = aside;
    this.stretch = freshStretch;
    try {
      const said = await answer;
      if (said === undefined) this.stretch = stretch;
      return said ?? "";
    } finally {
      if (this.aside === aside) this.aside = undefined;
      if (!this.engaged) this.restLater();
    }
  }

  async leave(): Promise<void> {
    await this.endAside();
    await this.letGo();
  }

  private async letGo(): Promise<void> {
    this.stopTimers();
    const link = this.link;
    this.connected = undefined;
    this.backstage.ended({ outcome: "interrupted" });
    const closing = link?.close();
    this.leaving = Promise.allSettled([this.leaving, closing]);
    await closing;
  }

  private async endAside(): Promise<void> {
    this.aside?.end();
    await this.aside?.over;
  }

  private async answerAside(
    text: string,
    seat: OutsideSeat,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    this.stopTimers();
    const turn = asideTurn(text, signal, (said) => this.options.notice(said));
    const scribe = new TurnScribe(turn, {
      speaker: seat.dialect.id,
      callPrefix: `${seat.sessionId}.aside`,
    });
    const link = await this.linkAlreadyTalking(turn, seat);
    if (signal.aborted) return undefined;
    if (link === undefined) return "";
    const stop = () => void this.stop(scribe, seat);
    signal.addEventListener("abort", stop, { once: true });
    try {
      this.stage.forgetEnding();
      this.stage.attach(scribe);
      await this.say(link, { text, images: [] }, await seat.settings());
      const { message, interrupted, failure } = await scribe.outcome;
      if (interrupted || signal.aborted) return undefined;
      if (failure !== undefined) throw failure;
      return messageText(message);
    } finally {
      signal.removeEventListener("abort", stop);
      this.stage.detach(scribe);
    }
  }

  private async linkAlreadyTalking(
    turn: DelegatedTurn,
    seat: OutsideSeat,
  ): Promise<OutsideLink | undefined> {
    const session = seat.remembered();
    if (session === undefined) return undefined;
    const held = this.rememberedBy(seat, session);
    if (held !== undefined) return held;
    await this.letGo();
    return this.resumed(turn, seat, session);
  }

  private async deliver(
    turn: DelegatedTurn,
    seat: OutsideSeat,
    scribe: TurnScribe,
    stop: () => void,
  ): Promise<void> {
    turn.signal.throwIfAborted();
    const checkpoint = turn.checkpoint().catch(() => undefined);
    const origin = turn.origin?.kind === "program" ? turn.origin : undefined;
    if (origin && origin.agent !== seat.dialect.id) {
      throw new Error("This update came from a different program.");
    }

    // Reading notes can consume them. Check existing work first, then recheck
    // after reading in case the program began or finished a turn on its own.
    const ready = () => Promise.all([seat.settings(), checkpoint]).then(([settings]) => settings);
    let selected: TurnSettings | undefined;
    if (this.link?.working()) {
      selected = await ready();
      this.workingFor(seat, selected);
    }
    turn.signal.throwIfAborted();
    const words = origin ? undefined : await wordsOf(turn, seat);
    if (origin) await checkpoint;
    if (!selected && this.link?.working()) selected = await ready();
    turn.signal.throwIfAborted();

    // Until the destination agrees, callbacks and cancellation still belong
    // to the previous turn.
    const working = selected && this.workingFor(seat, selected);
    this.seat = seat;
    this.latest = turn;
    turn.signal.addEventListener("abort", stop, { once: true });
    if (words === undefined) return this.listen(scribe);
    if (working !== undefined) {
      if (await working.steer(words)) {
        this.hear(scribe);
        return;
      }
      await this.halt(working);
      turn.signal.throwIfAborted();
    }
    const [{ link, retelling }] = await Promise.all([this.linkFor(turn, seat), checkpoint]);
    const settings = await seat.settings();
    turn.signal.throwIfAborted();
    this.stage.forgetEnding();
    this.hear(scribe);
    await this.say(link, { ...words, text: inSections([retelling, words.text]) }, settings);
  }

  private async say(link: OutsideLink, words: OutsideWords, settings: TurnSettings): Promise<void> {
    await link.say(words, settings);
    if (this.connected?.link === link) this.connected.model = settings.model;
  }

  private workingFor(seat: OutsideSeat, settings: TurnSettings): OutsideLink | undefined {
    const active = this.connected;
    if (!active?.link.working()) return undefined;
    if (
      this.rememberedBy(seat, seat.remembered()) !== active.link ||
      active.model !== settings.model
    ) {
      throw new Error(
        "The previous conversation is still working. These words were not sent to the program.",
      );
    }
    return active.link;
  }

  private async listen(scribe: TurnScribe): Promise<void> {
    if (this.wentOnUnheard) this.hear(scribe);
    else await scribe.ended({ outcome: "completed" });
  }

  private hear(scribe: TurnScribe): void {
    this.wentOnUnheard = false;
    this.stage.attach(scribe);
  }

  private wentOn(why: string): boolean {
    const { seat } = this;
    if (seat?.goOn === undefined || this.aside !== undefined) return false;
    this.wentOnUnheard = true;
    void seat
      .goOn(why, () => this.wentOnUnheard)
      .catch((cause: unknown) => this.options.notice(String(cause)));
    return true;
  }

  private async linkFor(turn: DelegatedTurn, seat: OutsideSeat): Promise<OpenedLink> {
    const session = seat.remembered();
    const held = this.rememberedBy(seat, session);
    if (held !== undefined) return { link: held };
    await this.letGo();
    const resumed = session === undefined ? undefined : await this.resumed(turn, seat, session);
    if (resumed !== undefined) return { link: resumed };
    const link = await this.open(turn, seat);
    await seat.remember(link.session);
    return { link, retelling: retellingOf(before(turn, seat.earlier())) };
  }

  private async resumed(
    turn: DelegatedTurn,
    seat: OutsideSeat,
    session: string,
  ): Promise<OutsideLink | undefined> {
    try {
      return await this.open(turn, seat, session);
    } catch (cause) {
      if (cause instanceof SessionUnknownError) return undefined;
      throw cause;
    }
  }

  private async open(
    turn: DelegatedTurn,
    seat: OutsideSeat,
    resume?: string,
  ): Promise<OutsideLink> {
    const { dialect } = seat;
    const command = seat.command();
    if (command === undefined) {
      throw new Error(`${dialect.label} was not found: there is no ${dialect.program} on the PATH`);
    }
    await this.leaving;
    this.openBackstage(seat);
    let link: OutsideLink | undefined;
    let gone: Error | undefined;
    const instructions = await seat.instructions();
    const settings = await seat.settings();
    link = await dialect.open({
      command,
      cwd: seat.place.scope.cwd,
      place: seat.place,
      instructions,
      tools: seat.tools(),
      settings,
      resume,
      signal: turn.signal,
      answerMs: this.times.answerWithinMs,
      stage: this.stage,
      backstage: this.backstage,
      notice: (text) => this.options.notice(text),
      planRead: (plan) => this.options.planRead?.(dialect.id, plan),
      modeMoved: (mode) =>
        void this.seat
          ?.modeMoved?.(mode)
          .catch(() => this.options.notice(`${dialect.label} changed its mode to ${mode}`)),
      wentOn: (why) => this.wentOn(why ?? `${dialect.label} went on by itself`),
      ended: (reason) => {
        gone = reason;
        if (link !== undefined) this.linkEnded(link, seat, reason);
      },
    });
    if (gone !== undefined) throw gone;
    this.connected = { link, program: dialect.id, model: settings.model };
    return link;
  }

  private async withLimitEnd(
    outcome: DelegatedOutcome,
    { dialect }: OutsideSeat,
  ): Promise<DelegatedOutcome> {
    const { failure } = outcome;
    if (!(failure instanceof LimitReachedError)) return outcome;
    const reading = this.options.limitEnd?.(dialect.id, failure.said) ?? Promise.resolve(undefined);
    const end = await reading.catch(() => undefined);
    if (end === undefined) return outcome;
    const told = new LimitReachedError(`${failure.message} · ${end}`, failure.said);
    return { ...outcome, failure: told };
  }

  private voiceIn(seat: OutsideSeat): ScribeVoice {
    return { speaker: seat.dialect.id, callPrefix: seat.sessionId, sentOff: this.sentOff };
  }

  private openBackstage(seat: OutsideSeat): void {
    const { latest } = this;
    if (latest === undefined) return;
    this.backstage.forgetEnding();
    const between = betweenTurns(() => this.latest ?? latest);
    this.backstage.attach(new TurnScribe(between, this.voiceIn(seat)));
  }

  private linkEnded(link: OutsideLink, seat: OutsideSeat, reason: Error): void {
    if (this.link !== link) return;
    this.connected = undefined;
    this.backstage.ended({ outcome: "interrupted" });
    const error = new Error(
      `${reason.message} · ${seat.dialect.label} ended in the middle of its work; what it had done so far is kept, and your next message picks up where it was`,
    );
    this.stage.ended(this.stopping ? { outcome: "interrupted" } : { outcome: "failed", error });
  }

  private async stop(scribe: TurnScribe, seat: OutsideSeat): Promise<void> {
    const link = this.link;
    if (link?.working() !== true) return;
    this.stopping = true;
    try {
      await this.halt(link);
      await scribe.outcome;
    } catch (cause) {
      const why = cause instanceof Error ? cause.message : String(cause);
      scribe.fail(
        new Error(`${seat.dialect.label} did not stop and may still be working · ${why}`),
      );
    } finally {
      this.stopping = false;
    }
  }

  private async halt(link: OutsideLink): Promise<void> {
    if (await finishedWithin(link.interrupt(), this.times.stopWithinMs)) return;
    await link.kill();
  }

  private async undelivered(
    turn: DelegatedTurn,
    seat: OutsideSeat,
    cause: unknown,
  ): Promise<DelegatedOutcome> {
    if (cause instanceof PeerSilentError) {
      const link = this.link;
      this.connected = undefined;
      await link?.kill().catch(() => undefined);
    }
    const interrupted = turn.signal.aborted;
    return {
      message: { role: "assistant", parts: [] },
      usage: nothingSpent,
      interrupted,
      ...(!interrupted && { failure: saidPlainly(cause, seat.dialect.label) }),
    };
  }

  private restLater(): void {
    this.stopTimers();
    if (this.link === undefined) return;
    this.after(this.times.learnAfterMs, () => {
      if (this.quiet) void this.learn();
    });
    this.after(this.times.restAfterMs, () => this.restNow());
  }

  private after(ms: number, act: () => void): void {
    const timer = setTimeout(act, ms);
    timer.unref?.();
    this.timers.add(timer);
  }

  private stopTimers(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  private occupied(): boolean {
    return this.link?.leftRunning() === true || this.link?.working() === true;
  }

  private async rest(): Promise<void> {
    if (this.occupied()) {
      this.restLater();
      return;
    }
    await this.learn();
    if (!this.engaged) await this.letGo();
  }

  private async learn(): Promise<void> {
    if (!worthLearningFrom(this.stretch)) return;
    const seat = this.seat;
    await seat?.learn?.().catch((cause: unknown) => {
      const why = cause instanceof Error ? cause.message : String(cause);
      this.options.notice(`${seat.dialect.label} was not asked what is worth keeping · ${why}`);
    });
  }
}

interface Aside {
  end(): void;
  readonly over: Promise<void>;
}

interface Stretch {
  readonly turns: number;
  readonly didSomething: boolean;
}

const freshStretch: Stretch = { turns: 0, didSomething: false };

function worthLearningFrom({ turns, didSomething }: Stretch): boolean {
  return didSomething || turns >= turnsWorthLearningFrom;
}

function nothing(): void {}

interface OpenedLink {
  readonly link: OutsideLink;
  readonly retelling?: string | undefined;
}

function before(
  { userText }: DelegatedTurn,
  history: readonly EarlierMessage[],
): readonly EarlierMessage[] {
  const last = history.at(-1);
  const isThisTurn = last?.role === "user" && messageText(last) === userText;
  return isThisTurn ? history.slice(0, -1) : history;
}

async function wordsOf(turn: DelegatedTurn, seat: OutsideSeat): Promise<OutsideWords> {
  return { text: inSections([await seat.notes(), turn.userText]), images: turn.images };
}

function finishedWithin(work: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const done = (finished: boolean) => {
      clearTimeout(timer);
      resolve(finished);
    };
    work.then(
      () => done(true),
      () => done(false),
    );
  });
}

function saidPlainly(cause: unknown, label: string): Error {
  if (cause instanceof PeerSilentError) {
    return new Error(`${label} started but did not answer in time · nothing was done; try again`);
  }
  return cause instanceof Error ? cause : new Error(String(cause));
}
