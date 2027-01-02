import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Quiet } from "../notices/quiet.ts";
import { heldBy, noticeTierOf } from "../notices/tier.ts";
import type { NotificationTier } from "../routines/run.ts";
import { type KeptFeed, type KeptItem, keptFeedFile } from "./file.ts";
import { setOf } from "./sets.ts";
import {
  type FeedChange,
  type FeedChangeKind,
  type FeedItem,
  type FeedLine,
  type FeedPage,
  type FeedPort,
  type FeedSaid,
  type FeedStamp,
  type FeedState,
  type FeedWork,
  feedLineLength,
  type SaidLine,
  type Waiting,
} from "./types.ts";

export const feedKeepsPutAway = 200;
export const feedRemembersGone = 200;
export const feedRemembersFolded = 1_000;
export const feedLineMergeMs = 2 * 60_000;
export const feedSayEveryMs = 30_000;
export const feedStaleMs = 10 * 60_000;
export const feedAgesAfterSeenMs = 20 * 60_000;
export const feedKeepsSettled = 100;
export const feedListsAtMost = 500;
export const feedListsByDefault = 200;

export interface CreatureFeedOptions {
  file: string;
  quiet(): Quiet | null;
  notice(line: string): void;
  now?: (() => Date) | undefined;
  keeps?: number | undefined;
}

export type WorkEdit = (work: FeedWork | undefined) => FeedWork | undefined;

export interface CreatureFeed extends FeedPort {
  touch(key: string, edit: WorkEdit, stamp?: FeedStamp): FeedItem | undefined;
  workOf(key: string): FeedWork | undefined;
  keyOf(id: string): string | undefined;
  itemOf(key: string): FeedItem | undefined;
  sessionKey(session: string, project: string | null): string | undefined;
  runKey(runId: string): string | undefined;
  keysWhere(matches: (work: FeedWork) => boolean): string[];
  say(key: string, text: string): FeedSaid | undefined;
  retire(key: string): void;
  alive(key: string): void;
  staled(key: string): void;
  opened(id: string): FeedItem | undefined;
  quietEnded(): void;
  checkStale(): void;
  ageSettled(): void;
  ageOut(key: string): void;
  foldedUnchanged(key: string, stateAt: string): boolean;
  drop(creature: string): void;
  close(): void;
}

export function feedFileIn(workspaceState: string): string {
  return join(workspaceState, "creatures", "feed.json");
}

export function creatureFeed(options: CreatureFeedOptions): CreatureFeed {
  return new KeptCreatureFeed(options);
}

export function stateOf(work: FeedWork): FeedState {
  if (work.about.kind === "honour") return "earned";
  if (work.waiting.length > 0) return "needs-you";
  if (work.running || work.outcome === null) return "working";
  return work.outcome;
}

export function tierOf(work: FeedWork, state: FeedState): NotificationTier {
  switch (state) {
    case "needs-you":
      return work.waiting.some(({ tier }) => tier === "interrupt")
        ? "interrupt"
        : (work.waiting[0]?.tier ?? "interrupt");
    case "working":
      return noticeTierOf({ kind: "working" });
    case "earned":
      return noticeTierOf({ kind: "honour" });
    case "delivered":
      return work.runTier ?? noticeTierOf({ kind: "delivery" });
    case "stopped":
      return work.runTier ?? noticeTierOf({ kind: "stop" });
    case "replied":
      return work.runTier ?? noticeTierOf({ kind: "reply" });
  }
}

export function oneLineOf(text: string, length = feedLineLength): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= length ? flat : `${flat.slice(0, length - 1).trimEnd()}…`;
}

class KeptCreatureFeed implements CreatureFeed {
  private readonly items = new Map<string, KeptItem>();
  private readonly ids = new Map<string, string>();
  private readonly life = new Map<string, number>();
  private readonly listeners = new Set<(change: FeedChange) => void>();
  private readonly kept: KeptFeed;
  private readonly now: () => Date;
  private readonly keeps: number;
  private readonly quietNow: () => Quiet | null;
  private folded: Record<string, number>;
  private gone: { id: string; seq: number }[];
  private readonly foldedProjectItems: Map<string, string>;
  private seq: number;

  constructor(options: CreatureFeedOptions) {
    this.now = options.now ?? (() => new Date());
    this.keeps = options.keeps ?? feedKeepsPutAway;
    this.quietNow = options.quiet;
    this.kept = keptFeedFile(options.file, options.notice);
    const loaded = this.kept.load();
    this.seq = loaded.seq;
    this.folded = loaded.folded;
    this.gone = loaded.gone;
    this.foldedProjectItems = new Map(
      loaded.foldedProjectItems.map(({ key, stateAt }) => [key, stateAt]),
    );
    for (const item of loaded.items) this.remember(item);
  }

