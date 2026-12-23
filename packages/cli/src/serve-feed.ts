import { isDeepStrictEqual } from "node:util";
import {
  askLineOf,
  type CreatureDelivery,
  type CreatureDeliveryChange,
  type CreatureFeed,
  type CreatureLedgerChange,
  type CreatureLedgerEntry,
  type CreaturePromises,
  choreNeedTierOf,
  type FeedAbout,
  type FeedHostPort,
  type FeedItem,
  type FeedOutcome,
  type FeedRefused,
  type FeedSaid,
  type FeedSet,
  type FeedSetOut,
  type FeedState,
  type FeedThing,
  type FeedWork,
  type HonourChange,
  inboxNoticeTitle,
  type KeptThing,
  messageText,
  type NeedsYouItem,
  oneLineOf,
  type PromptOrigin,
  questionLineOf,
  type RunRow,
  type SaidLine,
  type SetOut,
  type Setting,
  type ShowProposal,
  type ShowRefusal,
  type SteadPlace,
  type Waiting,
} from "@keywork/engine";
import type { BusEnvelope, EventLog, WirePayload } from "@keywork/server";
import { toError } from "@keywork/shared";
import { reportLineOf } from "./serve-creatures.ts";
import { inboxNeedsYouAt } from "./serve-notifications.ts";
import { excerpt } from "./text.ts";

export interface FeedSession {
  creature: string;
  kind: "conversation" | "thread" | "routine";
  parent: string | null;
  directory: string;
  title: string | null;
  visitor: string | null;
}

export interface FeedSources {
  feed: CreatureFeed;
  log: Pick<EventLog, "subscribe">;
  visitors?: VisitorRecords | undefined;
  sessionOf(session: string): FeedSession | undefined;
  carried(session: string): boolean;
  choreTitle(creature: string, routineId: string): Promise<string | undefined>;
  notice(line: string): void;
}

export interface VisitorRecords {
  ledger: Subscribed<CreatureLedgerChange>;
  deliveries: Subscribed<CreatureDeliveryChange>;
}

interface Subscribed<Change> {
  subscribe(listener: (change: Change) => void): () => void;
}

export interface FollowedFeed {
  said(session: string, text: string): FeedSaid | undefined;
  claiming<Done>(key: string, run: () => Done): Done;
  homeKey(session: string): string | undefined;
  knownQuestions(known: readonly CreaturePromises[]): void;
  visited(project: string, items: readonly FeedItem[]): void;
  heardFrom(project: string): void;
  close(): void;
}

export const feedChecksEveryMs = 60_000;

export const stoppedByTheEngine = "Stopped when the engine stopped.";

export const interruptedLine = "Stopped before it finished.";

export function followFeed(sources: FeedSources): FollowedFeed {
  const follower = new FeedFollower(sources);
  const { visitors } = sources;
  const unfollow = [
    sources.log.subscribe(({ type, sessionId, payload }) =>
      follower.heard(type, sessionId, payload),
    ),
    ...(visitors === undefined
      ? []
      : [
          visitors.ledger.subscribe((change) => follower.heard("creature.ledger", "", change)),
          visitors.deliveries.subscribe((change) =>
            follower.heard("creature.deliveries", "", change),
          ),
        ]),
  ];
  const ticking = setInterval(() => {
    sources.feed.checkStale();
    sources.feed.ageSettled();
  }, feedChecksEveryMs);
  ticking.unref?.();
  follower.settleCut();
  return {
    said: (session, text) => follower.said(session, text),
    claiming: (key, run) => follower.claiming(key, run),
    homeKey: (session) => follower.homeKey(session),
    knownQuestions: (known) => follower.knownQuestions(known),
    visited: (project, items) => follower.visited(project, items),
    heardFrom: (project) => follower.heardFrom(project),
    close: () => {
      clearInterval(ticking);
      for (const each of unfollow) each();
    },
  };
}

export function visitingFeedOf(feed: CreatureFeed): Subscribed<void> {
  return {
    subscribe: (listener) =>
      feed.subscribe(({ item }) => {
        const key = feed.keyOf(item.id);
        if (key !== undefined && feed.workOf(key)?.visitor !== undefined) listener();
      }),
  };
}

export function holdsVisits(feed: CreatureFeed): boolean {
  return feed.keysWhere((work) => work.visitor !== undefined).length > 0;
}

interface PendingTurn {
  turn: string | null;
  title: string;
  creature: string;
  directory: string;
}

