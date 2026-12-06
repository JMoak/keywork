import type { NotificationTier } from "../routines/run.ts";
import type { Setting, SettingKind } from "../show/setting.ts";

export const feedStates = [
  "working",
  "needs-you",
  "delivered",
  "replied",
  "stopped",
  "earned",
] as const;

export type FeedState = (typeof feedStates)[number];

export type FeedOutcome = Extract<FeedState, "delivered" | "replied" | "stopped" | "earned">;

export interface FeedHonour {
  holder: string | null;
  kind: string;
  tier: number;
  with: string | null;
}

export type FeedAbout =
  | { kind: "conversation"; turn: string | null }
  | { kind: "thread" }
  | { kind: "chore"; routineId: string; runId: string | null }
  | { kind: "upkeep"; questionId: string; promise: string }
  | { kind: "memory" }
  | { kind: "honour"; honour: FeedHonour };

export interface FeedChoice {
  id: string;
  label: string;
}

export type FeedNeeds =
  | { kind: "ask"; callId: string; tool: string }
  | { kind: "grants"; routineId: string }
  | { kind: "run"; routineId: string; runId: string }
  | { kind: "invalid"; routineId: string }
  | { kind: "question"; questionId: string; choices: FeedChoice[] }
  | { kind: "review"; pending: number };

export type LineBy = "creature" | "engine";

export interface FeedLine {
  text: string;
  by: LineBy;
  at: string;
  since: string;
}

export interface FeedFile {
  path: string;
  added: number;
  deleted: number;
}

export type ThingStanding = "out" | "ready" | "planned";

export interface FeedThing {
  setting: string | null;
  standing: ThingStanding;
  kind: SettingKind;
  ref: string;
  title: string | null;
}

export interface FeedSet {
  by: LineBy;
  out: boolean;
  things: FeedThing[];
}

export interface FeedItem {
  id: string;
  seq: number;
  creature: string | null;
  about: FeedAbout;
  title: string;
  state: FeedState;
  line: FeedLine | null;
  needs: FeedNeeds | null;
  tier: NotificationTier;
  held: boolean;
  stale: boolean;
  session: string | null;
  project: string | null;
  directory: string | null;
  delivery: string | null;
  files: FeedFile[];
  set: FeedSet | null;
  at: string;
  stateAt: string;
  changedAt: string;
  settledAt: string | null;
  seenAt: string | null;
  openedAt: string | null;
  quietedAt: string | null;
  putAwayAt: string | null;
  aged: boolean;
}

export type FeedChangeKind = "added" | "changed" | "put-away" | "folded" | "dropped";

export interface FeedChange {
  change: FeedChangeKind;
  item: FeedItem;
}

export interface FeedPage {
  items: FeedItem[];
  gone: string[];
  folded: Record<string, number>;
  seq: number;
  more: boolean;
}

export interface Waiting {
  key: string;
  needs: FeedNeeds;
  tier: NotificationTier;
  line: string;
}

export interface SaidLine {
  text: string;
  by: LineBy;
}

export interface KeptThing {
  setting: string;
  standing: Exclude<ThingStanding, "planned">;
  kind: SettingKind;
  ref: string;
  title: string | null;
  by: LineBy;
}

export interface FeedWork {
  creature: string | null;
  about: FeedAbout;
  title: string;
  session: string | null;
  project: string | null;
  directory: string | null;
  delivery: string | null;
  files: readonly FeedFile[];
  running: boolean;
  waiting: readonly Waiting[];
  outcome: FeedOutcome | null;
  runTier: NotificationTier | null;
  line: SaidLine | null;
  said: SaidLine | null;
  things: readonly KeptThing[];
  visitor?: string | undefined;
  projectItem?: string | undefined;
}

export interface FeedStamp {
  at: string;
  stateAt: string;
}

export type FeedSaid =
  | { taken: true; item: FeedItem }
  | { taken: false; secondsAgo: number; item: FeedItem };

export interface FeedLineInput {
  creature: string;
  session: string;
  text: string;
}

export interface FeedSetOut {
  item: FeedItem;
  settings: Setting[];
}

export interface FeedRefused {
  refused: "conflict";
  error: string;
}

export interface FeedPort {
  list(after: number, limit: number): Promise<FeedPage>;
  visiting(visitor: string, after: number, limit: number): Promise<FeedPage>;
  seen(id: string): Promise<FeedItem | undefined>;
  putAway(id: string): Promise<FeedItem | undefined>;
  quiet(id: string, on: boolean): Promise<FeedItem | undefined>;
  subscribe(listener: (change: FeedChange) => void): () => void;
}

export interface FeedHostPort extends FeedPort {
  setOut(id: string): Promise<FeedSetOut | FeedRefused | undefined>;
  takeIn(id: string): Promise<FeedSetOut | FeedRefused | undefined>;
}

export const feedLineLength = 140;