  async list(after: number, limit: number): Promise<FeedPage> {
    return this.page(after, limit, () => true);
  }

  async visiting(visitor: string, after: number, limit: number): Promise<FeedPage> {
    return this.page(after, limit, (work) => work.visitor === visitor);
  }

  async seen(id: string): Promise<FeedItem | undefined> {
    return this.stamp(id, "seenAt");
  }

  async putAway(id: string): Promise<FeedItem | undefined> {
    const key = this.ids.get(id);
    if (key === undefined) return undefined;
    this.retire(key);
    return this.itemOf(key);
  }

  async quiet(id: string, on: boolean): Promise<FeedItem | undefined> {
    const item = this.byId(id);
    if (item === undefined) return undefined;
    if ((item.quietedAt !== null) === on) return wireOf(item);
    item.quietedAt = on ? this.iso() : null;
    return this.changed(item, "changed");
  }

  subscribe(listener: (change: FeedChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  touch(key: string, edit: WorkEdit, stamp?: FeedStamp): FeedItem | undefined {
    const item = this.items.get(key);
    const work = edit(item?.work);
    if (work === undefined || work === item?.work)
      return item === undefined ? undefined : wireOf(item);
    const touched =
      item === undefined ? this.add(key, work, stamp) : this.change(item, work, stamp);
    if (settles(touched.state)) this.ageAway(this.oldestBeyondTheBound());
    return touched;
  }

  workOf(key: string): FeedWork | undefined {
    return this.items.get(key)?.work;
  }

  keyOf(id: string): string | undefined {
    return this.ids.get(id);
  }

  itemOf(key: string): FeedItem | undefined {
    const item = this.items.get(key);
    return item === undefined ? undefined : wireOf(item);
  }

  sessionKey(session: string, project: string | null): string | undefined {
    let latest: KeptItem | undefined;
    for (const item of this.items.values()) {
      if (item.work.session !== session || item.work.project !== project) continue;
      if (latest === undefined || item.at >= latest.at) latest = item;
    }
    return latest?.key;
  }

  runKey(runId: string): string | undefined {
    for (const item of this.items.values()) {
      const { about } = item.work;
      if (about.kind === "chore" && about.runId === runId) return item.key;
    }
    return undefined;
  }

  keysWhere(matches: (work: FeedWork) => boolean): string[] {
    return [...this.items.values()].filter((item) => matches(item.work)).map(({ key }) => key);
  }

  say(key: string, text: string): FeedSaid | undefined {
    const item = this.items.get(key);
    if (item === undefined) return undefined;
    const now = this.now().getTime();
    const last = item.saidAt === null ? undefined : Date.parse(item.saidAt);
    const soon = last !== undefined && now - last < feedSayEveryMs;
    if (!soon) item.saidAt = this.iso();
    const line: SaidLine = { text: oneLineOf(text), by: "creature" };
    const said = this.change(item, { ...item.work, line, said: line });
    return soon
      ? {
          taken: false,
          secondsAgo: Math.max(1, Math.round((now - (last ?? now)) / 1000)),
          item: said,
        }
      : { taken: true, item: said };
  }

  retire(key: string): void {
    const item = this.items.get(key);
    if (item === undefined || item.putAwayAt !== null) return;
    item.putAwayAt = this.iso();
    this.changed(item, "put-away");
    this.foldBeyond();
  }

  alive(key: string): void {
    this.life.set(key, this.now().getTime());
    const item = this.items.get(key);
    if (item?.stale !== true) return;
    item.stale = false;
    this.changed(item, "changed");
  }

  staled(key: string): void {
    const item = this.items.get(key);
    if (item === undefined || item.stale || item.state !== "working") return;
    item.stale = true;
    this.changed(item, "changed");
  }

  opened(id: string): FeedItem | undefined {
    const item = this.byId(id);
    if (item === undefined) return undefined;
    item.openedAt = this.iso();
    return this.changed(item, "changed");
  }

  quietEnded(): void {
    for (const item of [...this.items.values()].filter(({ held }) => held)) {
      item.held = false;
      this.changed(item, "changed");
    }
  }

  checkStale(): void {
    const now = this.now().getTime();
    for (const item of this.items.values()) {
      if (item.stale || item.state !== "working" || item.putAwayAt !== null) continue;
      const life = this.life.get(item.key) ?? Date.parse(item.changedAt);
      if (now - life < feedStaleMs) continue;
      this.staled(item.key);
    }
  }

  ageSettled(): void {
    const now = this.now().getTime();
    this.ageAway(this.settledOnTheFeed().filter((item) => seenLongAgo(item, now)));
    this.ageAway(this.oldestBeyondTheBound());
  }

  ageOut(key: string): void {
    const item = this.items.get(key);
    if (item !== undefined) this.ageAway([item]);
  }

  foldedUnchanged(key: string, stateAt: string): boolean {
    const folded = this.foldedProjectItems.get(key);
    return folded !== undefined && Date.parse(stateAt) <= Date.parse(folded);
  }

  drop(creature: string): void {
    const dropped = [...this.items.values()].filter((item) => item.work.creature === creature);
    if (dropped.length === 0) return;
    for (const item of dropped) this.forget(item);
    delete this.folded[creature];
    this.save();
    for (const item of dropped) this.announce("dropped", item);
  }

  close(): void {
    this.listeners.clear();
  }

  private add(key: string, work: FeedWork, stamp: FeedStamp | undefined): FeedItem {
    const at = this.iso();
    const state = stateOf(work);
    const stateAt = stamp?.stateAt ?? at;
    const item: KeptItem = {
      id: newFeedId(),
      key,
      seq: ++this.seq,
      work,
      state,
      line: lineAfter(null, undefined, work.line, at),
      held: heldBy(tierOf(work, state), this.quietNow()),
      stale: false,
      at: stamp?.at ?? at,
      stateAt,
      changedAt: at,
      settledAt: settles(state) ? stateAt : null,
      seenAt: null,
      openedAt: null,
      quietedAt: null,
      putAwayAt: null,
      aged: false,
      saidAt: null,
    };
    this.remember(item);
    this.foldedProjectItems.delete(key);
    this.life.set(key, Date.parse(at));
    this.save();
    this.announce("added", item);
    return wireOf(item);
  }

  private change(item: KeptItem, work: FeedWork, stamp?: FeedStamp): FeedItem {
    const at = this.iso();
    const state = stateOf(work);
    const before = item.work;
    item.work = work;
    item.line = lineAfter(item.line, before.line, work.line, at);
    item.stale = false;
    this.life.set(item.key, Date.parse(at));
    if (state !== item.state) this.moved(item, state, stamp?.stateAt ?? at);
    return this.changed(item, "changed");
  }

  private page(after: number, limit: number, matches: (work: FeedWork) => boolean): FeedPage {
    const fresh = [...this.items.values()]
      .filter((item) => item.seq > after && matches(item.work))
      .sort((left, right) => left.seq - right.seq);
    const items = fresh.slice(0, limit);
    const more = fresh.length > items.length;
    return {
      items: items.map(wireOf),
      gone: this.gone.filter((gone) => gone.seq > after).map(({ id }) => id),
      folded: { ...this.folded },
      seq: more ? (items.at(-1)?.seq ?? after) : this.seq,
      more,
    };
  }

  private moved(item: KeptItem, state: FeedState, at: string): void {
    item.state = state;
    item.stateAt = at;
    item.seenAt = null;
    item.putAwayAt = null;
    item.aged = false;
    item.settledAt = settles(state) ? at : null;
    if (state === "needs-you") item.quietedAt = null;
    item.held = heldBy(tierOf(item.work, state), this.quietNow());
  }

  private stamp(id: string, field: "seenAt"): FeedItem | undefined {
    const item = this.byId(id);
    if (item === undefined) return undefined;
    if (item[field] !== null) return wireOf(item);
    item[field] = this.iso();
    return this.changed(item, "changed");
  }

  private changed(item: KeptItem, change: FeedChangeKind): FeedItem {
    item.seq = ++this.seq;
    item.changedAt = this.iso();
    this.save();
    this.announce(change, item);
    return wireOf(item);
  }

  private settledOnTheFeed(): KeptItem[] {
    return [...this.items.values()].filter(
      (item) => item.putAwayAt === null && settles(item.state),
    );
  }

  private oldestBeyondTheBound(): KeptItem[] {
    const settled = this.settledOnTheFeed();
    const beyond = settled.length - feedKeepsSettled;
    if (beyond <= 0) return [];
    return settled.filter(mayAge).sort(oldestSettledFirst).slice(0, beyond);
  }

  private ageAway(items: readonly KeptItem[]): void {
    const aging = items.filter(
      (item) => item.putAwayAt === null && settles(item.state) && mayAge(item),
    );
    if (aging.length === 0) return;
    for (const item of aging) {
      item.putAwayAt = this.iso();
      item.aged = true;
      this.changed(item, "put-away");
    }
    this.foldBeyond();
  }

  private foldBeyond(): void {
    const away = [...this.items.values()]
      .filter((item) => item.putAwayAt !== null)
      .sort((left, right) => (right.putAwayAt ?? "").localeCompare(left.putAwayAt ?? ""));
    const folding = away.slice(this.keeps);
    if (folding.length === 0) return;
    for (const item of folding) {
      const creature = item.work.creature ?? "";
      this.folded[creature] = (this.folded[creature] ?? 0) + 1;
      this.forget(item);
      if (item.work.project !== null) this.rememberFolded(item);
    }
    this.save();
    for (const item of folding) this.announce("folded", item);
  }

  private rememberFolded({ key, stateAt }: KeptItem): void {
    this.foldedProjectItems.delete(key);
    this.foldedProjectItems.set(key, stateAt);
    for (const oldest of this.foldedProjectItems.keys()) {
      if (this.foldedProjectItems.size <= feedRemembersFolded) return;
      this.foldedProjectItems.delete(oldest);
    }
  }

  private forget(item: KeptItem): void {
    this.items.delete(item.key);
    this.ids.delete(item.id);
    this.life.delete(item.key);
    this.gone = [...this.gone, { id: item.id, seq: ++this.seq }].slice(-feedRemembersGone);
  }

  private remember(item: KeptItem): void {
    this.items.set(item.key, item);
    this.ids.set(item.id, item.key);
  }

  private byId(id: string): KeptItem | undefined {
    const key = this.ids.get(id);
    return key === undefined ? undefined : this.items.get(key);
  }

  private announce(change: FeedChangeKind, item: KeptItem): void {
    const payload = { change, item: wireOf(item) };
    for (const listener of [...this.listeners]) listener(payload);
  }

  private save(): void {
    this.kept.save({
      seq: this.seq,
      items: [...this.items.values()],
      folded: this.folded,
      gone: this.gone,
      foldedProjectItems: [...this.foldedProjectItems].map(([key, stateAt]) => ({ key, stateAt })),
    });
  }

  private iso(): string {
    return this.now().toISOString();
  }
}

function lineAfter(
  before: FeedLine | null,
  saidBefore: SaidLine | null | undefined,
  said: SaidLine | null,
  at: string,
): FeedLine | null {
  if (said === null) return null;
  if (said === saidBefore && before !== null) return before;
  const merges = before !== null && Date.parse(at) - Date.parse(before.at) < feedLineMergeMs;
  return { text: said.text, by: said.by, at, since: merges ? before.since : at };
}

function settles(state: FeedState): boolean {
  return state !== "working" && state !== "needs-you";
}

function mayAge({ work, state }: KeptItem): boolean {
  return setOf(work, state)?.out !== true;
}

function seenLongAgo({ seenAt }: KeptItem, now: number): boolean {
  return seenAt !== null && now - Date.parse(seenAt) >= feedAgesAfterSeenMs;
}

function oldestSettledFirst(left: KeptItem, right: KeptItem): number {
  return (left.settledAt ?? "").localeCompare(right.settledAt ?? "") || left.seq - right.seq;
}

function wireOf(item: KeptItem): FeedItem {
  const { work, state } = item;
  const quieted = item.quietedAt !== null;
  const waiting = state === "needs-you" ? work.waiting[0] : undefined;
  return {
    id: item.id,
    seq: item.seq,
    creature: work.creature,
    about: work.about,
    title: work.title,
    state,
    line: lineOf(item, waiting),
    needs: waiting?.needs ?? null,
    tier: quieted ? "log" : tierOf(work, state),
    held: quieted ? false : item.held,
    stale: item.stale,
    session: work.session,
    project: work.project,
    directory: work.directory,
    delivery: work.delivery,
    files: work.files.map(({ path, added, deleted }) => ({ path, added, deleted })),
    set: setOf(work, state),
    at: item.at,
    stateAt: item.stateAt,
    changedAt: item.changedAt,
    settledAt: item.settledAt,
    seenAt: item.seenAt,
    openedAt: item.openedAt,
    quietedAt: item.quietedAt,
    putAwayAt: item.putAwayAt,
    aged: item.aged,
  };
}

function lineOf(item: KeptItem, waiting: Waiting | undefined): FeedLine | null {
  const { line, stateAt } = item;
  if (waiting?.needs.kind !== "ask" || item.putAwayAt !== null || item.work.project !== null)
    return line;
  return {
    text: oneLineOf(waiting.line),
    by: "engine",
    at: line?.at ?? stateAt,
    since: line?.since ?? stateAt,
  };
}

function newFeedId(): string {
  return randomBytes(8).toString("hex");
}