class FeedFollower {
  private readonly feed: CreatureFeed;
  private readonly pending = new Map<string, PendingTurn>();
  private readonly deliveries = new Map<string, CreatureDelivery>();
  private readonly replies = new Map<string, string>();
  private readonly asked = new Map<string, string>();
  private readonly needs = new Map<string, ReadonlySet<string>>();
  private readonly heldRuns = new Set<string>();
  private readonly questions = new Map<string, ReadonlySet<string>>();
  private readonly staleThere = new Map<string, boolean>();
  private claimed: string | undefined;

  constructor(private readonly sources: FeedSources) {
    this.feed = sources.feed;
  }

  heard(type: BusEnvelope["type"], session: string, payload: unknown): void {
    if (replayed(payload)) return;
    try {
      this.follow(type, session, payload);
    } catch (cause) {
      this.sources.notice(`the feed did not follow ${type}: ${toError(cause).message}`);
    }
  }

  settleCut(): void {
    const cut = this.feed.keysWhere((work) => work.project === null && work.running);
    for (const key of cut) {
      this.feed.touch(key, (work) => {
        if (work === undefined) return undefined;
        const carried = work.session !== null && this.sources.carried(work.session);
        if (carried && work.waiting.length > 0) return work;
        return {
          ...work,
          running: false,
          waiting: [],
          outcome: "stopped",
          line: engine(stoppedByTheEngine),
        };
      });
    }
  }

  said(session: string, text: string): FeedSaid | undefined {
    const key = this.homeKey(session);
    return key === undefined ? undefined : this.feed.say(key, text);
  }

  visited(project: string, items: readonly FeedItem[]): void {
    for (const there of items) {
      if (there.session === null || there.creature === null) continue;
      const key = projectKey(project, there.session);
      if (this.foldedHereUnchanged(key, there)) continue;
      remember(this.staleThere, key, there.stale);
      const stamp = { at: there.at, stateAt: there.stateAt };
      this.feed.touch(key, (work) => mirroredWork(work, project, there), stamp);
      if (there.stale) this.feed.staled(key);
      if (there.aged) this.feed.ageOut(key);
    }
  }

  private foldedHereUnchanged(key: string, there: FeedItem): boolean {
    return this.feed.workOf(key) === undefined && this.feed.foldedUnchanged(key, there.stateAt);
  }

  heardFrom(project: string): void {
    for (const key of this.feed.keysWhere((work) => work.project === project && work.running)) {
      if (this.staleThere.get(key) === true) this.feed.staled(key);
      else this.feed.alive(key);
    }
  }

  claiming<Done>(key: string, run: () => Done): Done {
    const before = this.claimed;
    this.claimed = key;
    try {
      return run();
    } finally {
      this.claimed = before;
    }
  }

  homeKey(session: string): string | undefined {
    const known = this.feed.sessionKey(session, null);
    if (known !== undefined && !this.pending.has(session)) return known;
    const waiting = this.pending.get(session);
    if (waiting !== undefined) {
      this.materialized(session, waiting);
      return;
    }
    const facts = this.sources.sessionOf(session);
    if (facts === undefined) return undefined;
    if (facts.parent !== null) {
      this.homeKey(facts.parent);
      return;
    }
    const key = facts.kind === "conversation" ? turnKey(session, null) : sessionKey(session);
    this.feed.touch(key, (work) => work ?? this.workOfSession(session, facts));
    return key;
  }

  knownQuestions(known: readonly CreaturePromises[]): void {
    for (const promises of known) this.questionsChanged(promises);
    const asking = new Set(known.map(({ creature }) => creature));
    for (const key of this.openKeysWhere((work) => work.about.kind === "upkeep")) {
      const creature = this.feed.workOf(key)?.creature;
      if (creature !== null && creature !== undefined && !asking.has(creature))
        this.feed.retire(key);
    }
  }

  private follow(type: BusEnvelope["type"], session: string, payload: unknown): void {
    switch (type) {
      case "turn.started":
        this.turnStarted(session, payload as WirePayload<"turn.started">);
        return;
      case "turn.completed":
        this.turnCompleted(session, payload as WirePayload<"turn.completed">);
        return;
      case "turn.interrupted":
        this.turnStopped(session, interruptedLine);
        return;
      case "engine.error":
        this.turnStopped(session, errorLineOf(payload));
        return;
      case "turn.delta":
      case "tool.started":
      case "tool.finished":
      case "turn.waiting":
      case "turn.resumed":
      case "changes.updated":
        this.alive(session);
        return;
      case "gate.ask": {
        const { ask } = payload as WirePayload<"gate.ask">;
        const question = questionLineOf(ask.questions ?? []);
        remember(this.asked, ask.callId, askLineOf(ask.tool, ask.arguments, question));
        return;
      }
      case "creature.ledger":
        this.ledgerChanged(payload as CreatureLedgerChange);
        return;
      case "creature.deliveries":
        this.delivered(payload as WirePayload<"creature.deliveries">);
        return;
      case "routine.fired":
        this.runFired(payload as WirePayload<"routine.fired">);
        return;
      case "routine.finished":
        this.runFinished((payload as WirePayload<"routine.finished">).run);
        return;
      case "routine.needs":
        this.choreNeeds(payload as WirePayload<"routine.needs">);
        return;
      case "creature.promises":
        this.questionsChanged(payload as CreaturePromises);
        return;
      case "memory.inbox":
        this.inbox((payload as WirePayload<"memory.inbox">).count);
        return;
      case "creature.honours":
        this.honoured(payload as HonourChange);
        return;
      case "creature.changed": {
        const { slug, change } = payload as WirePayload<"creature.changed">;
        if (change === "removed") this.feed.drop(slug);
        return;
      }
      case "notifications.quiet":
        if ((payload as WirePayload<"notifications.quiet">).change === "ended")
          this.feed.quietEnded();
        return;
      case "show.proposed":
        this.shown((payload as WirePayload<"show.proposed">).setting, "out");
        return;
      case "show.ready":
        this.shown((payload as WirePayload<"show.ready">).setting, "ready");
        return;
      case "show.settled":
        this.settled(payload as WirePayload<"show.settled">);
        return;
      default:
        return;
    }
  }

  private turnStarted(session: string, { userText, entryId, origin }: WirePayload<"turn.started">) {
    const facts = this.sources.sessionOf(session);
    if (facts === undefined) return;
    if (facts.parent !== null) {
      this.alive(facts.parent);
      return;
    }
    const title = wordsOf(userText) ?? facts.title ?? "";
    if (facts.kind === "conversation") {
      if (carriesOn(origin)) {
        this.running(this.homeKey(session));
        return;
      }
      if (origin?.kind === "creature") {
        this.pending.set(session, {
          turn: entryId ?? null,
          title,
          creature: facts.creature,
          directory: facts.directory,
        });
        return;
      }
      this.pending.delete(session);
      this.feed.touch(turnKey(session, entryId ?? null), (work) => ({
        ...(work ?? this.workOfSession(session, { ...facts, title })),
        about: { kind: "conversation", turn: entryId ?? null },
        running: true,
      }));
      return;
    }
    if (facts.kind === "routine") {
      this.running(this.feed.sessionKey(session, null));
      return;
    }
    this.feed.touch(sessionKey(session), (work) => ({
      ...(work ?? this.workOfSession(session, { ...facts, title: facts.title ?? title })),
      running: true,
      said: carriesOn(origin) ? (work?.said ?? null) : null,
    }));
  }

  private turnCompleted(session: string, payload: WirePayload<"turn.completed">): void {
    const reply = messageText(payload.message);
    const pending = this.pending.get(session);
    if (pending !== undefined && typeof payload.delivery !== "string") {
      this.pending.delete(session);
      return;
    }
    const key = pending === undefined ? this.feed.sessionKey(session, null) : this.homeKey(session);
    if (key === undefined) return;
    if (this.feed.workOf(key)?.about.kind === "chore") {
      remember(this.replies, session, reply);
      return;
    }
    const delivery =
      typeof payload.delivery === "string" ? this.deliveries.get(payload.delivery) : undefined;
    this.feed.touch(key, (work) => {
      if (work === undefined) return undefined;
      const ended = { ...work, running: false };
      if (typeof payload.delivery === "string")
        return deliveredWork(ended, payload.delivery, delivery, reply);
      return { ...ended, outcome: "replied", line: replyLineOf(reply) };
    });
  }

  private turnStopped(session: string, line: string): void {
    const facts = this.sources.sessionOf(session);
    if (facts?.parent !== null && facts?.parent !== undefined) return;
    const key = this.pending.has(session)
      ? this.homeKey(session)
      : this.feed.sessionKey(session, null);
    if (key === undefined) return;
    this.feed.touch(key, (work) =>
      work === undefined || !work.running
        ? work
        : { ...work, running: false, outcome: "stopped", line: engine(line) },
    );
  }

  private ledgerChanged({ creature, change, entry }: CreatureLedgerChange): void {
    if (change === "folded" || entry.project !== null || entry.kind !== "question") return;
    if (entry.about.kind === "grants") {
      this.grantsAsked(creature, entry);
      return;
    }
    if (entry.about.kind !== "ask" || entry.session === null) return;
    if (entry.state !== "waiting") {
      this.answered(waitKeyOf(entry));
      return;
    }
    const root = this.sources.sessionOf(entry.session)?.parent ?? entry.session;
    this.wait(this.homeKey(root), this.askWaiting(entry, entry.about.callId, entry.about.tool));
  }

  private grantsAsked(creature: string, entry: CreatureLedgerEntry): void {
    if (entry.about.kind !== "grants") return;
    const { routineId } = entry.about;
    const base = `grants:${creature}/${routineId}`;
    if (entry.state !== "waiting") {
      for (const key of this.openKeysWhere((work) => work.waiting.some(({ key }) => key === base)))
        this.feed.retire(key);
      return;
    }
    const tier = choreNeedTierOf("grants", this.heldRuns.has(`${creature}/${routineId}`));
    const key = this.openKey(base, () =>
      blankWork({
        creature,
        about: { kind: "chore", routineId, runId: null },
        title: entry.title,
        session: null,
        directory: entry.directory,
      }),
    );
    this.wait(key, { key: base, needs: { kind: "grants", routineId }, tier, line: entry.title });
  }

  private askWaiting(entry: CreatureLedgerEntry, callId: string, tool: string): Waiting {
    const line = this.asked.get(callId) ?? entry.title;
    return { key: waitKeyOf(entry), needs: { kind: "ask", callId, tool }, tier: "interrupt", line };
  }

  private delivered({ change, delivery }: WirePayload<"creature.deliveries">): void {
    if (change !== "delivered") return;
    remember(this.deliveries, delivery.id, delivery);
    if (delivery.session === null || delivery.project !== null) return;
    if (delivery.about.kind !== "chore") return;
    const key =
      this.feed.runKey(delivery.about.runId) ?? this.feed.sessionKey(delivery.session, null);
    if (key === undefined) return;
    this.feed.touch(key, (work) => work && deliveredWork(work, delivery.id, delivery));
  }

  private runFired({ runId, creature, routineId, sessionId }: WirePayload<"routine.fired">): void {
    const key = sessionKey(sessionId);
    this.feed.touch(key, (work) => ({
      ...(work ??
        blankWork({
          creature,
          about: { kind: "chore", routineId, runId },
          title: routineId,
          session: sessionId,
          directory: null,
        })),
      about: { kind: "chore", routineId, runId },
      running: true,
      said: null,
    }));
    void this.sources
      .choreTitle(creature, routineId)
      .then((title) => {
        if (title !== undefined)
          this.feed.touch(key, (work) =>
            work === undefined || work.title === title ? work : { ...work, title },
          );
      })
      .catch(() => undefined);
  }

  private runFinished(run: RunRow): void {
    if (run.sessionId === null) return;
    const key = this.feed.runKey(run.runId) ?? this.feed.sessionKey(run.sessionId, null);
    if (key === undefined) return;
    const reply = this.replies.get(run.sessionId) ?? "";
    this.feed.touch(key, (work) => {
      if (work === undefined) return undefined;
      const ended = { ...work, running: false, runTier: run.notify?.tier ?? "log" };
      if (run.process !== "completed")
        return { ...ended, outcome: "stopped", line: engine(run.reason ?? interruptedLine) };
      if (run.delivery === "delivered")
        return {
          ...ended,
          outcome: "delivered",
          line: work.delivery === null ? replyLineOf(reply) : work.line,
        };
      return { ...ended, outcome: "replied", line: replyLineOf(reply) };
    });
  }

  private choreNeeds({ creature, routineId, items }: WirePayload<"routine.needs">): void {
    const chore = `${creature}/${routineId}`;
    if (items.some((item) => item.kind === "grants" && item.runId !== null))
      this.heldRuns.add(chore);
    else this.heldRuns.delete(chore);
    const telling = items.filter((item) => item.kind === "run" || item.kind === "invalid");
    const now = new Set(telling.map(needKeyOf));
    for (const gone of this.needs.get(chore) ?? []) if (!now.has(gone)) this.needGone(gone);
    this.needs.set(chore, now);
    for (const item of telling) this.choreNeeded(item);
  }

  private choreNeeded(item: NeedsYouItem): void {
    const waitKey = needKeyOf(item);
    const waiting: Waiting = {
      key: waitKey,
      needs:
        item.kind === "run" && item.runId !== null
          ? { kind: "run", routineId: item.routineId, runId: item.runId }
          : { kind: "invalid", routineId: item.routineId },
      tier: item.tier,
      line: oneLineOf(item.reason ?? ""),
    };
    const runKey = item.runId === null ? undefined : this.feed.runKey(item.runId);
    const key =
      runKey ??
      this.openKey(waitKey, () =>
        blankWork({
          creature: item.creature,
          about: { kind: "chore", routineId: item.routineId, runId: item.runId },
          title: item.routineId,
          session: null,
          directory: null,
        }),
      );
    this.wait(key, waiting);
  }

  private needGone(waitKey: string): void {
    for (const key of this.feed.keysWhere((work) =>
      work.waiting.some(({ key }) => key === waitKey),
    )) {
      if (this.feed.workOf(key)?.session === null) this.feed.retire(key);
      else this.answered(waitKey);
    }
  }

  private questionsChanged({ creature, questions }: CreaturePromises): void {
    const before = this.questions.get(creature) ?? new Set<string>();
    const now = new Set(questions.map(({ id }) => `upkeep:${creature}/${id}`));
    this.questions.set(creature, now);
    for (const gone of before) if (!now.has(gone)) this.retireOpen(gone);
    for (const question of questions) {
      const base = `upkeep:${creature}/${question.id}`;
      const key = this.openKey(base, () =>
        blankWork({
          creature,
          about: { kind: "upkeep", questionId: question.id, promise: question.promise },
          title: oneLineOf(question.sentence, 200),
          session: null,
          directory: null,
        }),
      );
      this.wait(key, {
        key: base,
        needs: {
          kind: "question",
          questionId: question.id,
          choices: question.choices.map(({ id, label }) => ({ id, label })),
        },
        tier: "interrupt",
        line: oneLineOf(question.sentence),
      });
    }
  }

  private inbox(count: number): void {
    if (count < inboxNeedsYouAt) {
      this.retireOpen("memory");
      return;
    }
    const key = this.openKey("memory", () =>
      blankWork({
        creature: null,
        about: { kind: "memory" },
        title: "Memory waits for your review",
        session: null,
        directory: null,
      }),
    );
    this.feed.touch(key, (work) => {
      if (work === undefined) return undefined;
      const line = inboxNoticeTitle(count);
      if (work.waiting[0]?.line === line) return work;
      const waiting: Waiting = {
        key: "memory",
        needs: { kind: "review", pending: count },
        tier: "interrupt",
        line,
      };
      return { ...work, waiting: [waiting], line: engine(line) };
    });
  }

  private honoured({ change, honour }: HonourChange): void {
    if (change !== "earned") return;
    const key = `honour:${honour.holder ?? ""}/${honour.kind}/${honour.tier}/${honour.with ?? ""}`;
    this.feed.touch(
      key,
      (work) =>
        work ?? {
          ...blankWork({
            creature: honour.holder,
            about: {
              kind: "honour",
              honour: {
                holder: honour.holder,
                kind: honour.kind,
                tier: honour.tier,
                with: honour.with,
              },
            },
            title: honourTitleOf(honour.proof),
            session: null,
            directory: null,
          }),
          outcome: "earned",
          line: engine(honour.proof),
        },
    );
  }

  private shown(setting: Setting, standing: KeptThing["standing"]): void {
    if (setting.origin !== "creature" || setting.creature === null) return;
    this.alive(setting.sessionId);
    const held = (thing: KeptThing) =>
      thing.setting === setting.id || thing.setting === setting.replaces;
    const [holder] = this.feed.keysWhere((work) => work.things.some(held));
    const key = holder ?? this.claimed ?? this.homeKey(setting.sessionId);
    if (key === undefined) return;
    const engineMade = holder === undefined && this.claimed !== undefined;
    this.feed.touch(key, (work) => {
      if (work === undefined) return undefined;
      const before = work.things.find(held);
      const thing: KeptThing = {
        setting: setting.id,
        standing,
        kind: setting.what.kind,
        ref: setting.what.ref,
        title: setting.what.title ?? null,
        by: before?.by ?? (engineMade ? "engine" : "creature"),
      };
      const others = work.things.filter((other) => !held(other));
      return { ...work, things: [...others, thing] };
    });
  }

  private settled({ id, outcome, ready }: WirePayload<"show.settled">): void {
    if (outcome === "pinned") return;
    for (const key of this.feed.keysWhere((work) =>
      work.things.some(({ setting }) => setting === id),
    )) {
      this.feed.touch(key, (work) => {
        if (work === undefined) return undefined;
        const things =
          ready === true
            ? work.things.map((thing) =>
                thing.setting === id ? { ...thing, standing: "ready" as const } : thing,
              )
            : work.things.filter(({ setting }) => setting !== id);
        return { ...work, things };
      });
    }
  }

  private alive(session: string): void {
    const key = this.feed.sessionKey(session, null);
    if (key !== undefined) {
      this.feed.alive(key);
      return;
    }
    const parent = this.sources.sessionOf(session)?.parent;
    if (parent !== null && parent !== undefined) this.alive(parent);
  }

  private running(key: string | undefined): void {
    if (key === undefined) return;
    this.feed.touch(key, (work) =>
      work === undefined || work.running ? work : { ...work, running: true },
    );
  }

  private wait(key: string | undefined, waiting: Waiting): void {
    if (key === undefined) return;
    this.feed.touch(key, (work) => {
      if (work === undefined) return undefined;
      const known = work.waiting.find(({ key: other }) => other === waiting.key);
      if (known !== undefined && known.line === waiting.line && known.tier === waiting.tier)
        return work;
      const others = work.waiting.filter(({ key: other }) => other !== waiting.key);
      return { ...work, waiting: [...others, waiting], line: engine(waiting.line) };
    });
  }

  private answered(waitKey: string): void {
    for (const key of this.feed.keysWhere((work) =>
      work.waiting.some(({ key }) => key === waitKey),
    )) {
      this.feed.touch(key, (work) =>
        work === undefined
          ? undefined
          : { ...work, waiting: work.waiting.filter(({ key: other }) => other !== waitKey) },
      );
    }
  }

  private materialized(session: string, turn: PendingTurn): string {
    this.pending.delete(session);
    const key = turnKey(session, turn.turn);
    this.feed.touch(
      key,
      (work) =>
        work ?? {
          ...blankWork({
            creature: turn.creature,
            about: { kind: "conversation", turn: turn.turn },
            title: turn.title,
            session,
            directory: turn.directory,
          }),
          running: true,
        },
    );
    return key;
  }

  private workOfSession(session: string, facts: FeedSession): FeedWork {
    return blankWork({
      creature: facts.creature,
      about:
        facts.kind === "conversation" ? { kind: "conversation", turn: null } : { kind: "thread" },
      title: facts.title ?? "",
      session,
      directory: facts.directory,
      ...(facts.visitor !== null && { visitor: facts.visitor }),
    });
  }

  private openKey(base: string, make: () => FeedWork): string {
    const open = this.openKeysWhere(() => true).find(
      (key) => key === base || key.startsWith(`${base}#`),
    );
    if (open !== undefined) return open;
    const key = this.feed.workOf(base) === undefined ? base : `${base}#${Date.now().toString(36)}`;
    this.feed.touch(key, (work) => work ?? make());
    return key;
  }

  private openKeysWhere(matches: (work: FeedWork) => boolean): string[] {
    return this.feed.keysWhere(matches).filter((key) => this.feed.itemOf(key)?.putAwayAt === null);
  }

  private retireOpen(base: string): void {
    for (const key of this.openKeysWhere(() => true))
      if (key === base || key.startsWith(`${base}#`)) this.feed.retire(key);
  }
}

type WorkBasics = Pick<FeedWork, "creature" | "about" | "title" | "session" | "directory"> &
  Partial<Pick<FeedWork, "project" | "visitor">>;

function blankWork(basics: WorkBasics): FeedWork {
  return {
    project: null,
    delivery: null,
    files: [],
    running: false,
    waiting: [],
    outcome: null,
    runTier: null,
    line: null,
    said: null,
    things: [],
    ...basics,
  };
}

function deliveredWork(
  work: FeedWork,
  id: string,
  delivery: CreatureDelivery | undefined,
  reply = "",
): FeedWork {
  return {
    ...work,
    running: false,
    outcome: "delivered",
    delivery: id,
    files: delivery?.files ?? work.files,
    directory: delivery?.directory ?? work.directory,
    line: delivery === undefined ? replyLineOf(reply) : engine(delivery.line),
  };
}

function replyLineOf(reply: string): SaidLine {
  return engine(reportLineOf(reply, []));
}

function mirroredWork(work: FeedWork | undefined, project: string, there: FeedItem): FeedWork {
  const mirrored: FeedWork = {
    creature: there.creature,
    about: there.about,
    title: there.title,
    session: there.session,
    project,
    directory: there.directory,
    delivery: there.delivery,
    files: there.files,
    running: there.state === "working",
    waiting: waitingThere(there),
    outcome: outcomeOf(there.state) ?? work?.outcome ?? null,
    runTier: null,
    line: lineThere(work?.line ?? null, there),
    said: null,
    things: thingsThere(there.set),
    projectItem: there.id,
  };
  return work !== undefined && isDeepStrictEqual(work, mirrored) ? work : mirrored;
}

function waitingThere({ id, state, needs, line, title }: FeedItem): Waiting[] {
  if (state !== "needs-you" || needs === null) return [];
  return [{ key: `project-item:${id}`, needs, tier: "interrupt", line: line?.text ?? title }];
}

function lineThere(before: SaidLine | null, { line }: FeedItem): SaidLine | null {
  if (line === null) return null;
  if (before?.text === line.text && before.by === line.by) return before;
  return { text: line.text, by: line.by };
}

function thingsThere(set: FeedSet | null): KeptThing[] {
  if (set === null) return [];
  return set.things.flatMap(({ setting, standing, kind, ref, title }) =>
    setting === null || standing === "planned"
      ? []
      : [{ setting, standing, kind, ref, title, by: set.by }],
  );
}

function outcomeOf(state: FeedState): FeedOutcome | undefined {
  return state === "working" || state === "needs-you" ? undefined : state;
}

function projectKey(project: string, session: string): string {
  return `project:${project}:${session}`;
}

function engine(text: string): SaidLine {
  return { text: oneLineOf(text), by: "engine" };
}

function carriesOn(origin: PromptOrigin | undefined): boolean {
  return origin?.kind === "answer" || origin?.kind === "reach" || origin?.kind === "program";
}

function turnKey(session: string, turn: string | null): string {
  return `turn:${session}:${turn ?? "-"}`;
}

function sessionKey(session: string): string {
  return `session:${session}`;
}

function waitKeyOf(entry: CreatureLedgerEntry): string {
  return `ledger:${entry.id}`;
}

function needKeyOf({ creature, routineId, kind, runId }: NeedsYouItem): string {
  return `${kind}:${creature}/${routineId}${runId === null ? "" : `/${runId}`}`;
}

function wordsOf(text: string): string | null {
  const words = excerpt(text.replace(/\s+/g, " ").trim(), 60);
  return words === "" ? null : words;
}

function honourTitleOf(proof: string): string {
  const [first] = proof.split(/[;.]/);
  return oneLineOf(first ?? proof, 80);
}

function errorLineOf(payload: unknown): string {
  const error = (payload as { error?: unknown }).error;
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : interruptedLine;
  return reportLineOf(message, []);
}

function replayed(payload: unknown): boolean {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { replay?: unknown }).replay === true
  );
}

const remembersAtMost = 256;

function remember<Value>(map: Map<string, Value>, key: string, value: Value): void {
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= remembersAtMost) return;
    map.delete(oldest);
  }
}

export type { FeedAbout, FeedItem };

export interface FeedSettings {
  propose(proposal: ShowProposal): SetOut | ShowRefusal;
  bringOut(id: string): Setting | ShowRefusal;
  putBack(id: string): Setting | ShowRefusal;
  open(): readonly Setting[];
}

export type FeedPress = "set-out" | "take-in";

export interface FeedProjects {
  press(
    project: string,
    id: string,
    press: FeedPress,
  ): Promise<FeedSetOut | FeedRefused | undefined>;
}

export function feedHostPort(
  feed: CreatureFeed,
  followed: Pick<FollowedFeed, "claiming" | "visited">,
  settings: FeedSettings,
  projects?: FeedProjects,
): FeedHostPort {
  const pressed = async (id: string, press: FeedPress, here: (key: string) => Answer) => {
    const key = feed.keyOf(id);
    if (key === undefined) return undefined;
    if ((feed.workOf(key)?.project ?? null) === null) return here(key);
    return pressedInProject({ feed, followed, projects }, key, press);
  };
  return {
    list: (after, limit) => feed.list(after, limit),
    visiting: (visitor, after, limit) => feed.visiting(visitor, after, limit),
    seen: (id) => feed.seen(id),
    putAway: (id) => feed.putAway(id),
    quiet: (id, on) => feed.quiet(id, on),
    subscribe: (listener) => feed.subscribe(listener),
    setOut: (id) =>
      pressed(id, "set-out", (key) => followed.claiming(key, () => setOutItem(feed, settings, id))),
    takeIn: (id) => pressed(id, "take-in", () => takeInItem(feed, settings, id)),
  };
}

type Answer = FeedSetOut | FeedRefused | undefined;

interface ProjectPress {
  feed: CreatureFeed;
  followed: Pick<FollowedFeed, "visited">;
  projects: FeedProjects | undefined;
}

async function pressedInProject(
  { feed, followed, projects }: ProjectPress,
  key: string,
  press: FeedPress,
): Promise<Answer> {
  const work = feed.workOf(key);
  const item = feed.itemOf(key);
  if (work === undefined || item === undefined) return undefined;
  const { project, projectItem } = work;
  if (project === null || projectItem === undefined || projects === undefined) return notYetThere;
  const answer = await projects.press(project, projectItem, press);
  if (answer === undefined) return projectSilent;
  if ("refused" in answer) return answer;
  followed.visited(project, [answer.item]);
  const now = press === "set-out" ? feed.opened(item.id) : feed.itemOf(key);
  return { item: now ?? item, settings: answer.settings };
}

function setOutItem(
  feed: CreatureFeed,
  settings: FeedSettings,
  id: string,
): FeedSetOut | FeedRefused | undefined {
  const key = feed.keyOf(id);
  const work = key === undefined ? undefined : feed.workOf(key);
  const item = key === undefined ? undefined : feed.itemOf(key);
  if (key === undefined || work === undefined || item === undefined) return undefined;
  const things = item.set?.things ?? [];
  if (things.length === 0) return nothingToSetOut;
  const lead = things.find(({ standing }) => standing === "planned");
  const made = things.flatMap((thing) => thingSetOut(settings, work, thing, thing === lead) ?? []);
  if (made.length === 0) return nothingToSetOut;
  return { item: feed.opened(id) ?? item, settings: made };
}

function thingSetOut(
  settings: FeedSettings,
  work: FeedWork,
  thing: FeedThing,
  lead: boolean,
): Setting | undefined {
  if (thing.standing === "out") return settings.open().find(({ id }) => id === thing.setting);
  if (thing.standing === "ready" && thing.setting !== null) {
    const out = settings.bringOut(thing.setting);
    return "refused" in out ? undefined : out;
  }
  if (work.session === null) return undefined;
  const proposed = settings.propose({
    creature: work.creature,
    sessionId: work.session,
    what: { kind: thing.kind, ref: thing.ref, ...(thing.title !== null && { title: thing.title }) },
    rung: "unfold",
    why: "",
    until: "seen",
    from: null,
    origin: "creature",
    where: "outside",
    weight: lead ? "lead" : "support",
    pressed: true,
    ...(work.about.kind === "chore" && { belongs: { kind: "porch" } }),
    ...placeOfAVisit(work),
  });
  return "refused" in proposed ? undefined : proposed.setting;
}

function placeOfAVisit({ visitor, creature, directory }: FeedWork): Partial<ShowProposal> {
  if (visitor === undefined || creature === null || directory === null) return {};
  const project: SteadPlace = { kind: "project", creature, directory };
  return { belongs: project, home: project };
}

function takeInItem(
  feed: CreatureFeed,
  settings: FeedSettings,
  id: string,
): FeedSetOut | FeedRefused | undefined {
  const key = feed.keyOf(id);
  const item = key === undefined ? undefined : feed.itemOf(key);
  if (key === undefined || item === undefined) return undefined;
  const taken = (item.set?.things ?? []).flatMap((thing) => {
    if (thing.standing !== "out" || thing.setting === null) return [];
    const back = settings.putBack(thing.setting);
    return "refused" in back ? [] : [back];
  });
  return { item: feed.itemOf(key) ?? item, settings: taken };
}

const notYetThere: FeedRefused = {
  refused: "conflict",
  error:
    "this work runs in a bound project, and that project's runtime has not yet said which item is its own, so nothing changed; press again in a moment",
};

const projectSilent: FeedRefused = {
  refused: "conflict",
  error:
    "this work runs in a bound project, and that project's runtime did not answer, so nothing changed; open the project and press again",
};

const nothingToSetOut: FeedRefused = {
  refused: "conflict",
  error: "this item has nothing to set out",
};
